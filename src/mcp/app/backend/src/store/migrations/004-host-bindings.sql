CREATE TABLE operator_bindings (
  binding_id TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('browser', 'agent')),
  label TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT
) STRICT;
CREATE INDEX operator_bindings_by_owner ON operator_bindings (operator_id, kind, created_at);
