import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync } from 'node:zlib';

// The newest browser packages, which the host downloads once for all VMs:
//
//   <dir>/<app>-<arch>/InRelease         the signed list of indexes
//   <dir>/<app>-<arch>/Packages.xz       the index, or Packages.gz
//   <dir>/<app>-<arch>/<package>.deb
//
// The host checks the hashes only, so a broken download never reaches a VM.
// The signature is for apt in the guest, which has the keys.

const DEB_ARCHES = Object.freeze({ x86_64: 'amd64', aarch64: 'arm64' });

const SOURCES = Object.freeze({
  chromium: Object.freeze({
    url: 'https://deb.debian.org/debian-security',
    suite: 'trixie-security',
    index: 'Packages.xz',
    packages: Object.freeze(['chromium', 'chromium-common', 'chromium-sandbox'])
  }),
  chrome: Object.freeze({
    url: 'https://dl.google.com/linux/chrome/deb',
    suite: 'stable',
    index: 'Packages.gz',
    packages: Object.freeze(['google-chrome-stable'])
  })
});

// Nobody has checked the signature yet when root in the guest uses this path.
const PACKAGE_PATH = /^pool\/(?!.*\.\.)[\w.+~:/-]+\.deb$/;

const INDEX_TIMEOUT_MS = 60 * 1000;
const PACKAGE_TIMEOUT_MS = 10 * 60 * 1000;

const unxz = async (data) => {
  // Node.js cannot read xz, and Debian's security index has no other format.
  const child = spawn('xz', ['-dc'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stdin.on('error', () => {});
  child.stdin.end(data);
  if ((await exited) !== 0) {
    throw new Error('xz could not read the package index');
  }
  return Buffer.concat(chunks);
};

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const fileSha256 = async (file) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
};

const hashInRelease = (release, file) => {
  const section = /^SHA256:\n((?: .*\n)+)/m.exec(release)?.[1] ?? '';
  const line = section.split('\n').find((entry) => entry.endsWith(` ${file}`));
  return line?.trim().split(/\s+/)[0];
};

const readPackage = (index, name) => {
  const entry = `\n${index}`.split(/\n\n|^\n/).find((text) => text.startsWith(`Package: ${name}\n`));
  const field = (key) => new RegExp(`^${key}: (.*)$`, 'm').exec(entry ?? '')?.[1];
  const [version, file, hash] = [field('Version'), field('Filename'), field('SHA256')];
  if (!version || !file || !hash || !PACKAGE_PATH.test(file)) {
    throw new Error(`the package index has no usable ${name}`);
  }
  return { version, file, hash };
};

const createBrowserPackages = ({ dir, fetchImpl = globalThis.fetch }) => {
  /** @type {Map<string, {version: string, files: {source: string, path: string}[]}>} */
  const latest = new Map();

  const get = async (url, timeoutMs) => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok || !response.body) {
      throw new Error(`${url} answered ${response.status}`);
    }
    return response;
  };

  const downloadPackage = async ({ url, target, hash }) => {
    if ((await fileSha256(target).catch(() => null)) === hash) {
      return;
    }
    const part = `${target}.part`;
    const response = await get(url, PACKAGE_TIMEOUT_MS);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
    if ((await fileSha256(part)) !== hash) {
      await rm(part, { force: true });
      throw new Error(`${url} does not match its hash`);
    }
    await rename(part, target);
  };

  const fetchLatest = async ({ app, arch }) => {
    const { url, suite, index, packages } = SOURCES[app];
    const debArch = DEB_ARCHES[arch];
    const indexPath = `main/binary-${debArch}/${index}`;
    const base = `${url}/dists/${suite}`;
    const release = await (await get(`${base}/InRelease`, INDEX_TIMEOUT_MS)).text();
    const indexHash = hashInRelease(release, indexPath);
    // The plain name may already be a newer index than this release.
    const byHash = /^Acquire-By-Hash: yes$/m.test(release);
    const indexUrl = byHash ? `${base}/${path.dirname(indexPath)}/by-hash/SHA256/${indexHash}` : `${base}/${indexPath}`;
    const packed = Buffer.from(await (await get(indexUrl, INDEX_TIMEOUT_MS)).arrayBuffer());
    if (sha256(packed) !== indexHash) {
      throw new Error(`${base}/${indexPath} does not match its hash`);
    }
    const text = (index.endsWith('.xz') ? await unxz(packed) : gunzipSync(packed)).toString('utf8');
    const found = packages.map((name) => readPackage(text, name));

    const target = path.join(dir, `${app}-${debArch}`);
    await mkdir(target, { recursive: true });
    const debs = found.map(({ file, hash }) => ({ source: path.join(target, path.basename(file)), path: file, hash }));
    for (const deb of debs) {
      await downloadPackage({ url: `${url}/${deb.path}`, target: deb.source, hash: deb.hash });
    }
    await writeFile(path.join(target, 'InRelease'), release);
    await writeFile(path.join(target, index), packed);

    const files = [
      { source: path.join(target, 'InRelease'), path: `dists/${suite}/InRelease` },
      { source: path.join(target, index), path: `dists/${suite}/${indexPath}` },
      ...debs.map(({ source, path: file }) => ({ source, path: file }))
    ];
    const kept = new Set(files.map(({ source }) => path.basename(source)));
    for (const old of (await readdir(target)).filter((name) => !kept.has(name))) {
      await rm(path.join(target, old), { force: true });
    }
    return { version: found[0].version, files };
  };

  /**
   * Looks for a newer version of a browser, and downloads it. It replaces the
   * files of the version before, so no VM may be reading them.
   * @param {{app: string, arch: string}} params
   */
  const refreshPackages = async ({ app, arch }) => {
    latest.set(`${app}/${arch}`, await fetchLatest({ app, arch }));
  };

  /**
   * The newest version that the host has, or null before the first refresh.
   * @param {{app: string, arch: string}} params
   */
  const latestPackages = ({ app, arch }) => latest.get(`${app}/${arch}`) ?? null;

  return { refreshPackages, latestPackages };
};

export { createBrowserPackages };
