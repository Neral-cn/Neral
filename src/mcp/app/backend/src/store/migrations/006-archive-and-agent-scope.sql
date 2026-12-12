-- 归档数据只追加：文件内容、文件逻辑记录、版本元数据、名称、分类、归属、
-- 任务关联与历史交付关联都不可改写或删除。计划变更只能写计划与任务。
CREATE TRIGGER files_no_update BEFORE UPDATE ON files
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_FILE_RECORD'); END;
CREATE TRIGGER files_no_delete BEFORE DELETE ON files
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_FILE_RECORD'); END;

CREATE TRIGGER file_versions_no_update BEFORE UPDATE ON file_versions
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_FILE_VERSION'); END;
CREATE TRIGGER file_versions_no_delete BEFORE DELETE ON file_versions
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_FILE_VERSION'); END;
CREATE TRIGGER file_versions_append_only BEFORE INSERT ON file_versions
WHEN NEW.version_number <> (SELECT COALESCE(MAX(version_number), 0) + 1 FROM file_versions
  WHERE project_id = NEW.project_id AND file_id = NEW.file_id)
BEGIN SELECT RAISE(ABORT, 'VERSION_NOT_APPENDED'); END;

CREATE TRIGGER network_versions_no_delete BEFORE DELETE ON network_versions
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_FILE_VERSION'); END;
CREATE TRIGGER network_versions_metadata_immutable BEFORE UPDATE ON network_versions
WHEN OLD.project_id <> NEW.project_id OR OLD.version_id <> NEW.version_id
  OR OLD.torrent <> NEW.torrent OR OLD.sha256 <> NEW.sha256
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_FILE_VERSION'); END;

CREATE TRIGGER completion_records_no_update BEFORE UPDATE ON completion_records
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_COMPLETION'); END;
CREATE TRIGGER completion_records_no_delete BEFORE DELETE ON completion_records
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_COMPLETION'); END;

CREATE TRIGGER task_revisions_no_update BEFORE UPDATE ON task_revisions
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_TASK_REVISION'); END;
CREATE TRIGGER task_revisions_no_delete BEFORE DELETE ON task_revisions
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_TASK_REVISION'); END;

CREATE TRIGGER plans_no_update BEFORE UPDATE ON plans
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_PLAN'); END;
CREATE TRIGGER plans_no_delete BEFORE DELETE ON plans
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_PLAN'); END;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_EVENT'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_EVENT'); END;

-- 任务：禁止硬删除、禁止解除归档、禁止改写身份与创建时间；归档任务的依赖保持原位。
CREATE TRIGGER tasks_no_delete BEFORE DELETE ON tasks
BEGIN SELECT RAISE(ABORT, 'TASK_DELETE_FORBIDDEN'); END;
CREATE TRIGGER tasks_archived_immutable BEFORE UPDATE ON tasks
WHEN OLD.state = 'archived'
BEGIN SELECT RAISE(ABORT, 'ARCHIVED_TASK_IMMUTABLE'); END;
CREATE TRIGGER tasks_identity_immutable BEFORE UPDATE ON tasks
WHEN OLD.project_id <> NEW.project_id OR OLD.task_id <> NEW.task_id OR OLD.created_at <> NEW.created_at
BEGIN SELECT RAISE(ABORT, 'TASK_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER task_dependencies_archived_insert BEFORE INSERT ON task_dependencies
WHEN (SELECT state FROM tasks WHERE project_id = NEW.project_id AND task_id = NEW.task_id) = 'archived'
BEGIN SELECT RAISE(ABORT, 'ARCHIVED_TASK_IMMUTABLE'); END;
CREATE TRIGGER task_dependencies_archived_delete BEFORE DELETE ON task_dependencies
WHEN (SELECT state FROM tasks WHERE project_id = OLD.project_id AND task_id = OLD.task_id) = 'archived'
BEGIN SELECT RAISE(ABORT, 'ARCHIVED_TASK_IMMUTABLE'); END;

-- 按范围授权的连接器：存在此行的 Agent 绑定只代表该项目的该成员身份。
CREATE TABLE agent_scopes (
  binding_id TEXT PRIMARY KEY REFERENCES operator_bindings (binding_id),
  project_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id)
) STRICT;
