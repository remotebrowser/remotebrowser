import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Each VM keeps its state in <VM_DATA_DIR>/machines/<browser-id>/. QEMU, and
// the logs, call it chromium-<browser-id>.

const BROWSER_VM_PREFIX = 'chromium-';
const MACHINE_PREP_PREFIX = '.machine-';

const createMachineDir = async (dir, machine) => {
  const parent = path.dirname(dir);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(path.join(parent, MACHINE_PREP_PREFIX));
  try {
    const record = path.join(temp, 'machine.json');
    await writeFile(`${record}.tmp`, JSON.stringify(machine));
    await rename(`${record}.tmp`, record);
    await rename(temp, dir);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
};

// Unreserved URL chars only: a browser id is a path segment and must never escape it.
const BROWSER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const isWellFormedBrowserId = (browserId) => typeof browserId === 'string' && BROWSER_ID_PATTERN.test(browserId);

const vmName = (browserId) => `${BROWSER_VM_PREFIX}${browserId}`;

const readPid = async (dir) => {
  const pid = Number.parseInt(await readFile(path.join(dir, 'qemu.pid'), 'utf8').catch(() => ''), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
};

// NaN when the file is missing or holds no number.
const readPort = async (dir, file) => Number.parseInt(await readFile(path.join(dir, file), 'utf8').catch(() => ''), 10);

export { createMachineDir, isWellFormedBrowserId, MACHINE_PREP_PREFIX, readPid, readPort, vmName };
