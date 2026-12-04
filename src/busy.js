export const busy = new Set();

export const busyWait = { timeout: 12000, step: 100 };

export const isBrowserBusy = (internalBrowserId) => busy.has(internalBrowserId);

export const waitUntilFree = async (internalBrowserId) => {
  const deadline = Date.now() + busyWait.timeout;
  while (busy.has(internalBrowserId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, busyWait.step));
  }
  return !busy.has(internalBrowserId);
};
