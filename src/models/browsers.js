import { randomUUID } from 'node:crypto';
import { getDatabase } from '../db/database.js';
import { generateShortId } from '../id.js';
import { workspaceExists, repairPersonalWorkspace } from './workspaces.js';
import { isWellFormedBrowserId } from '../vms.js';
import { DEFAULT_OS } from '../vm/os.js';

const db = () => getDatabase();

// Capital 'B' for browser, easy to recognize.
const generatePublicId = () => generateShortId('B', 6);

const map = (r) => ({
  browserInstanceId: r.id,
  publicId: r.public_id,
  browserName: r.browser_name,
  browserDescription: r.browser_description,
  status: r.status,
  internalBrowserId: r.internal_browser_id,
  creatorUserId: r.user_id,
  // The guest OS it was launched on, e.g. 'debian-13' (src/vm/os.js).
  os: r.os,
  // Milliseconds since the epoch; null for a browser from before it was kept.
  // bigint comes back as a string from Postgres.
  creationTimestamp: r.creation_timestamp === null ? null : Number(r.creation_timestamp),
  // Settings applied to the browser, e.g. { proxy }, with secrets already masked.
  config: r.config && typeof r.config === 'object' && !Array.isArray(r.config) ? r.config : {}
});

// Repairs a deleted personal workspace before the query runs; a browser count
// of zero is a valid answer, so there is no failure signal to retry after.
const ensureWorkspaceForRepair = async (workspaceId, repair) => {
  if (!repair) return;
  const exists = await workspaceExists({ workspaceId });
  if (!exists.data) {
    await repairPersonalWorkspace({ workspaceId, ...repair });
  }
};

// A collision is vanishingly rare (32^6), so a handful of redraws is plenty.
const MAX_PUBLIC_ID_ATTEMPTS = 5;

// Per workspace, for the web UI and the REST API alike. Only a guard against
// bursts, set high enough that normal use never meets it.
const MAX_BROWSER_LAUNCHES_PER_MINUTE = 120;
const LAUNCH_WINDOW_MS = 60 * 1000;

// Refuses a launch over the workspace's rate. Runs after the lock, inside the
// launch's transaction, so the count cannot change under it.
const checkLaunchRate = async (tx, { workspaceId, launchesPerMinute, now }) => {
  const recent = await tx.query(
    'SELECT launched_timestamp FROM browser_launches WHERE workspace_id=$1 AND launched_timestamp > $2 ORDER BY launched_timestamp',
    [workspaceId, now - LAUNCH_WINDOW_MS]
  );
  if (recent.rows.length < launchesPerMinute) {
    return null;
  }
  // A slot frees up when the oldest launch in the window leaves it.
  const freedAt = recent.rows[recent.rows.length - launchesPerMinute].launched_timestamp + LAUNCH_WINDOW_MS;
  return { error: 'LAUNCH_RATE_LIMITED', retryAfterSeconds: Math.max(1, Math.ceil((freedAt - now) / 1000)) };
};

// A failed or interrupted start can stay 'starting' for good, so only recent
// rows count.
const STARTING_WINDOW_MS = 2 * 60 * 1000;
// A start takes about 12s, so a slot is likely free again by then.
const BUSY_RETRY_AFTER_SECONDS = 15;

const checkStarting = async (tx, { maxStarting, now }) => {
  const r = await tx.query(
    "SELECT count(*) AS starting FROM browser_instances WHERE status='starting' AND creation_timestamp > $1",
    [now - STARTING_WINDOW_MS]
  );
  if (Number(r.rows[0].starting) < maxStarting) {
    return null;
  }
  return { error: 'TOO_MANY_STARTING', retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS };
};

