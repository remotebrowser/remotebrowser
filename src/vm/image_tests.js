import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.PGLITE_DATA_DIR = 'memory://';

const { checkImage, fileStamp, pruneImages } = await import('./image.js');
const { consola } = await import('consola/basic');
consola.level = -999;

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'rb-image-tests-'));

// A build as buildImage leaves it, in images/<name>/.
const build = (imagesDir, name, content = name) => {
  const dir = path.join(imagesDir, name);
  mkdirSync(dir, { recursive: true });
  for (const ext of ['qcow2', 'kernel', 'initrd']) {
    writeFileSync(path.join(dir, `chromium.${ext}`), `${content} ${ext}`);
  }
  return path.join(dir, 'chromium.qcow2');
};

test('checkImage refuses an image file that is gone or changed', async () => {
  const image = build(path.join(tempDir(), 'images'), 'x86_64-aaaa', 'v1');
  const machine = { image, imageStamp: await fileStamp(image) };
  await checkImage(machine);
  writeFileSync(image, 'v1 qcow2, but longer');
  await assert.rejects(checkImage(machine), /has changed since it started/);
  await assert.rejects(checkImage({ image: path.join(path.dirname(image), 'missing.qcow2') }), /is gone/);
});

test('pruneImages keeps the current build, and those that the snapshot or a VM runs on', async () => {
  const dataDir = tempDir();
  const imagesDir = path.join(dataDir, 'images', 'debian-13');
  const builds = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => build(imagesDir, `x86_64-${name}`));
  // A prune never removes the builds of another OS.
  const other = build(path.join(dataDir, 'images', 'other-os'), 'x86_64-g');
  const runsOn = (dir, image) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ image }));
  };
  runsOn(path.join(dataDir, 'snapshots', 'debian-13'), builds[0]);
  runsOn(path.join(dataDir, 'machines', 'Qabc12345'), builds[1]);
  runsOn(path.join(dataDir, 'run'), builds[2]);
  const otherRun = path.join(tempDir(), 'run');
  runsOn(otherRun, builds[3]);
  // What a build that stopped halfway leaves behind; no process has this pid.
  mkdirSync(path.join(imagesDir, '.tmp-999999999'));

  const removed = await pruneImages({ dataDir, os: 'debian-13', keep: builds[4], vmDirs: [otherRun] });

  assert.deepEqual(removed.sort(), [path.join(imagesDir, '.tmp-999999999'), path.dirname(builds[5])].sort());
  assert.deepEqual(
    builds.map((image) => existsSync(image)),
    [true, true, true, true, true, false]
  );
  assert.equal(existsSync(other), true);
});

test('pruneImages leaves alone the build that is being made', async () => {
  const dataDir = tempDir();
  const temp = path.join(dataDir, 'images', 'debian-13', `.tmp-${process.pid}`);
  mkdirSync(temp, { recursive: true });
  assert.deepEqual(await pruneImages({ dataDir, os: 'debian-13' }), []);
  assert.equal(existsSync(temp), true);
});

const pruneFixture = (t) => {
  const dataDir = tempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const os = 'debian-13';
  const images = path.join(dataDir, 'images', os);
  const old = build(images, 'old');
  const keep = build(images, 'current');
  const vmDirs = [path.join(dataDir, 'local')];
  return { dataDir, os, images, old, keep, vmDirs, prune: () => pruneImages({ dataDir, os, keep, vmDirs }) };
};

