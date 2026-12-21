import { recordNetworkUsage } from './models/network-usage.js';

/**
 * Records the guest's net-usage events from cdp.log (see vm/linux/src/cdp-trace.c) and ignores the rest.
 * @param {string} browserId the VM's id, which is the browser's internal id
 * @param {Record<string, unknown> & {event: string, time: string}} event
 */
const recordGuestEvent = async (browserId, event, now = Date.now()) => {
  if (event.event !== 'net-usage') return;
  const time = Date.parse(event.time);
  // A guest clock ahead of ours would put bytes in a future minute; an old time is just a late read.
  const timestamp = Number.isFinite(time) && time <= now ? time : now;
  const result = await recordNetworkUsage({ internalBrowserId: browserId, rx: event.rx, tx: event.tx, timestamp });
  if (result.error) throw new Error(result.error);
};

export { recordGuestEvent };
