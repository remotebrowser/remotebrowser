export const busy = new Set();

export const isBrowserBusy = (internalBrowserId) => busy.has(internalBrowserId);
