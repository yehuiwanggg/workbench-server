-- 0006_work_items.sql — 团队项目工作项（分配、提交、评审）
-- 可重复执行。

CREATE TABLE IF NOT EXISTS work_items (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  owner_org_id text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'todo',
  assignee_user_id text,
  created_by text NOT NULL,
  review_note text NOT NULL DEFAULT '',
  submitted_at timestamptz,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE INDEX IF NOT EXISTS work_items_project_idx ON work_items (project_id);
CREATE INDEX IF NOT EXISTS work_items_assignee_idx ON work_items (assignee_user_id);
