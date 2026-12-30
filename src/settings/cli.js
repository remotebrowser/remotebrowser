import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { consola } from 'consola/basic';
import { fixCommand, findSetting, registry } from './registry.js';
import { buildConfig } from './build.js';
import { createKeyring, fingerprint, SettingsOpenError } from './seal.js';
import { auditReveal, loadSettings, rekeySettings, setSetting, unsetSetting } from './store.js';

// Needs only the bootstrap env vars, so it works before any user exists.

const USAGE = `Usage: configure [command]

  list                    Every setting: its state, source, and last update (default)
  get <name> [--reveal]   A value; a secret only with --reveal, which is audited
  set <name> [value]      Validate and save; a secret is read from a prompt or stdin
  <name> [value]          Short for set
  unset <name>            Delete it, so the default applies
  rotate <name> [--yes]   Make a new value for a generated secret
  check                   Show every problem that would stop the app from serving
  secret generate         Print a new DATABASE_SETTINGS_SECRET
  rekey                   Seal every setting with the first DATABASE_SETTINGS_SECRET
`;

const applies = () => 'Restart the app to apply it.';

const show = (value) => (Array.isArray(value) ? value.join(',') : String(value));

const describeState = (entry, loaded) => {
  const value = loaded.values[entry.name];
  if (loaded.meta[entry.name]) {
    return { state: entry.secret ? `set (••••${fingerprint(value)})` : show(value), source: 'settings' };
  }
  if (entry.default !== undefined) return { state: show(entry.default), source: 'default' };
  return { state: '(unset)', source: '' };
};

const formatTable = (rows) => {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join('  ')
        .trimEnd()
    )
    .join('\n');
};

// Includes the secrets that the boot would generate, so they are not reported as missing.
const previewBoot = (loaded) => {
  const values = { ...loaded.values };
  for (const entry of registry) {
    if (values[entry.name] === undefined && entry.generate) values[entry.name] = entry.generate();
  }
  return { values, errors: [...loaded.errors] };
};

/**
 * @param {string[]} args
 * @param {{
 *   database: any,
 *   keyring: ReturnType<typeof createKeyring>,
 *   bootstrap: {isProduction: boolean},
 *   io: {out: (line: string) => void, err: (line: string) => void, readSecret: (prompt: string) => Promise<string>, confirm: (prompt: string) => Promise<boolean>}
 * }} context
 * @returns {Promise<number>} the exit code
 */
