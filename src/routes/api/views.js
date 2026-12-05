// What the REST API and the MCP tools say about a browser, kept in one place
// so the two cannot drift apart.

// A browser that is starting is listed too, so a launch shows up right away.
const LISTED_STATUSES = new Set(['starting', 'running']);

const describeBrowser = ({ publicId, status, browserDescription, os, creationTimestamp }) => ({
  browser_id: publicId,
  status,
  description: browserDescription,
  os,
  creation_timestamp: creationTimestamp
});

export { LISTED_STATUSES, describeBrowser };
