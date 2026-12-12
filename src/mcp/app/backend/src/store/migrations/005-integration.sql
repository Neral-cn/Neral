ALTER TABLE projects ADD COLUMN plan_summary TEXT NOT NULL DEFAULT '';

CREATE TABLE mcp_task_keys (
  project_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  PRIMARY KEY (project_id, task_key),
  UNIQUE (project_id, task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, task_id)
) STRICT;

CREATE TABLE network_peer_sessions (
  session_id TEXT PRIMARY KEY REFERENCES device_sessions (session_id),
  peer_id TEXT NOT NULL
) STRICT;

CREATE INDEX network_peer_sessions_peer ON network_peer_sessions (peer_id);

CREATE TABLE remote_memberships (
  local_id TEXT PRIMARY KEY,
  local_secret_hash TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (json_valid(state))
) STRICT;

CREATE TABLE file_versions_new (
  project_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  task_id TEXT,
  member_id TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  info_hash TEXT NOT NULL,
  seed_metadata_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, version_id),
  UNIQUE (project_id, file_id, version_number),
  FOREIGN KEY (project_id, file_id) REFERENCES files (project_id, file_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, task_id),
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id)
) STRICT;

CREATE TABLE completion_records_new (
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
  FOREIGN KEY (project_id, version_id) REFERENCES file_versions_new (project_id, version_id)
) STRICT;

INSERT INTO file_versions_new (
  project_id, file_id, version_id, version_number, task_id, member_id, name, media_type,
  size_bytes, info_hash, seed_metadata_ref, created_at
) SELECT project_id, file_id, version_id, version_number, task_id, member_id, name, media_type,
  size_bytes, info_hash, seed_metadata_ref, created_at FROM file_versions;
INSERT INTO completion_records_new SELECT * FROM completion_records;
DROP TABLE completion_records;
DROP TABLE file_versions;
ALTER TABLE file_versions_new RENAME TO file_versions;
ALTER TABLE completion_records_new RENAME TO completion_records;
CREATE INDEX file_versions_task ON file_versions (project_id, task_id);

CREATE TABLE network_versions (
  project_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  torrent TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  server_wanted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, version_id),
  FOREIGN KEY (project_id, version_id) REFERENCES file_versions (project_id, version_id)
) STRICT;
