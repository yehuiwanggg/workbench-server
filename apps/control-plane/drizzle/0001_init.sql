-- 0001_init.sql — 控制面初始表结构（对应 docs/手机远程架构设计-2026-12-09.md §11.1 / §15.3）
-- 只建表与索引，不写业务数据；所有语句可重复执行。

CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  username text NOT NULL,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  email text,
  phone text,
  instance_role text NOT NULL DEFAULT 'member',
  status text NOT NULL DEFAULT 'active',
  failed_login_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_uq ON users (username);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (email);
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_uq ON users (phone);

CREATE TABLE IF NOT EXISTS orgs (
  id text PRIMARY KEY,
  type text NOT NULL,
  name text NOT NULL,
  parent_id text,
  owner_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memberships (
  user_id text NOT NULL,
  org_id text NOT NULL,
  role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, org_id)
);

CREATE TABLE IF NOT EXISTS workbenches (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  public_key text NOT NULL,
  secret_hash text NOT NULL,
  version text,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workbenches_user_idx ON workbenches (user_id);

CREATE TABLE IF NOT EXISTS devices (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  public_key text NOT NULL,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS devices_user_idx ON devices (user_id);

CREATE TABLE IF NOT EXISTS grants (
  id text PRIMARY KEY,
  device_id text NOT NULL,
  workbench_id text NOT NULL,
  scopes jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS grants_workbench_idx ON grants (workbench_id);
CREATE UNIQUE INDEX IF NOT EXISTS grants_device_workbench_uq ON grants (device_id, workbench_id);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  token_hash text NOT NULL,
  device_label text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS refresh_tokens_hash_uq ON refresh_tokens (token_hash);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens (user_id);

CREATE TABLE IF NOT EXISTS pairings (
  id text PRIMARY KEY,
  workbench_id text NOT NULL,
  user_id text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  locked_until timestamptz,
  device_id text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE INDEX IF NOT EXISTS pairings_workbench_idx ON pairings (workbench_id);

CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id text PRIMARY KEY,
  actor_id text,
  org_id text,
  action text NOT NULL,
  target_type text,
  target_id text,
  meta jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs (created_at);

CREATE TABLE IF NOT EXISTS projects (
  id text PRIMARY KEY,
  owner_org_id text NOT NULL,
  name text NOT NULL,
  git_url text NOT NULL,
  default_branch text NOT NULL DEFAULT 'main',
  visibility text NOT NULL DEFAULT 'private',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);

CREATE TABLE IF NOT EXISTS project_shares (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  grantee_type text NOT NULL,
  grantee_id text NOT NULL,
  role text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
