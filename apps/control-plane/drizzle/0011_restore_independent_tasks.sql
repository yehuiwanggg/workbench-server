-- Recover independent snapshots removed by earlier versions of 0010.
INSERT INTO tasks (workbench_id, task_id, user_id, session_id, project, title, state, summary, evidence, last_event_id, updated_at)
SELECT DISTINCT ON (workbench_id, task_id)
  workbench_id, task_id, user_id, session_id, project, title, state, summary, data, event_id, created_at
FROM task_events
WHERE session_id = ''
  AND NOT EXISTS (
    SELECT 1 FROM tasks t WHERE t.workbench_id = task_events.workbench_id AND t.task_id = task_events.task_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM task_events other WHERE other.workbench_id = task_events.workbench_id
      AND other.task_id = task_events.task_id AND other.session_id <> ''
  )
ORDER BY workbench_id, task_id, created_at DESC, seq DESC
ON CONFLICT (workbench_id, task_id) DO NOTHING;
