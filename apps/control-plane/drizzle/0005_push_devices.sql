-- 0005_push_devices.sql — 推送客户端标识（UniPush 等通道）
-- 可重复执行；同一 clientId 只归属最近登录的账号。

CREATE TABLE IF NOT EXISTS push_devices (
  client_id text PRIMARY KEY,
  user_id text NOT NULL,
  platform text NOT NULL DEFAULT 'android',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices (user_id);
