import { materialAccess } from './swarm-materials.mjs';
import { sharedBudget } from './swarm-shared.mjs';
const MAX_SPECIALTY_LENGTH = 500;
const MAX_GRANTS = 200;
const POLICY_FIELDS = new Set(['enabled', 'specialty', 'allow_from', 'allow_to', 'can_spawn']);

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function validateIds(ids, label) {
  if (!Array.isArray(ids) || ids.length > MAX_GRANTS
      || Array.from(ids).some((id) => typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))
      || new Set(ids).size !== ids.length) {
    fail(422, 'VALIDATION_ERROR', `${label}必须是不同的 Agent ID，最多 ${MAX_GRANTS} 个`);
  }
}

function validatePolicy(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !POLICY_FIELDS.has(key))
      || typeof body.enabled !== 'boolean' || typeof body.can_spawn !== 'boolean'
      || typeof body.specialty !== 'string' || body.specialty.trim().length > MAX_SPECIALTY_LENGTH) {
    fail(422, 'VALIDATION_ERROR', `专家设置格式无效，专长说明最多 ${MAX_SPECIALTY_LENGTH} 字符`);
  }
  validateIds(body.allow_from, '允许委派给我的列表');
  validateIds(body.allow_to, '我可委派给的列表');
}

const isEligible = (row) => row.disabled_at === null && row.policy_status === 'eligible';

function view(row, eligibleIds) {
  return {
    id: row.id,
    owner_id: row.owner_id,
    label: row.label,
    executor: row.executor,
    policy_status: row.policy_status,
    enabled: isEligible(row) && row.enabled === 1,
    specialty: row.specialty ?? '',
    allow_from: JSON.parse(row.allow_from ?? '[]').filter((id) => eligibleIds.has(id)),
    allow_to: JSON.parse(row.allow_to ?? '[]').filter((id) => eligibleIds.has(id)),
    can_spawn: row.can_spawn === 1,
  };
}

