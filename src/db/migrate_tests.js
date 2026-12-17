import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createPgliteDatabase } from './pglite.js';
import { migrate } from './migrate.js';

const withDatabase = async (callback) => {
  const database = await createPgliteDatabase({ dataDir: 'memory://' });
  try {
    await callback(database);
  } finally {
    await database.close();
  }
};

test('migrate creates the application tables once', async () => {
  await withDatabase(async (database) => {
    await migrate(database);
    await migrate(database);
    const tables = await database.query(`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename
    `);
    assert.deepEqual(
      tables.rows.map((row) => row.tablename),
      [
        'api_keys',
        'batch_guards',
        'batch_items',
        'batches',
        'browser_handles',
        'browser_instances',
        'browser_launches',
        'browser_network_usage',
        'cli_sessions',
        'collaborators',
        'device_authorizations',
        'invitations',
        'oauth_requests',
        'schema_migrations',
        'signin_codes',
        'users',
        'workspaces'
      ]
    );
    const migrations = await database.query('SELECT name FROM schema_migrations ORDER BY name');
    assert.deepEqual(
      migrations.rows.map((row) => row.name),
      [
        '001_users.sql',
        '002_signin.sql',
        '003_workspaces.sql',
        '004_collaborators.sql',
        '005_browser_instances.sql',
        '006_users_public_id.sql',
        '007_workspaces_public_id.sql',
        '008_browser_instances_public_id.sql',
        '009_signin_codes_expiry_index.sql',
        '010_browser_instances_suspended.sql',
        '011_api_keys.sql',
        '012_browser_launches.sql',
        '013_browser_instances_extra.sql',
        '014_cli_login.sql',
        '015_drop_browser_handle.sql',
        '016_browser_handles.sql',
        '017_mcp_login.sql',
        '018_browser_instances_workspace_idx.sql',
        '019_browser_instances_tags.sql',
        '020_browser_network_usage.sql',
        '021_batches.sql'
      ]
    );
  });
});

test('initial schema enforces one personal workspace per user', async () => {
  await withDatabase(async (database) => {
    await migrate(database);
    const user = await database.query(`INSERT INTO users (email, public_id) VALUES ($1, $2) RETURNING id`, [
      'user@example.com',
      'abcdefghi'
    ]);
    const ownerId = user.rows[0].id;
    await database.query(
      `INSERT INTO workspaces (name, owner_id, personal, public_id) VALUES ('Personal', $1, true, $2)`,
      [ownerId, 'Wabc234']
    );
    await assert.rejects(
      database.query(`INSERT INTO workspaces (name, owner_id, personal, public_id) VALUES ('Personal', $1, true, $2)`, [
        ownerId,
        'Wdef567'
      ]),
      /unique/i
    );
  });
});

test('users.public_id is unique and required', async () => {
  await withDatabase(async (database) => {
    await migrate(database);
    await database.query(`INSERT INTO users (email, public_id) VALUES ($1, $2)`, ['a@example.com', 'abcdefghi']);
    await assert.rejects(
      database.query(`INSERT INTO users (email, public_id) VALUES ($1, $2)`, ['b@example.com', 'abcdefghi']),
      /unique/i
    );
    await assert.rejects(database.query(`INSERT INTO users (email) VALUES ($1)`, ['c@example.com']), /null/i);
  });
});

test('workspaces.public_id is unique and required', async () => {
  await withDatabase(async (database) => {
    await migrate(database);
    const user = await database.query(`INSERT INTO users (email, public_id) VALUES ($1, $2) RETURNING id`, [
      'owner@example.com',
      'abcdefghi'
    ]);
    const ownerId = user.rows[0].id;
    await database.query(`INSERT INTO workspaces (name, owner_id, public_id) VALUES ($1, $2, $3)`, [
      'Team',
      ownerId,
      'Wabc234'
    ]);
    await assert.rejects(
      database.query(`INSERT INTO workspaces (name, owner_id, public_id) VALUES ($1, $2, $3)`, [
        'Other',
        ownerId,
        'Wabc234'
      ]),
      /unique/i
    );
    await assert.rejects(
      database.query(`INSERT INTO workspaces (name, owner_id) VALUES ($1, $2)`, ['NoId', ownerId]),
      /null/i
    );
  });
});

test('browser_instances.public_id is unique and required', async () => {
  await withDatabase(async (database) => {
    await migrate(database);
    const user = await database.query(`INSERT INTO users (email, public_id) VALUES ($1, $2) RETURNING id`, [
      'owner@example.com',
      'abcdefghi'
    ]);
    const ownerId = user.rows[0].id;
    const workspace = await database.query(
      `INSERT INTO workspaces (name, owner_id, public_id) VALUES ($1, $2, $3) RETURNING id`,
      ['Team', ownerId, 'Wabc234']
    );
    const workspaceId = workspace.rows[0].id;
    await database.query(
      `INSERT INTO browser_instances (workspace_id, user_id, browser_name, status, public_id, os)
       VALUES ($1, $2, $3, 'starting', $4, 'debian-13')`,
      [workspaceId, ownerId, 'calm-otter', 'Babc234']
    );
    await assert.rejects(
      database.query(
        `INSERT INTO browser_instances (workspace_id, user_id, browser_name, status, public_id, os)
         VALUES ($1, $2, $3, 'starting', $4, 'debian-13')`,
        [workspaceId, ownerId, 'brave-otter', 'Babc234']
      ),
      /unique/i
    );
    await assert.rejects(
      database.query(
        `INSERT INTO browser_instances (workspace_id, user_id, browser_name, status, os)
         VALUES ($1, $2, $3, 'starting', 'debian-13')`,
        [workspaceId, ownerId, 'no-id']
      ),
      /null/i
    );
  });
});

test('migration 019 can run on a database that already has the tags column', async () => {
  await withDatabase(async (database) => {
    await migrate(database);
    const sql = await readFile(new URL('./migrations/019_browser_instances_tags.sql', import.meta.url), 'utf8');
    await database.exec(sql);
    const columns = await database.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='browser_instances' AND column_name='tags'"
    );
    assert.equal(columns.rows[0].n, 1);
  });
});
