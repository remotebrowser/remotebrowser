import { randomUUID } from 'node:crypto';
import { getDatabase } from '../db/database.js';
import { transitionBrowserInstanceStatus } from './browsers.js';
import { canTerminateBrowser } from '../middleware/workspace.js';

const BATCH_WINDOW_SECONDS = 7 * 60 * 60;
const SUSPEND_RATE_PER_MINUTE = 3;

const insertBatch = async ({ boss, action, browserIds, sourceStatus, workspace, user }) =>
  (await getDatabase()).transaction(async (tx) => {
    const { rows: browsers } = await tx.query(
      `SELECT id, public_id, status, user_id FROM browser_instances
       WHERE workspace_id = $1 AND public_id = ANY($2::text[]) ORDER BY id FOR SHARE`,
      [workspace.id, browserIds]
    );
    const {
      rows: [batch]
    } = await tx.query(
      'INSERT INTO batches (workspace_id, user_id, action) VALUES ($1, $2, $3) RETURNING id, public_id',
      [workspace.id, user.id, action]
    );
    const byId = new Map(browsers.map((browser) => [browser.public_id, browser]));
    const items = browserIds.map((browser_id) => {
      const browser = byId.get(browser_id);
      let reason = null;
      if (!browser) reason = 'not_found';
      else if (!canTerminateBrowser({ creatorUserId: browser.user_id }, workspace, user)) reason = 'not_allowed';
      else if (browser.status !== sourceStatus) reason = 'wrong_state';
      return { id: randomUUID(), browser_instance_id: browser?.id ?? null, browser_id, reason };
    });
    const { rows: queued } = await tx.query(
      `INSERT INTO batch_items (id, batch_id, browser_instance_id, browser_id, status)
       SELECT id, $1, browser_instance_id, browser_id, 'queued'
       FROM jsonb_to_recordset($2::jsonb) AS item(id uuid, browser_instance_id bigint, browser_id text)
       ORDER BY browser_instance_id
       ON CONFLICT (browser_instance_id) WHERE status IN ('queued', 'running') DO NOTHING
       RETURNING id`,
      [batch.id, JSON.stringify(items.filter((item) => !item.reason))]
    );
    const queuedIds = new Set(queued.map((item) => item.id));
    const skipped = items.filter((item) => !queuedIds.has(item.id));
    await tx.query(
      `INSERT INTO batch_items (id, batch_id, browser_instance_id, browser_id, status, reason)
       SELECT id, $1, browser_instance_id, browser_id, 'skipped', COALESCE(reason, 'in_other_batch')
       FROM jsonb_to_recordset($2::jsonb)
         AS item(id uuid, browser_instance_id bigint, browser_id text, reason text)`,
      [batch.id, JSON.stringify(skipped)]
    );
    if (queued.length) {
      const inserted = await boss.insert(
        'batch-' + action,
        queued.map(({ id }) => ({ id })),
        { returnId: true, db: { executeSql: tx.query } }
      );
      if (
        inserted?.length !== queued.length ||
        new Set(inserted).size !== queuedIds.size ||
        inserted.some((id) => !queuedIds.has(id))
      ) {
        throw new Error('The queue did not save all batch jobs');
      }
    }
    let openSuspends = 0;
    if (action === 'suspend') {
      const { rows } = await tx.query(
        `SELECT count(*)::int AS open FROM batch_items AS item JOIN batches AS other ON other.id = item.batch_id
         WHERE other.action = 'suspend' AND item.status IN ('queued', 'running')`
      );
      openSuspends = rows[0].open;
    }
    return {
      batch_id: batch.public_id,
      action,
      total: items.length,
      queued: queued.length,
      skipped: skipped.length,
      rate_per_minute: action === 'suspend' ? SUSPEND_RATE_PER_MINUTE : null,
      estimated_minutes: action === 'suspend' ? Math.ceil(openSuspends / SUSPEND_RATE_PER_MINUTE) : null
    };
  });

