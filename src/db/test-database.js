import { after } from 'node:test';
import { config } from '../config.js';
import { getDatabase, closeDatabase } from './database.js';

const resetDatabase = async ({ databaseUrl, pgliteDataDir } = config) => {
  if (databaseUrl || pgliteDataDir !== 'memory://') {
    throw new Error('resetDatabase deletes all data, so it only runs on PGLITE_DATA_DIR=memory://');
  }
  const database = await getDatabase();
  const { rows } = await database.query(`
    SELECT string_agg(quote_ident(tablename), ', ') AS tables
    FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
  `);
  await database.exec('DROP SCHEMA IF EXISTS pgboss CASCADE');
  await database.exec(`TRUNCATE ${rows[0].tables} RESTART IDENTITY CASCADE`);
};

after(closeDatabase);

export { resetDatabase };