// A refused launch returns LAUNCH_RATE_LIMITED or TOO_MANY_STARTING, with
// retryAfterSeconds. generateId, launchesPerMinute, and now are injectable only for tests.
const launchBrowserInstance = async ({
  workspaceId,
  userId,
  browserName,
  browserDescription,
  personalWorkspaceRepair,
  config = null,
  os = DEFAULT_OS,
  generateId = generatePublicId,
  launchesPerMinute = MAX_BROWSER_LAUNCHES_PER_MINUTE,
  maxStarting = Infinity,
  now = Date.now()
}) => {
  await ensureWorkspaceForRepair(workspaceId, personalWorkspaceRepair);
  const database = await db();
  for (let attempt = 0; attempt < MAX_PUBLIC_ID_ATTEMPTS; attempt += 1) {
    try {
      return await database.transaction(async (tx) => {
        // Locks the workspace's row, so two launches in it cannot both pass
        // the rate count below. Launches in other workspaces do not wait.
        await tx.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [workspaceId]);
        const refused =
          (await checkStarting(tx, { maxStarting, now })) ??
          (await checkLaunchRate(tx, { workspaceId, launchesPerMinute, now }));
        if (refused) return refused;
        const r = await tx.query(
          `INSERT INTO browser_instances(workspace_id,browser_name,browser_description,status,user_id,internal_browser_id,config,public_id,os,creation_timestamp) VALUES($1,$2,$3,'starting',$4,'',$6::jsonb,$5,$7,$8) RETURNING id, public_id`,
          [
            workspaceId,
            browserName,
            browserDescription || '',
            userId,
            generateId(),
            config ? JSON.stringify(config) : null,
            os,
            now
          ]
        );
        await tx.query('INSERT INTO browser_launches(workspace_id,user_id,launched_timestamp) VALUES($1,$2,$3)', [
          workspaceId,
          userId,
          now
        ]);
        return { data: { browserInstanceId: r.rows[0].id, publicId: r.rows[0].public_id } };
      });
    } catch (e) {
      // The generated public_id is already taken by another browser; draw again.
      if (e.code === '23505' && e.constraint === 'browser_instances_public_id_unique_idx') continue;
      return { error: e.message };
    }
  }
  return { error: 'PUBLIC_ID_NOT_UNIQUE' };
};

// Writes the internal browser id onto the instance row, for the owner only. The
// field must still be empty, so a second call (a bug, or a replayed request)
// can't silently re-point an already-provisioned browser.
const recordProvisionedBrowser = async ({ workspaceId, browserInstanceId, internalBrowserId, userId }) => {
  // Defence in depth: nothing unsafe should reach storage, since the value builds request URLs.
  if (!isWellFormedBrowserId(internalBrowserId)) {
    return { error: 'INVALID_BROWSER_ID' };
  }
  const r = await (
    await db()
  ).query(
    `UPDATE browser_instances SET internal_browser_id=$3
     WHERE workspace_id=$1 AND id=$2 AND user_id=$4 AND internal_browser_id=''`,
    [workspaceId, browserInstanceId, internalBrowserId, userId]
  );
  if (r.rowCount > 0) return { data: true };
  // Nothing updated: separate "not the owner" from "already provisioned".
  const owned = await (
    await db()
  ).query('SELECT 1 FROM browser_instances WHERE workspace_id=$1 AND id=$2 AND user_id=$3', [
    workspaceId,
    browserInstanceId,
    userId
  ]);
  return { error: owned.rows[0] ? 'ALREADY_PROVISIONED' : 'NOT_AUTHORIZED' };
};

// For statuses observed from the browser (monitors, screenshots, launch). A
// suspended browser is unreachable on purpose, so these leave it alone; only
// transitionBrowserInstanceStatus moves a browser in or out of 'suspended'.
const updateBrowserInstanceStatus = async ({ workspaceId, browserInstanceId, toStatus }) => {
  const r = await (
    await db()
  ).query("UPDATE browser_instances SET status=$3 WHERE workspace_id=$1 AND id=$2 AND status <> 'suspended'", [
    workspaceId,
    browserInstanceId,
    toStatus
  ]);
  return { data: r.rowCount > 0 };
};

// Changes the status only from one of `fromStatuses`, so two requests racing
// on the same browser cannot both make the same change.
const transitionBrowserInstanceStatus = async ({ workspaceId, browserInstanceId, fromStatuses, toStatus }) => {
  const r = await (
    await db()
  ).query('UPDATE browser_instances SET status=$3 WHERE workspace_id=$1 AND id=$2 AND status = ANY($4::text[])', [
    workspaceId,
    browserInstanceId,
    toStatus,
    fromStatuses
  ]);
  return { data: r.rowCount > 0 };
};

