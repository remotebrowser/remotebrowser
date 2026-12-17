import { getDatabase } from '../db/database.js';
import { generateShortId } from '../id.js';
import { workspaceExists, repairPersonalWorkspace } from './workspaces.js';
import { isWellFormedBrowserId } from '../vms.js';
import { DEFAULT_OS } from '../vm/os.js';
import { filterSql } from '../filters.js';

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
  tags: r.tags,
  // The guest OS it was launched on, e.g. 'debian-13' (src/vm/os.js).
  os: r.os,
  // Milliseconds since the epoch; null for a browser from before it was kept.
  // bigint comes back as a string from Postgres.
  creationTimestamp: r.creation_timestamp === null ? null : Number(r.creation_timestamp),
  // Settings applied to the browser, e.g. { proxy }, with secrets already masked.
  config: r.config || {}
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
  tags = [],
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
          `INSERT INTO browser_instances(workspace_id,browser_name,browser_description,status,user_id,internal_browser_id,config,public_id,os,creation_timestamp,tags) VALUES($1,$2,$3,'starting',$4,'',$6::jsonb,$5,$7,$8,$9::text[]) RETURNING id, public_id`,
          [
            workspaceId,
            browserName,
            browserDescription || '',
            userId,
            generateId(),
            config ? JSON.stringify(config) : null,
            os,
            now,
            tags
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
  ).query(
    "UPDATE browser_instances SET status=$3 WHERE workspace_id=$1 AND id=$2 AND status NOT IN ('suspended', 'terminated')",
    [workspaceId, browserInstanceId, toStatus]
  );
  return { data: r.rowCount > 0 };
};

// Changes the status only from one of `fromStatuses`, so two requests racing
// on the same browser cannot both make the same change.
const transitionBrowserInstanceStatus = async (
  { workspaceId, browserInstanceId, fromStatuses, toStatus, guard },
  database
) => {
  const owned = guard ? ' AND EXISTS (SELECT 1 FROM batch_guards WHERE key = $5 AND owner = $6)' : '';
  const r = await (database ?? (await db())).query(
    `UPDATE browser_instances SET status=$3 WHERE workspace_id=$1 AND id=$2 AND status = ANY($4::text[])${owned}`,
    guard
      ? [workspaceId, browserInstanceId, toStatus, fromStatuses, guard.key, guard.owner]
      : [workspaceId, browserInstanceId, toStatus, fromStatuses]
  );
  return { data: r.rowCount > 0 };
};

