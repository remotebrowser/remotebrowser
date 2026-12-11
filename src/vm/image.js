import { access, lstat, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { consola } from 'consola/basic';
import { osLayout, vmLayout } from './layout.js';
import { imageFiles } from './qemu.js';
import { MACHINE_PREP_PREFIX } from './state.js';
import { LOG_ATTRIBUTES } from './step.js';

// Shared by the images of every OS. Each OS builds its image in its own
// file, such as linux-image.js.

// Size and modification time, which change when a file is built again.
const fileStamp = async (file) => {
  const info = await stat(file);
  return `${info.size} ${Math.trunc(info.mtimeMs / 1000)}`;
};

const exists = (file) =>
  access(file).then(
    () => true,
    () => false
  );

const hasImageFiles = async (image) => {
  for (const file of Object.values(imageFiles(image))) {
    if (!(await exists(file))) {
      return false;
    }
  }
  return true;
};

const ignoreMissing = (error) => {
  if (error.code !== 'ENOENT') throw error;
};

const scanError = (code) => Object.assign(new Error(code), { code });

const readRecord = async (file) => {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(scanError('ETIMEDOUT')), 5000);
    });
    return await Promise.race([readFile(file, 'utf8'), deadline]);
  } finally {
    clearTimeout(timer);
  }
};

const listEntries = async (dir, withFileTypes) => {
  const info = await lstat(dir).catch(ignoreMissing);
  if (!info) return;
  if (info.isSymbolicLink()) await realpath(dir);
  return readdir(dir, { withFileTypes });
};

const sameNames = (before, after) => {
  if (!before || !after) return before === after;
  return before.length === after.length && before.every((name, index) => name === after[index]);
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH';
  }
};

const hasVmArtifact = (entry) =>
  entry.isSymbolicLink() ||
  entry.name.endsWith('.qcow2') ||
  /^(overlay\.|suspended\.state|vm\.state|machine\.json$|qmp\.sock$|qga\.sock$)/.test(entry.name);

const isAbandonedStage = async (dir, info, root, snapshots, machines) => {
  if (!info.isDirectory()) return false;
  const name = path.basename(dir);
  const age = Date.now() - info.mtimeMs;
  const snapshotPid = root === snapshots ? /\.new\.([1-9]\d*)$/.exec(name)?.[1] : undefined;
  const machinePrep = root === machines && name.startsWith(MACHINE_PREP_PREFIX);
  if (machinePrep ? age < 300000 : !snapshotPid || age < 3600000) return false;
  if (snapshotPid && age < 86400000 && isAlive(Number(snapshotPid))) return false;
  const entries = await readdir(dir, { withFileTypes: true });
  const pidFile = entries.find((entry) => entry.name === 'qemu.pid');
  if (!pidFile && !entries.some(hasVmArtifact)) return true;
  if (!snapshotPid || age < 86400000 || isAlive(Number(snapshotPid))) return false;
  if (!pidFile) return true;
  if (!pidFile.isFile()) return false;
  const pid = (await readRecord(path.join(dir, 'qemu.pid'))).trim();
  if (/^[1-9]\d{0,9}$/.test(pid) && Number(pid) <= 2147483647 && isAlive(Number(pid))) return false;
  return true;
};

const plainPath = async (file, root) => {
  const parts = path.relative(root, file).split(path.sep);
  if (parts[0] === '..' || path.isAbsolute(parts[0])) throw scanError('ESYMLINK');
  let prefix = root;
  for (const part of parts) {
    prefix = path.join(prefix, part);
    if ((await lstat(prefix)).isSymbolicLink()) throw scanError('ESYMLINK');
  }
  if ((await realpath(file)) !== path.join(await realpath(root), ...parts)) throw scanError('ESYMLINK');
  return true;
};

const imagePath = (text) => {
  let machine;
  try {
    machine = JSON.parse(text);
  } catch {
    throw scanError('EBADRECORD');
  }
  if (typeof machine?.image !== 'string' || !path.isAbsolute(machine.image)) throw scanError('EBADRECORD');
  return machine.image;
};

const safeErrorCode = (error) => {
  const code = /** @type {NodeJS.ErrnoException} */ (error).code;
  return [
    'ENOENT',
    'EACCES',
    'EPERM',
    'EIO',
    'EISDIR',
    'ENOTDIR',
    'ELOOP',
    'ESYMLINK',
    'ESTALE',
    'ETIMEDOUT',
    'EBADRECORD',
    'EAGAIN'
  ].includes(code)
    ? code
    : 'EUNKNOWN';
};

