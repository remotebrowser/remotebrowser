import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

// Sealed in the app, not with pgcrypto, so the key never reaches the database server or its logs.
// Format: 0x01 | key id (8) | nonce (12) | ciphertext | tag (16)

const VERSION = 1;
const KEY_ID_BYTES = 8;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + KEY_ID_BYTES + NONCE_BYTES;

class SettingsOpenError extends Error {}

/**
 * The secret is never used as the key directly.
 * @param {string} secret
 */
const deriveKey = (secret) => {
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(secret), Buffer.alloc(0), 'remotebrowser settings v1', 32));
  const idBytes = createHash('sha256').update(key).digest().subarray(0, KEY_ID_BYTES);
  return { id: idBytes.toString('hex'), idBytes, key };
};

/**
 * The first secret seals; the others only open, during a rotation.
 * @param {string[]} secrets
 */
const createKeyring = (secrets) => {
  if (secrets.length === 0) throw new Error('A keyring needs at least one secret');
  const keys = secrets.map(deriveKey);
  return { current: keys[0], keys, find: (id) => keys.find((key) => key.id === id) };
};

/**
 * @param {ReturnType<typeof createKeyring>} keyring
 * @param {string} name bound as associated data, so a row copied to another name does not open
 * @param {unknown} value any JSON value
 */
const seal = (keyring, name, value) => {
  const { idBytes, key } = keyring.current;
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`settings:${name}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), idBytes, nonce, ciphertext, cipher.getAuthTag()]);
};

/**
 * @param {ReturnType<typeof createKeyring>} keyring
 * @param {string} name
 * @param {Uint8Array} sealed
 */
const open = (keyring, name, sealed) => {
  const bytes = Buffer.from(sealed);
  if (bytes.length < HEADER_BYTES + TAG_BYTES || bytes[0] !== VERSION) {
    throw new SettingsOpenError(`Setting ${name} could not be opened: unknown format`);
  }
  const id = bytes.subarray(1, 1 + KEY_ID_BYTES).toString('hex');
  const key = keyring.find(id);
  if (!key) {
    // Without the id, a wrong key would only show as a failed authentication.
    throw new SettingsOpenError(
      `Setting ${name} was sealed with key ${id}, but the key loaded is ${keyring.keys.map((k) => k.id).join(', ')}. ` +
        'Check DATABASE_SETTINGS_SECRET.'
    );
  }
  const decipher = createDecipheriv('aes-256-gcm', key.key, bytes.subarray(1 + KEY_ID_BYTES, HEADER_BYTES));
  decipher.setAAD(Buffer.from(`settings:${name}`));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  try {
    const plaintext = Buffer.concat([
      decipher.update(bytes.subarray(HEADER_BYTES, bytes.length - TAG_BYTES)),
      decipher.final()
    ]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new SettingsOpenError(
      `Setting ${name} could not be opened: the row was changed or copied from another setting`
    );
  }
};

// Lets the CLI show that a secret changed without showing it.
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(-4);

export { createKeyring, deriveKey, seal, open, fingerprint, SettingsOpenError };
