-- 0007_queued_tasks.sql — 离线任务队列（电脑离线时手机排队，上线后执行一次）
-- 可重复执行。

CREATE TABLE IF NOT EXISTS queued_tasks (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  workbench_id text NOT NULL,
  session_id text NOT NULL,
  prompt text NOT NULL,
  title text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  completed_at timestamptz,
  error text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS queued_tasks_workbench_status_idx ON queued_tasks (workbench_id, status);
CREATE INDEX IF NOT EXISTS queued_tasks_user_idx ON queued_tasks (user_id);
