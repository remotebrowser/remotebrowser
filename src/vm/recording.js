import { writeGuestFile } from './guest-file.js';

// cdp-trace in the guest screencasts each tab while this file says "on".
const GUEST_RECORDING_FILE = '/etc/remotebrowser/recording';

/**
 * Turns the recording in the guest on or off.
 * @param {{dir: string, on: boolean, connectQmp: Function, attempts?: number}} params
 */
const writeGuestRecording = ({ dir, on, connectQmp, attempts }) =>
  writeGuestFile({
    dir,
    file: GUEST_RECORDING_FILE,
    content: Buffer.from(on ? 'on\n' : 'off\n'),
    connectQmp,
    attempts
  });

export { GUEST_RECORDING_FILE, writeGuestRecording };
