import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { consola } from 'consola/basic';
import { withCdpSession } from '../cdp.js';

// One worker per browser, and the worker is the only thing that talks to that
// browser's CDP endpoint. It never touches the database: status crosses back
// to the master over postMessage, so the app keeps one pg pool. What the tabs
// do comes from cdp.log instead (src/vm/cdp.js), which sees every event.

// How long a worker gets to exit on its own before it is terminated.
const STOP_TIMEOUT = 2000;

/** Master side: one Worker per browser, reporting the status of its CDP connection. @returns {{internalBrowserId: string, stop: () => Promise<void>}} */
const createBrowserMonitor = ({ internalBrowserId, cdpUrl, onStatus = () => {}, onExit = () => {} }) => {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { cdpUrl }
  });

  worker.on('message', (message) => {
    if (!message || typeof message.type !== 'string') {
      return;
    }
    if (message.type === 'status') {
      onStatus({ state: message.state, error: message.error });
    }
  });
  worker.on('error', (error) => {
    consola.error('Browser monitor failed', {
      'event.domain': 'browser-monitor',
      'rb.browser_id': internalBrowserId,
      'error.type': String(error)
    });
  });
  // 'error' is always followed by 'exit'; report the exit once, from here.
  worker.on('exit', () => onExit());

  const exited = new Promise((resolve) => worker.once('exit', resolve));

  // Ask the worker to close its socket and exit; terminate() is only the
  // fallback for a worker that does not answer.
  let stopping = false;
  const stop = async () => {
    if (stopping) {
      await exited;
      return;
    }
    stopping = true;
    worker.postMessage({ type: 'stop' });
    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(resolve, STOP_TIMEOUT, 'timeout');
    });
    const outcome = await Promise.race([exited, timedOut]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      await worker.terminate();
    }
  };

  return { internalBrowserId, stop };
};

const runBrowserMonitor = async ({ cdpUrl }) => {
  let session;
  try {
    session = await withCdpSession(cdpUrl);
  } catch {
    parentPort.postMessage({ type: 'status', state: 'error', error: 'CONNECT_FAILED' });
    return;
  }
  const { socket, send } = session;
  // An unhandled 'error' event is fatal to the worker; the 'close' after it reports.
  socket.on('error', () => {});

  let stopped = false;

  parentPort.on('message', (message) => {
    if (message?.type !== 'stop') {
      return;
    }
    stopped = true;
    socket.terminate();
    parentPort.close();
  });

  socket.on('close', () => {
    if (stopped) {
      return;
    }
    parentPort.postMessage({ type: 'status', state: 'disconnected' });
    // Let the worker exit so the master restarts it.
    parentPort.close();
  });

  // An open socket alone does not prove the browser answers.
  try {
    await send('Browser.getVersion');
  } catch {
    socket.terminate();
    parentPort.postMessage({ type: 'status', state: 'error', error: 'NO_ANSWER' });
    parentPort.close();
    return;
  }
  parentPort.postMessage({ type: 'status', state: 'ready' });
};

// Runs inside the worker thread.
if (!isMainThread && parentPort) {
  runBrowserMonitor(workerData).catch((error) => {
    parentPort.postMessage({ type: 'status', state: 'error', error: String(error) });
    parentPort.close();
  });
}

export { createBrowserMonitor };
