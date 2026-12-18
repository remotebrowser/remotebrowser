import { Hono } from 'hono';
import { requireUser } from '../../middleware/auth.js';
import { requireWorkspaceRole, requireSharedWorkspace } from '../../middleware/workspace.js';
import { renderCollaborators } from './render.js';
import { formString } from '../../form.js';
import { isEmailAddress } from '../../email.js';

export const routes = new Hono();

const NOTICE_KINDS = ['invited', 'resent', 'deleted'];

const requestedNotice = (c) => {
  for (const kind of NOTICE_KINDS) {
    const email = formString(c.req.query(kind)).trim().toLowerCase();
    if (isEmailAddress(email)) return { kind, email };
  }
  return null;
};

routes.get('/', requireUser, requireWorkspaceRole('User'), requireSharedWorkspace, async (c) =>
  c.html(await renderCollaborators(c, { notice: requestedNotice(c) }))
);