const mockFs = (t, method, run) => {
  const original = fs[method];
  const mock = t.mock.method(fs, method, (...args) => run(original, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
};

for (const [name, category] of [
  ['run', 'run'],
  ['local', 'custom'],
  ['snapshots', 'snapshots'],
  ['machines', 'machines']
]) {
  test(`pruneImages keeps all builds when it cannot list ${name}`, async (t) => {
    const { dataDir, old, prune } = pruneFixture(t);
    const dir = path.join(dataDir, name);
    mkdirSync(dir);
    mockFs(t, 'readdir', (readdir, target, ...args) => {
      if (target === dir) throw Object.assign(new Error('Cannot list directory'), { code: 'EIO', path: dir });
      return readdir(target, ...args);
    });
    const error = t.mock.method(consola, 'error', () => {});
    assert.deepEqual(await prune(), []);
    assert.equal(existsSync(old), true);
    assert.equal(error.mock.callCount(), 1);
    assert.equal(error.mock.calls[0].arguments[1]['rb.scan_root'], category);
    assert.equal(error.mock.calls[0].arguments[1]['error.type'], 'EIO');
  });
}

for (const fault of ['unreadable', 'partial', 'missing', 'invalid']) {
  test(`pruneImages keeps all builds when a machine record is ${fault}`, async (t) => {
    const { dataDir, images, old, prune } = pruneFixture(t);
    const deadBuilder = path.join(images, '.tmp-999999999');
    const liveBuilder = path.join(images, `.tmp-${process.pid}`);
    const machine = path.join(dataDir, 'machines', 'browser', 'machine.json');
    mkdirSync(path.dirname(machine), { recursive: true });
    if (fault === 'unreadable') mkdirSync(machine);
    if (fault === 'partial') writeFileSync(machine, '{"image":');
    if (fault === 'invalid') writeFileSync(machine, '{}');
    mkdirSync(deadBuilder);
    mkdirSync(liveBuilder);
    const error = t.mock.method(consola, 'error', () => {});
    assert.deepEqual(await prune(), []);
    assert.equal(existsSync(old), true);
    assert.equal(existsSync(deadBuilder), true);
    assert.equal(existsSync(liveBuilder), true);
    assert.equal(error.mock.callCount(), 1);
    assert.equal(error.mock.calls[0].arguments[1]['rb.scan_root'], 'machines');
  });
}

test('pruneImages keeps all builds when a listed VM directory moves during the scan', async (t) => {
  const { dataDir, old, prune } = pruneFixture(t);
  const dir = path.join(dataDir, 'machines', 'browser');
  const machine = path.join(dir, 'machine.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(machine, JSON.stringify({ image: old }));
  mockFs(t, 'readFile', (readFile, target, ...args) => {
    if (target === machine) renameSync(dir, `${dir}-moved`);
    return readFile(target, ...args);
  });
  const error = t.mock.method(consola, 'error', () => {});
  assert.deepEqual(await prune(), []);
  assert.equal(existsSync(old), true);
  assert.equal(error.mock.callCount(), 1);
});

test('pruneImages accepts absent folders, an empty machines directory, and a snapshot log', async (t) => {
  const { dataDir, images, old, prune } = pruneFixture(t);
  const error = t.mock.method(consola, 'error', () => {});
  assert.deepEqual(await prune(), [path.dirname(old)]);
  build(images, 'old');
  mkdirSync(path.join(dataDir, 'machines'));
  mkdirSync(path.join(dataDir, 'snapshots'));
  writeFileSync(path.join(dataDir, 'snapshots', 'debian-13.failed.log'), 'Boot failed');
  assert.deepEqual(await prune(), [path.dirname(old)]);
  assert.equal(error.mock.callCount(), 0);
});

for (const link of [false, true]) {
  test(`pruneImages keeps the build of a .machine-* ${link ? 'symbolic link' : 'directory'}`, async (t) => {
    const { dataDir, images, old, prune } = pruneFixture(t);
    const machines = path.join(dataDir, 'machines');
    const local = path.join(machines, '.machine-local');
    const target = link ? path.join(dataDir, 'custom') : local;
    const unused = build(images, 'unused');
    mkdirSync(machines);
    mkdirSync(target);
    writeFileSync(path.join(target, 'machine.json'), JSON.stringify({ image: old }));
    if (link) symlinkSync(target, local);

    assert.deepEqual(await prune(), [path.dirname(unused)]);
    assert.equal(existsSync(old), true);
  });
}

test('pruneImages keeps all builds when a VM appears after the first listing', async (t) => {
  const { dataDir, images, old, keep, prune } = pruneFixture(t);
  const machines = path.join(dataDir, 'machines');
  const snapshot = path.join(dataDir, 'snapshots', 'debian-13');
  const unused = build(images, 'unused');
  mkdirSync(machines);
  mkdirSync(snapshot, { recursive: true });
  writeFileSync(path.join(snapshot, 'machine.json'), JSON.stringify({ image: keep }));
  mockFs(t, 'readdir', async (readdir, target, ...args) => {
    const entries = await readdir(target, ...args);
    if (target === machines && !entries.length) {
      const dir = path.join(machines, 'browser');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ image: old }));
    }
    return entries;
  });
  const error = t.mock.method(consola, 'error', () => {});
  assert.deepEqual(await prune(), []);
  assert.equal(existsSync(old), true);
  assert.equal(existsSync(keep), true);
  assert.equal(existsSync(unused), true);
  assert.equal(error.mock.callCount(), 1);
});

test('pruneImages keeps a build that appears during the scan', async (t) => {
  const { dataDir, images, old, prune } = pruneFixture(t);
  const snapshots = path.join(dataDir, 'snapshots');
  mkdirSync(snapshots);
  let published;
  mockFs(t, 'readdir', async (readdir, target, ...args) => {
    if (target === snapshots) published = build(images, 'published');
    return readdir(target, ...args);
  });
  assert.deepEqual(await prune(), []);
  assert.equal(existsSync(old), true);
  assert.equal(existsSync(published), true);
});

