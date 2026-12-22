import crypto from 'node:crypto';
import { getDatabase } from '../db/database.js';

const db = () => getDatabase();

const CLIENT_ID_PREFIX = 'rbc_';

const isRegisteredClientId = (clientId) => typeof clientId === 'string' && clientId.startsWith(CLIENT_ID_PREFIX);

const mapClient = (r) => ({
  clientId: r.client_id,
  clientName: r.client_name,
  redirectUris: r.redirect_uris,
  createdTimestamp: Number(r.created_timestamp)
});

const createRegisteredMcpClient = async ({ clientName, redirectUris, now = Date.now() }) => {
  const clientId = `${CLIENT_ID_PREFIX}${crypto.randomBytes(16).toString('base64url')}`;
  try {
    const r = await (
      await db()
    ).query(
      `INSERT INTO registered_mcp_clients(client_id,client_name,redirect_uris,created_timestamp)
       VALUES($1,$2,$3,$4) RETURNING *`,
      [clientId, clientName, JSON.stringify(redirectUris), now]
    );
    return { data: mapClient(r.rows[0]) };
  } catch (e) {
    return { error: e.message };
  }
};

const findRegisteredMcpClient = async ({ clientId }) => {
  try {
    const r = await (await db()).query(`SELECT * FROM registered_mcp_clients WHERE client_id=$1`, [clientId]);
    return { data: r.rows[0] ? mapClient(r.rows[0]) : null };
  } catch (e) {
    return { error: e.message };
  }
};

export { createRegisteredMcpClient, findRegisteredMcpClient, isRegisteredClientId };
