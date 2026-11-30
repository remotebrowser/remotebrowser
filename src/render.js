import { Eta } from 'eta';
import { config } from './config.js';

// Cache is ~9x faster; off in dev so template edits show without a restart.
const eta = new Eta({ views: config.viewsDir, defaultExtension: '.eta.html', cache: config.isProduction });

export { eta };
