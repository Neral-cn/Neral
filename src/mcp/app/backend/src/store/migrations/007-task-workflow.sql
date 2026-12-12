ALTER TABLE projects ADD COLUMN deadline TEXT;
ALTER TABLE tasks ADD COLUMN scheduled_start TEXT;
ALTER TABLE tasks ADD COLUMN scheduled_end TEXT;
ALTER TABLE tasks ADD COLUMN deadline TEXT;
ALTER TABLE tasks ADD COLUMN effort_hours REAL NOT NULL DEFAULT 8 CHECK (effort_hours > 0);

CREATE TABLE task_work (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_rev INTEGER NOT NULL,
  member_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  blocked_reason TEXT,
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, task_id, task_rev) REFERENCES task_revisions (project_id, task_id, task_rev),
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id)
) STRICT;

CREATE TABLE task_reviews (
  project_id TEXT NOT NULL,
  completion_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('accept', 'return')),
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, completion_id),
  FOREIGN KEY (project_id, completion_id) REFERENCES completion_records (project_id, completion_id),
  FOREIGN KEY (project_id, reviewer_id) REFERENCES project_members (project_id, member_id)
) STRICT;

CREATE TABLE completion_attachments (
  project_id TEXT NOT NULL,
  completion_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  version_id TEXT NOT NULL,
  PRIMARY KEY (project_id, completion_id, position),
  FOREIGN KEY (project_id, completion_id) REFERENCES completion_records (project_id, completion_id),
  FOREIGN KEY (project_id, version_id) REFERENCES file_versions (project_id, version_id)
) STRICT;
