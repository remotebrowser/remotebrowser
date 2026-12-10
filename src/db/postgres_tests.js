import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import pg from 'pg';
import { createPostgresDatabase } from './postgres.js';

// No real Postgres server runs in this test environment. This only checks the
// fail-fast behavior: a bad connection target must reject at open time, not on
// the first query.
test('createPostgresDatabase rejects immediately when it cannot reach the server', async () => {
  await assert.rejects(createPostgresDatabase({ connectionString: 'postgres://user:pass@127.0.0.1:1/db' }));
});

test('an idle client error on the pool does not throw', async (t) => {
  let pool;
  t.mock.method(pg.Pool.prototype, 'query', async function () {
    pool = this;
    return { rows: [] };
  });
  await createPostgresDatabase({ connectionString: 'postgres://user:pass@127.0.0.1:1/db' });
  assert.doesNotThrow(() => pool.emit('error', new Error('terminating connection due to administrator command')));
});

test('a client error during a transaction does not throw and the transaction rejects', async (t) => {
  const terminated = new Error('terminating connection due to administrator command');
  const client = Object.assign(new EventEmitter(), {
    query: async (sql) => {
      if (sql === 'SELECT 1') throw terminated;
      return { rows: [] };
    },
    release: () => {}
  });
  t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [] }));
  t.mock.method(pg.Pool.prototype, 'connect', async () => client);
  const db = await createPostgresDatabase({ connectionString: 'postgres://user:pass@127.0.0.1:1/db' });
  await assert.rejects(
    db.transaction(async (tx) => {
      assert.doesNotThrow(() => client.emit('error', terminated));
      await tx.query('SELECT 1');
    }),
    (error) => error === terminated
  );
});
