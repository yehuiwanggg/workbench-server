-- 0008_work_item_comments.sql — 团队工作项评论
-- 可重复执行。

CREATE TABLE IF NOT EXISTS work_item_comments (
  id text PRIMARY KEY,
  work_item_id text NOT NULL,
  author_id text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS work_item_comments_item_idx ON work_item_comments (work_item_id);
