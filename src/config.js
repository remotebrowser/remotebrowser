import { consola } from 'consola/basic';
import { bootstrap } from './bootstrap.js';
import { buildConfig } from './settings/build.js';
import { readEnvSettings } from './settings/env.js';

const fromEnv = readEnvSettings(process.env);
const built = buildConfig(bootstrap, fromEnv.values, { source: 'env' });
const errors = [...fromEnv.errors, ...built.errors];
if (errors.length > 0) {
  for (const { message } of errors) consola.error(message);
  process.exit(1);
}
const { config } = built;

export { buildConfig, config };
