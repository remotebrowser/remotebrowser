import test from 'node:test';
import assert from 'node:assert/strict';
import { codingInstruction } from './instruction.js';

test('codingInstruction points the CLI at the given origin', () => {
  const text = codingInstruction('https://example.com', 'Qabc12345');
  assert.match(text, /^Act as my Remote Browser operator\./);
  assert.match(text, /connect to the instance at `https:\/\/example\.com`\./);
  assert.match(text, /run `remotebrowser login https:\/\/example\.com`\./);
  assert.doesNotMatch(text, /localhost/);
});

// The visitor is looking at this browser, so the assistant must use it as is.
test('codingInstruction uses the given browser, never a new or deleted one', () => {
  const text = codingInstruction('https://example.com', 'Qabc12345');
  assert.match(text, /`remotebrowser connect Qabc12345`/);
  assert.doesNotMatch(text, /remotebrowser (create|delete)/);
});

// The page shows it in full, so it must not carry a CDP URL.
test('codingInstruction holds no CDP URL', () => {
  const text = codingInstruction('https://example.com', 'Qabc12345');
  assert.doesNotMatch(text, /\/cdp\//);
  assert.doesNotMatch(text, /wss?:/);
});

test('codingInstruction passes the short-lived CDP URL to the script and never shows it', () => {
  const text = codingInstruction('https://example.com', 'Qabc12345');
  assert.doesNotMatch(text, /remotebrowser token/);
  assert.doesNotMatch(text, /Authorization: Bearer/);
  assert.match(text, /short-lived/);
  assert.match(text, /never print it/);
  assert.doesNotMatch(text, /Report the CDP URL/);
});
