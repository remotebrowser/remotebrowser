import test from 'node:test';
import assert from 'node:assert/strict';
import { GUEST_RECORDING_FILE, writeGuestRecording } from './recording.js';

test('writeGuestRecording writes on or off into the guest', async () => {
  const written = [];
  const connectQmp = async () => ({
    execute: async (command, args) => {
      written.push([command, args]);
      return command === 'guest-file-write' ? { count: Buffer.from(args['buf-b64'], 'base64').length } : 7;
    },
    close: () => {}
  });
  await writeGuestRecording({ dir: '/d', on: true, connectQmp });
  await writeGuestRecording({ dir: '/d', on: false, connectQmp });
  assert.deepEqual(written[0], ['guest-file-open', { path: GUEST_RECORDING_FILE, mode: 'w' }]);
  const contents = written
    .filter(([command]) => command === 'guest-file-write')
    .map(([, args]) => Buffer.from(args['buf-b64'], 'base64').toString());
  assert.deepEqual(contents, ['on\n', 'off\n']);
});
