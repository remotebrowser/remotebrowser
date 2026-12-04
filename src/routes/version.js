import { Hono } from 'hono';

export const routes = new Hono();

const sha = process.env.GIT_SHA || 'unknown';
const shortSha = sha === 'unknown' ? sha : sha.slice(0, 7);
const buildTime = process.env.BUILD_TIME || 'unknown';

routes.get('/', (c) => c.json({ sha, shortSha, buildTime }));