// Deletes the builds of `os` that are not `keep`, the current one, and that
// no snapshot or VM runs on, and what builds that stopped halfway left
// behind. `vmDirs` are more dirs of one VM each, such as a RUN_DIR.
const pruneImages = async ({ dataDir, os, keep, vmDirs = [] }) => {
  const { snapshots, machines, run: runDir, images: imagesRoot } = vmLayout(dataDir);
  const { images } = osLayout(dataDir, os);
  const root = path.dirname(imagesRoot);
  let category = 'builds';
  const unused = [];
  try {
    const builds = (await listEntries(images, false))?.sort();
    if (!builds?.length) return [];
    const used = new Set();
    const seen = new Set();
    const protectImage = async (image, allowMissing) => {
      if (seen.has(image)) return;
      if (path.resolve(image) !== image) throw scanError('ESYMLINK');
      const present = await plainPath(image, root).catch(ignoreMissing);
      const build = path.dirname(image);
      const osRoot = path.dirname(build);
      if (path.dirname(osRoot) !== imagesRoot) throw scanError('EBADRECORD');
      if (!present) {
        if (
          allowMissing &&
          (osRoot !== images || !builds.includes(path.basename(build))) &&
          !(await lstat(build).catch(ignoreMissing)) &&
          (await plainPath(osRoot, root))
        )
          return;
        throw scanError('ENOENT');
      }
      const entries = await readdir(build, { withFileTypes: true });
      if (entries.some((entry) => entry.isSymbolicLink())) throw scanError('ESYMLINK');
      const { kernel, initrd } = imageFiles(image);
      await plainPath(kernel, root).catch(ignoreMissing);
      await plainPath(initrd, root).catch(ignoreMissing);
      seen.add(image);
      used.add(build);
    };
    if (keep) await protectImage(keep, false);
    const roots = [
      { dir: snapshots, category: 'snapshots', children: true },
      { dir: machines, category: 'machines', children: true },
      { dir: runDir, category: 'run', children: false },
      ...vmDirs.map((dir) => ({ dir, category: 'custom', children: false }))
    ];
    const listings = [];
    for (const root of roots) {
      category = root.category;
      const entries = await listEntries(root.dir, true);
      listings.push(entries?.map(({ name }) => name).sort());
      if (!entries) continue;
      const dirs = root.children
        ? entries
            .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
            .map(({ name }) => path.join(root.dir, name))
        : [root.dir];
      for (const dir of dirs) {
        const dirInfo = await lstat(dir);
        if (dirInfo.isSymbolicLink()) await realpath(dir);
        const record = path.join(dir, 'machine.json');
        const info = await lstat(record).catch(ignoreMissing);
        if (!info) {
          if (root.children && (await isAbandonedStage(dir, dirInfo, root.dir, snapshots, machines))) continue;
          throw scanError('ENOENT');
        }
        if (info.isSymbolicLink()) await realpath(record);
        await protectImage(imagePath(await readRecord(record)), true);
      }
    }
    category = 'builds';
    for (const name of builds) {
      const builder = /^\.tmp-(\d+)$/.exec(name);
      const candidate = path.join(images, name);
      if (used.has(candidate)) continue;
      if (builder) {
        if (isAlive(Number(builder[1])) || !(await lstat(candidate)).isDirectory()) continue;
        const entries = await readdir(candidate, { withFileTypes: true });
        if (
          entries.some((entry) => {
            if (entry.name === 'chromium.qcow2' && entry.isFile()) return false;
            return entry.name === 'qemu.pid' || hasVmArtifact(entry);
          })
        )
          throw scanError('EBADRECORD');
      }
      unused.push(candidate);
    }
    if (!unused.length) return [];
    if (!sameNames(builds, (await listEntries(images, false))?.sort())) throw scanError('EAGAIN');
    for (const [index, root] of roots.entries()) {
      category = root.category;
      if (!sameNames(listings[index], (await listEntries(root.dir, false))?.sort())) throw scanError('EAGAIN');
    }
  } catch (error) {
    const code = safeErrorCode(error);
    consola.error('QEMU image scan incomplete. All builds were kept.', {
      ...LOG_ATTRIBUTES,
      'rb.scan_root': category,
      'error.type': code,
      ...(code === 'ESYMLINK' ? { 'rb.scan_reason': 'symlink in build layout' } : {})
    });
    return [];
  }
  for (const dir of unused) await rm(dir, { recursive: true, force: true });
  consola.info(`QEMU removed ${unused.length} image build(s) that no VM uses`, LOG_ATTRIBUTES);
  return unused;
};

// A VM resumes only on the very image files it started on; on others, its
// disk would no longer match.
const checkImage = async (machine) => {
  for (const file of Object.values(imageFiles(machine.image))) {
    await access(file).catch(() => {
      throw new Error(`its image file ${file} is gone`);
    });
  }
  if (machine.imageStamp && (await fileStamp(machine.image)) !== machine.imageStamp) {
    throw new Error(`its image ${machine.image} has changed since it started`);
  }
};

export { checkImage, fileStamp, hasImageFiles, pruneImages };
