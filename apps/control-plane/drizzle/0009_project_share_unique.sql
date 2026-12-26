-- 0009_project_share_unique.sql — 项目分享按 (项目, 被分享类型, 被分享对象) 唯一
-- 先清理历史重复记录（保留 id 最小的一条），再加唯一索引；可重复执行。

DELETE FROM project_shares a
USING project_shares b
WHERE a.project_id = b.project_id
  AND a.grantee_type = b.grantee_type
  AND a.grantee_id = b.grantee_id
  AND a.id > b.id;

CREATE UNIQUE INDEX IF NOT EXISTS project_shares_unique_idx
  ON project_shares (project_id, grantee_type, grantee_id);
