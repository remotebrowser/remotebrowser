import { randomBytes } from 'node:crypto';
import { parseSecrets } from '../secret.js';

// Each parse accepts text (env, CLI) or a stored JSON value; an empty input means unset.

const SECRET_MIN_BYTES = 32;

const isBlank = (input) => input === undefined || input === null || input === '';

const integer = (test) => (input) => {
  const value = typeof input === 'number' ? input : Number(String(input).trim());
  return Number.isInteger(value) && test(value) ? { value } : { error: true };
};

const TYPES = {
  string: (input) => (typeof input === 'string' ? { value: input } : { error: true }),
  // Can be a comma-separated pair for rotation: the first signs, the second only verifies.
  secretList: (input) => {
    const list = Array.isArray(input)
      ? input
          .map(String)
          .map((s) => s.trim())
          .filter(Boolean)
      : parseSecrets(input);
    return list.length > 0 ? { value: list.slice(0, 2) } : { value: undefined };
  },
  port: integer((value) => value >= 1 && value <= 65535),
  count: integer((value) => value >= 0),
  positiveInt: integer((value) => value >= 1),
  // `now` makes it easy to sign everyone out.
  timestamp: (input) => (input === 'now' ? { value: Date.now() } : integer((value) => value >= 0)(input)),
  boolean: (input) => {
    if (input === true || input === 'true') return { value: true };
    if (input === false || input === 'false') return { value: false };
    return { error: true };
  },
  // Trailing slashes are stripped so src/llm/chat.js never doubles the API path.
  url: (input) => {
    if (typeof input !== 'string') return { error: true };
    const value = input.replace(/\/+$/, '');
    return { value: value || undefined };
  },
  size: (input) => (typeof input === 'string' && /^[1-9][0-9]*[MG]$/.test(input) ? { value: input } : { error: true })
};

const INVALID = {
  string: 'must be text',
  secretList: 'must be text',
  port: 'must be a port number between 1 and 65535, e.g. 587',
  count: 'must be a non-negative integer, e.g. 1',
  positiveInt: 'must be a positive integer, e.g. 2',
  timestamp: 'must be a non-negative integer, e.g. 1704067200000',
  boolean: 'must be true or false',
  url: 'must be a URL',
  size: 'must be a size in M or G, e.g. 4G'
};

const generateSecret = () => randomBytes(32).toString('base64url');

/**
 * @typedef {object} SettingEntry
 * @property {string} name
 * @property {string} type a key of TYPES
 * @property {string} env the env var it replaces
 * @property {string} describe
 * @property {boolean} [secret] the CLI never shows the value
 * @property {boolean} [requiredInProduction]
 * @property {string | number | boolean} [default]
 * @property {number} [minBytes] in production
 * @property {(value: any) => string | null} [productionRule]
 * @property {() => unknown} [generate] made on first boot when unset
 * @property {string} [invalid] the error, after the name, for a bad value
 * @property {string} [example] for the CLI hint in setup-required mode
 * @property {string} [confirmRotate] a rotate asks first, with this warning
 */

