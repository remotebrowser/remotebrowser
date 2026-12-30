import { consola } from 'consola/basic';
import { bootstrap } from '../bootstrap.js';
import { createPostgresDatabase } from './postgres.js';
import { migrate } from './migrate.js';

// Import PGlite lazily since it's not needed in production.
const createLocalDatabase = async (options) => {
  const { createPgliteDatabase } = await import('./pglite.js');
  return createPgliteDatabase(options);
};

let databasePromise;

// A real DATABASE_URL means production Postgres; without one, PGlite runs
// locally at pgliteDataDir. Both sides of the picker share the same
// {query, exec, transaction, close} shape, so migrate() and every model work
// unchanged either way.
const openDatabase = async () => {
  const database = bootstrap.databaseUrl
    ? await createPostgresDatabase({ connectionString: bootstrap.databaseUrl, ssl: bootstrap.databaseSsl })
    : await createLocalDatabase({ dataDir: bootstrap.pgliteDataDir });
  await migrate(database);
  consola.info('DATABASE ready', {
    'event.domain': 'database',
    'server.address': bootstrap.databaseUrl ? 'postgres' : bootstrap.pgliteDataDir
  });
  return database;
};

const getDatabase = () => (databasePromise ??= openDatabase());

const isDatabaseOpen = () => databasePromise !== undefined;

const closeDatabase = async () => {
  if (!databasePromise) return;
  const database = await databasePromise;
  databasePromise = undefined;
  await database.close();
};

export { getDatabase, isDatabaseOpen, closeDatabase };
