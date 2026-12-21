-- Last reported guest byte totals, so each report adds only what is new.
ALTER TABLE browser_instances ADD COLUMN net_rx_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE browser_instances ADD COLUMN net_tx_bytes bigint NOT NULL DEFAULT 0;

-- A report names the VM, not the row.
CREATE INDEX browser_instances_internal_browser_id_idx ON browser_instances (internal_browser_id)
  WHERE internal_browser_id <> '';

-- No foreign key to the browser, so its usage stays for billing after it is deleted.
CREATE TABLE browser_network_usage (
  browser_instance_id bigint NOT NULL,
  workspace_id bigint NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  -- The start of the minute, in milliseconds since the epoch.
  minute_timestamp bigint NOT NULL,
  rx_bytes bigint NOT NULL DEFAULT 0,
  tx_bytes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (browser_instance_id, minute_timestamp)
);

CREATE INDEX browser_network_usage_workspace_time_idx ON browser_network_usage (workspace_id, minute_timestamp);
