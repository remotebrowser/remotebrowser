import { findSetting, parseSetting, productionError } from './registry.js';
import { open, seal } from './seal.js';

// Each write and its audit row share a transaction, so the audit log never misses a change.

/** @typedef {ReturnType<typeof import('./seal.js').createKeyring>} Keyring */
/** @typedef {{query: Function, exec: Function, transaction: Function}} Database */

/**
 * Throws on a row that does not open: it was changed, copied, or sealed with an unknown key.
 * @param {Database} database
 * @param {Keyring} keyring
 */
const loadSettings = async (database, keyring) => {
  const { rows } = await database.query('SELECT name, sealed, key_id, updated_at FROM settings ORDER BY name');
  const values = {};
  const meta = {};
  const unknown = [];
  const errors = [];
  for (const row of rows) {
    const value = open(keyring, row.name, row.sealed);
    const entry = findSetting(row.name);
    // A newer release may have added it; ignore it so a rollback still boots.
    if (!entry) {
      unknown.push(row.name);
      continue;
    }
    meta[row.name] = { keyId: row.key_id, updatedAt: Number(row.updated_at) };
    const parsed = parseSetting(entry, value);
    if (parsed.error) errors.push({ name: row.name, message: `${row.name} ${parsed.error}` });
    else if (parsed.value !== undefined) values[row.name] = parsed.value;
  }
  return { values, meta, unknown, errors };
};

const audit = (query, { name, action, actor, detail = null }) =>
  query('INSERT INTO settings_audit (name, action, actor, detail, at) VALUES ($1, $2, $3, $4, $5)', [
    name,
    action,
    actor,
    detail,
    Date.now()
  ]);

// Plain values go to the audit log, so a change can be traced; secrets never.
const auditDetail = (entry, value) => (entry.secret ? null : JSON.stringify(value));

/**
 * @param {string} name
 * @param {unknown} input text or a value
 * @param {{isProduction?: boolean}} [options]
 * @returns {{entry?: import('./registry.js').SettingEntry, value?: any, error?: string}}
 */
const validateSetting = (name, input, { isProduction = false } = {}) => {
  const entry = findSetting(name);
  if (!entry) return { error: `Unknown setting: ${name}` };
  const { value, error } = parseSetting(entry, input);
  if (error) return { error: `${name} ${error}` };
  if (value === undefined) return { error: `${name} is empty; to clear it, use: configure unset ${name}` };
  const rule = isProduction ? productionError(entry, value) : null;
  if (rule) return { error: `${name} ${rule}` };
  return { entry, value };
};

/**
 * @param {Database} database
 * @param {Keyring} keyring
 * @param {string} name
 * @param {unknown} input
 * @param {{actor?: 'cli' | 'boot', action?: 'set' | 'rotate', isProduction?: boolean}} [options]
 */
const setSetting = async (
  database,
  keyring,
  name,
  input,
  { actor = 'cli', action = 'set', isProduction = false } = {}
) => {
  const { entry, value, error } = validateSetting(name, input, { isProduction });
  if (error) return { error };
  await database.transaction(async ({ query }) => {
    await query(
      `INSERT INTO settings (name, sealed, key_id, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET sealed = EXCLUDED.sealed, key_id = EXCLUDED.key_id, updated_at = EXCLUDED.updated_at`,
      [name, seal(keyring, name, value), keyring.current.id, Date.now()]
    );
    await audit(query, { name, action, actor, detail: auditDetail(entry, value) });
  });
  return { value };
};

/**
 * Never overwrites, so replicas that boot at the same time end up with the same value.
 * @returns {Promise<boolean>} whether this call wrote the row
 */
const insertMissingSetting = async (database, keyring, name, value) => {
  const entry = findSetting(name);
  if (!entry) throw new Error(`Unknown setting: ${name}`);
  return database.transaction(async ({ query }) => {
    const { rowCount } = await query(
      `INSERT INTO settings (name, sealed, key_id, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO NOTHING`,
      [name, seal(keyring, name, value), keyring.current.id, Date.now()]
    );
    if (rowCount === 0) return false;
    await audit(query, { name, action: 'generate', actor: 'boot', detail: auditDetail(entry, value) });
    return true;
  });
};

/** @returns {Promise<boolean>} whether there was a row */
const unsetSetting = async (database, name, { actor = 'cli' } = {}) =>
  database.transaction(async ({ query }) => {
    const { rowCount } = await query('DELETE FROM settings WHERE name = $1', [name]);
    if (rowCount === 0) return false;
    await audit(query, { name, action: 'unset', actor });
    return true;
  });

/** Showing a secret is audited, since it can leave the server that way. */
const auditReveal = (database, name) => audit(database.query, { name, action: 'reveal', actor: 'cli' });

/**
 * Run after a key rotation, so the old key can be removed.
 * @returns {Promise<string[]>} the names of the rows sealed again
 */
const rekeySettings = async (database, keyring) =>
  database.transaction(async ({ query }) => {
    const { rows } = await query('SELECT name, sealed FROM settings WHERE key_id <> $1 ORDER BY name', [
      keyring.current.id
    ]);
    for (const row of rows) {
      const value = open(keyring, row.name, row.sealed);
      await query('UPDATE settings SET sealed = $2, key_id = $3, updated_at = $4 WHERE name = $1', [
        row.name,
        seal(keyring, row.name, value),
        keyring.current.id,
        Date.now()
      ]);
      await audit(query, { name: row.name, action: 'rekey', actor: 'cli' });
    }
    return rows.map((row) => row.name);
  });

/**
 * Its highest id changes on every write, unset included.
 * @returns {Promise<number>}
 */
const settingsVersion = async (database) => {
  const { rows } = await database.query('SELECT coalesce(max(id), 0) AS version FROM settings_audit');
  return Number(rows[0].version);
};

export {
  loadSettings,
  validateSetting,
  setSetting,
  insertMissingSetting,
  unsetSetting,
  auditReveal,
  rekeySettings,
  settingsVersion
};
