import { validRate, price } from '../../src/swarm/billing.mjs';
import { budgetPool } from './swarm-pool.mjs';
// Project-lifetime totals. Only the tip of each continuation chain owns its
// cumulative usage. SQLite serializes admission and the snapshot reservation.
export function sharedBudget(db, isManager) {
  db.exec(`CREATE TABLE IF NOT EXISTS swarm_shared_caps (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL, max_calls INTEGER, max_output_tokens INTEGER, revision INTEGER NOT NULL,
    PRIMARY KEY(project_id,scope)
  );
  CREATE TABLE IF NOT EXISTS swarm_rates (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    input_rate INTEGER NOT NULL, output_rate INTEGER NOT NULL, revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS swarm_bills (
    run_id TEXT PRIMARY KEY REFERENCES swarm_shared_usage(run_id) ON DELETE CASCADE,
    input INTEGER, held_input INTEGER, cost INTEGER, held_cost INTEGER, unpriced INTEGER, estimated INTEGER);
  CREATE TABLE IF NOT EXISTS swarm_shared_usage (
    run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL, calls INTEGER NOT NULL, spent INTEGER NOT NULL,
    reserved INTEGER NOT NULL, unknown INTEGER NOT NULL, superseded INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS swarm_shared_active ON swarm_shared_usage(project_id,owner_id) WHERE superseded=0;`);
  db.transaction(() => {
    if (!db.all('PRAGMA table_info(swarm_bills)').some(c => c.name === 'legacy')) {
      db.exec('ALTER TABLE swarm_bills ADD COLUMN legacy INTEGER DEFAULT 0');
    }
    const columns = db.all('PRAGMA table_info(swarm_shared_caps)');
    for (const key of ['max_input_tokens', 'max_cost']) {
      if (!columns.some(c => c.name === key)) db.exec('ALTER TABLE swarm_shared_caps ADD COLUMN ' + key + ' INTEGER');
    }
  });
  const pool = budgetPool(db);
  function location(project) {
    const link = pool.target(project);
    return { prefix: link ? 'pool.' : 'main.', id: link?.pool ?? project,
      user: actor => link ? pool.member(link, actor) : actor, linked: Boolean(link) };
  }
  function rates(project) {
    const { prefix, id } = location(project);
    return db.get(`SELECT input_rate,output_rate,revision FROM ${prefix}swarm_rates WHERE project_id=?`, [id]) ?? null;
  }
  function setRates(project, actor, body) {
    db.transaction(() => {
      if (!isManager(project, actor)) fail(403, '无权修改费率');
      if (!body || Object.keys(body).length !== 3 ||
          [body.input_rate, body.output_rate].some(v => !validRate(v))) {
        fail(422, '费率须为 0 到 100000 元，最多六位小数');
      }
      if ((rates(project)?.revision ?? 0) !== body.revision) fail(409, '费率已变更，请刷新');
      const { prefix, id, user } = location(project);
      user(actor);
      db.run(`INSERT OR REPLACE INTO ${prefix}swarm_rates VALUES (?,?,?,?)`,
        [id, body.input_rate, body.output_rate, body.revision + 1]);
    });
  }
  function journal(root) {
    if (root.billing) {
      const b = root.billing;
      db.run('INSERT OR REPLACE INTO main.swarm_bills VALUES (?,?,?,?,?,?,?,?)',
      [root.id, b.input, b.held_input, b.cost, b.held_cost, b.unpriced, b.estimated, b.legacy ?? 0]);
    }
    pool.sync(root);
  }
  function fail(status, message) {
    throw Object.assign(new Error(message), { status, code: 'SHARED_BUDGET' });
  }
  function caps(project, scope) {
    const { prefix, id } = location(project);
    return db.get(`SELECT max_calls,max_output_tokens,max_input_tokens,max_cost,revision FROM ${prefix}swarm_shared_caps WHERE project_id=? AND scope=?`,
      [id, scope]) ?? { max_calls: null, max_output_tokens: null, max_input_tokens: null, max_cost: null, revision: 0 };
  }
  function set(project, actor, scope, body) {
    return db.transaction(() => {
      if (!isManager(project, actor)) fail(403, '无权修改共享预算');
      const valid = n => Number.isSafeInteger(n) && n >= 0;
      if (!['team','personal'].includes(scope) || !body ||
          Object.keys(body).some(k => !['max_calls','max_output_tokens','max_input_tokens','max_cost','revision'].includes(k)) ||
          !valid(body.revision) || [body.max_calls, body.max_output_tokens, body.max_input_tokens ?? null, body.max_cost ?? null].some(n => n !== null && !valid(n))) {
        fail(422, '请填写非负整数或留空');
      }
      const { prefix, id, user } = location(project);
      const account = user(actor);
      const key = scope === 'team' ? scope : 'user:' + account;
      const prior = caps(project, key);
      if (prior.revision !== body.revision) fail(409, '共享预算已修改，请刷新');
      db.run(`INSERT OR REPLACE INTO ${prefix}swarm_shared_caps
        (project_id,scope,max_calls,max_output_tokens,revision,max_input_tokens,max_cost) VALUES (?,?,?,?,?,?,?)`,
        [id, key, body.max_calls, body.max_output_tokens, body.revision + 1,
          Object.hasOwn(body,'max_input_tokens') ? body.max_input_tokens : prior.max_input_tokens,
          Object.hasOwn(body,'max_cost') ? body.max_cost : prior.max_cost]);
    });
  }

  function read(project, actor, onlyLimited = false) {
    if (!isManager(project, actor)) fail(403, '无权读取共享预算');
    const { prefix, id, user, linked } = location(project);
    actor = user(actor);
    const team = caps(project, 'team');
    const personal = caps(project, 'user:' + actor);
    if (onlyLimited && [team, personal].every(c => c.max_calls === null && c.max_output_tokens === null && c.max_input_tokens === null && c.max_cost === null)) return null;
    const total = owner => ({ ...db.get(`SELECT
      COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(spent),0) AS spent,
      COALESCE(SUM(reserved),0) AS reserved, COALESCE(SUM(unknown),0) AS unknown
      FROM ${prefix}swarm_shared_usage WHERE project_id=? AND superseded=0 AND (? IS NULL OR owner_id=?)`,
      [id, owner, owner]) });
    const billing = owner => ({ ...db.get(`SELECT COALESCE(SUM(input),0) AS input,
      COALESCE(SUM(held_input),0) AS held_input, COALESCE(SUM(cost),0) AS cost,
      COALESCE(SUM(held_cost),0) AS held_cost, COALESCE(SUM(unpriced),0) AS unpriced,
      COALESCE(SUM(estimated),0) AS estimated,
      COALESCE(SUM(CASE WHEN b.run_id IS NULL THEN u.calls ELSE b.legacy END),0) AS legacy
      FROM ${prefix}swarm_shared_usage u LEFT JOIN ${prefix}swarm_bills b ON u.run_id=b.run_id
      WHERE u.project_id=? AND u.superseded=0 AND (? IS NULL OR u.owner_id=?)`, [id,owner,owner]) });
    return { linked, rates: rates(project), team: { ...team, usage: total(null), billing: billing(null) },
      personal: { ...personal, usage: total(actor), billing: billing(actor) } };
  }

  function remaining(root) {
    const data = read(root.project_id, root.owner_id, true);
    if (!data) return null;
    const scopes = [data.team, data.personal];
    return {
      input: Math.min(...scopes.map(c => (c.max_input_tokens ?? Infinity) - c.billing.input - c.billing.held_input)),
      cost: Math.min(...scopes.map(c => (c.max_cost ?? Infinity) - c.billing.cost - c.billing.held_cost)),
      calls: Math.min(...scopes.map(c => (c.max_calls ?? Infinity) - c.usage.calls)),
      tokens: Math.min(...scopes.map(c => (c.max_output_tokens ?? Infinity) - c.usage.spent - c.usage.reserved)),
    };
  }

  function checkResume(root, inputs) {
    const left = remaining(root);
    const count = root.nodes.filter(n => n.state !== 'succeeded').length;
    if (left && Math.min(left.calls, left.tokens) < count) fail(409, '共享预算不足以续跑');
    if (root.material_scope || (left && (Number.isFinite(left.input) || Number.isFinite(left.cost)))) {
      const sizes = inputs();
      const minimum = sizes.reduce((sum, n) => sum + n, 0) + count - sizes.length;
      if (left && minimum > left.input) fail(409, '输入预算不足以续跑');
      if (left && Number.isFinite(left.cost)) {
        const r = rates(root.project_id);
        const minimumCost = sizes.reduce((sum, n) => sum + price(n, 1, r), 0)
          + (count - sizes.length) * price(1, 1, r);
        if (!r || left.cost <= 0 || minimumCost > left.cost) {
          fail(409, '金额不足或缺少费率，无法续跑');
        }
      }
    }
  }

  function reserve(root, save, start) {
    return db.transaction(() => {
      const left = remaining(root);
      if (left && (!save || !db.get('SELECT 1 FROM swarm_shared_usage WHERE run_id=? AND superseded=0', [root.id]))) fail(409, '共享预算需要持久化运行记录');
      const limits = root.limits;
      if (left) {
        root.limits = { ...limits,
          max_calls: Math.min(limits.max_calls, root.usage.calls + Math.max(0, left.calls)),
          max_output_tokens: Math.min(limits.max_output_tokens,
            root.usage.spent + root.usage.reserved + Math.max(0, left.tokens)) };
      }
      let attempt;
      try { attempt = start(left, rates(root.project_id)); }
      finally { root.limits = limits; }
      if (attempt || root.state !== 'queued') save?.(root);
      return attempt;
    });
  }
  function install() {
    db.transaction(() => {
      if (db.get("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='swarm_charge_start'")) return;
      // Backfill once, including pre-upgrade interrupted runs. The same snapshot
      // write always commits both the reservation and its accounting entry.
      const amounts = prefix => ['calls','spent','reserved','unknown'].map(key =>
        `COALESCE(json_extract(${prefix}.snapshot,'$.usage.${key}'),0)`).join(',');
      db.exec(`
        INSERT OR IGNORE INTO swarm_shared_usage
        SELECT r.id,r.project_id,r.owner_id,${amounts('r')},
          EXISTS(SELECT 1 FROM swarm_runs s WHERE json_extract(s.snapshot,'$.resumed_from')=r.id)
        FROM swarm_runs r;
        INSERT OR IGNORE INTO swarm_bills
          SELECT id, json_extract(snapshot,'$.billing.input'), json_extract(snapshot,'$.billing.held_input'),
            json_extract(snapshot,'$.billing.cost'), json_extract(snapshot,'$.billing.held_cost'),
            json_extract(snapshot,'$.billing.unpriced'), json_extract(snapshot,'$.billing.estimated'),
            COALESCE(json_extract(snapshot,'$.billing.legacy'),0)
          FROM swarm_runs WHERE json_type(snapshot,'$.billing')='object';
        CREATE TRIGGER swarm_charge_start AFTER INSERT ON swarm_runs BEGIN
          UPDATE swarm_shared_usage SET superseded=1 WHERE run_id=json_extract(NEW.snapshot,'$.resumed_from');
          INSERT INTO swarm_shared_usage VALUES(NEW.id,NEW.project_id,NEW.owner_id,${amounts('NEW')},0);
        END;
        CREATE TRIGGER swarm_charge_update AFTER UPDATE OF snapshot ON swarm_runs WHEN OLD.finished=0 BEGIN
          UPDATE swarm_shared_usage SET (calls,spent,reserved,unknown)=(${amounts('NEW')}) WHERE run_id=NEW.id;
        END;
      `);
    });
  }
  return { bind: pool.bind, install, read, set, reserve, checkResume, journal, setRates };
}
