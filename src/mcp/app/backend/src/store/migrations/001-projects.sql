CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT NOT NULL,
  owner_member_id TEXT NOT NULL,
  owner_operator_id TEXT NOT NULL,
  plan_rev INTEGER NOT NULL DEFAULT 0 CHECK (plan_rev >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id, owner_member_id) REFERENCES project_members (project_id, member_id)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX projects_operator ON projects (owner_operator_id, created_at);

CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects (project_id),
  member_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL,
  job_title TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  membership_state TEXT NOT NULL CHECK (membership_state IN ('pending', 'joined', 'revoked')),
  created_at TEXT NOT NULL,
  joined_at TEXT,
  revoked_at TEXT,
  PRIMARY KEY (project_id, member_id)
) STRICT;
CREATE UNIQUE INDEX members_handle ON project_members (project_id, handle)
  WHERE handle <> '' AND membership_state <> 'revoked';

CREATE TABLE member_preferences (
  project_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details)),
  PRIMARY KEY (project_id, member_id),
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id)
) STRICT;

CREATE TABLE invitations (
  invite_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ordinary', 'slot', 'device')),
  target_member_id TEXT,
  created_by TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT,
  CHECK ((kind = 'ordinary') = (target_member_id IS NULL)),
  FOREIGN KEY (project_id, target_member_id) REFERENCES project_members (project_id, member_id),
  FOREIGN KEY (project_id, created_by) REFERENCES project_members (project_id, member_id)
) STRICT;
CREATE INDEX invites_project ON invitations (project_id, created_at);

CREATE TABLE device_sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  label TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  FOREIGN KEY (project_id, member_id) REFERENCES project_members (project_id, member_id)
) STRICT;
CREATE INDEX sessions_member ON device_sessions (project_id, member_id);
