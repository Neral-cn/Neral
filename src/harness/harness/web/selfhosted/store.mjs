// 正式自托管模式的业务数据访问。所有写方法都必须在 Database.transaction 内调用；
// 事件与业务写入同事务提交，事务回滚时不会广播任何事件。
import { randomUUID } from 'node:crypto';
import { TEMPLATES } from './templates.mjs';

const iso = (ms) => new Date(ms).toISOString();
const uid = (prefix) => prefix + '_' + randomUUID().replace(/-/g, '').slice(0, 16);
const parseJson = (value, fallback) => {
  try {
    return value === null || value === undefined ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
};
const json = (value) => JSON.stringify(value ?? null);
const isoOrNull = (value) => (value === null || value === undefined || value === '' ? null : value);

const TASK_COLUMNS = [
  'id', 'project_id', 'sort_order', 'task_rev', 'state', 'title', 'acceptance', 'depends_on', 'owner_id', 'agent_id',
  'input_version_ids', 'declared_inputs', 'points', 'hold_reason', 'executor', 'effort_hours', 'priority', 'skills',
  'required_tools', 'deadline', 'assignment_locked', 'lease', 'fence', 'auto_dispatch',
];

export const DEFAULT_RUNTIME = { model_route: null, approval: 'auto', tools: { browser: false, terminal: false } };

export function profileOf(row) {
  return {
    user_id: row.id,
    username: row.username,
    position: row.position,
    skills: parseJson(row.skills, []),
    preferred_model: row.preferred_model,
    weekly_capacity_hours: Number(row.weekly_capacity_hours),
  };
}

export function taskFromRow(row) {
  return {
    id: row.id,
    project_id: row.project_id,
    order: Number(row.sort_order),
    task_rev: Number(row.task_rev),
    state: row.state,
    title: row.title,
    acceptance: row.acceptance,
    depends_on: parseJson(row.depends_on, []),
    owner_id: row.owner_id,
    agent_id: row.agent_id,
    input_version_ids: parseJson(row.input_version_ids, []),
    declared_inputs: parseJson(row.declared_inputs, []),
    points: Number(row.points),
    hold_reason: row.hold_reason,
    executor: row.executor,
    effort_hours: Number(row.effort_hours),
    priority: Number(row.priority),
    skills: parseJson(row.skills, []),
    required_tools: parseJson(row.required_tools, []),
    deadline: row.deadline,
    assignment_locked: Boolean(row.assignment_locked),
    lease: parseJson(row.lease, null),
    fence: Number(row.fence),
    auto_dispatch: Boolean(row.auto_dispatch),
  };
}

export function taskView(task) {
  const { lease, order, declared_inputs, fence, auto_dispatch, ...view } = task;
  return view;
}

export function versionView(row) {
  return {
    version_id: row.version_id,
    file_id: row.file_id,
    version_no: Number(row.version_no),
    name: row.name,
    category: row.category,
    mime: row.mime,
    uploader_id: row.uploader_id,
    sha256: row.sha256,
    size_bytes: Number(row.size_bytes),
    created_at: iso(Number(row.created_at)),
    is_conflict: Boolean(row.is_conflict),
    parent_version_id: row.parent_version_id,
  };
}

export function jobView(row) {
  return {
    id: row.id,
    state: row.state,
    base_plan_rev: Number(row.base_plan_rev),
    published_rev: row.published_rev === null ? null : Number(row.published_rev),
    problem: parseJson(row.problem, null),
    edit_seq: Number(row.edit_seq),
  };
}

export class Store {
  constructor(db, config, clock = Date.now) {
    this.db = db;
    this.config = config;
    this.now = clock;
    this.eventSink = null;
  }

  // ---------- 账号 ----------
  userById(id) {
    return this.db.get('SELECT * FROM users WHERE id=?', [id]);
  }

  userByUsernameKey(key) {
    return this.db.get('SELECT * FROM users WHERE username_key=?', [key]);
  }

  activeUserById(id) {
    return this.db.get('SELECT * FROM users WHERE id=? AND disabled_at IS NULL', [id]);
  }

  createUser({ username, usernameKey, passwordHash, position = '', skills = [], preferredModel = '', weeklyCapacityHours = 40 }) {
    const id = uid('u');
    this.db.run(
      `INSERT INTO users(id, username, username_key, password_hash, position, skills, preferred_model, weekly_capacity_hours, created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [id, username, usernameKey, passwordHash, position, json(skills), preferredModel, weeklyCapacityHours, this.now()],
    );
    return this.userById(id);
  }

  updatePassword(userId, passwordHash) {
    this.db.run('UPDATE users SET password_hash=? WHERE id=?', [passwordHash, userId]);
  }

  setDisabled(userId, disabled) {
    this.db.run('UPDATE users SET disabled_at=? WHERE id=?', [disabled ? this.now() : null, userId]);
  }

  updateProfile(userId, { position, skills, preferred_model, weekly_capacity_hours }) {
    this.db.run(
      'UPDATE users SET position=?, skills=?, preferred_model=?, weekly_capacity_hours=? WHERE id=?',
      [position, json(skills), preferred_model, weekly_capacity_hours, userId],
    );
    return this.userById(userId);
  }

  // ---------- 会话与限速 ----------
  createSession({ id, userId, csrfHash, expiresAt }) {
    const at = this.now();
    this.db.run(
      'INSERT INTO sessions(id, user_id, csrf_hash, created_at, expires_at, last_seen_at) VALUES(?,?,?,?,?,?)',
      [id, userId, csrfHash, at, expiresAt, at],
    );
  }

  sessionByDigest(id) {
    return this.db.get(
      `SELECT s.*, u.username, u.disabled_at FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.id=? AND s.revoked_at IS NULL AND s.expires_at>?`,
      [id, this.now()],
    );
  }

  touchSession(id) {
    this.db.run('UPDATE sessions SET last_seen_at=? WHERE id=?', [this.now(), id]);
  }

  updateSessionCsrf(id, csrfHash) {
    this.db.run('UPDATE sessions SET csrf_hash=? WHERE id=?', [csrfHash, id]);
  }

  revokeSession(id) {
    this.db.run('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [this.now(), id]);
  }

  revokeUserSessions(userId) {
    this.db.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', [this.now(), userId]);
  }

  sessionActive(id) {
    return Boolean(this.db.get('SELECT 1 AS ok FROM sessions WHERE id=? AND revoked_at IS NULL AND expires_at>?', [id, this.now()]));
  }

  recordLoginAttempt(usernameKey, ip, success) {
    this.db.run('INSERT INTO login_attempts(username_key, ip, success, attempted_at) VALUES(?,?,?,?)', [usernameKey, ip, success ? 1 : 0, this.now()]);
  }

  loginFailures(usernameKey, ip, since) {
    const user = Number(this.db.get('SELECT COUNT(*) AS n FROM login_attempts WHERE username_key=? AND success=0 AND attempted_at>=?', [usernameKey, since]).n);
    const address = Number(this.db.get('SELECT COUNT(*) AS n FROM login_attempts WHERE ip=? AND success=0 AND attempted_at>=?', [ip, since]).n);
    return { user, address };
  }

  clearLoginFailures(usernameKey, ip) {
    this.db.run('DELETE FROM login_attempts WHERE username_key=? AND ip=? AND success=0', [usernameKey, ip]);
  }

  pruneLoginAttempts(before) {
    this.db.run('DELETE FROM login_attempts WHERE attempted_at<?', [before]);
  }

  // ---------- 项目与成员 ----------
  project(id) {
    return this.db.get('SELECT * FROM projects WHERE id=?', [id]);
  }

  membership(projectId, userId) {
    return this.db.get('SELECT * FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId]);
  }

  members(projectId) {
    return this.db.all(
      `SELECT u.*, m.role FROM project_members m JOIN users u ON u.id=m.user_id
       WHERE m.project_id=? ORDER BY m.created_at, u.username`,
      [projectId],
    );
  }

  memberProfiles(projectId) {
    return this.members(projectId).map((row) => ({ ...profileOf(row), role: row.role }));
  }

  addMember(projectId, userId, role) {
    this.db.run(
      'INSERT INTO project_members(project_id, user_id, role, created_at) VALUES(?,?,?,?) ON CONFLICT(project_id,user_id) DO NOTHING',
      [projectId, userId, role, this.now()],
    );
  }

  removeMember(projectId, userId) {
    this.db.run('DELETE FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId]);
  }

  managerCount(projectId) {
    return Number(this.db.get("SELECT COUNT(*) AS n FROM project_members WHERE project_id=? AND role='manager'", [projectId]).n);
  }

  listProjects(userId) {
    return this.db.all(
      `SELECT p.*, m.role FROM projects p JOIN project_members m ON m.project_id=p.id
       WHERE m.user_id=? ORDER BY p.created_at DESC, p.id`,
      [userId],
    );
  }

  createProject({ name, dataPolicy, defaultExecutor, goal, userId }) {
    const id = uid('p');
    this.db.run(
      `INSERT INTO projects(id, name, data_policy, default_executor, plan_rev, edit_seq, goal, created_at, deadline, pending_job_id, pending_ops, runtime)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, name, dataPolicy, defaultExecutor, 0, 0, goal, this.now(), null, null, null, json(DEFAULT_RUNTIME)],
    );
    this.addMember(id, userId, 'manager');
    return this.project(id);
  }

  updateProject(project) {
    this.db.run(
      `UPDATE projects SET name=?, data_policy=?, default_executor=?, plan_rev=?, edit_seq=?, goal=?, deadline=?,
       pending_job_id=?, pending_ops=?, runtime=? WHERE id=?`,
      [
        project.name, project.data_policy, project.default_executor, Number(project.plan_rev), Number(project.edit_seq),
        project.goal, isoOrNull(project.deadline), project.pending_job_id, project.pending_ops, project.runtime, project.id,
      ],
    );
  }

  runtimeOf(project) {
    return parseJson(project.runtime, { ...DEFAULT_RUNTIME });
  }

  progress(projectId) {
    const project = this.project(projectId);
    const tasks = this.tasks(projectId).filter((task) => task.state !== 'cancelled');
    const total = tasks.reduce((sum, task) => sum + task.points, 0);
    const accepted = tasks.reduce((sum, task) => sum + (task.state === 'accepted' ? task.points : 0), 0);
    const count = (state) => tasks.filter((task) => task.state === state).length;
    const window = this.eventWindow(projectId);
    return {
      plan_rev: Number(project.plan_rev),
      accepted_points: accepted,
      total_points: total,
      percent: total ? +((accepted * 100) / total).toFixed(1) : null,
      in_review: count('in_review'),
      blocked: count('blocked'),
      unassigned: tasks.filter((task) => !task.owner_id && task.state !== 'accepted').length,
      event_cursor: window.last,
      running: count('running'),
    };
  }

  // ---------- 邀请 ----------
  createInvite({ tokenHash, projectId, role, createdBy, expiresAt }) {
    this.db.run(
      'INSERT INTO invites(token_hash, project_id, role, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?)',
      [tokenHash, projectId, role, createdBy, this.now(), expiresAt],
    );
  }

  invite(tokenHash) {
    return this.db.get('SELECT * FROM invites WHERE token_hash=?', [tokenHash]);
  }

  consumeInvite(tokenHash, userId) {
    const at = this.now();
    const result = this.db.run('UPDATE invites SET used_at=?, used_by=? WHERE token_hash=? AND used_at IS NULL', [at, userId, tokenHash]);
    return Number(result.changes) === 1;
  }

  // ---------- 事件 ----------
  eventWindow(projectId) {
    const row = this.db.get('SELECT last_seq, floor_seq FROM event_sequences WHERE project_id=?', [projectId]);
    return row ? { last: Number(row.last_seq), floor: Number(row.floor_seq) } : { last: 0, floor: 1 };
  }

  /** 只能在事务内调用；返回完整事件对象。 */
  emit(projectId, type, data = {}) {
    const at = this.now();
    let row = this.db.get('SELECT last_seq, floor_seq FROM event_sequences WHERE project_id=?', [projectId]);
    if (!row) {
      this.db.run('INSERT INTO event_sequences(project_id, last_seq, floor_seq) VALUES(?,?,?)', [projectId, 0, 1]);
      row = { last_seq: 0, floor_seq: 1 };
    }
    const seq = Number(row.last_seq) + 1;
    const event = { seq, type, at: iso(at), ...data };
    this.db.run('INSERT INTO events(project_id, seq, type, payload, created_at) VALUES(?,?,?,?,?)', [projectId, seq, type, JSON.stringify(event), at]);
    const floor = Math.max(Number(row.floor_seq), seq - this.config.eventRetention + 1);
    this.db.run('UPDATE event_sequences SET last_seq=?, floor_seq=? WHERE project_id=?', [seq, floor, projectId]);
    this.db.run('DELETE FROM events WHERE project_id=? AND seq<?', [projectId, floor]);
    this.eventSink?.(projectId, event);
    return event;
  }

  eventsAfter(projectId, after) {
    return this.db.all('SELECT payload FROM events WHERE project_id=? AND seq>? ORDER BY seq', [projectId, after]).map((row) => parseJson(row.payload, {}));
  }

  // ---------- 任务 ----------
  tasks(projectId) {
    return this.db.all('SELECT * FROM tasks WHERE project_id=? ORDER BY sort_order, id', [projectId]).map(taskFromRow);
  }

  task(projectId, taskId) {
    const row = this.db.get('SELECT * FROM tasks WHERE id=? AND project_id=?', [taskId, projectId]);
    return row ? taskFromRow(row) : null;
  }

  writeTask(task) {
    const values = [
      task.id, task.project_id, task.order, task.task_rev, task.state, task.title, task.acceptance, json(task.depends_on),
      task.owner_id, task.agent_id, json(task.input_version_ids), json(task.declared_inputs), task.points, task.hold_reason,
      task.executor, task.effort_hours, task.priority, json(task.skills), json(task.required_tools), task.deadline,
      task.assignment_locked ? 1 : 0, task.lease ? JSON.stringify(task.lease) : null, task.fence, task.auto_dispatch ? 1 : 0,
    ];
    const placeholders = TASK_COLUMNS.map(() => '?').join(',');
    const updates = TASK_COLUMNS.filter((name) => name !== 'id').map((name) => `${name}=excluded.${name}`).join(',');
    this.db.run(`INSERT INTO tasks(${TASK_COLUMNS.join(',')}) VALUES(${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`, values);
  }

  newTask(projectId, fields = {}) {
    const order = this.db.get('SELECT COALESCE(MAX(sort_order), -1) AS n FROM tasks WHERE project_id=?', [projectId]).n;
    return {
      id: fields.id || uid('t'), project_id: projectId, order: Number(order) + 1, task_rev: 1, state: 'planned', title: '',
      acceptance: '', depends_on: [], owner_id: null, agent_id: null, input_version_ids: [], declared_inputs: [],
      points: 1, hold_reason: null, executor: 'mcp', effort_hours: 8, priority: 2, skills: [], required_tools: [],
      deadline: null, assignment_locked: false, lease: null, fence: 0, auto_dispatch: true, ...fields,
    };
  }

  latestAcceptedOutputs(taskId) {
    const submission = this.db.get(
      "SELECT file_version_ids FROM submissions WHERE task_id=? AND state='accepted' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      [taskId],
    );
    return submission ? parseJson(submission.file_version_ids, []) : [];
  }

  /** 依赖全部验收且已有负责人时进入 ready；未满足条件时回到 planned。 */
  recompute(projectId, emit = (projectId, type, data) => this.emit(projectId, type, data)) {
    const tasks = this.tasks(projectId);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const ready = [];
    for (const task of tasks) {
      if (task.state !== 'planned' && task.state !== 'ready') continue;
      const depsOk = task.depends_on.every((id) => byId.get(id)?.state === 'accepted');
      const assigned = Boolean(task.owner_id);
      if (depsOk && assigned) {
        if (task.state === 'planned') {
          task.state = 'ready';
          const inputs = new Set(task.declared_inputs);
          for (const id of task.depends_on) for (const versionId of this.latestAcceptedOutputs(id)) inputs.add(versionId);
          task.input_version_ids = [...inputs];
          this.writeTask(task);
          ready.push(this.emit(projectId, 'task.ready', { task_id: task.id, text: `「${task.title}」已就绪，可以领取` }));
        }
      } else if (task.state === 'ready') {
        task.state = 'planned';
        task.lease = null;
        this.writeTask(task);
      }
    }
    return ready;
  }

  // ---------- 计划 ----------
  planHead(project) {
    return {
      active_plan_rev: Number(project.plan_rev),
      edit_seq: Number(project.edit_seq),
      pending_job_id: project.pending_job_id,
      pending_ops: parseJson(project.pending_ops, null),
    };
  }

  insertJob({ projectId, kind, basePlanRev, editSeq, payload, state = 'published', publishedRev = null }) {
    const at = this.now();
    const id = uid('job');
    this.db.run(
      `INSERT INTO jobs(id, project_id, kind, state, base_plan_rev, published_rev, problem, edit_seq, payload, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [id, projectId, kind, state, basePlanRev, publishedRev, null, editSeq, JSON.stringify(payload), at, at],
    );
    return this.job(id);
  }

  job(id) {
    return this.db.get('SELECT * FROM jobs WHERE id=?', [id]);
  }

  projectJob(projectId, jobId) {
    return this.db.get('SELECT * FROM jobs WHERE id=? AND project_id=?', [jobId, projectId]);
  }

  // ---------- 交付 ----------
  submissions(taskId) {
    return this.db.all('SELECT * FROM submissions WHERE task_id=? ORDER BY created_at, rowid', [taskId]).map((row) => ({
      id: row.id,
      task_id: row.task_id,
      task_rev: Number(row.task_rev),
      state: row.state,
      summary: row.summary,
      file_version_ids: parseJson(row.file_version_ids, []),
      created_at: iso(Number(row.created_at)),
      note: row.note,
      reviewer_id: row.reviewer_id,
    }));
  }

  submission(projectId, submissionId) {
    return this.db.get('SELECT * FROM submissions WHERE id=? AND project_id=?', [submissionId, projectId]);
  }

  insertSubmission({ projectId, taskId, taskRev, summary, fileVersionIds }) {
    const id = uid('s');
    this.db.run(
      'INSERT INTO submissions(id, project_id, task_id, task_rev, state, summary, file_version_ids, created_at, note, reviewer_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [id, projectId, taskId, taskRev, 'in_review', summary, json(fileVersionIds), this.now(), '', null],
    );
    return this.db.get('SELECT * FROM submissions WHERE id=?', [id]);
  }

  setSubmissionState(id, state, note, reviewerId) {
    this.db.run('UPDATE submissions SET state=?, note=?, reviewer_id=? WHERE id=?', [state, note, reviewerId, id]);
  }

  rejectOpenSubmissions(taskId, note) {
    this.db.run("UPDATE submissions SET state='rejected', note=? WHERE task_id=? AND state='in_review'", [note, taskId]);
  }

  // ---------- 文件 ----------
  version(projectId, versionId) {
    return this.db.get('SELECT * FROM file_versions WHERE version_id=? AND project_id=?', [versionId, projectId]);
  }

  fileVersions(projectId) {
    return this.db.all('SELECT * FROM file_versions WHERE project_id=? ORDER BY created_at DESC, version_no DESC, version_id DESC', [projectId]);
  }

  versionsOfFile(projectId, fileId) {
    return this.db.all('SELECT * FROM file_versions WHERE project_id=? AND file_id=? ORDER BY version_no, version_id', [projectId, fileId]);
  }

  insertVersion(row) {
    this.db.run(
      `INSERT INTO file_versions(version_id, file_id, project_id, version_no, name, category, mime, uploader_id, sha256, size_bytes, created_at, is_conflict, parent_version_id, storage_path)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row.version_id, row.file_id, row.project_id, row.version_no, row.name, row.category, row.mime, row.uploader_id,
        row.sha256, row.size_bytes, row.created_at, row.is_conflict ? 1 : 0, row.parent_version_id, row.storage_path,
      ],
    );
  }

  // ---------- 上传 ----------
  createUpload(row) {
    this.db.run(
      `INSERT INTO uploads(upload_id, project_id, uploader_id, name, category, size_bytes, sha256, file_id, base_version_id, created_at, expires_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [row.upload_id, row.project_id, row.uploader_id, row.name, row.category, row.size_bytes, row.sha256, row.file_id, row.base_version_id, this.now(), row.expires_at],
    );
    return this.db.get('SELECT * FROM uploads WHERE upload_id=?', [row.upload_id]);
  }

  upload(projectId, uploadId) {
    return this.db.get('SELECT * FROM uploads WHERE upload_id=? AND project_id=?', [uploadId, projectId]);
  }

  setUploadContent(uploadId, contentPath) {
    this.db.run('UPDATE uploads SET content_written=1, content_path=? WHERE upload_id=?', [contentPath, uploadId]);
  }

  commitUpload(uploadId, versionId) {
    this.db.run('UPDATE uploads SET committed_version_id=? WHERE upload_id=?', [versionId, uploadId]);
  }

  maxVersionNo(projectId, fileId) {
    return Number(this.db.get('SELECT COALESCE(MAX(version_no),0) AS n FROM file_versions WHERE project_id=? AND file_id=?', [projectId, fileId]).n);
  }

  // ---------- Agent ----------
  agentsOf(userId) {
    return this.db.all('SELECT * FROM agents WHERE owner_id=? ORDER BY created_at', [userId]).map((row) => this.agentView(row));
  }

  agentsInProject(projectId) {
    return this.db.all(
      `SELECT a.* FROM agents a JOIN project_members m ON m.user_id=a.owner_id WHERE m.project_id=? ORDER BY a.created_at`,
      [projectId],
    ).map((row) => this.agentView(row));
  }

  agentFor(ownerId, executor) {
    return this.db.get('SELECT * FROM agents WHERE owner_id=? AND executor=? ORDER BY created_at LIMIT 1', [ownerId, executor]);
  }

  createAgent({ ownerId, label, executor, runtime, modelRoute, tools }) {
    const id = uid('a');
    const known = new Set(['read_input', 'write_draft', 'ask_user', 'finish', 'code_check', 'cli__verify']);
    this.db.run(
      'INSERT INTO agents(id, owner_id, label, executor, runtime, model_route, tools, policy_status, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [id, ownerId, label, executor, runtime, modelRoute, json(tools), tools.every((tool) => known.has(tool)) ? 'eligible' : 'pending', this.now()],
    );
    return this.agentView(this.db.get('SELECT * FROM agents WHERE id=?', [id]));
  }

  agentView(row) {
    return {
      id: row.id,
      owner_id: row.owner_id,
      label: row.label,
      executor: row.executor,
      runtime: row.runtime,
      model_route: row.model_route,
      tools: parseJson(row.tools, []),
      policy_status: row.policy_status,
    };
  }

  // ---------- 幂等 ----------
  idempotency(scope) {
    return this.db.get('SELECT * FROM idempotency WHERE scope=?', [scope]);
  }

  saveIdempotency(scope, bodyHash, status, body) {
    this.db.run(
      'INSERT INTO idempotency(scope, body_hash, status, response, created_at) VALUES(?,?,?,?,?)',
      [scope, bodyHash, status, body === undefined ? null : JSON.stringify(body), this.now()],
    );
  }

  // ---------- 模板规划 ----------
  createTemplateJob(project, { templateId, goal, sourceVersionIds, deadline, method, editSeq }) {
    const template = TEMPLATES[templateId];
    const members = this.members(project.id);
    const ids = [];
    const firstOrder = Number(this.db.get('SELECT COALESCE(MAX(sort_order), -1) AS n FROM tasks WHERE project_id=?', [project.id]).n) + 1;
    template.tasks.forEach((spec, index) => {
      const skill = spec.skills[0];
      const candidate = members.find((member) => parseJson(member.skills, []).includes(skill)) || members.find((member) => member.role === 'manager') || members[0];
      const agent = candidate ? this.agentFor(candidate.id, spec.executor) : null;
      const task = this.newTask(project.id, {
        id: uid('t'),
        order: firstOrder + index,
        title: spec.title,
        acceptance: spec.acceptance,
        points: spec.points,
        effort_hours: spec.effort_hours,
        skills: spec.skills,
        executor: spec.executor,
        owner_id: candidate?.id ?? null,
        agent_id: agent?.id ?? null,
        input_version_ids: [...sourceVersionIds],
        declared_inputs: [...sourceVersionIds],
        deadline: deadline || null,
      });
      ids.push(task.id);
      task.depends_on = (spec.depends_on || []).map((depIndex) => ids[depIndex]);
      this.writeTask(task);
    });
    project.plan_rev = Number(project.plan_rev) + 1;
    project.edit_seq = editSeq;
    project.pending_job_id = null;
    project.pending_ops = null;
    this.updateProject(project);
    this.recompute(project.id);
    this.emit(project.id, 'plan.published', {
      plan_rev: Number(project.plan_rev),
      text: method === 'llm'
        ? `模型规划未启用，已按模板发布计划 v${project.plan_rev}`
        : `规划完成，计划 v${project.plan_rev} 已发布，新增 ${ids.length} 项任务`,
    });
    return this.insertJob({
      projectId: project.id, kind: 'generate', basePlanRev: Number(project.plan_rev) - 1, editSeq, payload: { goal, templateId, sourceVersionIds, method, deadline },
      state: 'published', publishedRev: Number(project.plan_rev),
    });
  }

  recentEvents(projectId, limit = 8) {
    return this.db.all('SELECT payload FROM events WHERE project_id=? ORDER BY seq DESC LIMIT ?', [projectId, limit])
      .map((row) => parseJson(row.payload, {})).reverse();
  }

  finishJob(jobId, state, publishedRev, problem) {
    this.db.run(
      'UPDATE jobs SET state=?, published_rev=?, problem=?, updated_at=? WHERE id=?',
      [state, publishedRev === null || publishedRev === undefined ? null : Number(publishedRev), problem ? JSON.stringify(problem) : null, this.now(), jobId],
    );
  }

  // 进程重启后，排队/执行中的规划作业已无人接管，标记失败并释放项目的 pending 状态。
  markStaleJobs() {
    const rows = this.db.all("SELECT id, project_id FROM jobs WHERE state IN ('queued','running')");
    for (const row of rows) {
      this.finishJob(row.id, 'failed', null, { code: 'JOB_INTERRUPTED', message: '服务重启，规划作业未完成，请重新发起。' });
      const project = this.project(row.project_id);
      if (project && project.pending_job_id === row.id) {
        project.pending_job_id = null;
        project.pending_ops = null;
        this.updateProject(project);
      }
    }
  }

  // 模型规划：把模型返回的任务规格发布成正式计划。调用方需在事务内执行。
  publishGeneratedPlan(project, { jobId, basePlanRev, specs, sourceVersionIds, deadline }) {
    const fresh = this.project(project.id);
    if (!fresh || Number(fresh.plan_rev) !== Number(basePlanRev) || fresh.pending_job_id !== jobId) {
      this.finishJob(jobId, 'superseded', null, null);
      return false;
    }
    const members = this.members(project.id);
    const source = [...sourceVersionIds];
    const ids = [];
    const firstOrder = Number(this.db.get('SELECT COALESCE(MAX(sort_order), -1) AS n FROM tasks WHERE project_id=?', [project.id]).n) + 1;
    const list = (Array.isArray(specs) ? specs : []).slice(0, 12);
    list.forEach((spec, index) => {
      const title = String(spec?.title ?? '').trim().slice(0, 120) || `任务 ${index + 1}`;
      const acceptance = String(spec?.acceptance ?? '').trim().slice(0, 500) || '提供可复核的结果。';
      const points = Math.min(20, Math.max(0.5, Number(spec?.points) || 2));
      const effort = Math.min(200, Math.max(1, Number(spec?.effort_hours) || 8));
      const skills = Array.isArray(spec?.skills) ? spec.skills.filter((skill) => typeof skill === 'string').slice(0, 4) : [];
      const executor = 'mcp';
      const owner = (spec?.owner_id && members.find((member) => member.id === spec.owner_id))
        || members.find((member) => skills[0] && parseJson(member.skills, []).includes(skills[0]))
        || members.find((member) => member.role === 'manager')
        || members[0];
      const agent = owner ? this.agentFor(owner.id, executor) : null;
      const task = this.newTask(project.id, {
        id: uid('t'), order: firstOrder + index, title, acceptance, points, effort_hours: effort,
        skills, executor, owner_id: owner?.id ?? null, agent_id: agent?.id ?? null,
        input_version_ids: [...source], declared_inputs: [...source], deadline: deadline || null,
      });
      ids.push(task.id);
      const deps = Array.isArray(spec?.depends_on) ? spec.depends_on : [];
      task.depends_on = [...new Set(deps.filter((value) => Number.isInteger(value) && value >= 0 && value < index).map((value) => ids[value]))];
      this.writeTask(task);
    });
    project.plan_rev = Number(project.plan_rev) + 1;
    project.edit_seq = Number(project.edit_seq) + 1;
    project.pending_job_id = null;
    project.pending_ops = null;
    this.updateProject(project);
    this.recompute(project.id);
    this.emit(project.id, 'plan.published', {
      plan_rev: Number(project.plan_rev),
      text: `模型规划完成，计划 v${project.plan_rev} 已发布，新增 ${ids.length} 项任务`,
    });
    this.finishJob(jobId, 'published', Number(project.plan_rev), null);
    return true;
  }
}
