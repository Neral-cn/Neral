-- 项目角色从 owner/member 扩展为 owner/admin/member。
-- SQLite 不能直接放宽 CHECK，因此重建 project_members；迁移运行期间外键检查关闭，
-- 提交后由 openDatabase 统一执行 PRAGMA foreign_key_check。
CREATE TABLE project_members_v2 (
  project_id TEXT NOT NULL REFERENCES projects (project_id),
  member_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL,
  job_title TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  membership_state TEXT NOT NULL CHECK (membership_state IN ('pending', 'joined', 'revoked')),
  created_at TEXT NOT NULL,
  joined_at TEXT,
  revoked_at TEXT,
  PRIMARY KEY (project_id, member_id)
) STRICT;

INSERT INTO project_members_v2 (
  project_id, member_id, display_name, handle, job_title, role, membership_state,
  created_at, joined_at, revoked_at
) SELECT project_id, member_id, display_name, handle, job_title, role, membership_state,
  created_at, joined_at, revoked_at FROM project_members;

DROP TABLE project_members;
ALTER TABLE project_members_v2 RENAME TO project_members;

CREATE UNIQUE INDEX members_handle ON project_members (project_id, handle)
  WHERE handle <> '' AND membership_state <> 'revoked';

-- 普通邀请也可以携带角色；定向邀请继续以占位成员自身的角色为准。
ALTER TABLE invitations ADD COLUMN invite_role TEXT NOT NULL DEFAULT 'member'
  CHECK (invite_role IN ('admin', 'member'));
