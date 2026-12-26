-- 0004_tasks_events.sql — 任务快照与任务事件流（P1 任务管理）
-- 可重复执行；服务端只存摘要和证据字段，不存会话正文/代码。

CREATE TABLE IF NOT EXISTS tasks (
  workbench_id text NOT NULL,
  task_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL DEFAULT '',
  project text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  state text NOT NULL,
  summary text NOT NULL DEFAULT '',
  evidence jsonb,
  last_event_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workbench_id, task_id)
);
CREATE INDEX IF NOT EXISTS tasks_user_idx ON tasks (user_id);
CREATE INDEX IF NOT EXISTS tasks_user_updated_idx ON tasks (user_id, updated_at);

CREATE TABLE IF NOT EXISTS task_events (
  seq serial PRIMARY KEY,
  workbench_id text NOT NULL,
  user_id text NOT NULL,
  event_id text NOT NULL,
  task_id text NOT NULL,
  session_id text NOT NULL DEFAULT '',
  project text NOT NULL DEFAULT '',
  type text NOT NULL DEFAULT 'state',
  state text NOT NULL,
  title text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  data jsonb,
  created_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS task_events_workbench_event_uq ON task_events (workbench_id, event_id);
CREATE INDEX IF NOT EXISTS task_events_user_seq_idx ON task_events (user_id, seq);
CREATE INDEX IF NOT EXISTS task_events_workbench_idx ON task_events (workbench_id);
