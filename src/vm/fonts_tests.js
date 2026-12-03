import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  GUEST_FONTS_FILE,
  POOLS,
  fontsConfig,
  newFontSeed,
  pickFonts,
  poolRejectConfig,
  writeGuestFonts
} from './fonts.js';

test('pickFonts keeps 25% to 60% of the extra families, the same for the same seed', () => {
  for (const os of Object.keys(POOLS)) {
    const total = POOLS[os].flat().length;
    const seeds = Array.from({ length: 500 }, newFontSeed);
    for (const seed of seeds) {
      const { kept } = pickFonts(seed, os);
      assert.deepEqual(pickFonts(seed, os).kept, kept);
      assert.ok(kept.length / total >= 0.25 && kept.length / total <= 0.6, `${os} ${seed}: ${kept.length}/${total}`);
      assert.equal(new Set(kept).size, kept.length);
      for (const group of POOLS[os]) {
        assert.ok(group.every((family) => kept.includes(family)) || group.every((family) => !kept.includes(family)));
      }
    }
    assert.ok(new Set(seeds.map((seed) => pickFonts(seed, os).kept.join())).size > 1);
  }
});

test('the pools hold no Windows or macOS font', () => {
  const names = Object.values(POOLS).flat(2).join('|');
  assert.doesNotMatch(names, /Arial|Calibri|Segoe|Helvetica|Menlo|Times New Roman|Consolas|Tahoma|Carlito|Caladea/);
});

test('each image bakes in a reject of its whole pool', async () => {
  for (const os of Object.keys(POOLS)) {
    const file = new URL(`../../vm/${os}/files/etc/fonts/conf.d/98-remotebrowser-pool.conf`, import.meta.url);
    assert.equal(await readFile(file, 'utf8'), poolRejectConfig(os));
  }
});

test('fontsConfig lists each family and escapes the names', () => {
  const xml = fontsConfig('acceptfont', ['Roboto', 'A&B']);
  assert.match(xml, /<acceptfont>/);
  assert.match(xml, /<string>Roboto<\/string>/);
  assert.match(xml, /<string>A&amp;B<\/string>/);
});

test('writeGuestFonts writes the families that the seed kept', async () => {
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
  assert.deepEqual(writes, [
    { path: GUEST_FONTS_FILE, text: fontsConfig('acceptfont', pickFonts('abc', 'debian-13').kept) }
  ]);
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
