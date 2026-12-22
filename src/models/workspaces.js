import { getDatabase } from '../db/database.js';
import { generateShortId } from '../id.js';
import { setPersonalWorkspaceId, hashToken } from './users.js';

const db = () => getDatabase();
const PERSONAL_WORKSPACE_NAME = 'Personal';

// Capital 'W' for workspace, easy to recognize.
const generatePublicId = () => generateShortId('W', 6);

const mapCollaborator = (r) => ({
  workspaceId: r.workspace_id,
  userPublicId: r.user_public_id,
  email: r.email,
  role: r.role,
  workspaceName: r.workspace_name
});
const mapInvitation = (r) => ({
  workspaceId: r.workspace_id,
  email: r.email,
  role: r.role,
  workspaceName: r.workspace_name,
  invitedByEmail: r.invited_by_email,
  linkExpiresAt: r.link_expires_timestamp === null ? null : Number(r.link_expires_timestamp)
});

// Repair reuses an explicit id, so the column list changes when one is given.
const insertWorkspace = (workspaceId, name, ownerId, personal, publicId) => {
  const values = [name, ownerId, personal, publicId];
  const insert = (columns, placeholders, parameters) =>
    db().then((database) =>
      database.query(`INSERT INTO workspaces(${columns}) VALUES(${placeholders}) RETURNING id`, parameters)
    );
  if (workspaceId != null) {
    return insert('id,name,owner_id,personal,public_id', '$1,$2,$3,$4,$5', [workspaceId, ...values]);
  }
  return insert('name,owner_id,personal,public_id', '$1,$2,$3,$4', values);
};

// A collision is vanishingly rare (32^6), so a handful of redraws is plenty.
const MAX_PUBLIC_ID_ATTEMPTS = 5;

// generateId is injectable only so tests can force a public_id collision.
const createWorkspace = async ({
  name,
  ownerId,
  personal = false,
  workspaceId = null,
  generateId = generatePublicId
}) => {
  for (let attempt = 0; attempt < MAX_PUBLIC_ID_ATTEMPTS; attempt += 1) {
    try {
      const r = await insertWorkspace(workspaceId, name, ownerId, personal, generateId());
      return { data: { workspaceId: r.rows[0].id } };
    } catch (e) {
      // Repair of an existing row clashes on the primary key (or the personal
      // index); that means "already there".
      if (workspaceId != null && e.code === '23505' && e.constraint !== 'workspaces_public_id_unique_idx') {
        return { data: { workspaceId } };
      }
      // The generated public_id is already taken by another workspace; draw again.
      if (e.code === '23505' && e.constraint === 'workspaces_public_id_unique_idx') continue;
      return { error: e.message };
    }
  }
  return { error: 'PUBLIC_ID_NOT_UNIQUE' };
};

const workspaceExists = async ({ workspaceId }) => {
  const r = await (await db()).query('SELECT 1 FROM workspaces WHERE id=$1', [workspaceId]);
  return { data: r.rows.length > 0 };
};

const deleteWorkspace = async ({ workspaceId }) => {
  const r = await (await db()).query('DELETE FROM workspaces WHERE id=$1', [workspaceId]);
  return { data: r.rowCount > 0 };
};

const getCollaborator = async ({ workspaceId, userId }) => {
  try {
    const r = await (
      await db()
    ).query(
      `SELECT c.*, u.public_id AS user_public_id
       FROM collaborators c
       JOIN users u ON u.id = c.user_id
       WHERE c.workspace_id=$1 AND c.user_id=$2`,
      [workspaceId, userId]
    );
    return { data: r.rows[0] ? mapCollaborator(r.rows[0]) : null };
  } catch (e) {
    return { error: e.message };
  }
};

// Route-gated only — see src/routes/workspace/role.js and workspaces/create.js
// for the sole authorized callers.
const createCollaborator = async ({ workspaceId, userId, email, role, workspaceName }) => {
  try {
    await (
      await db()
    ).query(
      'INSERT INTO collaborators(workspace_id,user_id,email,role,workspace_name) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [workspaceId, userId, email, role, workspaceName]
    );
    return { data: true };
  } catch (e) {
    return { error: e.message };
  }
};

// Rank checks (who may promote/demote whom) live at the route layer; this only
// guards the one absolute rule: this path can never create or overwrite an
// Owner seat. Ownership only ever moves through transferOwnership.
const updateCollaboratorRole = async ({ workspaceId, userId, role }) => {
  if (role === 'Owner') return { error: 'INVALID_ROLE' };
  try {
    const r = await (
      await db()
    ).query("UPDATE collaborators SET role=$3 WHERE workspace_id=$1 AND user_id=$2 AND role <> 'Owner'", [
      workspaceId,
      userId,
      role
    ]);
    return { data: r.rowCount > 0 };
  } catch (e) {
    return { error: e.message };
  }
};