const IDLE_CLAIM_TTL_MS = 5 * 60 * 1000;

const DB_NOW_MS = '(extract(epoch from clock_timestamp()) * 1000)::bigint';

const patchBrowserInstanceConfig = async ({
  workspaceId,
  browserInstanceId,
  set = {},
  remove = [],
  unlessClaimed = false
}) => {
  try {
    const r = await (
      await db()
    ).query(
      `UPDATE browser_instances
       SET config = (CASE WHEN jsonb_typeof(config) = 'object' THEN config ELSE '{}'::jsonb END || $3::jsonb) - $4::text[]
       WHERE workspace_id=$1 AND id=$2
         AND ($5::boolean = false OR jsonb_typeof(config) IS DISTINCT FROM 'object' OR NOT (config ? 'idleAction')
              OR (config->'idleAction'->>'at')::bigint < ${DB_NOW_MS} - $6::bigint)
       RETURNING config`,
      [workspaceId, browserInstanceId, JSON.stringify(set), remove, unlessClaimed, IDLE_CLAIM_TTL_MS]
    );
    if (r.rowCount > 0) return { data: r.rows[0].config };
    const exists = await (
      await db()
    ).query('SELECT 1 FROM browser_instances WHERE workspace_id=$1 AND id=$2', [workspaceId, browserInstanceId]);
    return { error: exists.rows.length > 0 ? 'CLAIMED' : 'NO_SUCH_BROWSER' };
  } catch (e) {
    return { error: e.message };
  }
};

const claimIdleAction = async ({ workspaceId, browserInstanceId, idle }) => {
  const token = randomUUID();
  try {
    const r = await (
      await db()
    ).query(
      `UPDATE browser_instances
       SET config = config || jsonb_build_object('idleAction',
         jsonb_build_object('action', $3::text, 'id', $4::text, 'at', ${DB_NOW_MS}))
       WHERE workspace_id=$1 AND id=$2 AND status='running'
         AND jsonb_typeof(config) = 'object' AND config->'idle' = $5::jsonb
         AND (NOT (config ? 'idleAction') OR (config->'idleAction'->>'at')::bigint < ${DB_NOW_MS} - $6::bigint)`,
      [workspaceId, browserInstanceId, idle.action, token, JSON.stringify(idle), IDLE_CLAIM_TTL_MS]
    );
    return { data: r.rowCount > 0 ? token : false };
  } catch (e) {
    return { error: e.message };
  }
};

const refreshIdleAction = async ({ workspaceId, browserInstanceId, token }) => {
  try {
    const r = await (
      await db()
    ).query(
      `UPDATE browser_instances
       SET config = jsonb_set(config, '{idleAction,at}', to_jsonb(${DB_NOW_MS}))
       WHERE workspace_id=$1 AND id=$2 AND jsonb_typeof(config) = 'object' AND config->'idleAction'->>'id' = $3`,
      [workspaceId, browserInstanceId, token]
    );
    return { data: r.rowCount > 0 };
  } catch (e) {
    return { error: e.message };
  }
};

const releaseIdleAction = async ({ workspaceId, browserInstanceId, token }) => {
  try {
    await (
      await db()
    ).query(
      "UPDATE browser_instances SET config = config - 'idleAction' WHERE workspace_id=$1 AND id=$2 AND jsonb_typeof(config) = 'object' AND config->'idleAction'->>'id' = $3",
      [workspaceId, browserInstanceId, token]
    );
    return { data: true };
  } catch (e) {
    return { error: e.message };
  }
};

// Launches older than the window no longer count, so their rows are only
// clutter. Delete them in batches, like expired sign-in codes.
const deleteOldBrowserLaunches = async ({ now = Date.now(), limit = 1000 } = {}) => {
  try {
    const r = await (
      await db()
    ).query(
      'DELETE FROM browser_launches WHERE id IN (SELECT id FROM browser_launches WHERE launched_timestamp <= $1 ORDER BY launched_timestamp LIMIT $2)',
      [now - LAUNCH_WINDOW_MS, limit]
    );
    return { data: r.rowCount };
  } catch (e) {
    return { error: e.message };
  }
};

