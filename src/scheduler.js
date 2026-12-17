import { consola } from 'consola/basic';
import { PgBoss, fromPglite } from 'pg-boss';
import { config } from './config.js';
import { getDatabase } from './db/database.js';
import { cleanupScreenshots } from './screenshots.js';
import { deleteExpiredSigninCodes } from './models/users.js';
import { cleanupApiKeys } from './models/apikeys.js';
import { cleanupBrowserHandles } from './models/browser-handles.js';
import { cleanupCliSessions } from './models/cli.js';
import { cleanupOauthRequests } from './models/oauth.js';
import { deleteOldBrowserLaunches } from './models/browsers.js';
import { cleanupBatches, runBatchJob } from './batch.js';
import { BATCH_WINDOW_SECONDS } from './models/batch.js';
import { removeStuckBrowsers, stopDeletedBrowsers } from './browser.js';

const CLEANUP_QUEUE = 'cleanup';
const STOP_BROWSERS_QUEUE = 'stop-browsers';
const EVERY_MINUTE = '* * * * *';

const createBoss = async () => {
  // PGlite is embedded, so it cannot be dialed over TCP; pg-boss adapts the
  // instance in-process instead. PGlite owns the lifecycle, not pg-boss.
  if (!config.databaseUrl) {
    const database = await getDatabase();
    return new PgBoss({ db: fromPglite(database.pglite), backend: 'pglite' });
  }
  // pg-boss owns its pool, separate from the app's; boss.stop() closes it.
  return new PgBoss({ connectionString: config.databaseUrl, ssl: config.databaseSsl });
};

const cleanup = async () => {
  consola.info('SCHEDULER running clean-up tasks...', { 'event.domain': 'scheduler' });
  const timestamp = performance.now();
  cleanupScreenshots();
  // A failed purge must not fail the job: the next run retries it.
  const purged = await deleteExpiredSigninCodes();
  if (purged.error) {
    consola.error('SCHEDULER could not purge expired sign-in codes', {
      'event.domain': 'scheduler',
      'error.type': String(purged.error)
    });
  }
  const removedLaunches = await deleteOldBrowserLaunches();
  if (removedLaunches.error) {
    consola.error('SCHEDULER could not remove old browser launches', {
      'event.domain': 'scheduler',
      'error.type': String(removedLaunches.error)
    });
  }
  const removedStuck = await removeStuckBrowsers();
  if (removedStuck.error) {
    consola.error('SCHEDULER could not remove stuck browsers', {
      'event.domain': 'scheduler',
      'error.type': String(removedStuck.error)
    });
  }
  const removedHandles = await cleanupBrowserHandles();
  if (removedHandles.error) {
    consola.error('SCHEDULER could not remove spent browser handles', {
      'event.domain': 'scheduler',
      'error.type': String(removedHandles.error)
    });
  }
  const removedKeys = await cleanupApiKeys();
  if (removedKeys.error) {
    consola.error('SCHEDULER could not remove expired API keys', {
      'event.domain': 'scheduler',
      'error.type': String(removedKeys.error)
    });
  }
  const removedCliSessions = await cleanupCliSessions();
  if (removedCliSessions.error) {
    consola.error('SCHEDULER could not remove expired CLI sessions', {
      'event.domain': 'scheduler',
      'error.type': String(removedCliSessions.error)
    });
  }
  const removedOauthRequests = await cleanupOauthRequests();
  if (removedOauthRequests.error) {
    consola.error('SCHEDULER could not remove expired MCP logins', {
      'event.domain': 'scheduler',
      'error.type': String(removedOauthRequests.error)
    });
  }
  await cleanupBatches().catch((error) => consola.error('SCHEDULER could not clean up batches', error));
  const duration = Math.round(performance.now() - timestamp);
  consola.info('SCHEDULER finished with clean-up tasks', {
    'event.domain': 'scheduler',
    'scheduler.duration_ms': duration
  });
};

const createScheduler = async () => {
  const boss = await createBoss();
  boss.on('error', (error) => consola.error('SCHEDULER error', error, { 'event.domain': 'scheduler' }));
  await boss.start();
  await boss.createQueue(CLEANUP_QUEUE);
  await boss.createQueue(STOP_BROWSERS_QUEUE, { retryLimit: 10, retryBackoff: true, expireInSeconds: 120 });
  await boss.work(STOP_BROWSERS_QUEUE, { includeMetadata: true }, stopDeletedBrowsers);
  const batchOptions = {
    retryLimit: 3,
    retryBackoff: true,
    retryDelay: 30,
    heartbeatSeconds: 60,
    expireInSeconds: BATCH_WINDOW_SECONDS + 3600,
    retentionSeconds: BATCH_WINDOW_SECONDS
  };
  for (const queue of ['batch-suspend', 'batch-resume']) {
    await boss.createQueue(queue, batchOptions);
    await boss.updateQueue(queue, batchOptions);
    await boss.work(queue, { localConcurrency: 2, includeMetadata: true }, (jobs) => runBatchJob(jobs));
  }
  await boss.schedule(CLEANUP_QUEUE, EVERY_MINUTE);
  await boss.work(CLEANUP_QUEUE, cleanup);
  consola.info('SCHEDULER started', { 'event.domain': 'scheduler' });
  return boss;
};

let schedulerPromise;

const startScheduler = () => (schedulerPromise ??= createScheduler());

const drainScheduler = async () => {
  if (!schedulerPromise) return;
  // A failed start leaves nothing to stop, but must still clear the cache.
  const boss = await schedulerPromise.catch(() => null);
  schedulerPromise = undefined;
  if (boss) await boss.stop();
};

export { startScheduler, drainScheduler, STOP_BROWSERS_QUEUE };