const runCli = async (args, { database, keyring, bootstrap, io }) => {
  const flags = new Set(args.filter((arg) => arg.startsWith('--')));
  const words = args.filter((arg) => !arg.startsWith('--'));
  let [command = 'list', ...rest] = words;
  if (findSetting(command)) [command, rest] = ['set', words];

  const needSetting = (name) => {
    const entry = name && findSetting(name);
    if (!entry) io.err(name ? `Unknown setting: ${name}. Run configure list to see them all.` : USAGE);
    return entry;
  };

  switch (command) {
    case 'help':
      io.out(USAGE);
      return 0;

    case 'list': {
      const loaded = await loadSettings(database, keyring);
      const rows = [['NAME', 'VALUE', 'SOURCE', 'UPDATED']];
      for (const entry of registry) {
        const { state, source } = describeState(entry, loaded);
        const updatedAt = loaded.meta[entry.name]?.updatedAt;
        rows.push([entry.name, state, source, updatedAt ? new Date(updatedAt).toISOString() : '']);
      }
      io.out(formatTable(rows));
      return 0;
    }

    case 'get': {
      const entry = needSetting(rest[0]);
      if (!entry) return 2;
      const loaded = await loadSettings(database, keyring);
      const value = loaded.values[entry.name] ?? entry.default;
      if (value === undefined) return 0;
      if (entry.secret && !flags.has('--reveal')) {
        io.err(`${entry.name} is a secret. Add --reveal to show it; that is audited.`);
        return 1;
      }
      if (entry.secret) await auditReveal(database, entry.name);
      io.out(show(value));
      return 0;
    }

    case 'set': {
      const entry = needSetting(rest[0]);
      if (!entry) return 2;
      let input = rest.slice(1).join(' ');
      if (entry.secret) {
        // Arguments end up in shell history and in the process list.
        if (input) {
          io.err(`${entry.name} is a secret: leave out the value, and type it at the prompt or pipe it on stdin.`);
          return 2;
        }
        input = await io.readSecret(`${entry.name}: `);
      } else if (!input) {
        io.err(`Missing a value. For example: ${fixCommand(entry)}`);
        return 2;
      }
      const result = await setSetting(database, keyring, entry.name, input, { isProduction: bootstrap.isProduction });
      if (result.error) {
        io.err(result.error);
        return 1;
      }
      io.out(`Saved ${entry.name}. ${applies(entry)}`);
      return 0;
    }

    case 'unset': {
      const entry = needSetting(rest[0]);
      if (!entry) return 2;
      const deleted = await unsetSetting(database, entry.name);
      io.out(deleted ? `Deleted ${entry.name}. ${applies(entry)}` : `${entry.name} was not set.`);
      return 0;
    }

    case 'rotate': {
      const entry = needSetting(rest[0]);
      if (!entry) return 2;
      if (!entry.generate) {
        io.err(`${entry.name} is not generated by the app; set a new value with: ${fixCommand(entry)}`);
        return 2;
      }
      if (entry.confirmRotate && !flags.has('--yes')) {
        io.err(entry.confirmRotate);
        if (!(await io.confirm('Type yes to continue: '))) {
          io.err('Nothing changed.');
          return 1;
        }
      }
      let value = entry.generate();
      // The old session secret still verifies, so sessions survive one rotation.
      if (entry.type === 'secretList') {
        const current = (await loadSettings(database, keyring)).values[entry.name];
        if (current) value = [value[0], current[0]];
      }
      const result = await setSetting(database, keyring, entry.name, value, {
        action: 'rotate',
        isProduction: bootstrap.isProduction
      });
      if (result.error) {
        io.err(result.error);
        return 1;
      }
      io.out(`Rotated ${entry.name}. ${applies(entry)}`);
      return 0;
    }

    case 'check': {
      const loaded = await loadSettings(database, keyring);
      const preview = previewBoot(loaded);
      const problems = [...preview.errors, ...buildConfig(bootstrap, preview.values).errors];
      for (const name of loaded.unknown) io.out(`Note: ${name} is not a setting this release knows; it is ignored.`);
      if (problems.length === 0) {
        io.out('All settings are valid.');
        return 0;
      }
      for (const { name, message } of problems) {
        io.out(`${message}\n  Fix: ${fixCommand(findSetting(name))}`);
      }
      return 1;
    }

    case 'secret': {
      if (rest[0] !== 'generate') {
        io.err(USAGE);
        return 2;
      }
      io.out(randomBytes(48).toString('base64'));
      return 0;
    }

    case 'rekey': {
      const names = await rekeySettings(database, keyring);
      io.out(
        names.length > 0
          ? `Sealed ${names.length} settings with key ${keyring.current.id}. The old key can go now.`
          : `Every setting already uses key ${keyring.current.id}.`
      );
      return 0;
    }

    default:
      io.err(`Unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
};

// A hidden prompt on a terminal; otherwise stdin, so a secret can be piped.
const readSecret = async (prompt) => {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    let text = '';
    for await (const chunk of stdin) text += chunk;
    return text.replace(/\r?\n$/, '');
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (callback) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write('\n');
      callback();
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(() => resolve(value));
        if (char === '\u0003') return finish(() => reject(new Error('Cancelled')));
        value = char === '\u007f' || char === '\b' ? value.slice(0, -1) : value + char;
      }
    };
    stdin.on('data', onData);
  });
};

const confirm = async (prompt) => {
  const readline = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await readline.question(prompt)).trim() === 'yes';
  } finally {
    readline.close();
  }
};

const main = async () => {
  // Only problems, so `get` prints the value alone.
  consola.level = 1;
  const args = process.argv.slice(2);
  // Needs no database.
  if (args[0] === 'secret' || args[0] === 'help' || args.includes('--help')) {
    return runCli(args[0] === 'secret' ? args : ['help'], {
      database: null,
      keyring: null,
      bootstrap: { isProduction: false },
      io: { out: console.log, err: console.error, readSecret, confirm }
    });
  }
  const { bootstrap, settingsSecrets } = await import('../bootstrap.js');
  const { getDatabase, closeDatabase } = await import('../db/database.js');
  try {
    const database = await getDatabase();
    return await runCli(args, {
      database,
      keyring: createKeyring(settingsSecrets),
      bootstrap,
      io: { out: console.log, err: console.error, readSecret, confirm }
    });
  } catch (error) {
    if (!(error instanceof SettingsOpenError) && error.message !== 'Cancelled') throw error;
    console.error(error.message);
    return 1;
  } finally {
    await closeDatabase();
  }
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main();
}

export { runCli, previewBoot };
