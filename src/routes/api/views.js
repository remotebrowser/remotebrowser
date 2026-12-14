// A browser that is starting is listed too, so a launch shows up right away.
const LISTED_STATUSES = new Set(['starting', 'running']);

const describeBrowser = ({ publicId, status, browserDescription, os, creationTimestamp, tags }) => ({
  browser_id: publicId,
  status,
  description: browserDescription,
  os,
  creation_timestamp: creationTimestamp,
  tags
});

// Secrets in the stored config are masked already.
const configResponse = (browser, config) => ({ browser_id: browser.publicId, proxy: config?.proxy ?? null });

export { LISTED_STATUSES, configResponse, describeBrowser };
