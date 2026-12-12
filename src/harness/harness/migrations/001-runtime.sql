CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  spec_rev INTEGER NOT NULL,
  dispatch_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('queued','executing','waiting_user','retry_wait','succeeded','failed','cancelled')),
  step INTEGER NOT NULL DEFAULT 0,
  worker_fence INTEGER NOT NULL DEFAULT 0,
  lease_until BIGINT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL,
  deadline BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  input TEXT NOT NULL,
  runtime TEXT NOT NULL,
  UNIQUE (project_id, task_id, dispatch_key)
);
CREATE UNIQUE INDEX runs_one_active ON runs (project_id, task_id)
  WHERE state IN ('queued','executing','waiting_user','retry_wait');
CREATE INDEX runs_runnable ON runs (state, next_attempt_at, lease_until, created_at);
CREATE INDEX runs_project ON runs (project_id, task_id, created_at);
CREATE TABLE steps (
  run_id TEXT NOT NULL REFERENCES runs(id),
  step_no INTEGER NOT NULL,
  kind TEXT NOT NULL,
  checkpoint TEXT,
  details TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (run_id, step_no)
);
CREATE TABLE calls (
  run_id TEXT NOT NULL REFERENCES runs(id),
  logical_key TEXT NOT NULL,
  operation_key TEXT NOT NULL UNIQUE,
  signature TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('intent','sent','unknown','failed','succeeded')),
  receipt TEXT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (run_id, logical_key)
);
CREATE TABLE artifacts (
  run_id TEXT NOT NULL REFERENCES runs(id),
  artifact_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (run_id, artifact_key)
);
CREATE TABLE events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  details TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
