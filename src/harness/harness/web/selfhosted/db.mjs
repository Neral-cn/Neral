// 单机自托管存储：Node 24 内置 SQLite（WAL + FULL 同步）。
// 所有业务写入都通过 withTransaction 串行提交；进程重启后数据、事件游标、
// 会话、邀请一次性状态、文件字节与幂等回执都保留。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  position TEXT NOT NULL DEFAULT '',
  skills TEXT NOT NULL DEFAULT '[]',
  preferred_model TEXT NOT NULL DEFAULT '',
  weekly_capacity_hours REAL NOT NULL DEFAULT 40,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username_key TEXT NOT NULL,
  ip TEXT NOT NULL,
  success INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_attempts_lookup ON login_attempts(username_key, attempted_at);
CREATE INDEX IF NOT EXISTS login_attempts_ip ON login_attempts(ip, attempted_at);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data_policy TEXT NOT NULL,
  default_executor TEXT NOT NULL,
  plan_rev INTEGER NOT NULL DEFAULT 0,
  edit_seq INTEGER NOT NULL DEFAULT 0,
  goal TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  deadline TEXT,
  pending_job_id TEXT,
  pending_ops TEXT,
  runtime TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  task_rev INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  acceptance TEXT NOT NULL DEFAULT '',
  depends_on TEXT NOT NULL DEFAULT '[]',
  owner_id TEXT,
  agent_id TEXT,
  input_version_ids TEXT NOT NULL DEFAULT '[]',
  declared_inputs TEXT NOT NULL DEFAULT '[]',
  points REAL NOT NULL DEFAULT 1,
  hold_reason TEXT,
  executor TEXT NOT NULL,
  effort_hours REAL NOT NULL DEFAULT 8,
  priority REAL NOT NULL DEFAULT 2,
  skills TEXT NOT NULL DEFAULT '[]',
  required_tools TEXT NOT NULL DEFAULT '[]',
  deadline TEXT,
  assignment_locked INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  auto_dispatch INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, sort_order);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  executor TEXT NOT NULL,
  runtime TEXT NOT NULL,
  model_route TEXT NOT NULL,
  tools TEXT NOT NULL DEFAULT '[]',
  policy_status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS personal_chats (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  messages TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  calls INTEGER NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  total INTEGER NOT NULL,
  missing INTEGER NOT NULL,
  partial INTEGER NOT NULL,
  PRIMARY KEY(user_id,day,provider,model)
);
CREATE TABLE IF NOT EXISTS ai_configs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  key_cipher TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS file_versions (
  version_id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  mime TEXT NOT NULL,
  uploader_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  is_conflict INTEGER NOT NULL DEFAULT 0,
  parent_version_id TEXT,
  storage_path TEXT NOT NULL,
  UNIQUE (project_id, file_id, version_no)
);
CREATE INDEX IF NOT EXISTS file_versions_project ON file_versions(project_id, created_at);
CREATE INDEX IF NOT EXISTS file_versions_file ON file_versions(project_id, file_id, version_no);
CREATE TABLE IF NOT EXISTS uploads (
  upload_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  uploader_id TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  file_id TEXT,
  base_version_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  content_written INTEGER NOT NULL DEFAULT 0,
  content_path TEXT,
  committed_version_id TEXT
);
CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_rev INTEGER NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  file_version_ids TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  reviewer_id TEXT
);
CREATE INDEX IF NOT EXISTS submissions_task ON submissions(task_id, created_at);
CREATE TABLE IF NOT EXISTS events (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, seq)
);
CREATE TABLE IF NOT EXISTS event_sequences (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL DEFAULT 0,
  floor_seq INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS idempotency (
  scope TEXT PRIMARY KEY,
  body_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  base_plan_rev INTEGER NOT NULL,
  published_rev INTEGER,
  problem TEXT,
  edit_seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function openDatabase(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  return db;
}

export class Database {
  constructor(filename) {
    this.handle = openDatabase(filename);
    this.transactionDepth = 0;
  }

  get(sql, params = []) {
    return this.handle.prepare(sql).get(...params);
  }

  all(sql, params = []) {
    return this.handle.prepare(sql).all(...params);
  }

  run(sql, params = []) {
    return this.handle.prepare(sql).run(...params);
  }

  exec(sql) {
    this.handle.exec(sql);
  }

  /** 写事务。SQLite 同步 API 在单进程内串行执行，BEGIN IMMEDIATE 也防止外部进程并发写。 */
  transaction(fn) {
    if (this.transactionDepth) return fn(this);
    this.handle.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const value = fn(this);
      this.handle.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.handle.exec('ROLLBACK');
      } catch {
        // 保留原始错误。
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  close() {
    this.handle.close();
  }
}

export function usersCount(db) {
  return Number(db.get('SELECT COUNT(*) AS n FROM users').n);
}

export function getMeta(db, key) {
  return db.get('SELECT value FROM meta WHERE key=?', [key])?.value;
}

export function setMeta(db, key, value) {
  db.run('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]);
}