// Route-gated only — see src/routes/workspace/remove.js and delete.js (via
// deleteWorkspaceCascade) for the sole authorized callers.
// The member's API keys and browser handles go too: they would stop working
// anyway, but would work again if the same person were invited back.
const deleteCollaborator = async ({ workspaceId, userId }) => {
  const database = await db();
  try {
    return await database.transaction(async (tx) => {
      const r = await tx.query('DELETE FROM collaborators WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId]);
      await tx.query('DELETE FROM api_keys WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId]);
      await tx.query('DELETE FROM browser_handles WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId]);
      return { data: r.rowCount > 0 };
    });
  } catch (e) {
    return { error: e.message };
  }
};

const listCollaboratorsByUser = async ({ userId }) => {
  try {
    const r = await (
      await db()
    ).query(
      `SELECT c.*, u.public_id AS user_public_id
       FROM collaborators c
       JOIN users u ON u.id = c.user_id
       WHERE c.user_id=$1`,
      [userId]
    );
    return { data: r.rows.map(mapCollaborator) };
  } catch (e) {
    return { error: e.message };
  }
};

const listCollaboratorsByWorkspace = async ({ workspaceId }) => {
  const r = await (
    await db()
  ).query(
    `SELECT c.*, u.public_id AS user_public_id
     FROM collaborators c
     JOIN users u ON u.id = c.user_id
     WHERE c.workspace_id=$1`,
    [workspaceId]
  );
  return { data: r.rows.map(mapCollaborator) };
};

// Route-gated only — see src/routes/workspace/invite/index.js for the sole
// authorized caller.
const createInvitation = async ({ workspaceId, email, role, workspaceName }) => {
  try {
    const r = await (
      await db()
    ).query(
      'INSERT INTO invitations(workspace_id,email,role,workspace_name) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [workspaceId, email, role, workspaceName]
    );
    return { data: { created: r.rowCount > 0 } };
  } catch (e) {
    return { error: e.message };
  }
};

const deleteInvitation = async ({ workspaceId, email }) => {
  try {
    const r = await (
      await db()
    ).query('DELETE FROM invitations WHERE workspace_id=$1 AND email=$2', [workspaceId, email]);
    return { data: r.rowCount > 0 };
  } catch (e) {
    return { error: e.message };
  }
};

const listInvitationsByEmail = async ({ email }) => {
  try {
    const r = await (await db()).query('SELECT * FROM invitations WHERE email=$1 ORDER BY id', [email]);
    return { data: r.rows.map(mapInvitation) };
  } catch (e) {
    return { error: e.message };
  }
};

const listInvitationsByWorkspace = async ({ workspaceId }) => {
  const r = await (await db()).query('SELECT * FROM invitations WHERE workspace_id=$1', [workspaceId]);
  return { data: r.rows.map(mapInvitation) };
};

const getInvitation = async ({ workspaceId, email }) => {
  try {
    const r = await (
      await db()
    ).query('SELECT * FROM invitations WHERE workspace_id=$1 AND email=$2', [workspaceId, email]);
    return { data: r.rows[0] ? mapInvitation(r.rows[0]) : null };
  } catch (e) {
    return { error: e.message };
  }
};

const revokeOlderInvitationLinks = (tx, invitationId) =>
  tx.query(
    'DELETE FROM signin_codes WHERE code_hash IN (SELECT code_hash FROM invitation_links WHERE invitation_id=$1)',
    [invitationId]
  );

const replaceInvitationLink = async ({ workspaceId, email, token, expires, invitedByEmail }) => {
  try {
    return await (
      await db()
    ).transaction(async (tx) => {
      const updated = await tx.query(
        'UPDATE invitations SET link_expires_timestamp=$3, invited_by_email=$4 WHERE workspace_id=$1 AND email=$2 RETURNING id',
        [workspaceId, email, expires, invitedByEmail]
      );
      if (updated.rows.length === 0) return { error: 'NOT_FOUND' };
      const invitationId = updated.rows[0].id;
      await revokeOlderInvitationLinks(tx, invitationId);
      await tx.query('INSERT INTO invitation_links(code_hash, invitation_id) VALUES($1,$2)', [
        hashToken(token),
        invitationId
      ]);
      return { data: true };
    });
  } catch (e) {
    return { error: e.message };
  }
};

const findInvitationByLinkToken = async ({ token }) => {
  try {
    const r = await (
      await db()
    ).query(
      'SELECT invitations.* FROM invitation_links JOIN invitations ON invitations.id = invitation_links.invitation_id WHERE invitation_links.code_hash=$1',
      [hashToken(token)]
    );
    return { data: r.rows[0] ? mapInvitation(r.rows[0]) : null };
  } catch (e) {
    return { error: e.message };
  }
};

const expireInvitationLinksForTests = async ({ email, now = Date.now() }) => {
  try {
    return await (
      await db()
    ).transaction(async (tx) => {
      const updated = await tx.query('UPDATE invitations SET link_expires_timestamp=$2 WHERE email=$1 RETURNING id', [
        email,
        now
      ]);
      for (const { id } of updated.rows) await revokeOlderInvitationLinks(tx, id);
      return { data: updated.rowCount };
    });
  } catch (e) {
    return { error: e.message };
  }
};

const claimInvitationsForUser = async ({ userId, email }) => {
  const invitations = await listInvitationsByEmail({ email });
  if (invitations.error) {
    return { error: invitations.error };
  }
  const claimed = [];
  const failed = [];
  for (const invitation of invitations.data) {
    const { workspaceId } = invitation;
    const c = await createCollaborator({
      workspaceId,
      userId,
      email,
      role: invitation.role,
      workspaceName: invitation.workspaceName
    });
    if (c.error) {
      failed.push({ step: 'createCollaborator', workspaceId, error: c.error });
      continue;
    }
    const deleted = await deleteInvitation({ workspaceId, email });
    if (deleted.error) {
      failed.push({ step: 'deleteInvitation', workspaceId, error: deleted.error });
    }
    claimed.push(invitation);
  }
  return { data: { claimed, failed, newestWorkspaceId: claimed.at(-1)?.workspaceId ?? null } };
};

const transferOwnership = async ({ workspaceId, fromUserId, toUserId }) => {
  const database = await db();
  try {
    return await database.transaction(async (tx) => {
      await tx.query("UPDATE collaborators SET role='Owner' WHERE workspace_id=$1 AND user_id=$2", [
        workspaceId,
        toUserId
      ]);
      await tx.query("UPDATE collaborators SET role='Admin' WHERE workspace_id=$1 AND user_id=$2", [
        workspaceId,
        fromUserId
      ]);
      await tx.query('UPDATE workspaces SET owner_id=$2 WHERE id=$1', [workspaceId, toUserId]);
      return { data: true };
    });
  } catch (e) {
    return { error: e.message };
  }
};

const deleteWorkspaceCascade = async ({ workspaceId }) => {
  try {
    const { startScheduler, STOP_BROWSERS_QUEUE } = await import('../scheduler.js');
    const boss = await startScheduler();
    return await (
      await db()
    ).transaction(async (tx) => {
      const browsers = await tx.query(
        "SELECT internal_browser_id FROM browser_instances WHERE workspace_id=$1 AND internal_browser_id <> '' AND status <> 'terminated'",
        [workspaceId]
      );
      const r = await tx.query('DELETE FROM workspaces WHERE id=$1', [workspaceId]);
      if (browsers.rows.length > 0) {
        await boss.insert(
          STOP_BROWSERS_QUEUE,
          browsers.rows.map((row) => ({ data: { browserId: row.internal_browser_id } })),
          { db: { executeSql: (text, values) => tx.query(text, values) } }
        );
      }
      return { data: r.rowCount > 0 };
    });
  } catch (e) {
    return { error: e.message };
  }
};

// Collaborators and invitations keep their own copy of the name.
const renameWorkspace = async ({ workspaceId, name }) => {
  const database = await db();
  try {
    return await database.transaction(async (tx) => {
      const r = await tx.query('UPDATE workspaces SET name=$2 WHERE id=$1 AND NOT personal', [workspaceId, name]);
      if (r.rowCount === 0) return { data: false };
      await tx.query('UPDATE collaborators SET workspace_name=$2 WHERE workspace_id=$1', [workspaceId, name]);
      await tx.query('UPDATE invitations SET workspace_name=$2 WHERE workspace_id=$1', [workspaceId, name]);
      return { data: true };
    });
  } catch (e) {
    return { error: e.message };
  }
};

const repairPersonalWorkspace = async ({ userId, email, workspaceId }) => {
  const w = await createWorkspace({
    name: PERSONAL_WORKSPACE_NAME,
    ownerId: userId,
    personal: true,
    workspaceId
  });
  if (w.error) return w;
  return createCollaborator({ workspaceId, userId, email, role: 'Owner', workspaceName: PERSONAL_WORKSPACE_NAME });
};

const ensurePersonalWorkspace = async ({ userId, email, personalWorkspaceId }) => {
  if (personalWorkspaceId) return { data: { workspaceId: personalWorkspaceId, created: false } };
  const w = await createWorkspace({ name: PERSONAL_WORKSPACE_NAME, ownerId: userId, personal: true });
  if (w.error) return w;
  await createCollaborator({
    workspaceId: w.data.workspaceId,
    userId,
    email,
    role: 'Owner',
    workspaceName: PERSONAL_WORKSPACE_NAME
  });
  // The pointer is write-once; the check at the top of this function already
  // means it can only be unset here, so an ALREADY_SET race is harmless.
  await setPersonalWorkspaceId({ id: userId, workspaceId: w.data.workspaceId });
  return { data: { workspaceId: w.data.workspaceId, created: true } };
};

export {
  createWorkspace,
  workspaceExists,
  PERSONAL_WORKSPACE_NAME,
  ensurePersonalWorkspace,
  repairPersonalWorkspace,
  deleteWorkspace,
  getCollaborator,
  createCollaborator,
  updateCollaboratorRole,
  deleteCollaborator,
  listCollaboratorsByUser,
  listCollaboratorsByWorkspace,
  createInvitation,
  deleteInvitation,
  listInvitationsByEmail,
  listInvitationsByWorkspace,
  claimInvitationsForUser,
  getInvitation,
  replaceInvitationLink,
  findInvitationByLinkToken,
  expireInvitationLinksForTests,
  transferOwnership,
  renameWorkspace,
  deleteWorkspaceCascade
};
