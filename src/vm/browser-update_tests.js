import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createVmClient } = await import('./client.js');

const ID = 'Qabc12345';
const UPDATED = '[ 2.0] browser-update[7]: remotebrowser: chromium updated from 1.0 to 2.0\n';
const CURRENT = '[ 2.0] browser-update[7]: remotebrowser: chromium 1.0 is up to date\n';
const finished = (result) => `[ 3.0] browser-update-cleanup[8]: remotebrowser: browser update finished: ${result}\n`;

const valueAfter = (args, flag) => args[args.indexOf(flag) + 1];

const suspendedVm = (dataDir, id, machine = {}) => {
  const build = path.join(dataDir, 'images', 'debian-13', 'x86_64-aaaa');
  mkdirSync(build, { recursive: true });
  for (const ext of ['qcow2', 'kernel', 'initrd']) {
    writeFileSync(path.join(build, `chromium.${ext}`), '');
  }
  const dir = path.join(dataDir, 'machines', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'overlay.qcow2'), 'old disk');
  writeFileSync(path.join(dir, 'suspended.state'), 'old state');
  writeFileSync(path.join(dir, 'cdp.log'), 'events');
  writeFileSync(
    path.join(dir, 'machine.json'),
    JSON.stringify({
      arch: 'x86_64',
      accel: 'kvm',
      image: path.join(build, 'chromium.qcow2'),
      memory: '2G',
      cpus: 2,
      updatesBrowser: true,
      ...machine
    })
  );
  return dir;
};

const setup = ({
  output = UPDATED + finished('success'),
  ids = [ID],
  machine = {},
  latest = { version: '2.0-1~deb13u1', files: [] },
  refreshPackages = async () => {},
  isAgentDown = false
} = {}) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'rb-update-tests-'));
  const dirs = ids.map((id) => suspendedVm(dataDir, id, machine));
  const alive = new Set();
  const open = new Set();
  const commands = [];
  const held = new Map();
  const hold = (dir) => {
    let release;
    held.set(dir, new Promise((resolve) => (release = resolve)));
    return release;
  };
  let port = 40000;
  const start = async (argv) => {
    const dir = path.dirname(valueAfter(argv, '-pidfile'));
    alive.add(dir);
    commands.push({ dir, command: 'start' });
    writeFileSync(path.join(dir, 'qemu.pid'), '4242\n');
    writeFileSync(path.join(dir, 'qmp.sock'), '');
    open.add(valueAfter(argv, '-netdev').match(/127\.0\.0\.1:(\d+)-/)[1]);
    return { pid: 4242, exited: new Promise(() => {}) };
  };
  const connectQmp = async (socketPath) => {
    const dir = path.dirname(socketPath);
    let file = '';
    return {
      execute: async (command, args) => {
        if (!alive.has(dir)) {
          throw new Error('closed');
        }
        commands.push({ dir, command, args });
        if (isAgentDown && dir.includes('updates') && command.startsWith('guest-')) {
          throw new Error('no answer');
        }
        if (command === 'query-status') {
          return { status: 'paused' };
        }
        if (command === 'guest-file-open') {
          file = args.path;
          return 1;
        }
        if (command === 'guest-file-write') {
          return { count: Buffer.from(args['buf-b64'], 'base64').length };
        }
        if (command === 'guest-file-close' && file.endsWith('/browser-update')) {
          writeFileSync(path.join(dir, 'overlay.qcow2'), 'new disk');
          appendFileSync(path.join(dir, 'console.log'), output);
        }
        if (command === 'migrate') {
          await held.get(dir);
          writeFileSync(args.uri.replace(/^file:/, ''), 'new state');
        }
        if (command === 'query-migrate') {
          return { status: 'completed' };
        }
        if (command === 'quit') {
          alive.delete(dir);
        }
        return {};
      },
      close: () => {}
    };
  };
  const create = () =>
    createVmClient({
      arch: 'x86_64',
      accel: 'kvm',
      dataDir,
      memory: '2G',
      cpus: 2,
      start,
      connectQmp,
      portOpen: async (value) => open.has(String(value)),
      freePort: async () => (port += 1),
      isAlive: async (_pid, dir) => alive.has(dir),
      kill: () => alive.forEach((dir) => dir.includes('updates') && alive.delete(dir)),
      stopGraceMs: 0,
      settleMs: 0,
      // Not installed, so the states stay readable here.
      zstd: 'no-such-zstd',
      packages: { latestPackages: () => latest, refreshPackages },
      runCommand: async () => ({ code: 0, stdout: 'none\n', stderr: '' })
    });
  const read = (file, dir = dirs[0]) => readFileSync(path.join(dir, file), 'utf8');
  const copies = () => (existsSync(path.join(dataDir, 'updates')) ? readdirSync(path.join(dataDir, 'updates')) : []);
  return {
    dataDir,
    dir: dirs[0],
    vm: create(),
    create,
    commands,
    alive,
    read,
    copies,
    hold,
    dirOf: (id) => path.join(dataDir, 'machines', id)
  };
};

