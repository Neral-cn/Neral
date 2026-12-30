import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Trusted host provisioning only. No HTTP endpoint accepts a path or identity map.
// BEGIN IMMEDIATE locks both files before checking counters. The executor is called
// only after COMMIT. Startup rebuilds this source's projection from local snapshots.
const connected = new WeakMap();
function requirePool(ok) {
  if (!ok) throw Object.assign(new Error('共享账本不可用或身份映射不匹配'), { status: 409, code: 'BUDGET_POOL' });
}
export function budgetPool(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS swarm_pool_binding (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), project TEXT NOT NULL,
    filename TEXT NOT NULL, pool TEXT NOT NULL, source TEXT NOT NULL, mapping TEXT NOT NULL
  )`);
  const binding = () => db.get('SELECT * FROM swarm_pool_binding');
  function target(project) {
    const link = connected.get(db);
    if (link?.project === project) {
      requirePool(fs.existsSync(link.filename) &&
        db.get('SELECT id FROM pool.identity')?.id === link.pool);
      return link;
    }
    requirePool(binding()?.project !== project);
    return null;
  }
  function member(link, actor) {
    const key = link.members.get(actor);
    requirePool(key);
    return key;
  }
  function mirror(link, runId) {
    const u = db.get('SELECT * FROM main.swarm_shared_usage WHERE run_id=? AND project_id=?', [runId,link.project]);
    requirePool(u);
    const id = link.source + '/' + runId;
    db.run('INSERT OR REPLACE INTO pool.swarm_shared_usage VALUES (?,?,?,?,?,?,?,?)',
      [id, link.pool, member(link, u.owner_id), u.calls, u.spent, u.reserved, u.unknown, u.superseded]);
    db.run(`INSERT OR REPLACE INTO pool.swarm_bills SELECT ?,input,held_input,cost,held_cost,unpriced,estimated,legacy
      FROM main.swarm_bills WHERE run_id=?`, [id, runId]);
  }
  function sync(root) {
    const link = target(root.project_id);
    if (!link) return;
    if (root.resumed_from) mirror(link, root.resumed_from);
    mirror(link, root.id);
  }
  function open(row, create, restore) {
    const link = { ...row, members: new Map(Object.entries(JSON.parse(row.mapping))) };
    const local = db.get("SELECT file FROM pragma_database_list WHERE name='main'").file;
    requirePool(local && !connected.has(db) && !db.transactionDepth && path.isAbsolute(link.filename));
    if (!create) requirePool(fs.existsSync(link.filename));
    else fs.closeSync(fs.openSync(link.filename, 'wx'));
    db.run('ATTACH DATABASE ? AS pool', [link.filename]);
    try {
      db.exec('PRAGMA pool.synchronous=FULL');
      db.transaction(() => {
        if (create) {
          db.exec(`CREATE TABLE pool.identity(id TEXT PRIMARY KEY);
            CREATE TABLE pool.sources(id TEXT PRIMARY KEY, location TEXT UNIQUE NOT NULL);
            CREATE TABLE pool.swarm_shared_caps(project_id,scope,max_calls,max_output_tokens,revision,max_input_tokens,max_cost,PRIMARY KEY(project_id,scope));
            CREATE TABLE pool.swarm_rates(project_id PRIMARY KEY,input_rate,output_rate,revision);
            CREATE TABLE pool.swarm_shared_usage(run_id PRIMARY KEY,project_id,owner_id,calls,spent,reserved,unknown,superseded);
            CREATE TABLE pool.swarm_bills(run_id PRIMARY KEY,input,held_input,cost,held_cost,unpriced,estimated,legacy);`);
          db.run('INSERT INTO pool.identity VALUES (?)', [link.pool]);
        }
        requirePool(db.get('SELECT id FROM pool.identity')?.id === link.pool);
        const location = createHash('sha256').update(fs.realpathSync(local)).digest('hex');
        if (restore) {
          requirePool(db.get('SELECT location FROM pool.sources WHERE id=?', [link.source])?.location === location);
        } else {
          requirePool(!binding() && db.get('SELECT 1 FROM projects WHERE id=?', [link.project]));
          requirePool(!db.get('SELECT 1 FROM swarm_runs WHERE project_id=? AND finished=0', [link.project]));
          db.run('INSERT INTO pool.sources VALUES (?,?)', [link.source, location]);
          db.run('INSERT INTO swarm_pool_binding VALUES (1,?,?,?,?,?)',
            [link.project,link.filename,link.pool,link.source,link.mapping]);
          const rates = db.get('SELECT * FROM main.swarm_rates WHERE project_id=?', [link.project]);
          const prior = db.get('SELECT * FROM pool.swarm_rates');
          if (rates && prior) requirePool(rates.input_rate === prior.input_rate && rates.output_rate === prior.output_rate);
          if (!create && rates && !prior) requirePool(false);
          if (rates && !prior) db.run('INSERT INTO pool.swarm_rates VALUES (?,?,?,?)',
            [link.pool,rates.input_rate,rates.output_rate,rates.revision]);
          for (const cap of db.all('SELECT * FROM main.swarm_shared_caps WHERE project_id=?', [link.project])) {
            const scope = cap.scope === 'team' ? 'team' : 'user:' + member(link, cap.scope.slice(5));
            const old = db.get('SELECT * FROM pool.swarm_shared_caps WHERE scope=?', [scope]);
            const min = k => old?.[k] == null ? cap[k] : Math.min(old[k], cap[k] ?? Infinity);
            db.run('INSERT OR REPLACE INTO pool.swarm_shared_caps VALUES (?,?,?,?,?,?,?)',
              [link.pool,scope,min('max_calls'),min('max_output_tokens'),Math.max(old?.revision ?? 0,cap.revision)+1,
                min('max_input_tokens'),min('max_cost')]);
          }
        }
        for (const u of db.all('SELECT run_id FROM main.swarm_shared_usage WHERE project_id=?', [link.project])) {
          mirror(link, u.run_id);
        }
      });
      connected.set(db, link);
      return link.pool;
    } catch (error) {
      db.exec('DETACH DATABASE pool');
      throw error;
    }
  }
  function bind(project, filename, members, pool = null) {
    const keys = Object.values(members);
    requirePool(keys.length && new Set(keys).size === keys.length &&
      keys.every(k => typeof k === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(k)));
    for (const id of Object.keys(members)) requirePool(db.get(
      'SELECT 1 FROM project_members WHERE project_id=? AND user_id=?', [project,id]));
    return open({ project, filename, pool: pool ?? randomUUID(), source: randomUUID(),
      mapping: JSON.stringify(members) }, pool === null, false);
  }
  const existing = binding();
  if (existing && !connected.has(db)) open(existing, false, true);
  return { target, member, bind, sync };
}
