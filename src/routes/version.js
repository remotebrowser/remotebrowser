import { Hono } from 'hono';

export const routes = new Hono();

routes.get('/', (c) => {
  const sha = process.env.GIT_SHA || 'unknown';
  const shortSha = sha === 'unknown' ? sha : sha.slice(0, 7);
  const buildTime = process.env.BUILD_TIME || 'unknown';
  return c.json({ sha, shortSha, buildTime });
});
