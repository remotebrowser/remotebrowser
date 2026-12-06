import test from 'node:test';
import assert from 'node:assert/strict';
import { GUEST_FONTS_FILE, hiddenFamilies, rejectConfig, writeGuestFonts } from './fonts.js';

test('only items that start with - hide a font; spaces and empty items are ignored', () => {
  assert.deepEqual(hiddenFamilies(' -FreeMono , Lato,, - Fira Code ,-,'), ['FreeMono', 'Fira Code']);
  assert.deepEqual(hiddenFamilies(' , '), []);
});

test('rejectConfig escapes the names', () => {
  const xml = rejectConfig(['FreeMono', 'A&B', '<C>']);
  assert.match(xml, /<rejectfont>/);
  assert.match(xml, /<string>FreeMono<\/string>/);
  assert.match(xml, /<string>A&amp;B<\/string>/);
  assert.match(xml, /<string>&lt;C&gt;<\/string>/);
});

const recordingQmp = (writes) => async () => ({
  execute: async (command, args) => {
    if (command === 'guest-file-open') {
      writes.push({ path: args.path });
      return 7;
    }
    if (command === 'guest-file-write') {
      const data = Buffer.from(args['buf-b64'], 'base64');
      writes.at(-1).text = data.toString();
      return { count: data.length, eof: false };
    }
    return {};
  },
  close: () => {}
});

test('writeGuestFonts writes one file, and none without a removal', async () => {
  const writes = [];
  await writeGuestFonts({ dir: '/vm', fonts: 'Lato,-Hack', connectQmp: recordingQmp(writes) });
  assert.deepEqual(writes, [{ path: GUEST_FONTS_FILE, text: rejectConfig(['Hack']) }]);
  const none = [];
  await writeGuestFonts({ dir: '/vm', fonts: 'Lato', connectQmp: recordingQmp(none) });
  assert.deepEqual(none, []);
});

test('writeGuestFonts says what failed', async () => {
  const connectQmp = async () => {
    throw new Error('no agent');
  };
  await assert.rejects(
    writeGuestFonts({ dir: '/vm', fonts: '-Lato', connectQmp, attempts: 1 }),
    /unable to set the fonts: no agent/
  );
});
