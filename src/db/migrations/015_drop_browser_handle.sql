-- The relay now checks the session cookie or an API key, so a browser no
-- longer needs a secret name. Its index goes with the column.
ALTER TABLE browser_instances DROP COLUMN browser_handle;