// Replaces the stored settings, after they were applied to the browser.
const setBrowserInstanceConfig = async ({ workspaceId, browserInstanceId, config }) => {
  const r = await (
    await db()
  ).query('UPDATE browser_instances SET config=$3::jsonb WHERE workspace_id=$1 AND id=$2', [
    workspaceId,
    browserInstanceId,
    JSON.stringify(config)
  ]);
  return { data: r.rowCount > 0 };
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

const terminateBrowserInstance = async ({ workspaceId, browserInstanceId }) => {
  try {
    return await (
      await db()
    ).transaction(async (tx) => {
      const r = await tx.query("UPDATE browser_instances SET status='terminated' WHERE workspace_id=$1 AND id=$2", [
        workspaceId,
        browserInstanceId
      ]);
      await tx.query('DELETE FROM browser_handles WHERE workspace_id=$1 AND browser_instance_id=$2', [
        workspaceId,
        browserInstanceId
      ]);
      return { data: r.rowCount > 0 };
    });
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
    "SELECT id, workspace_id, internal_browser_id FROM browser_instances WHERE internal_browser_id <> '' AND status NOT IN ('suspended', 'terminated')"
  );
  return {
    data: r.rows.map((row) => ({
      workspaceId: row.workspace_id,
      browserInstanceId: row.id,
      internalBrowserId: row.internal_browser_id
    }))
  };
};

const workspaceScope = (filters) =>
  Object.keys(filters).length === 0 ? 'workspace_id=$1' : 'workspace_id BETWEEN $1 AND $1';

const listBrowserInstancesByWorkspace = async ({ workspaceId, personalWorkspaceRepair, filters = {} }) => {
  await ensureWorkspaceForRepair(workspaceId, personalWorkspaceRepair);
  const params = [workspaceId];
  const filterClause = filterSql(filters, params);
  const r = await (
    await db()
  ).query(
    `SELECT * FROM browser_instances WHERE ${workspaceScope(filters)}${filterClause} ORDER BY workspace_id, id DESC`,
    params
  );
  return { data: r.rows.map(map) };
};

const FILTER_TAG_SCAN = 5000;

const listFilterTags = async ({ workspaceId, prefix, limit = 20, scan = FILTER_TAG_SCAN }) => {
  const { rows } = await (
    await db()
  ).query(
    `SELECT tag FROM (SELECT unnest(tags) AS tag FROM (SELECT tags FROM browser_instances WHERE workspace_id=$1 ORDER BY id DESC LIMIT $4) AS r) AS t
     WHERE tag LIKE $2 ESCAPE '\\' AND tag NOT LIKE 'status:%'
     GROUP BY tag ORDER BY count(*) DESC, tag LIMIT $3`,
    [workspaceId, `${prefix.replace(/[\\%_]/g, '\\$&')}%`, limit, scan]
  );
  return rows.map((row) => row.tag);
};

const UNMOVABLE_STATUSES = ['starting', 'terminated'];

const listBrowserInstancesPage = async ({
  workspaceId,
  statusFilter,
  filters = {},
  beforeId,
  afterId,
  limit,
  personalWorkspaceRepair
}) => {
  await ensureWorkspaceForRepair(workspaceId, personalWorkspaceRepair);
  const params = [workspaceId];
  let where = workspaceScope(filters);
  if (statusFilter === 'active') {
    where += " AND status <> 'terminated'";
  } else if (statusFilter !== 'all') {
    params.push(statusFilter);
    where += ` AND status=$${params.length}`;
  }
  where += filterSql(filters, params);
  const cursor = afterId ?? beforeId;
  const pageWhere = cursor ? `${where} AND id ${afterId ? '>' : '<'} $${params.length + 1}` : where;
  const pageParams = cursor ? [...params, cursor] : params;
  const canMove = personalWorkspaceRepair
    ? `EXISTS (SELECT 1 FROM browser_instances WHERE workspace_id=$1 AND status <> ALL($${pageParams.length + 2}::text[]))`
    : 'false';
  const otherSide = cursor
    ? `EXISTS (SELECT 1 FROM browser_instances WHERE ${where} AND id ${afterId ? '<=' : '>='} $${pageParams.length})`
    : 'false';
  const order = afterId ? 'ASC' : 'DESC';
  const orderBy = afterId ? 'workspace_id DESC, id ASC' : 'workspace_id, id DESC';
  const { rows } = await (
    await db()
  ).query(
    `WITH page AS (
      SELECT id, public_id, browser_name, status, internal_browser_id, tags
      FROM browser_instances WHERE ${pageWhere} ORDER BY ${orderBy} LIMIT $${pageParams.length + 1}
    )
    SELECT page.*, page.id::text AS cursor_id, meta.* FROM
      (SELECT ${canMove} AS can_move, ${otherSide} AS other_side) meta
      LEFT JOIN page ON true ORDER BY page.id ${order}`,
    [...pageParams, limit + 1, ...(personalWorkspaceRepair ? [UNMOVABLE_STATUSES] : [])]
  );
  const more = rows.length > limit;
  const page = rows[0].id === null ? [] : rows.slice(0, limit);
  if (afterId) page.reverse();
  return {
    instances: page.map((row) => ({
      cursorId: row.cursor_id,
      publicId: row.public_id,
      browserName: row.browser_name,
      status: row.status,
      tags: row.tags,
      internalBrowserId: row.internal_browser_id
    })),
    canMove: rows[0].can_move,
    hasNewer: afterId ? more : rows[0].other_side,
    hasOlder: afterId ? rows[0].other_side : more
  };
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

const isMovableBrowser = (browser) => !UNMOVABLE_STATUSES.includes(browser.status);

const canMoveBrowsers = (workspace, browsers) => workspace.isPersonal && browsers.some(isMovableBrowser);

const lockWorkspacesForMove = async (tx, workspaceIds) => {
  const r = await tx.query('SELECT id, personal FROM workspaces WHERE id = ANY($1::bigint[]) FOR UPDATE', [
    workspaceIds
  ]);
  return new Map(r.rows.map((row) => [Number(row.id), row.personal]));
};

const moveBrowserInstances = async ({ fromWorkspaceId, toWorkspaceId, publicIds = [], all = false }) => {
  try {
    return await (
      await db()
    ).transaction(async (tx) => {
      const personal = await lockWorkspacesForMove(tx, [fromWorkspaceId, toWorkspaceId]);
      if (personal.get(fromWorkspaceId) !== true) return { error: 'NOT_PERSONAL_SOURCE' };
      if (personal.get(toWorkspaceId) !== false) return { error: 'NOT_SHARED_TARGET' };
      const r = await tx.query(
        `UPDATE browser_instances SET workspace_id=$2
         WHERE workspace_id=$1 AND status <> ALL($5::text[]) AND ($3 OR public_id = ANY($4::text[]))
           AND NOT EXISTS (
             SELECT 1 FROM batch_items WHERE browser_instance_id = browser_instances.id AND status IN ('queued', 'running')
           )
         RETURNING id, internal_browser_id`,
        [fromWorkspaceId, toWorkspaceId, all, publicIds, UNMOVABLE_STATUSES]
      );
      const ids = r.rows.map((row) => row.id);
      await tx.query('DELETE FROM browser_handles WHERE browser_instance_id = ANY($1::bigint[])', [ids]);
      return { data: r.rows.map((row) => row.internal_browser_id) };
    });
  } catch (e) {
    return { error: e.message };
  }
};

export {
  listFilterTags,
  MAX_BROWSER_LAUNCHES_PER_MINUTE,
  STARTING_WINDOW_MS,
  listStuckStartingBrowserInstances,
  launchBrowserInstance,
  recordProvisionedBrowser,
  updateBrowserInstanceStatus,
  transitionBrowserInstanceStatus,
  setBrowserInstanceConfig,
  terminateBrowserInstance,
  deleteBrowserInstance,
  deleteOldBrowserLaunches,
  listBrowserInstancesByWorkspace,
  listBrowserInstancesPage,
  listProvisionedBrowserInstances,
  getBrowserInstance,
  getBrowserInstanceByPublicId,
  moveBrowserInstances,
  isMovableBrowser,
  canMoveBrowsers
};