test('pruneImages reports invalid JSON without record text or the browser ID', async (t) => {
  const { dataDir, old, prune } = pruneFixture(t);
  const dir = path.join(dataDir, 'machines', 'PRIVATE_BROWSER_ID');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'machine.json'), 'SAMPLE_PRIVATE_TEXT');
  const error = t.mock.method(consola, 'error', () => {});
  const warn = t.mock.method(consola, 'warn', () => {});
  assert.deepEqual(await prune(), []);
  assert.equal(existsSync(old), true);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(error.mock.callCount(), 1);
  assert.equal(error.mock.calls[0].arguments[1]['error.type'], 'EBADRECORD');
  assert.doesNotMatch(JSON.stringify(error.mock.calls[0].arguments), /SAMPLE_PRIVATE_TEXT|PRIVATE_BROWSER_ID/);
});

test('pruneImages keeps all builds when a record read times out', async (t) => {
  const { dataDir, images, old, prune } = pruneFixture(t);
  const unused = build(images, 'unused');
  const dir = path.join(dataDir, 'machines', 'browser');
  const record = path.join(dir, 'machine.json');
  const reading = Promise.withResolvers();
  const pending = Promise.withResolvers();
  mkdirSync(dir, { recursive: true });
  writeFileSync(record, JSON.stringify({ image: old }));
  mockFs(t, 'readFile', (readFile, target, ...args) => {
    if (target !== record) return readFile(target, ...args);
    reading.resolve();
    return pending.promise;
  });
  const error = t.mock.method(consola, 'error', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = prune();
  await reading.promise;
  t.mock.timers.tick(5000);
  pending.resolve(JSON.stringify({ image: old }));
  assert.deepEqual(await result, []);
  assert.equal(existsSync(unused), true);
  assert.equal(error.mock.callCount(), 1);
  assert.equal(error.mock.calls[0].arguments[1]['error.type'], 'ETIMEDOUT');
});

for (const kind of ['a dangling record link', 'a dangling directory link', 'an empty preparation directory']) {
  test(`pruneImages stops at ${kind}`, async (t) => {
    const { dataDir, old, prune } = pruneFixture(t);
    const machines = path.join(dataDir, 'machines');
    const dir = path.join(machines, '.machine-local');
    mkdirSync(machines);
    if (kind === 'a dangling directory link') symlinkSync('missing', dir);
    else mkdirSync(dir);
    if (kind === 'a dangling record link') symlinkSync('missing', path.join(dir, 'machine.json'));
    const error = t.mock.method(consola, 'error', () => {});
    assert.deepEqual(await prune(), []);
    assert.equal(existsSync(old), true);
    assert.equal(error.mock.callCount(), 1);
  });
}

for (const [name, area, age, artifact, skip] of [
  ['debian-13.new.999999999', 'snapshots', 2, '', true],
  ['debian-13.new.999999999', 'snapshots', 2, 'overlay.qcow2', false],
  ['debian-13.new.999999999', 'snapshots', 0, '', false],
  [`debian-13.new.${process.pid}`, 'snapshots', 25, '', true],
  ['debian-13.new.999999999', 'snapshots', 25, 'overlay.qcow2', true],
  ['debian-13.new.999999999', 'snapshots', 25, 'qmp.sock', true],
  [`debian-13.new.${process.pid}`, 'snapshots', 25, 'overlay.qcow2', false],
  ['debian-13.new.999999999', 'snapshots', 25, 'qemu.pid', true],
  ['browser.new.999999999', 'machines', 25, 'overlay.qcow2', false],
  ['browser.new.999999999', 'machines', 25, 'qmp.sock', false],
  ['.machine-example', 'snapshots', 25, 'overlay.qcow2', false],
  ['browser.new.999999999', 'machines', 2, 'suspended.state.zst', false],
  ['.tmp-999999999', 'machines', 2, 'suspended.state.zst', false],
  ['.machine-example', 'machines', 1, '', true],
  ['.machine-example', 'machines', 1, 'qemu.pid', false],
  ['.machine-example', 'machines', 0, '', false],
  ['.machine-example', 'snapshots', 1, '', false]
]) {
  test(`pruneImages checks ${area}/${name} at ${age} hours with ${artifact || 'no VM artifact'}`, async (t) => {
    const { dataDir, old, prune } = pruneFixture(t);
    const dir = path.join(dataDir, area, name);
    mkdirSync(dir, { recursive: true });
    if (artifact) writeFileSync(path.join(dir, artifact), '999999999');
    const mtime = new Date(Date.now() - age * 3600000);
    utimesSync(dir, mtime, mtime);
    const error = t.mock.method(consola, 'error', () => {});
    assert.deepEqual(await prune(), skip ? [path.dirname(old)] : []);
    assert.equal(existsSync(old), !skip);
    assert.equal(error.mock.callCount(), skip ? 0 : 1);
  });
}

test('pruneImages ignores a record for a missing build and keeps the live build', async (t) => {
  const { dataDir, images, old, prune } = pruneFixture(t);
  const unused = build(images, 'unused');
  for (const [name, image] of [
    ['missing', path.join(images, 'gone', 'chromium.qcow2')],
    ['live', old]
  ]) {
    const dir = path.join(dataDir, 'machines', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ image }));
  }
  assert.deepEqual(await prune(), [path.dirname(unused)]);
  await checkImage({ image: old });
});

