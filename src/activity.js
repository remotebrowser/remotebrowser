import { consola } from 'consola/basic';
import { recordBrowserActivity } from './models/browsers.js';

const WRITE_INTERVAL_MS = 60_000;
const RETRY_INTERVAL_MS = 5_000;

const save = async (change) => {
  const saved = await recordBrowserActivity(change);
  if (saved.error) {
    consola.warn('Could not save the last activity time of a browser', {
      'event.domain': 'activity',
      'error.type': String(saved.error)
    });
  }
  return saved.data === true;
};

const openClientConnection = (browserInstanceId, now = Date.now()) => {
  let nextWrite = 0;
  let writing = false;
  const write = (at) => {
    writing = true;
    void save({ browserInstanceId, at }).then((saved) => {
      writing = false;
      nextWrite = at + (saved ? WRITE_INTERVAL_MS : RETRY_INTERVAL_MS);
    });
  };
  write(now);
  return {
    message: (at = Date.now()) => {
      if (!writing && at >= nextWrite) write(at);
    },
    close: ({ startedByClient, at = Date.now() }) => {
      if (startedByClient) void save({ browserInstanceId, at });
    }
  };
};

const touchBrowser = (browserInstanceId, now = Date.now()) =>
  save({ browserInstanceId, at: now, since: now - WRITE_INTERVAL_MS });

export { openClientConnection, touchBrowser };
