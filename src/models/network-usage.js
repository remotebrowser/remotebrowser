import { getDatabase } from '../db/database.js';

const db = () => getDatabase();

const MINUTE_MS = 60 * 1000;

const isByteCount = (value) => Number.isSafeInteger(value) && value >= 0;

/** Adds only the growth of the guest's running totals, so a lost report costs nothing and a replay adds nothing. */
const recordNetworkUsage = async ({ internalBrowserId, rx, tx, timestamp }) => {
  if (!internalBrowserId || !isByteCount(rx) || !isByteCount(tx) || !Number.isFinite(timestamp)) {
    return { error: 'INVALID_USAGE' };
  }
  try {
    return await (
      await db()
    ).transaction(async (t) => {
      const found = await t.query(
        'SELECT id, workspace_id, net_rx_bytes, net_tx_bytes FROM browser_instances WHERE internal_browser_id=$1 FOR UPDATE',
        [internalBrowserId]
      );
      const browser = found.rows[0];
      if (!browser) return { data: null };
      const rxBytes = Math.max(0, rx - Number(browser.net_rx_bytes));
      const txBytes = Math.max(0, tx - Number(browser.net_tx_bytes));
      if (rxBytes === 0 && txBytes === 0) return { data: { rxBytes, txBytes } };
      await t.query(
        'UPDATE browser_instances SET net_rx_bytes=GREATEST(net_rx_bytes,$2), net_tx_bytes=GREATEST(net_tx_bytes,$3) WHERE id=$1',
        [browser.id, rx, tx]
      );
      await t.query(
        `INSERT INTO browser_network_usage(browser_instance_id,workspace_id,minute_timestamp,rx_bytes,tx_bytes)
         VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (browser_instance_id, minute_timestamp) DO UPDATE SET
           rx_bytes = browser_network_usage.rx_bytes + EXCLUDED.rx_bytes,
           tx_bytes = browser_network_usage.tx_bytes + EXCLUDED.tx_bytes`,
        [browser.id, browser.workspace_id, Math.floor(timestamp / MINUTE_MS) * MINUTE_MS, rxBytes, txBytes]
      );
      return { data: { rxBytes, txBytes } };
    });
  } catch (e) {
    return { error: e.message };
  }
};

/** Bytes in [from, to) per `bucketMs` (a multiple of a minute), oldest first, without empty buckets. */
const listNetworkUsageOverTime = async ({ workspaceId, from, to, bucketMs = MINUTE_MS, browserInstanceId = null }) => {
  try {
    const r = await (
      await db()
    ).query(
      `SELECT (minute_timestamp / $4::bigint) * $4::bigint AS bucket,
              SUM(rx_bytes) AS rx_bytes, SUM(tx_bytes) AS tx_bytes
       FROM browser_network_usage
       WHERE workspace_id=$1 AND minute_timestamp >= $2 AND minute_timestamp < $3
         AND ($5::bigint IS NULL OR browser_instance_id=$5::bigint)
       GROUP BY bucket ORDER BY bucket`,
      [workspaceId, from, to, bucketMs, browserInstanceId]
    );
    return {
      data: r.rows.map((row) => ({
        timestamp: Number(row.bucket),
        rxBytes: Number(row.rx_bytes),
        txBytes: Number(row.tx_bytes)
      }))
    };
  } catch (e) {
    return { error: e.message };
  }
};

/** Total bytes in [from, to), for the workspace or one of its browsers. */
const sumNetworkUsage = async ({ workspaceId, from, to, browserInstanceId = null }) => {
  try {
    const r = await (
      await db()
    ).query(
      `SELECT COALESCE(SUM(rx_bytes), 0) AS rx_bytes, COALESCE(SUM(tx_bytes), 0) AS tx_bytes
       FROM browser_network_usage
       WHERE workspace_id=$1 AND minute_timestamp >= $2 AND minute_timestamp < $3
         AND ($4::bigint IS NULL OR browser_instance_id=$4::bigint)`,
      [workspaceId, from, to, browserInstanceId]
    );
    return { data: { rxBytes: Number(r.rows[0].rx_bytes), txBytes: Number(r.rows[0].tx_bytes) } };
  } catch (e) {
    return { error: e.message };
  }
};

/** Bytes per browser in [from, to), most first; a deleted browser has nulls for its name. */
const listNetworkUsageByBrowser = async ({ workspaceId, from, to, limit = 50 }) => {
  try {
    const r = await (
      await db()
    ).query(
      `SELECT u.browser_instance_id, b.public_id, b.browser_name, b.status,
              SUM(u.rx_bytes) AS rx_bytes, SUM(u.tx_bytes) AS tx_bytes
       FROM browser_network_usage u
       LEFT JOIN browser_instances b ON b.id = u.browser_instance_id
       WHERE u.workspace_id=$1 AND u.minute_timestamp >= $2 AND u.minute_timestamp < $3
       GROUP BY u.browser_instance_id, b.public_id, b.browser_name, b.status
       ORDER BY SUM(u.rx_bytes + u.tx_bytes) DESC, u.browser_instance_id
       LIMIT $4`,
      [workspaceId, from, to, limit]
    );
    return {
      data: r.rows.map((row) => ({
        browserInstanceId: Number(row.browser_instance_id),
        publicId: row.public_id ?? null,
        browserName: row.browser_name ?? null,
        status: row.status ?? null,
        rxBytes: Number(row.rx_bytes),
        txBytes: Number(row.tx_bytes)
      }))
    };
  } catch (e) {
    return { error: e.message };
  }
};

export { MINUTE_MS, recordNetworkUsage, listNetworkUsageOverTime, listNetworkUsageByBrowser, sumNetworkUsage };