const symlinkCases = {
  'a link in a parent directory of the disk': ({ images, old }) => {
    const middle = build(images, 'middle');
    const dir = path.join(images, 'via');
    symlinkSync(path.dirname(middle), dir);
    return path.join(dir, path.basename(old));
  },
  'an alias of the build directory': ({ dataDir, old }) => {
    const alias = path.join(dataDir, 'alias');
    symlinkSync(path.dirname(old), alias);
    return path.join(alias, path.basename(old));
  },
  'a disk link': ({ old, keep }) => {
    rmSync(old);
    symlinkSync(keep, old);
    return old;
  },
  'a kernel link': ({ old, keep }) => {
    const file = path.join(path.dirname(old), 'chromium.kernel');
    rmSync(file);
    symlinkSync(keep.replace(/\.qcow2$/, '.kernel'), file);
    return old;
  },
  'an initrd link': ({ old, keep }) => {
    const file = path.join(path.dirname(old), 'chromium.initrd');
    rmSync(file);
    symlinkSync(keep.replace(/\.qcow2$/, '.initrd'), file);
    return old;
  },
  'a link inside the build directory': ({ old }) => {
    symlinkSync('chromium.qcow2', path.join(path.dirname(old), 'extra'));
    return old;
  },
  'a middle directory link used by the disk': ({ images, old }) => {
    const middle = build(images, 'middle');
    const base = path.join(path.dirname(middle), 'base');
    symlinkSync('../current', base);
    rmSync(old);
    symlinkSync('../middle/base/chromium.qcow2', old);
    return old;
  },
  'a record that points through the middle directory link': ({ images, old }) => {
    const middle = build(images, 'middle');
    symlinkSync('../current', path.join(path.dirname(middle), 'base'));
    return path.join(path.dirname(middle), 'base', 'chromium.qcow2');
  }
};

for (const [name, setup] of Object.entries(symlinkCases)) {
  test(`pruneImages keeps all builds for ${name}`, async (t) => {
    const fixture = pruneFixture(t);
    const unused = build(fixture.images, 'unused');
    const image = setup(fixture);
    const dir = path.join(fixture.dataDir, 'machines', 'browser');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ image }));
    const error = t.mock.method(consola, 'error', () => {});
    assert.deepEqual(await fixture.prune(), []);
    assert.equal(existsSync(unused), true);
    assert.equal(existsSync(fixture.old), true);
    assert.equal(error.mock.callCount(), 1);
    assert.equal(error.mock.calls[0].arguments[1]['error.type'], 'ESYMLINK');
    assert.equal(error.mock.calls[0].arguments[1]['rb.scan_reason'], 'symlink in build layout');
  });
}

test('pruneImages keeps all builds when the current build has a link', async (t) => {
  const { images, keep, old, prune } = pruneFixture(t);
  const unused = build(images, 'unused');
  symlinkSync('chromium.qcow2', path.join(path.dirname(keep), 'extra'));
  const error = t.mock.method(consola, 'error', () => {});
  assert.deepEqual(await prune(), []);
  assert.equal(existsSync(unused), true);
  assert.equal(existsSync(old), true);
  assert.equal(error.mock.calls[0].arguments[1]['error.type'], 'ESYMLINK');
});

test('pruneImages works when the data directory is behind a symbolic link', async (t) => {
  const base = tempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(path.join(base, 'real'));
  symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
  const dataDir = path.join(base, 'link', 'data');
  const images = path.join(dataDir, 'images', 'debian-13');
  const keep = build(images, 'current');
  const used = build(images, 'used');
  const unused = build(images, 'unused');
  const dir = path.join(dataDir, 'machines', 'browser');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ image: used }));
  const removed = await pruneImages({ dataDir, os: 'debian-13', keep });
  assert.deepEqual(removed, [path.dirname(unused)]);
  assert.equal(existsSync(used), true);
});

test('pruneImages accepts a current build that has only the disk file', async (t) => {
  const { images, old, keep, prune } = pruneFixture(t);
  const unused = build(images, 'unused');
  rmSync(path.join(path.dirname(keep), 'chromium.kernel'));
  rmSync(path.join(path.dirname(keep), 'chromium.initrd'));
  assert.deepEqual(new Set(await prune()), new Set([path.dirname(old), path.dirname(unused)]));
  assert.equal(existsSync(keep), true);
});
