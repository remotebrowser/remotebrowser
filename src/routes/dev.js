import { Hono } from 'hono';
import { config } from '../config.js';
import { latestSignInCode } from '../auth/magic.js';
import { requireUser } from '../middleware/auth.js';
import { launchBrowserInstance, updateBrowserInstanceStatus } from '../models/browsers.js';
import { expireInvitationLinksForTests } from '../models/workspaces.js';

export const routes = new Hono();

// Non-production only. It lets the e2e suite read back the most recent
// sign-in nonce, which is otherwise only printed to the server console.
if (!config.isProduction) {
  routes.get('/nonces', (c) => {
    const email = c.req.query('email');
    const nonce = email ? latestSignInCode(email) : null;
    if (!nonce) return c.json({ nonce: null }, 404);
    return c.json({ nonce });
  });

  routes.post('/invitations/expire', async (c) => {
    const email = (c.req.query('email') || '').trim().toLowerCase();
    if (!email) return c.json({ error: 'email is required' }, 400);
    const expired = await expireInvitationLinksForTests({ email });
    if (expired.error) return c.json({ error: expired.error }, 500);
    return c.json({ expired: expired.data });
  });

  routes.post('/browsers', requireUser, async (c) => {
    const user = c.get('user');
    const count = Math.min(Math.max(Number.parseInt(c.req.query('count') ?? '1', 10) || 1, 1), 10);
    const publicIds = [];
    for (let i = 1; i <= count; i += 1) {
      const launched = await launchBrowserInstance({
        workspaceId: user.personalWorkspaceId,
        userId: user.id,
        browserName: `seeded-${i}`
      });
      if (launched.error) return c.json({ error: launched.error }, 500);
      await updateBrowserInstanceStatus({
        workspaceId: user.personalWorkspaceId,
        browserInstanceId: launched.data.browserInstanceId,
        toStatus: 'running'
      });
      publicIds.push(launched.data.publicId);
    }
    return c.json({ publicIds });
  });
}
