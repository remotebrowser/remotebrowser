import { Hono } from 'hono';
import { requireApiKey } from '../../middleware/apikey.js';
import { hasRole } from '../../middleware/workspace.js';
import { createBatch, getBatch } from '../../batch.js';

export const routes = new Hono();

routes.use('*', requireApiKey, async (c, next) => {
  if (!hasRole(c.get('workspace').role, 'User')) return c.json({ error: 'Workspace access is required.' }, 403);
  await next();
});

routes.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'The request body must be a JSON object.' }, 400);
  }
  const result = await createBatch(body, { user: c.get('user'), workspace: c.get('workspace') });
  return result.error ? c.json({ error: result.error }, result.status) : c.json(result.data, 202);
});

routes.get('/:batchId', async (c) => {
  const result = await getBatch({ batchId: c.req.param('batchId'), workspaceId: c.get('workspace').id });
  return result.error ? c.json({ error: result.error }, result.status) : c.json(result.data);
});
