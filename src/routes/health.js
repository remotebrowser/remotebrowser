import { Hono } from 'hono';

export const routes = new Hono();

routes.get('/', (c) =>
  c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    commit: (process.env.GIT_REV || 'unknown').slice(0, 7)
  })
);
