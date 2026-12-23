import { registry, parseSetting } from './registry.js';

/**
 * Reads the settings that are still set as env vars.
 * @param {Record<string, string | undefined>} env
 * @returns {{values: Record<string, any>, errors: {name: string, message: string}[]}}
 */
const readEnvSettings = (env) => {
  const values = {};
  const errors = [];
  for (const entry of registry) {
    const { value, error } = parseSetting(entry, env[entry.env]);
    if (error) errors.push({ name: entry.name, message: `${entry.env} ${error}` });
    else if (value !== undefined) values[entry.name] = value;
  }
  return { values, errors };
};

export { readEnvSettings };