/** @type {SettingEntry[]} */
const registry = [
  {
    name: 'public_origin',
    env: 'PUBLIC_ORIGIN',
    type: 'string',
    requiredInProduction: true,
    describe: 'Public https origin for sign-in links, e.g. https://rb.example.com',
    example: 'https://rb.example.com',
    // Pinned, because a forged Host header could send a real sign-in nonce to an attacker.
    productionRule: (value) =>
      /^https:\/\/[^/?#\s]+$/.test(value)
        ? null
        : 'must be an https origin with no trailing path, e.g. https://example.com'
  },
  {
    name: 'signin_sender_email',
    env: 'SIGNIN_SENDER_EMAIL',
    type: 'string',
    requiredInProduction: true,
    // Not derived from public_origin, because the verified sender domain may differ.
    describe: 'Sender address for sign-in emails, e.g. login@example.com',
    example: 'login@example.com'
  },
  {
    name: 'smtp_host',
    env: 'SMTP_HOST',
    type: 'string',
    requiredInProduction: true,
    describe: 'SMTP server hostname',
    example: 'smtp.example.com'
  },
  {
    name: 'smtp_port',
    env: 'SMTP_PORT',
    type: 'port',
    default: 587,
    // mailer.js picks implicit TLS for 465 and STARTTLS for the others.
    example: '587',
    describe: 'SMTP port: 465 for implicit TLS, others for STARTTLS'
  },
  {
    name: 'smtp_user',
    env: 'SMTP_USER',
    type: 'string',
    requiredInProduction: true,
    describe: 'SMTP username',
    example: 'apikey'
  },
  {
    name: 'smtp_password',
    env: 'SMTP_PASSWORD',
    type: 'string',
    secret: true,
    requiredInProduction: true,
    describe: 'SMTP password'
  },
  {
    name: 'session_secret',
    env: 'SESSION_SECRET',
    type: 'secretList',
    secret: true,
    requiredInProduction: true,
    minBytes: SECRET_MIN_BYTES,
    generate: () => [generateSecret()],
    describe: 'Secret for sessions and auth data; a second value only verifies, during a rotation'
  },
  {
    name: 'resource_hmac_secret',
    env: 'RESOURCE_HMAC_SECRET',
    type: 'string',
    secret: true,
    requiredInProduction: true,
    minBytes: SECRET_MIN_BYTES,
    generate: generateSecret,
    confirmRotate: 'A new resource_hmac_secret breaks every API key and CLI token, so users must create new ones.',
    // Separate, so a leaked session_secret cannot be used to forge API keys or CLI tokens.
    describe: 'Secret for the MAC of API keys and CLI tokens; changing it breaks all of them'
  },
  {
    name: 'session_not_before',
    env: 'SESSION_NOT_BEFORE',
    type: 'timestamp',
    default: 0,
    example: 'now',
    describe: 'Reject sessions issued before this Unix time in ms; `now` signs everyone out'
  },
  {
    name: 'secure_cookies',
    env: 'SECURE_COOKIES',
    type: 'boolean',
    default: false,
    example: 'true',
    describe: 'Mark cookies Secure; always on in production',
    productionRule: (value) => (value === false ? 'cannot be false when NODE_ENV=production' : null)
  },
  {
    name: 'trusted_proxy_hops',
    env: 'TRUSTED_PROXY_HOPS',
    type: 'count',
    default: 0,
    // Clients can forge X-Forwarded-For, so trust only this many entries from the right.
    example: '1',
    describe: 'Reverse proxies in front of the app, e.g. 1 behind a single nginx',
    invalid: 'must be a non-negative integer, e.g. 1 behind a single reverse proxy'
  },
  {
    name: 'llm_api_base_url',
    env: 'LLM_API_BASE_URL',
    type: 'url',
    example: 'https://api.openai.com/v1',
    describe: 'OpenAI-compatible LLM API, e.g. https://api.openai.com/v1'
  },
  {
    name: 'llm_chat_model',
    env: 'LLM_CHAT_MODEL',
    type: 'string',
    example: 'gpt-5-nano',
    describe: 'LLM model name, e.g. gpt-5-nano'
  },
  {
    name: 'llm_api_key',
    env: 'LLM_API_KEY',
    type: 'string',
    secret: true,
    // Optional, since a local LLM server often needs no key.
    describe: 'API key for the LLM service'
  }
];

const byName = new Map(registry.map((entry) => [entry.name, entry]));

const findSetting = (name) => byName.get(name);

/**
 * @param {SettingEntry} entry
 * @param {unknown} input text or a stored value
 * @returns {{value?: any, error?: string}} the error has no label; prefix it with one
 */
const parseSetting = (entry, input) => {
  if (isBlank(input)) return { value: undefined };
  const result = TYPES[entry.type](input);
  if (result.error) return { error: entry.invalid || INVALID[entry.type] };
  return result;
};

/**
 * The checks that only production enforces, on a value already parsed.
 * @returns {string | null} the error, with no label
 */
const productionError = (entry, value) => {
  if (value === undefined) return null;
  if (entry.minBytes) {
    const values = Array.isArray(value) ? value : [value];
    if (values.some((one) => Buffer.byteLength(one) < entry.minBytes)) {
      return `must be at least ${entry.minBytes} bytes in production`;
    }
  }
  return entry.productionRule ? entry.productionRule(value) : null;
};

/**
 * Leaves out the value of a secret, to keep it out of shell history.
 * @param {SettingEntry} entry
 */
const fixCommand = (entry) => {
  if (entry.generate) return `configure rotate ${entry.name}`;
  if (entry.secret) return `configure ${entry.name}`;
  return `configure ${entry.name} ${entry.example ?? '<value>'}`;
};

export { registry, findSetting, parseSetting, productionError, fixCommand, SECRET_MIN_BYTES };
