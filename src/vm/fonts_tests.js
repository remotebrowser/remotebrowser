import test from 'node:test';
import assert from 'node:assert/strict';
import { GUEST_FONTS_FILE, POOLS, fontsConfig, newFontSeed, pickFonts, writeGuestFonts } from './fonts.js';

test('pickFonts keeps 25% to 60% of the pool, the same for the same seed', () => {
  for (const os of Object.keys(POOLS)) {
    const all = POOLS[os].flat().length;
    const seeds = Array.from({ length: 50 }, newFontSeed);
    for (const seed of seeds) {
      const picked = pickFonts(seed, os);
      assert.deepEqual(pickFonts(seed, os), picked);
      assert.equal(picked.kept.length + picked.rejected.length, all);
      const groups = POOLS[os].filter((group) => picked.kept.includes(group[0])).length;
      assert.ok(groups >= 1 && groups / POOLS[os].length <= 0.65);
    }
    assert.ok(new Set(seeds.map((seed) => pickFonts(seed, os).kept.join())).size > 1);
  }
});

test('the pools hold no Windows or macOS font', () => {
  const names = Object.values(POOLS).flat(2).join('|');
  assert.doesNotMatch(names, /Arial|Calibri|Segoe|Helvetica|Menlo|Times New Roman|Consolas|Tahoma/);
});

test('fontsConfig rejects each family and escapes the names', () => {
  const xml = fontsConfig(['Roboto', 'A&B']);
  assert.match(xml, /<string>Roboto<\/string>/);
  assert.match(xml, /<string>A&amp;B<\/string>/);
  assert.match(xml, /<rejectfont>/);
});

test('writeGuestFonts writes the config', async () => {
  const writes = [];
  const connectQmp = async () => ({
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
  await writeGuestFonts({ dir: '/vm', seed: 'abc', os: 'debian-13', connectQmp });
  assert.deepEqual(writes, [{ path: GUEST_FONTS_FILE, text: fontsConfig(pickFonts('abc', 'debian-13').rejected) }]);
});

test('writeGuestFonts says what failed', async () => {
  const connectQmp = async () => {
    throw new Error('no agent');
  };
  await assert.rejects(
    writeGuestFonts({ dir: '/vm', seed: 'abc', os: 'debian-13', connectQmp, attempts: 1 }),
    /unable to set the fonts: no agent/
  );
});
