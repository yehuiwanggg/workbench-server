ALTER TABLE workbenches ADD COLUMN IF NOT EXISTS installation_id text;
CREATE UNIQUE INDEX IF NOT EXISTS workbenches_user_installation_uq
  ON workbenches (user_id, installation_id);
