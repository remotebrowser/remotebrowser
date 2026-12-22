import crypto from 'node:crypto';
import { getDatabase } from '../db/database.js';
import { generateCliToken, hashSecret } from '../cli.js';
import { CLI_SESSION_SECONDS, insertCliSession, retryWhilePublicIdTaken } from './cli.js';

const db = () => getDatabase();

const MINUTE_MS = 60 * 1000;

const REQUEST_TTL_MS = 15 * MINUTE_MS;

// The client exchanges the code at once; RFC 6749 suggests at most 10 minutes.
const CODE_TTL_MS = MINUTE_MS;

const randomSecret = () => crypto.randomBytes(32).toString('base64url');

const mapRequest = (r) => ({
  requestKey: r.request_key,
  status: r.status,
  clientId: r.client_id,
  clientName: r.client_name,
  redirectUri: r.redirect_uri,
  state: r.state,
  createdTimestamp: Number(r.created_timestamp)
});

const createOauthRequest = async ({ clientId, clientName, redirectUri, state, codeChallenge, now = Date.now() }) => {
  const requestKey = randomSecret();
  try {
    const r = await (
      await db()
    ).query(
      `INSERT INTO oauth_requests(request_key,client_id,client_name,redirect_uri,state,code_challenge,created_timestamp,expires_timestamp)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [requestKey, clientId, clientName, redirectUri, state, codeChallenge, now, now + REQUEST_TTL_MS]
    );
    return { data: mapRequest(r.rows[0]) };
  } catch (e) {
    return { error: e.message };
  }
};

const findPendingOauthRequest = async ({ requestKey, now = Date.now() }) => {
  try {
    const r = await (
      await db()
    ).query(`SELECT * FROM oauth_requests WHERE request_key=$1 AND status='pending' AND expires_timestamp > $2`, [
      requestKey,
      now
    ]);
    return { data: r.rows[0] ? mapRequest(r.rows[0]) : null };
  } catch (e) {
    return { error: e.message };
  }
};

const decideOauthRequest = async ({ requestKey, approve, userId, workspaceId, now = Date.now() }) => {
  const code = approve ? randomSecret() : null;
  try {
    const r = await (
      await db()
    ).query(
      `UPDATE oauth_requests SET status=$2, user_id=$3, workspace_id=$4, code_hash=$5, approved_timestamp=$6, expires_timestamp=$7
       WHERE request_key=$1 AND status='pending' AND expires_timestamp > $6 RETURNING *`,
      [
        requestKey,
        approve ? 'approved' : 'denied',
        approve ? userId : null,
        approve ? workspaceId : null,
        code ? hashSecret(code) : null,
        now,
        now + CODE_TTL_MS
      ]
    );
    if (!r.rows[0]) return { data: null };
    return { data: { ...mapRequest(r.rows[0]), code } };
  } catch (e) {
    return { error: e.message };
  }
};

const pkceMatches = (verifier, challenge) => {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(crypto.createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
};

const spendCode = (tx, requestId) => tx.query(`UPDATE oauth_requests SET status='used' WHERE id=$1`, [requestId]);

const redeemOauthCode = async ({
  code,
  clientId,
  redirectUri,
  codeVerifier,
  ipAddress,
  userAgent,
  now = Date.now()
}) => {
  if (typeof code !== 'string' || !code) return { data: null };
  const database = await db();
  return retryWhilePublicIdTaken(() => {
    const token = generateCliToken();
    return database.transaction(async (tx) => {
      const found = await tx.query(`SELECT * FROM oauth_requests WHERE code_hash=$1 FOR UPDATE`, [hashSecret(code)]);
      const row = found.rows[0];
      if (!row || row.status !== 'approved') return { data: null };
      await spendCode(tx, row.id);
      if (Number(row.expires_timestamp) <= now) return { data: null };
      if (row.client_id !== clientId || row.redirect_uri !== redirectUri) return { data: null };
      if (!pkceMatches(codeVerifier, row.code_challenge)) return { data: null };
      await insertCliSession(tx, {
        workspaceId: row.workspace_id,
        userId: row.user_id,
        name: row.client_name || (URL.canParse(row.client_id) ? new URL(row.client_id).host : 'MCP client'),
        token,
        ipAddress,
        userAgent,
        kind: 'mcp',
        clientId: row.client_id,
        now
      });
      return { data: { token, expiresIn: CLI_SESSION_SECONDS } };
    });
  });
};

const cleanupOauthRequests = async ({ now = Date.now(), limit = 100 } = {}) => {
  try {
    const r = await (
      await db()
    ).query(
      'DELETE FROM oauth_requests WHERE id IN (SELECT id FROM oauth_requests WHERE expires_timestamp <= $1 ORDER BY expires_timestamp LIMIT $2)',
      [now, limit]
    );
    return { data: r.rowCount };
  } catch (e) {
    return { error: e.message };
  }
};

export { createOauthRequest, findPendingOauthRequest, decideOauthRequest, redeemOauthCode, cleanupOauthRequests };
