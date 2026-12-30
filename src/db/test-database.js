import { bootstrap } from '../bootstrap.js';
import { getDatabase } from './database.js';

const resetDatabase = async ({ databaseUrl, pgliteDataDir } = bootstrap) => {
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

const failOn = async (event, table) => {
  const database = await getDatabase();
  await database.exec(`
    CREATE FUNCTION fail_query() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'query failed'; END $$;
    CREATE TRIGGER fail_query BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_query();
  `);
  return () => database.exec(`DROP TRIGGER fail_query ON ${table}; DROP FUNCTION fail_query();`);
};

const withoutTable = async (table, body) => {
  const database = await getDatabase();
  await database.exec(`ALTER TABLE ${table} RENAME TO ${table}_gone`);
  try {
    return await body();
  } finally {
    await database.exec(`ALTER TABLE ${table}_gone RENAME TO ${table}`);
  }
};

export { resetDatabase, failOn, withoutTable };
