import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { defaultVmDataDir, socketPathsFit } from './layout.js';

test('defaults to .data/vm in the checkout when its sockets fit', () => {
  assert.equal(defaultVmDataDir('/src/app', '/home/me'), path.join('/src/app', '.data', 'vm'));
});

test('moves the default under the home dir when the checkout is too deep', () => {
  const root = `/Users/me/${'worktrees/'.repeat(8)}app`;
  const dir = defaultVmDataDir(root, '/Users/me');
  assert.match(dir, /^\/Users\/me\/\.remotebrowser\/[0-9a-f]{8}\/vm$/);
  assert.ok(socketPathsFit(dir));
  assert.notEqual(dir, defaultVmDataDir(`${root}2`, '/Users/me'));
});