// Browsers whose start never finished, oldest first. A row from before the
// creation time was kept has no age, so it is left alone.
const listStuckStartingBrowserInstances = async ({ now = Date.now(), limit = 8 } = {}) => {
  try {
    const r = await (
      await db()
    ).query(
      "SELECT * FROM browser_instances WHERE status='starting' AND creation_timestamp <= $1 ORDER BY creation_timestamp LIMIT $2",
      [now - STARTING_WINDOW_MS, limit]
    );
    return { data: r.rows.map((row) => ({ ...map(row), workspaceId: row.workspace_id })) };
  } catch (e) {
    return { error: e.message };
  }
};

const deleteBrowserInstance = async ({ workspaceId, browserInstanceId }) => {
  const r = await (
    await db()
  ).query('DELETE FROM browser_instances WHERE workspace_id=$1 AND id=$2', [workspaceId, browserInstanceId]);
  return { data: r.rowCount > 0 };
};

// Every browser that has an internal id, across all workspaces: the monitors to
// restore at startup. Unprovisioned rows have nothing to attach to, and a
// suspended browser gets its monitor back when it is resumed.
const listProvisionedBrowserInstances = async () => {
  const r = await (
    await db()
  ).query(
    "SELECT id, workspace_id, internal_browser_id FROM browser_instances WHERE internal_browser_id <> '' AND status <> 'suspended'"
  );
  return {
    data: r.rows.map((row) => ({
      workspaceId: row.workspace_id,
      browserInstanceId: row.id,
      internalBrowserId: row.internal_browser_id
    }))
  };
};

const listIdlePolicyBrowserInstances = async () => {
  try {
    const r = await (
      await db()
    ).query(
      "SELECT * FROM browser_instances WHERE status='running' AND internal_browser_id <> '' AND jsonb_typeof(config) = 'object' AND jsonb_typeof(config->'idle') = 'object'"
    );
    return {
      data: r.rows.map((row) => ({ ...map(row), workspaceId: row.workspace_id, idle: row.config.idle }))
    };
  } catch (e) {
    return { error: e.message };
  }
};

const listBrowserInstancesByWorkspace = async ({ workspaceId, personalWorkspaceRepair }) => {
  await ensureWorkspaceForRepair(workspaceId, personalWorkspaceRepair);
  const r = await (
    await db()
  ).query('SELECT * FROM browser_instances WHERE workspace_id=$1 ORDER BY id DESC', [workspaceId]);
  return { data: r.rows.map(map) };
};

const getBrowserInstance = async ({ workspaceId, browserInstanceId, personalWorkspaceRepair }) => {
  await ensureWorkspaceForRepair(workspaceId, personalWorkspaceRepair);
  const r = await (
    await db()
  ).query('SELECT * FROM browser_instances WHERE workspace_id=$1 AND id=$2', [workspaceId, browserInstanceId]);
  return { data: r.rows[0] ? map(r.rows[0]) : null };
};

// The public id is what the URL carries, so resolving it back to the numeric
// key happens here, at the edge of the model.
const getBrowserInstanceByPublicId = async ({ workspaceId, publicId, personalWorkspaceRepair }) => {
  await ensureWorkspaceForRepair(workspaceId, personalWorkspaceRepair);
  const r = await (
    await db()
  ).query('SELECT * FROM browser_instances WHERE workspace_id=$1 AND public_id=$2', [workspaceId, publicId]);
  return { data: r.rows[0] ? map(r.rows[0]) : null };
};

export {
  MAX_BROWSER_LAUNCHES_PER_MINUTE,
  STARTING_WINDOW_MS,
  listStuckStartingBrowserInstances,
  launchBrowserInstance,
  recordProvisionedBrowser,
  updateBrowserInstanceStatus,
  transitionBrowserInstanceStatus,
  patchBrowserInstanceConfig,
  claimIdleAction,
  refreshIdleAction,
  releaseIdleAction,
  deleteBrowserInstance,
  deleteOldBrowserLaunches,
  listBrowserInstancesByWorkspace,
  listProvisionedBrowserInstances,
  listIdlePolicyBrowserInstances,
  getBrowserInstance,
  getBrowserInstanceByPublicId
};
