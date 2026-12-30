import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { consola } from 'consola/basic';
import { parseSecrets } from './secret.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SETTINGS_SECRET_MIN_BYTES = 32;
// Never used in production: the boot refuses to start without a real one.
const DEVELOPMENT_SETTINGS_SECRET = 'remotebrowser-development-settings-secret';
const GENERATE_HINT = 'Generate one with: openssl rand -base64 48';

// Only what is needed to reach the database; the rest is in src/settings/registry.js.
/**
 * @param {Record<string, string | undefined>} env
 * @param {{needsSettingsSecret?: boolean}} [options] worker threads get their settings from the main thread
 */
const buildBootstrap = (env, { needsSettingsSecret = true } = {}) => {
  const errors = [];
  const isProduction = env.NODE_ENV === 'production';

  // A bare postgres connection string; DB access never goes through an emulator.
  const databaseUrl = env.DATABASE_URL || null;
  if (isProduction && !databaseUrl) {
    errors.push('Missing required environment variable(s): DATABASE_URL');
  }
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    errors.push('DATABASE_URL must be a postgres connection string, e.g. postgres://user:password@host:5432/dbname');
  }

  // Kept out of the database, so a dump alone leaks nothing. Can be a new,old pair for rotation.
  let settingsSecrets = parseSecrets(env.DATABASE_SETTINGS_SECRET);
  if (needsSettingsSecret && isProduction) {
    if (settingsSecrets.length === 0) {
      errors.push(`Missing required environment variable(s): DATABASE_SETTINGS_SECRET. ${GENERATE_HINT}`);
    } else if (settingsSecrets.some((s) => Buffer.byteLength(s) < SETTINGS_SECRET_MIN_BYTES)) {
      errors.push(`DATABASE_SETTINGS_SECRET must be at least ${SETTINGS_SECRET_MIN_BYTES} bytes. ${GENERATE_HINT}`);
    }
  }
  if (settingsSecrets.length === 0) settingsSecrets = [DEVELOPMENT_SETTINGS_SECRET];

  // Most managed Postgres hosts use a TLS certificate that is not publicly trusted.
  const databaseSsl =
    databaseUrl && isProduction && env.DATABASE_SSL_MODE !== 'disable' ? { rejectUnauthorized: false } : undefined;

  const bootstrap = Object.freeze({
    isProduction,
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT) || 3000,
    viewsDir: path.join(__dirname, '..', 'views'),
    databaseUrl,
    databaseSsl,
    // Local dev/test only, when DATABASE_URL is unset; PGlite is not installed in production.
    pgliteDataDir: env.PGLITE_DATA_DIR || path.join(__dirname, '..', '.data', 'pglite')
  });

  return { bootstrap, settingsSecrets, errors };
};

const { bootstrap, settingsSecrets, errors } = buildBootstrap(process.env, { needsSettingsSecret: isMainThread });
if (errors.length > 0) {
  for (const message of errors) consola.error(message);
  process.exit(1);
}
// Child processes, such as QEMU and the harness worker, must not inherit it.
delete process.env.DATABASE_SETTINGS_SECRET;

export { buildBootstrap, bootstrap, settingsSecrets };