const isUpdateStep = ({ dir, command }) => command === 'guest-file-close' && dir.includes('updates');

const until = async (check) => {
  while (!check()) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('an updated copy replaces the disk and memory of the suspended VM, and nothing else', async () => {
  const { vm, read, copies } = setup();
  assert.equal(await vm.updateSuspendedBrowser(ID), 'updated');
  assert.equal(read('overlay.qcow2'), 'new disk');
  assert.equal(read('suspended.state'), 'new state');
  assert.equal(read('cdp.log'), 'events');
  assert.deepEqual(copies(), []);
  assert.equal(await vm.browserIsSuspended(ID), true);
});

test('the copy has no network until it is paused to be saved', async () => {
  const { vm, commands } = setup();
  await vm.updateSuspendedBrowser(ID);
  const steps = commands
    .filter(({ command }) => ['set_link', 'cont', 'stop', 'migrate'].includes(command))
    .map(({ command, args }) => (command === 'set_link' ? `link ${args.up}` : command));
  assert.deepEqual(steps, ['link false', 'cont', 'stop', 'link true', 'stop', 'migrate']);
});

test('a browser that is up to date keeps its VM as it was, with its pages', async () => {
  const { vm, read, copies } = setup({ output: CURRENT + finished('success') });
  assert.equal(await vm.updateSuspendedBrowser(ID), 'current');
  assert.equal(read('overlay.qcow2'), 'old disk');
  assert.equal(read('suspended.state'), 'old state');
  assert.deepEqual(copies(), []);
});

test('a failed update keeps the VM as it was, and stops the copy', async () => {
  const { vm, read, copies, alive } = setup({ output: finished('exit-code') });
  await assert.rejects(vm.updateSuspendedBrowser(ID), /the update failed in the VM: exit-code/);
  assert.equal(read('overlay.qcow2'), 'old disk');
  assert.equal(read('suspended.state'), 'old state');
  assert.deepEqual(copies(), []);
  assert.equal(alive.size, 0);
});

test('a browser that has the newest version of the host needs no copy', async () => {
  const { vm, commands } = setup();
  assert.equal(await vm.updateSuspendedBrowser(ID, { app: 'chromium', version: '2.0' }), 'current');
  assert.deepEqual(commands, []);
});

test('a host that has no version yet makes no copy, and downloads nothing at a suspend', async () => {
  const refreshed = [];
  const { vm, commands } = setup({ latest: null, refreshPackages: async ({ app }) => refreshed.push(app) });
  assert.equal(vm.hasNewerBrowser({ app: 'chromium', version: '1.0' }), false);
  assert.equal(await vm.updateSuspendedBrowser(ID, { app: 'chromium', version: '1.0' }), 'current');
  assert.deepEqual(commands, []);
  assert.deepEqual(refreshed, []);
});

test('the host checks every browser, and a check waits for the update that reads its files', async () => {
  const refreshed = [];
  const { vm, commands } = setup({ output: '', refreshPackages: async ({ app }) => refreshed.push(app) });
  const update = vm.updateSuspendedBrowser(ID);
  await until(() => commands.some(isUpdateStep));
  const check = vm.refreshBrowsers();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(refreshed, []);
  await vm.resumeBrowser(ID);
  assert.equal(await update, 'cancelled');
  assert.equal(await check, true);
  assert.deepEqual(refreshed, ['chromium', 'chrome']);
});

test('a browser that cannot be downloaded does not stop the check of the others', async () => {
  const refreshed = [];
  const refreshPackages = async ({ app }) => {
    refreshed.push(app);
    if (app === 'chromium') throw new Error('no internet');
  };
  assert.equal(await setup({ refreshPackages }).vm.refreshBrowsers(), false);
  assert.deepEqual(refreshed, ['chromium', 'chrome']);
});

test('the host knows at the suspend whether it has a newer version', () => {
  const { vm } = setup();
  assert.equal(vm.hasNewerBrowser({ app: 'chromium', version: '1.0' }), true);
  assert.equal(vm.hasNewerBrowser({ app: 'chromium', version: '2.0' }), false);
});

test('a resume does not wait for a guest agent that does not answer', { timeout: 5000 }, async () => {
  const { vm, commands } = setup({ isAgentDown: true });
  const update = vm.updateSuspendedBrowser(ID);
  await until(() => commands.some(({ command }) => command === 'guest-set-time'));
  await vm.resumeBrowser(ID);
  assert.equal(await update, 'cancelled');
});

test('a resume does not wait for other suspends when the copy waits for them', async () => {
  const second = 'Qdef67890';
  const third = 'Qghi67890';
  const { vm, commands, hold, dirOf } = setup({ ids: [ID, second, third] });
  await vm.resumeBrowser(second);
  await vm.resumeBrowser(third);
  const release = hold(dirOf(second));
  const suspends = [vm.suspendBrowser(second), vm.suspendBrowser(third)];
  const update = vm.updateSuspendedBrowser(ID);
  await until(() => commands.some(isUpdateStep));
  // Long enough for the copy to reach the save.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const copy = commands.filter(({ dir }) => dir.includes('updates')).map(({ command }) => command);
  assert.deepEqual(copy.slice(-2), ['stop', 'set_link'], 'the copy waits paused, so no site sees it');
  await vm.resumeBrowser(ID);
  assert.equal(await update, 'cancelled');
  assert.equal(await vm.browserIsRunning(second), true, 'the other suspend still runs');
  release();
  await Promise.all(suspends);
});

test('a VM whose guest cannot update its browser is left alone', async () => {
  const { vm, commands } = setup({ machine: { updatesBrowser: undefined } });
  assert.equal(await vm.updateSuspendedBrowser(ID), 'unsupported');
  assert.deepEqual(commands, []);
});

test('a resume during an update drops the copy, and resumes the original', async () => {
  const { vm, dir, read, copies, commands } = setup({ output: '' });
  const update = vm.updateSuspendedBrowser(ID);
  await until(() => commands.some(isUpdateStep));
  await vm.resumeBrowser(ID);
  assert.equal(await update, 'cancelled');
  assert.equal(read('overlay.qcow2'), 'old disk');
  assert.deepEqual(copies(), []);
  assert.equal(commands.findLast(({ command }) => command === 'start').dir, dir);
  assert.equal(await vm.browserIsRunning(ID), true);
});

test('terminating a browser during its update removes the copy too', async () => {
  const { vm, dir, copies, commands, alive } = setup({ output: '' });
  const update = vm.updateSuspendedBrowser(ID);
  await until(() => commands.some(isUpdateStep));
  await vm.stopBrowser(ID);
  assert.equal(await update, 'cancelled');
  assert.equal(existsSync(dir), false);
  assert.deepEqual(copies(), []);
  assert.equal(alive.size, 0);
});

test('updates run one at a time, and one that waits can be cancelled at once', async () => {
  const second = 'Qdef67890';
  const { vm, commands } = setup({ output: '', ids: [ID, second] });
  const first = vm.updateSuspendedBrowser(ID);
  const waiting = vm.updateSuspendedBrowser(second);
  await until(() => commands.some(isUpdateStep));
  assert.equal(commands.filter(({ command }) => command === 'start').length, 1);
  await vm.resumeBrowser(second);
  assert.equal(await vm.browserIsRunning(second), true);
  await vm.resumeBrowser(ID);
  assert.deepEqual(await Promise.all([first, waiting]), ['cancelled', 'cancelled']);
});

test('a complete copy that an app stop left behind still replaces the original', async () => {
  const { dataDir, dir, create, read, copies } = setup();
  const copy = path.join(dataDir, 'updates', ID);
  mkdirSync(copy, { recursive: true });
  rmSync(path.join(dir, 'suspended.state'));
  writeFileSync(path.join(copy, 'ready'), '');
  writeFileSync(path.join(copy, 'suspended.state.zst'), 'new state');
  writeFileSync(path.join(dir, 'overlay.qcow2'), 'new disk');
  await create().recoverBrowserUpdates();
  assert.equal(read('overlay.qcow2'), 'new disk');
  assert.equal(read('suspended.state.zst'), 'new state');
  assert.deepEqual(copies(), []);
});

test('an incomplete copy that an app stop left behind is dropped, and its QEMU stopped', async () => {
  const { dataDir, create, read, copies, alive } = setup();
  const copy = path.join(dataDir, 'updates', ID);
  mkdirSync(copy, { recursive: true });
  writeFileSync(path.join(copy, 'overlay.qcow2'), 'half an update');
  writeFileSync(path.join(copy, 'qemu.pid'), '4242\n');
  alive.add(copy);
  await create().recoverBrowserUpdates();
  assert.equal(read('overlay.qcow2'), 'old disk');
  assert.equal(read('suspended.state'), 'old state');
  assert.deepEqual(copies(), []);
  assert.equal(alive.size, 0);
});

test('updateSuspendedBrowser refuses a bad id', async () => {
  await assert.rejects(setup().vm.updateSuspendedBrowser('a/../b'), /Invalid browser id/);
});
