import { after } from 'node:test';
import { config } from '../config.js';
import { getDatabase, closeDatabase } from './database.js';

const IN_MEMORY = 'memory://';

const assertDisposable = ({ databaseUrl, pgliteDataDir }) => {
  if (databaseUrl || pgliteDataDir !== IN_MEMORY) {
    throw new Error(`resetDatabase deletes all data, so it only runs on PGLITE_DATA_DIR=${IN_MEMORY}`);
  }
};

const dropSchemasAddedByLibraries = async (database) => {
  const { rows } = await database.query(`
    SELECT quote_ident(nspname) AS name
    FROM pg_namespace
    WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%'
  `);
  for (const { name } of rows) await database.exec(`DROP SCHEMA ${name} CASCADE`);
};

const emptyApplicationTables = async (database) => {
  const { rows } = await database.query(`
    SELECT quote_ident(tablename) AS name
    FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
  `);
  const tables = rows.map(({ name }) => name).join(', ');
  await database.exec(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
};

const resetDatabase = async () => {
  assertDisposable(config);
  const database = await getDatabase();
  await dropSchemasAddedByLibraries(database);
  await emptyApplicationTables(database);
};

after(closeDatabase);

export { resetDatabase, assertDisposable };
