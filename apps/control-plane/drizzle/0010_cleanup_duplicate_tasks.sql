-- 0010_cleanup_duplicate_tasks.sql — 同一工作台+会话只保留最新一条任务快照
-- 清理历史上按 updatedAt 拼 taskId 留下的旧行；可重复执行。

DELETE FROM tasks a
USING tasks b
WHERE a.workbench_id = b.workbench_id
  AND a.session_id <> ''
  AND a.session_id = b.session_id
  AND a.task_id <> b.task_id
  AND (a.updated_at < b.updated_at OR (a.updated_at = b.updated_at AND a.task_id < b.task_id));
