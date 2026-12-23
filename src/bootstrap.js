import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { consola } from 'consola/basic';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Only what is needed to reach the database; the rest is in src/settings/registry.js.
const buildBootstrap = (env) => {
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

  return { bootstrap, errors };
};

const { bootstrap, errors } = buildBootstrap(process.env);
if (errors.length > 0) {
  for (const message of errors) consola.error(message);
  process.exit(1);
}

export { buildBootstrap, bootstrap };
