import { constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { consola } from 'consola/basic';
import { DEFAULT_BROWSER_APP } from './browser-app.js';
import { loadableSuspendedState, removeSuspendedState } from './compress.js';
import { writeGuestFile } from './guest-file.js';
import { delay } from './host.js';
import { checkImage } from './image.js';
import { continueIncoming, setGuestClock } from './incoming.js';
import { machineOs } from './os.js';
import { SLOW_QMP_TIMEOUT_MS } from './qmp.js';
import { isWellFormedBrowserId, readPid, vmName } from './state.js';

// Updates the browser of a suspended VM, Chromium or Google Chrome, on a copy:
// the copy resumes, its guest installs the update (browser-update in
// vm/debian-13/files), and it is suspended again. Only then does it replace
// the original, so a failed update changes nothing, and a resume in the
// meantime just drops the copy.
//
// The copy is in <VM_DATA_DIR>/updates/<browser-id>/, not in machines/, so
// nothing takes it for a browser of its own.

const GUEST_UPDATE_FILE = '/etc/remotebrowser/browser-update';

// Written once the copy is complete. From then on the copy wins, also when the
// app stops halfway through replacing the original.
const READY_FILE = 'ready';

const OVERLAY = 'overlay.qcow2';
const SUSPENDED_STATES = ['suspended.state', 'suspended.state.zst'];

const OFFLINE_LINE = /browser-update\[\d+\]: remotebrowser: browser is offline/;
const CURRENT_LINE = /browser-update\[\d+\]: remotebrowser: \S+ (\S+) is up to date/;
const UPDATED_LINE = /browser-update\[\d+\]: remotebrowser: \S+ updated from \S+ to (\S+)/;
const FINISHED_LINE = /browser-update-cleanup\[\d+\]: remotebrowser: browser update finished: (\S+)/;

const OFFLINE_TIMEOUT_MS = 30000;
// A little longer than the guest gives itself (browser-update.service).
const UPDATE_TIMEOUT_MS = 6 * 60 * 1000;
const CONSOLE_POLL_MS = 200;

const LATEST_MAX_AGE_MS = 6 * 60 * 60 * 1000;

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
  suspendTimeoutMs,
  updateTimeoutMs = UPDATE_TIMEOUT_MS,
  zstd
}) => {
  /** @type {Map<string, {abort: AbortController, started: boolean, done: Promise<string>}>} */
  const jobs = new Map();
  // Each update runs one more VM, so they run one at a time.
  let queue = Promise.resolve();
  // The newest versions, by OS and browser. Only a guest can ask its package
  // sources, so every update that ran tells the next ones, which then need no
  // copy to find out that there is nothing to do.
  /** @type {Map<string, {version: string, foundAt: number}>} */
  const latest = new Map();

  const isLatest = (key, version) => {
    const found = latest.get(key);
    return found !== undefined && found.version === version && Date.now() - found.foundAt < LATEST_MAX_AGE_MS;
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

  const updateCopy = async ({ dir, name, machine, signal }) => {
    const incoming = await loadableSuspendedState(dir, { binary: zstd });
    signal.throwIfAborted();
    const { pid } = await startVm({ name, dir, machine, incoming, settle: true });
    signal.throwIfAborted();
    // No network until the guest keeps the browser off it. A site that saw the
    // copy could replace its cookies, and sign the original out.
    await withQmp(dir, async (qmp) => {
      await setNetwork(qmp, false);
      await continueIncoming(qmp, suspendTimeoutMs);
    });
    await removeSuspendedState(dir);
    // Before the download, as TLS needs the right time.
    await setGuestClock({ dir, name, connectQmp });
    signal.throwIfAborted();
    await writeGuestFile({ dir, file: GUEST_UPDATE_FILE, content: Buffer.from(`${Date.now()}\n`), connectQmp });
    await waitForConsole(dir, OFFLINE_LINE, OFFLINE_TIMEOUT_MS, signal);
    await withQmp(dir, (qmp) => setNetwork(qmp, true));

    const { match, text } = await waitForConsole(dir, FINISHED_LINE, updateTimeoutMs, signal);
    if (match[1] !== 'success') {
      throw new Error(`the update failed in the VM: ${match[1]}`);
    }
    const current = CURRENT_LINE.exec(text);
    if (current) {
      return { version: withoutRevision(current[1]), isNew: false };
    }
    // The browser is online again, and its save may have to wait. A site must
    // not replace its cookies while a resume can still drop the copy.
    await withQmp(dir, (qmp) => qmp.execute('stop'));
    await saveWhenIdle({ dir, pid, signal });
    return { version: withoutRevision(UPDATED_LINE.exec(text)?.[1] ?? ''), isNew: true };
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
      const key = `${machineOs(machine)}/${app}`;
      if (isLatest(key, version)) {
        return 'current';
      }
      await checkImage(machine);
      await copyVm(browserId);
      const updated = await updateCopy({ dir, name, machine, signal });
      if (updated.version) {
        latest.set(key, { version: updated.version, foundAt: Date.now() });
      }
      if (!updated.isNew) {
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
    job.done = queue.then(() => {
      job.started = true;
      return runUpdate({ browserId, app, version, signal: abort.signal });
    });
    queue = job.done.then(
      () => {},
      () => {}
    );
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

  return { updateBrowser, releaseBrowser, recoverUpdates };
};

export { createBrowserUpdater };
