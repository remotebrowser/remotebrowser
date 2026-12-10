import { getDatabase } from '../db/database.js';
import { generateShortId } from '../id.js';
import { generateBrowserHandle, hashBrowserHandle } from '../handle.js';

// A browser can have many handles (src/handle.js). Each expires, and each
// allows a set number of connection attempts.

const db = () => getDatabase();

const DEFAULT_HANDLE_TTL_SECONDS = 2 * 60 * 60;
const MAX_HANDLE_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_HANDLE_USAGE_COUNT = 1;
const MAX_HANDLE_USAGE_COUNT = 100;
// Only a guard against a runaway loop, high enough that normal use never meets it.
const MAX_LIVE_HANDLES = 16;

// Lowercase 'h', so a public id is never mistaken for the secret, which starts with 'H'.
const generatePublicId = () => generateShortId('h', 10);
// A collision is vanishingly rare (32^10), so a handful of redraws is plenty.
const MAX_PUBLIC_ID_ATTEMPTS = 5;
const isPublicIdCollision = (e) => e.code === '23505' && e.constraint === 'browser_handles_public_id_unique_idx';

// Scoped by workspace too: a browser moved since the caller found it must not
// get a handle that names its old workspace.
const lockLiveBrowserRow = async (tx, browserInstanceId, workspaceId) => {
  const r = await tx.query(
    "SELECT id FROM browser_instances WHERE id=$1 AND workspace_id=$2 AND status <> 'terminated' FOR UPDATE",
    [browserInstanceId, workspaceId]
  );
  return r.rows.length > 0;
};

// Returns the secret once; only its digest is stored. Refuses with
// TOO_MANY_HANDLES when the browser already has MAX_LIVE_HANDLES usable ones.
// generateId and now are injectable only for tests.
const createBrowserHandle = async ({
  browserInstanceId,
  workspaceId,
  userId,
  ttlSeconds = DEFAULT_HANDLE_TTL_SECONDS,
  usageCount = DEFAULT_HANDLE_USAGE_COUNT,
  generateId = generatePublicId,
  now = Date.now()
}) => {
  const database = await db();
  for (let attempt = 0; attempt < MAX_PUBLIC_ID_ATTEMPTS; attempt += 1) {
    const handle = generateBrowserHandle();
    try {
      return await database.transaction(async (tx) => {
        if (!(await lockLiveBrowserRow(tx, browserInstanceId, workspaceId))) return { error: 'NO_SUCH_BROWSER' };
        const live = await tx.query(
          'SELECT count(*) AS count FROM browser_handles WHERE browser_instance_id=$1 AND usage_count > 0 AND expires_timestamp > $2',
          [browserInstanceId, now]
        );
        if (Number(live.rows[0].count) >= MAX_LIVE_HANDLES) return { error: 'TOO_MANY_HANDLES' };
        const expiresTimestamp = now + ttlSeconds * 1000;
        const r = await tx.query(
          `INSERT INTO browser_handles(public_id,handle_hash,browser_instance_id,workspace_id,user_id,usage_count,created_timestamp,expires_timestamp)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING public_id`,
          [
            generateId(),
            hashBrowserHandle(handle),
            browserInstanceId,
            workspaceId,
            userId,
            usageCount,
            now,
            expiresTimestamp
          ]
        );
        return { data: { handle, handleId: r.rows[0].public_id, expiresTimestamp, usageCount } };
      });
    } catch (e) {
      if (isPublicIdCollision(e)) continue;
      return { error: e.message };
    }
  }
  return { error: 'PUBLIC_ID_NOT_UNIQUE' };
};

// One connection attempt. It takes a use, then says whose permission to check
// and which browser to reach. A handle that is unknown, expired or out of uses
// answers { data: null }; the last two are deleted on the spot. The row is
// locked, so two attempts cannot share the last use.
const useBrowserHandle = async ({ handle, now = Date.now() }) => {
  try {
    return await (
      await db()
    ).transaction(async (tx) => {
      const r = await tx.query(
        `SELECT h.id, h.public_id, h.usage_count, h.expires_timestamp, h.workspace_id, h.user_id, b.public_id AS browser_public_id
         FROM browser_handles h JOIN browser_instances b ON b.id = h.browser_instance_id AND b.workspace_id = h.workspace_id
         WHERE h.handle_hash=$1 FOR UPDATE OF h`,
        [hashBrowserHandle(handle)]
      );
      const row = r.rows[0];
      if (!row) return { data: null };
      if (Number(row.expires_timestamp) <= now || row.usage_count <= 0) {
        await tx.query('DELETE FROM browser_handles WHERE id=$1', [row.id]);
        return { data: null };
      }
      await tx.query('UPDATE browser_handles SET usage_count = usage_count - 1 WHERE id=$1', [row.id]);
      return {
        data: {
          handleId: row.public_id,
          // bigint comes back as a string from Postgres.
          workspaceId: Number(row.workspace_id),
          userId: Number(row.user_id),
          browserPublicId: row.browser_public_id,
          usesLeft: row.usage_count - 1
        }
      };
    });
  } catch (e) {
    return { error: e.message };
  }
};

// A handle that is spent or expired can never be used again, so its row is
// only clutter. The scheduler removes a few per run, so one run stays short.
const CLEANUP_BATCH_SIZE = 32;
const cleanupBrowserHandles = async ({ now = Date.now(), limit = CLEANUP_BATCH_SIZE } = {}) => {
  try {
    const r = await (
      await db()
    ).query(
      'DELETE FROM browser_handles WHERE id IN (SELECT id FROM browser_handles WHERE expires_timestamp <= $1 OR usage_count <= 0 ORDER BY id LIMIT $2)',
      [now, limit]
    );
    return { data: r.rowCount };
  } catch (e) {
    return { error: e.message };
  }
};

export {
  DEFAULT_HANDLE_TTL_SECONDS,
  MAX_HANDLE_TTL_SECONDS,
  DEFAULT_HANDLE_USAGE_COUNT,
  MAX_HANDLE_USAGE_COUNT,
  MAX_LIVE_HANDLES,
  CLEANUP_BATCH_SIZE,
  createBrowserHandle,
  useBrowserHandle,
  cleanupBrowserHandles
};
