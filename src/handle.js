import crypto from 'node:crypto';
import { generateShortId, FRIENDLY_CHARS } from './id.js';

// A browser handle is a credential: holding one drives its browser, so never
// log it, and store only its SHA-256 digest. The nonce is the whole secret, and
// 32 friendly characters are 160 bits. The prefix only makes a handle easy to
// recognize and lets junk be refused without a database read.
const HANDLE_PREFIX = 'H';
const NONCE_LENGTH = 32;
// FRIENDLY_CHARS has no regex metacharacters, so it drops into a character class as-is.
const HANDLE_PATTERN = new RegExp(`^${HANDLE_PREFIX}[${FRIENDLY_CHARS}]{${NONCE_LENGTH}}$`);

/** @returns {string} */
const generateBrowserHandle = () => generateShortId(HANDLE_PREFIX, NONCE_LENGTH);

/** @param {string} handle @returns {boolean} */
const isWellFormedBrowserHandle = (handle) => typeof handle === 'string' && HANDLE_PATTERN.test(handle);

/** @param {string} handle @returns {string} */
const hashBrowserHandle = (handle) => crypto.createHash('sha256').update(handle).digest('hex');

export { generateBrowserHandle, isWellFormedBrowserHandle, hashBrowserHandle };
