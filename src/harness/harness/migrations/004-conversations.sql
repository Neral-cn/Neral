CREATE TABLE conversation_threads (
  project_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  last_sequence BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, owner_id)
);

CREATE TABLE conversation_messages (
  project_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sequence BIGINT NOT NULL,
  payload TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (project_id, owner_id, message_id),
  UNIQUE (project_id, owner_id, sequence),
  FOREIGN KEY (project_id, owner_id) REFERENCES conversation_threads (project_id, owner_id)
);
