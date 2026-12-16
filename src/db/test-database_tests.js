import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const { getDatabase } = await import('./database.js');
const { resetDatabase, assertDisposable } = await import('./test-database.js');

const insertUser = async (email) => {
  const database = await getDatabase();
  const { rows } = await database.query('INSERT INTO users (email, public_id) VALUES ($1, $1) RETURNING id', [email]);
  return rows[0].id;
};

test('a reset empties the tables, restarts the ids and keeps the migrations', async () => {
  const database = await getDatabase();
  const migrationsBefore = (await database.query('SELECT * FROM schema_migrations')).rows;
  const firstId = await insertUser('a@example.com');

  await resetDatabase();

  assert.equal(await getDatabase(), database);
  assert.deepEqual((await database.query('SELECT * FROM users')).rows, []);
  assert.deepEqual((await database.query('SELECT * FROM schema_migrations')).rows, migrationsBefore);
  assert.equal(await insertUser('b@example.com'), firstId);
});

test('a reset drops the schemas that a library added, such as pg-boss', async () => {
  const database = await getDatabase();
  await database.exec('CREATE SCHEMA pgboss; CREATE TABLE pgboss.job (id int); INSERT INTO pgboss.job VALUES (1)');

  await resetDatabase();

  const { rows } = await database.query("SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss'");
  assert.deepEqual(rows, []);
});

test('only an in-memory database may be reset', () => {
  assert.doesNotThrow(() => assertDisposable({ databaseUrl: '', pgliteDataDir: 'memory://' }));
  assert.throws(() => assertDisposable({ databaseUrl: '', pgliteDataDir: '/data/pglite' }), /memory:/);
  assert.throws(
    () => assertDisposable({ databaseUrl: 'postgres://localhost/app', pgliteDataDir: 'memory://' }),
    /memory:/
  );
});