export function createSwarmPolicy({ db, store }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS swarm_discussion_caps (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      scope TEXT NOT NULL, assistants INTEGER NOT NULL CHECK(assistants >= 0),
      PRIMARY KEY(project_id, scope)
    );
    CREATE TABLE IF NOT EXISTS swarm_budget_caps (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      scope TEXT NOT NULL, max_calls INTEGER, max_output_tokens INTEGER,
      revision INTEGER NOT NULL, PRIMARY KEY(project_id,scope)
    );
    CREATE TABLE IF NOT EXISTS swarm_expert_policies (
      project_id TEXT NOT NULL,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      specialty TEXT NOT NULL,
      allow_from TEXT NOT NULL,
      allow_to TEXT NOT NULL,
      can_spawn INTEGER NOT NULL CHECK (can_spawn IN (0, 1)),
      PRIMARY KEY (project_id, agent_id),
      FOREIGN KEY (project_id, owner_id) REFERENCES project_members(project_id, user_id) ON DELETE CASCADE
    );
  `);

  function activeMember(projectId, userId) {
    return store.activeUserById(userId) && store.membership(projectId, userId);
  }

  function isManager(project, actor) {
    return activeMember(project, actor)?.role === 'manager';
  }

  function projectAgents(projectId, selected = null) {
    if (selected?.length === 0) return [];
    const filter = selected ? ' AND a.id IN (' + selected.map(() => '?').join(',') + ')' : '';
    return db.all(`
      SELECT a.id, a.owner_id, a.label, a.executor, a.policy_status, u.disabled_at,
             p.enabled, p.specialty, p.allow_from, p.allow_to, p.can_spawn
      FROM project_members m
      JOIN users u ON u.id = m.user_id
      JOIN agents a ON a.owner_id = m.user_id
      LEFT JOIN swarm_expert_policies p ON p.project_id = m.project_id AND p.agent_id = a.id AND p.owner_id = a.owner_id
      WHERE m.project_id = ?${filter}
      ORDER BY a.created_at, a.id
    `, [projectId, ...(selected ?? [])]);
  }

  function list(projectId, userId) {
    if (!activeMember(projectId, userId)) fail(404, 'NOT_FOUND', '项目不存在或无权访问');
    const agents = projectAgents(projectId);
    const eligibleIds = new Set(agents.filter(isEligible).map((agent) => agent.id));
    return agents.map((agent) => view(agent, eligibleIds));
  }

  function save(projectId, userId, agentId, body) {
    return db.transaction(() => {
      if (!activeMember(projectId, userId)) fail(404, 'NOT_FOUND', '项目不存在或无权访问');
      const agents = projectAgents(projectId);
      const agent = agents.find((entry) => entry.id === agentId);
      if (!agent || agent.owner_id !== userId || !isEligible(agent)) {
        fail(403, 'FORBIDDEN', '只能为自己在项目内符合资格的 Agent 设置专家权限');
      }
      validatePolicy(body);
      const eligibleIds = new Set(agents.filter(isEligible).map((entry) => entry.id));
      if ([...body.allow_from, ...body.allow_to].some((id) => id === agentId || !eligibleIds.has(id))) {
        fail(422, 'VALIDATION_ERROR', '委派列表只能包含项目内其他符合资格的 Agent');
      }

      const enabled = Number(body.enabled);
      const specialty = body.specialty.trim();
      const allow_from = JSON.stringify(body.allow_from);
      const allow_to = JSON.stringify(body.allow_to);
      const can_spawn = Number(body.can_spawn);
      db.run(`
        INSERT INTO swarm_expert_policies(project_id, agent_id, owner_id, enabled, specialty, allow_from, allow_to, can_spawn)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, agent_id) DO UPDATE SET
          owner_id = excluded.owner_id, enabled = excluded.enabled, specialty = excluded.specialty,
          allow_from = excluded.allow_from, allow_to = excluded.allow_to, can_spawn = excluded.can_spawn
      `, [projectId, agentId, userId, enabled, specialty, allow_from, allow_to, can_spawn]);
      return view({ ...agent, enabled, specialty, allow_from, allow_to, can_spawn }, eligibleIds);
    });
  }

  function authorize(projectId, ownerId, agentIds) {
    if (activeMember(projectId, ownerId)?.role !== 'manager') {
      fail(403, 'FORBIDDEN', '只有当前项目管理员可以运行 Swarm');
    }
    validateIds(agentIds, '所选专家');
    const agents = projectAgents(projectId, agentIds).filter(isEligible);
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const eligibleIds = new Set(agentsById.keys());
    return agentIds.map((id) => {
      const agent = agentsById.get(id);
      if (agent?.enabled !== 1) fail(403, 'FORBIDDEN', '所选专家中有专家已停用或不再具备项目资格');
      return view(agent, eligibleIds);
    });
  }

  function canDelegate(profiles, sourceId, targetId) {
    const source = profiles.find((profile) => profile.id === sourceId && profile.enabled);
    if (!source || sourceId === targetId) return false;
    if (targetId === null) return source.can_spawn === true;
    const target = profiles.find((profile) => profile.id === targetId && profile.enabled);
    return Boolean(source.allow_to.includes(targetId) && target?.allow_from.includes(sourceId));
  }

  function limits(project, actor) {
    if (!activeMember(project, actor)) fail(403, 'FORBIDDEN', '无权读取上限');
    const read = scope => {
      const args = [project, scope];
      const cap = db.get('SELECT assistants FROM swarm_discussion_caps WHERE project_id=? AND scope=?', args);
      const budget = db.get('SELECT max_calls,max_output_tokens,revision FROM swarm_budget_caps WHERE project_id=? AND scope=?', args);
      return { assistants: cap?.assistants ?? null, max_calls: budget?.max_calls ?? null,
        max_output_tokens: budget?.max_output_tokens ?? null, revision: budget?.revision ?? 0 };
    };
    return { team: read('team'), personal: read('user:' + actor) };
  }

  function setLimits(project, actor, scope, body) {
    return db.transaction(() => {
      if (!['team', 'personal'].includes(scope)) fail(422, 'VALIDATION_ERROR', '无效范围');
      if (scope === 'team' && !isManager(project, actor)) fail(403, 'FORBIDDEN', '只有管理员可修改团队上限');
      const current = limits(project, actor)[scope];
      const valid = n => Number.isSafeInteger(n) && n >= 0;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 4 ||
          !valid(body.revision) || [body.assistants, body.max_calls, body.max_output_tokens].some(n => n !== null && !valid(n))) {
        fail(422, 'VALIDATION_ERROR', '请填写非负整数或留空');
      }
      if (body.revision !== current.revision) fail(409, 'STALE_LIMITS', '上限已变更，请刷新后重试');
      const key = scope === 'team' ? 'team' : 'user:' + actor;
      if (body.assistants === null) {
        db.run('DELETE FROM swarm_discussion_caps WHERE project_id=? AND scope=?', [project, key]);
      } else {
        db.run(`INSERT INTO swarm_discussion_caps VALUES (?,?,?)
          ON CONFLICT(project_id,scope) DO UPDATE SET assistants=excluded.assistants`,
          [project, key, body.assistants]);
      }
      db.run(`INSERT INTO swarm_budget_caps VALUES (?,?,?,?,?)
        ON CONFLICT(project_id,scope) DO UPDATE SET max_calls=excluded.max_calls,
          max_output_tokens=excluded.max_output_tokens,revision=excluded.revision`,
        [project, key, body.max_calls, body.max_output_tokens, current.revision + 1]);
    });
  }

  function setDiscussionCap(project, actor, scope, assistants) {
    if (!Number.isSafeInteger(assistants) || assistants < 0) fail(422, 'VALIDATION_ERROR', '需要非负整数上限');
    setLimits(project, actor, scope, { ...limits(project, actor)[scope], assistants });
  }

  function budget(project, actor) {
    if (!activeMember(project, actor)) fail(403, 'FORBIDDEN', '无权读取预算');
    const row = db.get(`SELECT MIN(max_calls) AS calls, MIN(max_output_tokens) AS tokens
      FROM swarm_budget_caps WHERE project_id=? AND scope IN (?,?)`, [project, 'team', 'user:' + actor]);
    return { max_calls: row.calls ?? Infinity, max_output_tokens: row.tokens ?? Infinity };
  }

  function discussionCap(project, actor) {
    if (!activeMember(project, actor)) fail(403, 'FORBIDDEN', '无权读取讨论上限');
    const rows = db.all('SELECT assistants FROM swarm_discussion_caps WHERE project_id=? AND scope IN (?,?)',
      [project, 'team', 'user:' + actor]);
    return Math.min(...rows.map(row => row.assistants));
  }

  return {
    materials: materialAccess(db, store, isManager, authorize),
    shared: sharedBudget(db, isManager),
    limits, setLimits, budget, isManager, list, save, authorize, canDelegate, setDiscussionCap, discussionCap,
  };
}
