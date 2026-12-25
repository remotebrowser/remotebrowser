import { consola } from 'consola/basic';
import { bootstrap } from './bootstrap.js';
import { registry, productionError } from './settings/registry.js';
import { readEnvSettings } from './settings/env.js';

/**
 * Pure, so tests need no database.
 * @param {ReturnType<typeof import('./bootstrap.js').buildBootstrap>['bootstrap']} bootstrap
 * @param {Record<string, any>} settings parsed values by setting name; a missing name is unset
 * @param {{source?: 'env' | 'settings'}} [options] names the env var or the setting in errors
 */
const buildConfig = (bootstrap, settings, { source = 'settings' } = {}) => {
  const errors = [];
  const { isProduction } = bootstrap;
  const label = (entry) => (source === 'env' ? entry.env : entry.name);

  if (isProduction) {
    for (const entry of registry) {
      const value = settings[entry.name];
      if (entry.requiredInProduction && value === undefined) {
        errors.push({
          name: entry.name,
          message:
            source === 'env'
              ? `Missing required environment variable(s): ${entry.env}`
              : `Missing required setting: ${entry.name}`
        });
        continue;
      }
      const error = productionError(entry, value);
      if (error) errors.push({ name: entry.name, message: `${label(entry)} ${error}` });
    }
  }

  const get = (name) => settings[name] ?? registry.find((entry) => entry.name === name)?.default ?? null;

  const sessionSecrets = get('session_secret') || [];
  const smtpHost = get('smtp_host');
  const smtpUser = get('smtp_user');
  const smtpPassword = get('smtp_password');

  const config = Object.freeze({
    isProduction,
    secureCookies: isProduction || get('secure_cookies') === true,
    host: bootstrap.host,
    port: bootstrap.port,
    viewsDir: bootstrap.viewsDir,
    publicOrigin: get('public_origin'),
    sessionSecret: Buffer.from(sessionSecrets[0] || 'dummy-session-secret'),
    previousSessionSecret: sessionSecrets[1] ? Buffer.from(sessionSecrets[1]) : null,
    resourceHmacSecret: Buffer.from(get('resource_hmac_secret') || 'dummy-resource-hmac-secret'),
    sessionNotBefore: get('session_not_before'),
    // Idle expiry slides with activity; the absolute cap never does, so a busy leaked cookie still dies.
    sessionTtlSeconds: 14 * 24 * 60 * 60,
    sessionIdleTtlSeconds: 24 * 60 * 60,
    pgliteDataDir: bootstrap.pgliteDataDir,
    databaseUrl: bootstrap.databaseUrl,
    databaseSsl: bootstrap.databaseSsl,
    signinSenderEmail: get('signin_sender_email'),
    smtpHost,
    smtpPort: get('smtp_port'),
    smtpUser,
    smtpPassword,
    // Without a full SMTP setup, sign-in links go to the server console.
    mailConfigured: Boolean(smtpHost && smtpUser && smtpPassword),
    trustedProxyHops: get('trusted_proxy_hops'),
    llmApiBaseUrl: get('llm_api_base_url'),
    llmApiKey: get('llm_api_key'),
    llmChatModel: get('llm_chat_model')
  });

  return { config, errors };
};

const fromEnv = readEnvSettings(process.env);
const built = buildConfig(bootstrap, fromEnv.values, { source: 'env' });
const errors = [...fromEnv.errors, ...built.errors];
if (errors.length > 0) {
  for (const { message } of errors) consola.error(message);
  process.exit(1);
}
const { config } = built;

export { buildConfig, config };