const readBatch = async ({ batchId, workspaceId }) => {
  const { rows } = await (
    await getDatabase()
  ).query(
    `SELECT batch.action, item.browser_id,
        CASE WHEN item.browser_instance_id IS NULL AND item.status IN ('queued', 'running')
          THEN 'skipped' ELSE item.status END AS status,
        CASE WHEN item.browser_instance_id IS NULL AND item.status IN ('queued', 'running')
          THEN 'browser_deleted' ELSE item.reason END AS reason
     FROM batches AS batch JOIN batch_items AS item ON item.batch_id = batch.id
     WHERE batch.public_id = $1 AND batch.workspace_id = $2 ORDER BY item.browser_id`,
    [batchId, workspaceId]
  );
  if (!rows.length) return null;
  const counts = { queued: 0, running: 0, done: 0, skipped: 0, failed: 0 };
  const browsers = rows.map(({ browser_id, status, reason }) => {
    counts[status]++;
    return { browser_id, status, reason };
  });
  return {
    batch_id: batchId,
    action: rows[0].action,
    finished: counts.queued + counts.running === 0,
    counts,
    browsers
  };
};

const readOpenBatchItem = async (id, database) => {
  const { rows } = await (database ?? (await getDatabase())).query(
    `SELECT item.*, batch.workspace_id, batch.action,
       batch.created_timestamp <= now() - interval '${BATCH_WINDOW_SECONDS} seconds' AS expired
     FROM batch_items AS item JOIN batches AS batch ON batch.id = item.batch_id
     WHERE item.id = $1 AND item.status IN ('queued', 'running')`,
    [id]
  );
  return rows[0];
};

const claimBatchItem = async (database, { id, retryCount }) => {
  const { rowCount } = await database.query(
    `UPDATE batch_items SET status = 'running', attempt = $2, updated_timestamp = now()
     WHERE id = $1 AND status IN ('queued', 'running') AND attempt < $2
       AND EXISTS (
         SELECT 1 FROM batches AS batch JOIN browser_instances AS browser ON browser.workspace_id = batch.workspace_id
         WHERE batch.id = batch_id AND browser.id = browser_instance_id
           AND batch.created_timestamp > now() - interval '${BATCH_WINDOW_SECONDS} seconds'
       )`,
    [id, retryCount]
  );
  return rowCount > 0;
};

const finishBatchItem = async (database, { id, retryCount }, status, reason = null) => {
  const { rows } = await database.query(
    `UPDATE batch_items SET
        status = CASE WHEN browser_instance_id IS NULL THEN 'skipped' ELSE $3 END,
        reason = CASE WHEN browser_instance_id IS NULL THEN 'browser_deleted' ELSE $4 END,
        updated_timestamp = now()
     WHERE id = $1 AND attempt = $2 AND status IN ('queued', 'running')
     RETURNING browser_instance_id`,
    [id, retryCount, status, reason]
  );
  return rows[0];
};

const completeBatchItem = async (database, job, transition, signal) =>
  database.transaction(async (tx) => {
    if (signal?.aborted) throw new Error('The batch guard was lost');
    const marked = await transitionBrowserInstanceStatus(transition, tx);
    if (!marked.data) throw new Error('Unable to save browser status');
    const item = await finishBatchItem(tx, job, 'done');
    if (!item?.browser_instance_id) throw new Error('The batch item changed');
    if (signal?.aborted) throw new Error('The batch guard was lost');
    return marked;
  });

const findLostBatchItems = async (id = null, database) => {
  const { rows } = await (database ?? (await getDatabase())).query(
    `SELECT id, browser_id FROM batch_items AS item
     WHERE item.status IN ('queued', 'running')
       AND ($1::uuid IS NULL OR item.id = $1)
       AND item.updated_timestamp < now() - interval '${BATCH_WINDOW_SECONDS} seconds'
       AND NOT EXISTS (
         SELECT 1 FROM pgboss.job
         WHERE name IN ('batch-resume', 'batch-suspend') AND id = item.id AND state IN ('created', 'retry', 'active')
       )`,
    [id]
  );
  return rows;
};

const deleteOldBatches = async () => {
  await (
    await getDatabase()
  ).query(
    `DELETE FROM batches AS batch WHERE created_timestamp < now() - interval '7 days' AND NOT EXISTS (
       SELECT 1 FROM batch_items WHERE batch_id = batch.id
       AND (status IN ('queued', 'running') OR updated_timestamp >= now() - interval '7 days')
     )`
  );
};

export {
  BATCH_WINDOW_SECONDS,
  SUSPEND_RATE_PER_MINUTE,
  insertBatch,
  readBatch,
  readOpenBatchItem,
  claimBatchItem,
  finishBatchItem,
  completeBatchItem,
  findLostBatchItems,
  deleteOldBatches
};
