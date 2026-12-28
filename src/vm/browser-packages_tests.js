import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createBrowserPackages } from './browser-packages.js';

const BASE = 'https://dl.google.com/linux/chrome/deb';
const INDEX = 'main/binary-amd64/Packages.gz';
const DEB = 'pool/main/g/google-chrome-stable/chrome_2.0-1_amd64.deb';
const CHROME = { app: 'chrome', arch: 'x86_64' };
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const setup = ({ file = DEB, served = 'the package' } = {}) => {
  const index = gzipSync(
    `Package: google-chrome-beta\nVersion: 3.0-1\n\nPackage: google-chrome-stable\nVersion: 2.0-1\nFilename: ${file}\nSHA256: ${sha256('the package')}\n`
  );
  const answers = {
    [`${BASE}/dists/stable/InRelease`]: `Suite: stable\nSHA256:\n ${sha256(index)} ${index.length} ${INDEX}\n`,
    [`${BASE}/dists/stable/${INDEX}`]: index,
    [`${BASE}/${file}`]: served
  };
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    return url in answers ? new Response(answers[url]) : new Response('', { status: 404 });
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'rb-packages-tests-'));
  return {
    requests,
    latest: async () => {
      const packages = createBrowserPackages({ dir, fetchImpl });
      assert.equal(packages.latestPackages(CHROME), null);
      await packages.refreshPackages(CHROME);
      return packages.latestPackages(CHROME);
    }
  };
};

test('it downloads the newest version once, also across a restart of the app', async () => {
  const { latest, requests } = setup();
  const { version, files } = await latest();
  assert.equal(version, '2.0-1');
  assert.deepEqual(
    files.map((file) => file.path),
    ['dists/stable/InRelease', `dists/stable/${INDEX}`, DEB]
  );
  assert.equal(readFileSync(files[2].source, 'utf8'), 'the package');
  await latest();
  assert.equal(requests.filter((url) => url.endsWith('.deb')).length, 1);
});

test('it refuses a package that does not match its hash', async () => {
  await assert.rejects(setup({ served: 'half a pack' }).latest(), /does not match its hash/);
});

test('it refuses a package path that leaves the package source', async () => {
  await assert.rejects(setup({ file: 'pool/../../../../etc/cron.d/x.deb' }).latest(), /no usable google-chrome-stable/);
});
