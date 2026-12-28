import { constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { consola } from 'consola/basic';
import { BROWSER_APPS, DEFAULT_BROWSER_APP } from './browser-app.js';
import { loadableSuspendedState, removeSuspendedState } from './compress.js';
import { sendGuestFile, writeGuestFile } from './guest-file.js';
import { delay } from './host.js';
import { checkImage } from './image.js';
import { continueIncoming, setGuestClock } from './incoming.js';
import { SLOW_QMP_TIMEOUT_MS } from './qmp.js';
import { isWellFormedBrowserId, readPid, vmName } from './state.js';

// Updates the browser of a suspended VM, Chromium or Google Chrome, on a copy:
// the copy resumes, its guest installs the packages that the host sends
// (browser-packages.js, and browser-update in vm/debian-13/files), and it is
// suspended again. Only then does it replace the original, so a failed update
// changes nothing, and a resume in the meantime just drops the copy.
//
// The copy is in <VM_DATA_DIR>/updates/<browser-id>/, not in machines/, so
// nothing takes it for a browser of its own.

const GUEST_UPDATE_FILE = '/etc/remotebrowser/browser-update';
const GUEST_PACKAGES_DIR = '/var/cache/browser-update';

// Written once the copy is complete. From then on the copy wins, also when the
// app stops halfway through replacing the original.
const READY_FILE = 'ready';

const OVERLAY = 'overlay.qcow2';
const SUSPENDED_STATES = ['suspended.state', 'suspended.state.zst'];

const CURRENT_LINE = /browser-update\[\d+\]: remotebrowser: \S+ \S+ is up to date/;
const FINISHED_LINE = /browser-update-cleanup\[\d+\]: remotebrowser: browser update finished: (\S+)/;

// A little longer than the guest gives itself (browser-update.service).
const UPDATE_TIMEOUT_MS = 6 * 60 * 1000;
const CONSOLE_POLL_MS = 200;

// Debian's 156.0.8078.159-1~deb13u1 is 156.0.8078.159 to the browser itself.
const withoutRevision = (version) => version.replace(/-[^-]*$/, '');

const exists = (file) =>
  stat(file).then(
    () => true,
    () => false
  );

const logAttributes = (browserId) => ({
  'event.domain': 'qemu',
  'rb.runtime': 'qemu',
  'rb.browser_id': browserId
});

const createBrowserUpdater = ({
  updatesDir,
  vmDir,
  isAlive,
  kill,
  connectQmp,
  startVm,
  waitForExit,
  browserIsSuspended,
  saveWhenIdle,
  packages,
  suspendTimeoutMs,
  updateTimeoutMs = UPDATE_TIMEOUT_MS,
  zstd
}) => {
  /** @type {Map<string, {abort: AbortController, started: boolean, done: Promise<string>}>} */
  const jobs = new Map();
  // Each update runs one more VM, so they run one at a time.
  let queue = Promise.resolve();

  const enqueue = (run) => {
    const done = queue.then(run);
    queue = done.then(
      () => {},
      () => {}
    );
    return done;
  };

  const newerPackages = ({ app, arch, version }) => {
    const latest = packages.latestPackages({ app, arch });
    return latest && withoutRevision(latest.version) !== version ? latest : null;
  };

  // The host asks for new versions by itself, so a suspend never waits for a
  // download. It takes its turn with the updates, which read the same files.
  /** @returns {Promise<boolean>} whether every browser could be checked */
  const refreshBrowsers = async (arch) => {
    let isComplete = true;
    for (const app of Object.keys(BROWSER_APPS)) {
      try {
        await enqueue(() => packages.refreshPackages({ app, arch }));
      } catch (error) {
        isComplete = false;
        consola.warn(`QEMU unable to get the newest ${BROWSER_APPS[app].label}`, {
          'event.domain': 'qemu',
          'error.type': error instanceof Error ? error.message : String(error)
        });
      }
    }
    return isComplete;
  };

  const copyDir = (browserId) => path.join(updatesDir, browserId);

  const stopCopy = async (dir) => {
    const pid = await readPid(dir);
    if (pid !== null && (await isAlive(pid, dir))) {
      kill(pid, 'SIGKILL');
      await waitForExit(pid, dir);
    }
  };

  const dropCopy = async (dir) => {
    await stopCopy(dir);
    await rm(dir, { recursive: true, force: true });
  };

  // Every step can run again, so a replacement that stopped halfway is
  // finished by the next call.
  const replaceOriginal = async (browserId) => {
    const from = copyDir(browserId);
    const to = vmDir(browserId);
    if (await exists(path.join(from, OVERLAY))) {
      await removeSuspendedState(to);
      await rename(path.join(from, OVERLAY), path.join(to, OVERLAY));
    }
    for (const file of SUSPENDED_STATES) {
      if (await exists(path.join(from, file))) {
        await rename(path.join(from, file), path.join(to, file));
      }
    }
    await rm(from, { recursive: true, force: true });
  };

  const settleCopy = async (browserId) => {
    const dir = copyDir(browserId);
    if ((await exists(path.join(dir, READY_FILE))) && (await exists(vmDir(browserId)))) {
      await replaceOriginal(browserId);
    } else {
      await dropCopy(dir);
    }
  };

  const copyVm = async (browserId) => {
    const from = vmDir(browserId);
    const to = copyDir(browserId);
    await rm(to, { recursive: true, force: true });
    await mkdir(to, { recursive: true, mode: 0o700 });
    for (const file of [OVERLAY, 'machine.json', ...SUSPENDED_STATES]) {
      if (await exists(path.join(from, file))) {
        await copyFile(path.join(from, file), path.join(to, file), fsConstants.COPYFILE_FICLONE);
      }
    }
  };

  const waitForConsole = async (dir, line, timeoutMs, signal) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const text = await readFile(path.join(dir, 'console.log'), 'utf8').catch(() => '');
      const match = line.exec(text);
      if (match) {
        return { match, text };
      }
      const pid = await readPid(dir);
      if (pid === null || !(await isAlive(pid, dir))) {
        throw new Error('the VM stopped during the update');
      }
      await delay(CONSOLE_POLL_MS);
    }
    throw new Error('the VM did not finish the update in time');
  };

  const withQmp = async (dir, use) => {
    const qmp = await connectQmp(path.join(dir, 'qmp.sock'), { timeoutMs: SLOW_QMP_TIMEOUT_MS });
    try {
      return await use(qmp);
    } finally {
      qmp.close();
    }
  };

  const setNetwork = (qmp, up) => qmp.execute('set_link', { name: 'net0', up });

  const updateCopy = async ({ dir, name, machine, files, signal }) => {
    const incoming = await loadableSuspendedState(dir, { binary: zstd });
    signal.throwIfAborted();
    const { pid } = await startVm({ name, dir, machine, incoming, settle: true });
    signal.throwIfAborted();
    // A site that saw the copy could replace its cookies, and sign the
    // original out, so the copy has no network until it is paused to be saved.
    await withQmp(dir, async (qmp) => {
      await setNetwork(qmp, false);
      await continueIncoming(qmp, suspendTimeoutMs);
    });
    await removeSuspendedState(dir);
    // Before the install, as apt checks how old the package index is.
    await setGuestClock({ dir, name, connectQmp, signal });
    signal.throwIfAborted();
    for (const [index, { source }] of files.entries()) {
      await sendGuestFile({ dir, source, file: `${GUEST_PACKAGES_DIR}/${index + 1}`, connectQmp, signal });
    }
    const list = files.map((file) => `${file.path}\n`).join('');
    await writeGuestFile({ dir, file: `${GUEST_PACKAGES_DIR}/files`, content: Buffer.from(list), connectQmp, signal });
    await writeGuestFile({ dir, file: GUEST_UPDATE_FILE, content: Buffer.from(`${Date.now()}\n`), connectQmp, signal });

    const { match, text } = await waitForConsole(dir, FINISHED_LINE, updateTimeoutMs, signal);
    if (match[1] !== 'success') {
      throw new Error(`the update failed in the VM: ${match[1]}`);
    }
    if (CURRENT_LINE.test(text)) {
      return false;
    }
    // The saved state includes the network link, which the resumed VM needs.
    await withQmp(dir, async (qmp) => {
      await qmp.execute('stop');
      await setNetwork(qmp, true);
    });
    await saveWhenIdle({ dir, pid, signal });
    return true;
  };

  const runUpdate = async ({ browserId, app, version, signal }) => {
    const dir = copyDir(browserId);
    const name = vmName(browserId);
    const stopOnAbort = () => void stopCopy(dir).catch(() => {});
    signal.addEventListener('abort', stopOnAbort);
    try {
      signal.throwIfAborted();
      if (!(await browserIsSuspended(browserId))) {
        return 'cancelled';
      }
      const machine = JSON.parse(await readFile(path.join(vmDir(browserId), 'machine.json'), 'utf8'));
      if (!machine.updatesBrowser) {
        return 'unsupported';
      }
      const latest = newerPackages({ app, arch: machine.arch, version });
      if (!latest) {
        return 'current';
      }
      await checkImage(machine);
      await copyVm(browserId);
      const isUpdated = await updateCopy({ dir, name, machine, files: latest.files, signal });
      if (!isUpdated) {
        return 'current';
      }
      signal.throwIfAborted();
      await writeFile(path.join(dir, READY_FILE), '');
      return 'updated';
    } catch (error) {
      if (signal.aborted) {
        return 'cancelled';
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', stopOnAbort);
      await settleCopy(browserId);
    }
  };

  /**
   * @param {string} browserId
   * @param {{app?: string, version?: string}} [running]
   * @returns {Promise<'updated' | 'current' | 'unsupported' | 'cancelled'>}
   */
  const updateBrowser = async (browserId, { app = DEFAULT_BROWSER_APP, version } = {}) => {
    if (!isWellFormedBrowserId(browserId)) {
      throw new Error('Invalid browser id');
    }
    if (jobs.has(browserId)) {
      throw new Error(`${vmName(browserId)} is already being updated`);
    }
    const abort = new AbortController();
    const job = { abort, started: false, done: Promise.resolve('') };
    job.done = enqueue(() => {
      job.started = true;
      return runUpdate({ browserId, app, version, signal: abort.signal });
    });
    jobs.set(browserId, job);
    try {
      const outcome = await job.done;
      consola.log(`QEMU browser update of ${vmName(browserId)}: ${outcome}`, {
        ...logAttributes(browserId),
        'rb.browser_update': outcome
      });
      return outcome;
    } catch (error) {
      consola.warn(`QEMU unable to update the browser of ${vmName(browserId)}`, {
        ...logAttributes(browserId),
        'error.type': error instanceof Error ? error.message : String(error)
      });
      throw error;
    } finally {
      if (jobs.get(browserId) === job) {
        jobs.delete(browserId);
      }
    }
  };

  /** @param {string} browserId */
  const releaseBrowser = async (browserId) => {
    if (!isWellFormedBrowserId(browserId)) {
      return;
    }
    const job = jobs.get(browserId);
    if (!job) {
      await settleCopy(browserId);
      return;
    }
    job.abort.abort();
    // One that still waits its turn has no copy, so there is nothing to wait for.
    if (job.started) {
      await job.done.catch(() => {});
    } else {
      jobs.delete(browserId);
    }
  };

  const recoverUpdates = async () => {
    for (const browserId of (await readdir(updatesDir).catch(() => [])).filter(isWellFormedBrowserId)) {
      await settleCopy(browserId).catch((error) =>
        consola.warn(`QEMU unable to clean up the browser update of ${vmName(browserId)}`, {
          ...logAttributes(browserId),
          'error.type': error instanceof Error ? error.message : String(error)
        })
      );
    }
  };

  /** @param {{app: string, arch: string, version?: string}} running */
  const hasNewerBrowser = (running) => newerPackages(running) !== null;

  return { updateBrowser, releaseBrowser, recoverUpdates, refreshBrowsers, hasNewerBrowser };
};

export { createBrowserUpdater };
