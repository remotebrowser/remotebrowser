import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDatabase } from '../db/database.js';
import { createKeyring } from './seal.js';
import { loadSettings } from './store.js';
import { runCli } from './cli.js';

const keyring = createKeyring(['k'.repeat(32)]);
const __dirname = fileURLToPath(new URL('.', import.meta.url));

// Runs the CLI against the test database, with canned answers to prompts.
const run = async (args, { secret = '', confirm = false, isProduction = false } = {}) => {
  const out = [];
  const err = [];
  const prompts = [];
  const code = await runCli(args, {
    database: await getDatabase(),
    keyring,
    bootstrap: { isProduction },
    io: {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      readSecret: async (prompt) => (prompts.push(prompt), secret),
      confirm: async () => confirm
    }
  });
  return { code, out: out.join('\n'), err: err.join('\n'), prompts };
};

const values = async () => (await loadSettings(await getDatabase(), keyring)).values;

test('a setting name alone is short for set', async () => {
  const result = await run(['smtp_host', 'smtp.example.com']);
  assert.equal(result.code, 0);
  assert.match(result.out, /Saved smtp_host\. Restart the app to apply it\./);
  assert.equal((await values()).smtp_host, 'smtp.example.com');
});

test('a set validates first and saves nothing on error', async () => {
  const result = await run(['set', 'smtp_port', 'abc']);
  assert.equal(result.code, 1);
  assert.equal(result.err, 'smtp_port must be a port number between 1 and 65535, e.g. 587');
  assert.deepEqual(await values(), {});
});

test('a set in production applies the production rules', async () => {
  const result = await run(['public_origin', 'http://example.com'], { isProduction: true });
  assert.equal(result.code, 1);
  assert.match(result.err, /https origin/);
});

test('a secret is never taken from the arguments, only from the prompt', async () => {
  const refused = await run(['smtp_password', 'hunter2']);
  assert.equal(refused.code, 2);
  assert.deepEqual(await values(), {});
  const saved = await run(['smtp_password'], { secret: 'hunter2' });
  assert.equal(saved.code, 0);
  assert.deepEqual(saved.prompts, ['smtp_password: ']);
  assert.equal((await values()).smtp_password, 'hunter2');
});

test('list shows plain values, a fingerprint for secrets, and defaults', async () => {
  await run(['smtp_host', 'smtp.example.com']);
  await run(['smtp_password'], { secret: 'hunter2' });
  const { out } = await run([]);
  assert.match(out, /^NAME\s+VALUE\s+SOURCE\s+UPDATED/);
  assert.match(out, /smtp_host\s+smtp\.example\.com\s+settings\s+\d{4}-/);
  assert.match(out, /smtp_password\s+set \(••••[0-9a-f]{4}\)\s+settings/);
  assert.match(out, /smtp_port\s+587\s+default/);
  assert.match(out, /llm_api_key\s+\(unset\)/);
  assert.ok(!out.includes('hunter2'));
});

test('get shows a secret only with --reveal, and audits it', async () => {
  await run(['smtp_password'], { secret: 'hunter2' });
  const hidden = await run(['get', 'smtp_password']);
  assert.equal(hidden.code, 1);
  assert.equal(hidden.out, '');
  const shown = await run(['get', 'smtp_password', '--reveal']);
  assert.equal(shown.out, 'hunter2');
  const { rows } = await (await getDatabase()).query("SELECT action FROM settings_audit WHERE action = 'reveal'");
  assert.equal(rows.length, 1);
  assert.equal((await run(['get', 'smtp_port'])).out, '587');
});

test('unset deletes the row, so the default applies', async () => {
  await run(['smtp_port', '465']);
  assert.match((await run(['unset', 'smtp_port'])).out, /Deleted smtp_port/);
  assert.equal((await run(['get', 'smtp_port'])).out, '587');
  assert.match((await run(['unset', 'smtp_port'])).out, /was not set/);
});

test('rotate keeps the old session secret as the previous one', async () => {
  await run(['rotate', 'session_secret']);
  const [first] = (await values()).session_secret;
  await run(['rotate', 'session_secret']);
  const rotated = (await values()).session_secret;
  assert.equal(rotated[1], first);
  assert.notEqual(rotated[0], first);
});

test('rotating resource_hmac_secret asks first, since it breaks every API key', async () => {
  const declined = await run(['rotate', 'resource_hmac_secret']);
  assert.equal(declined.code, 1);
  assert.match(declined.err, /breaks every API key/);
  assert.equal((await values()).resource_hmac_secret, undefined);
  assert.equal((await run(['rotate', 'resource_hmac_secret'], { confirm: true })).code, 0);
  assert.equal((await run(['rotate', 'resource_hmac_secret', '--yes'])).code, 0);
  assert.ok((await values()).resource_hmac_secret);
});

test('rotate refuses a setting the app does not generate', async () => {
  assert.equal((await run(['rotate', 'smtp_password'])).code, 2);
});

test('check lists each problem with the command that fixes it', async () => {
  const result = await run(['check'], { isProduction: true });
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /Missing required setting: public_origin\n  Fix: configure public_origin https:\/\/rb\.example\.com/
  );
  assert.match(result.out, /Missing required setting: smtp_password\n  Fix: configure smtp_password$/m);
  // The boot generates these.
  assert.ok(!result.out.includes('session_secret'));
});

test('rekey seals rows of an old key with the current one', async () => {
  const database = await getDatabase();
  const old = createKeyring(['o'.repeat(32)]);
  await runCli(['smtp_host', 'a'], {
    database,
    keyring: old,
    bootstrap: { isProduction: false },
    io: { out: () => {}, err: () => {}, readSecret: async () => '', confirm: async () => false }
  });
  const pair = createKeyring(['k'.repeat(32), 'o'.repeat(32)]);
  const out = [];
  await runCli(['rekey'], {
    database,
    keyring: pair,
    bootstrap: { isProduction: false },
    io: { out: (line) => out.push(line), err: () => {}, readSecret: async () => '', confirm: async () => false }
  });
  assert.match(out[0], /Sealed 1 settings/);
  assert.equal((await values()).smtp_host, 'a');
});

test('unknown names and commands exit with usage errors', async () => {
  assert.equal((await run(['get', 'nope'])).code, 2);
  assert.equal((await run(['frobnicate'])).code, 2);
});

test('the script reads a piped secret, prints only the value, and needs no running server', () => {
  const env = { ...process.env, PGLITE_DATA_DIR: 'memory://' };
  const result = spawnSync(process.execPath, ['cli.js', 'secret', 'generate'], { cwd: __dirname, env });
  assert.equal(result.status, 0, result.stderr.toString());
  assert.ok(Buffer.from(result.stdout.toString().trim(), 'base64').length === 48);
  const set = spawnSync(process.execPath, ['cli.js', 'smtp_password'], { cwd: __dirname, env, input: 'piped\n' });
  assert.equal(set.status, 0, set.stderr.toString());
  assert.equal(set.stdout.toString(), 'Saved smtp_password. Restart the app to apply it.\n');
});
