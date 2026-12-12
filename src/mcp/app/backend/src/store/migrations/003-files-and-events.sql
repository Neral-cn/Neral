CREATE TABLE files (
  project_id TEXT NOT NULL REFERENCES projects (project_id),
  file_id TEXT NOT NULL,
  owner_member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, file_id),
  FOREIGN KEY (project_id, owner_member_id) REFERENCES project_members (project_id, member_id)
) STRICT;

CREATE TABLE file_versions (
  project_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  task_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  info_hash TEXT NOT NULL,
  seed_metadata_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, version_id),
  UNIQUE (project_id, file_id, version_number),
  FOREIGN KEY (project_id, file_id) REFERENCES files (project_id, file_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, task_id),
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id)
) STRICT;
CREATE INDEX file_versions_task ON file_versions (project_id, task_id);

CREATE TABLE completion_records (
  project_id TEXT NOT NULL,
  completion_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_rev INTEGER NOT NULL,
  member_id TEXT NOT NULL,
  version_id TEXT,
  note TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, completion_id),
  UNIQUE (project_id, task_id, task_rev),
  FOREIGN KEY (project_id, task_id, task_rev) REFERENCES task_revisions (project_id, task_id, task_rev),
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id),
  FOREIGN KEY (project_id, version_id) REFERENCES file_versions (project_id, version_id)
) STRICT;

CREATE TABLE events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (project_id),
  actor_member_id TEXT NOT NULL,
  type TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details)),
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (project_id, actor_member_id) REFERENCES project_members (project_id, member_id)
) STRICT;
CREATE INDEX events_project_cursor ON events (project_id, cursor);

CREATE TABLE idempotency_records (
  scope TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response TEXT NOT NULL CHECK (json_valid(response)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, operation, idempotency_key)
) STRICT;
