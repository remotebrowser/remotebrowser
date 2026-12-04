import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { GUEST_FONTS_FILE, POOLS, fontsConfig, listFamilies, poolRejectConfig, writeGuestFonts } from './fonts.js';

const names = (os, text) => listFamilies(text, os)?.sort();
const DEBIAN_ALL = POOLS['debian-13'].flat().sort();

test('a list of only removals starts from the whole pool', () => {
  assert.deepEqual(
    names('debian-13', '-FreeMono'),
    DEBIAN_ALL.filter((family) => family !== 'FreeMono')
  );
  assert.deepEqual(
    names('debian-13', '-Hack,-Lato'),
    DEBIAN_ALL.filter((family) => !['Hack', 'Lato'].includes(family))
  );
});

test('a list with names shows only those, and removals subtract from them', () => {
  assert.deepEqual(names('debian-13', 'Lato,Fira Code'), ['Fira Code', 'Lato']);
  assert.deepEqual(names('debian-13', 'Lato,Hack,-Hack'), ['Lato']);
  assert.deepEqual(names('debian-13', 'Hack,-Lato'), ['Hack']);
});

test('a family that shares files with a sibling goes with it', () => {
  assert.deepEqual(names('debian-13', 'Roboto'), ['Roboto', 'Roboto Condensed']);
  assert.ok(!names('debian-13', '-Roboto Condensed').includes('Roboto'));
});

test('names outside the pool of the OS are ignored', () => {
  assert.deepEqual(names('debian-13', 'Lato,Nope,DejaVu Sans'), ['Lato']);
  assert.deepEqual(names('debian-13', 'Nope'), []);
  assert.deepEqual(names('debian-13', '-Nope'), DEBIAN_ALL);
  assert.ok(names('fedora-44', 'Source Code Pro').length === 1);
  assert.deepEqual(names('fedora-44', 'Hack'), []);
});

test('case and spaces do not matter, and empty items are ignored', () => {
  assert.deepEqual(names('debian-13', ' lato , FIRA code,, - hack ,'), ['Fira Code', 'Lato']);
  assert.deepEqual(names('debian-13', 'LATO,-lato'), []);
});

test('an empty list gives no families', () => {
  for (const text of ['', ' ', ',', ' , ,', '-', ' - ']) {
    assert.equal(listFamilies(text, 'debian-13'), null, JSON.stringify(text));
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

test('writeGuestFonts writes the families that the list leaves', async () => {
  const writes = [];
  await writeGuestFonts({ dir: '/vm', fonts: 'Lato, Hack', os: 'debian-13', connectQmp: recordingQmp(writes) });
  assert.deepEqual(writes, [{ path: GUEST_FONTS_FILE, text: fontsConfig('acceptfont', ['Lato', 'Hack']) }]);
});

test('writeGuestFonts writes no file for an empty list', async () => {
  const writes = [];
  await writeGuestFonts({ dir: '/vm', fonts: ' , ', os: 'debian-13', connectQmp: recordingQmp(writes) });
  assert.deepEqual(writes, []);
});

test('writeGuestFonts says what failed', async () => {
  const connectQmp = async () => {
    throw new Error('no agent');
  };
  await assert.rejects(
    writeGuestFonts({ dir: '/vm', fonts: 'Lato', os: 'debian-13', connectQmp, attempts: 1 }),
    /unable to set the fonts: no agent/
  );
});
