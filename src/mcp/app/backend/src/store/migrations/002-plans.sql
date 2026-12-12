CREATE TABLE plans (
  plan_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  base_plan_rev INTEGER NOT NULL,
  plan_rev INTEGER,
  state TEXT NOT NULL CHECK (state IN ('draft', 'published')),
  content TEXT NOT NULL CHECK (json_valid(content)),
  created_at TEXT NOT NULL,
  UNIQUE (project_id, plan_rev),
  FOREIGN KEY (project_id, created_by) REFERENCES project_members (project_id, member_id)
) STRICT;
CREATE INDEX plans_drafts ON plans (project_id, state, created_at);

CREATE TABLE tasks (
  project_id TEXT NOT NULL REFERENCES projects (project_id),
  task_id TEXT NOT NULL,
  assignee_member_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  source TEXT NOT NULL,
  assignment_reason TEXT NOT NULL,
  unassigned_reason TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'completed', 'archived')),
  weight REAL NOT NULL CHECK (weight > 0),
  task_rev INTEGER NOT NULL CHECK (task_rev > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, assignee_member_id) REFERENCES project_members (project_id, member_id)
) STRICT;
CREATE INDEX tasks_assignee ON tasks (project_id, assignee_member_id, state);

CREATE TABLE task_dependencies (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, task_id),
  FOREIGN KEY (project_id, depends_on_task_id) REFERENCES tasks (project_id, task_id)
) STRICT;
CREATE INDEX task_dependencies_reverse ON task_dependencies (project_id, depends_on_task_id);

CREATE TABLE task_revisions (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_rev INTEGER NOT NULL,
  actor_member_id TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, task_rev),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, task_id),
  FOREIGN KEY (project_id, actor_member_id) REFERENCES project_members (project_id, member_id)
) STRICT;
