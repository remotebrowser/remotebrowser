ALTER TABLE browser_instances ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
