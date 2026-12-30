import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function materialAccess(db, store, isManager, authorize) {
  db.exec(`CREATE TABLE IF NOT EXISTS swarm_materials (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner TEXT NOT NULL, reviewer TEXT NOT NULL,
    agent TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL,
    state TEXT NOT NULL, chain TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    FOREIGN KEY(project_id,owner) REFERENCES project_members(project_id,user_id) ON DELETE CASCADE,
    FOREIGN KEY(project_id,reviewer) REFERENCES project_members(project_id,user_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS swarm_material_project ON swarm_materials(project_id,owner,reviewer);`);
  function fail(status = 404) {
    throw Object.assign(new Error(status === 409 ? '资料授权状态已变更或不可用' : '资料不存在或无权访问'),
      { status, code: 'MATERIAL_ACCESS' });
  }
  function eligible(file) {
    return file && !file.is_conflict && file.size_bytes > 0 && file.size_bytes <= 32768 &&
      /\.(txt|md|csv|tsv|json)$/i.test(file.name) && /^[\w-]+$/.test(file.version_id);
  }
  function check(row) {
    if (!row || !isManager(row.project_id, row.owner) || !isManager(row.project_id, row.reviewer)) fail();
    const [agent] = authorize(row.project_id, row.owner, [row.agent]);
    const file = store.version(row.project_id, row.version);
    if (agent.owner_id !== row.owner || !eligible(file) || row.digest !== file.sha256) fail();
    return file;
  }
  function request(project, owner, body) {
    return db.transaction(() => {
      if (!body || Object.keys(body).length !== 3 ||
          [body.agent, body.version, body.reviewer].some(id => typeof id !== 'string' || !id) ||
          body.reviewer === owner) fail();
      const digest = store.version(project, body.version)?.sha256;
      check({ ...body, project_id: project, owner, digest });
      const id = randomUUID();
      const now = Date.now();
      db.run("INSERT INTO swarm_materials VALUES (?,?,?,?,?,?,?,'pending',NULL,?,?)",
        [id, project, owner, body.reviewer, body.agent, body.version, digest, now, now]);
      return id;
    });
  }
  function change(project, actor, id, action) {
    return db.transaction(() => {
      const row = db.get('SELECT * FROM swarm_materials WHERE project_id=? AND id=?', [project, id]);
      if (!row || !isManager(project, actor) || ![row.owner, row.reviewer].includes(actor)) fail();
      if (action === 'revoked') {
        if (['declined','revoked'].includes(row.state)) fail(409);
      } else {
        if (action === 'enabled' && actor === row.owner) {
          if (row.state !== 'approved') fail(409);
        } else if (['approved','declined'].includes(action) && actor === row.reviewer) {
          if (row.state !== 'pending') fail(409);
        } else fail();
        check(row);
      }
      db.run('UPDATE swarm_materials SET state=?,updated=? WHERE id=?', [action, Date.now(), id]);
    });
  }
  function list(project, actor) {
    if (!isManager(project, actor)) fail();
    const files = store.fileVersions(project).filter(eligible)
      .map(({ version_id, name, version_no }) => ({ version_id, name, version_no }));
    const items = [];
    for (const row of db.all(`SELECT * FROM swarm_materials WHERE project_id=? AND
      (owner=? OR reviewer=?) ORDER BY rowid DESC`, [project, actor, actor])) {
      const mine = row.owner === actor;
      let valid = true;
      try { check(row); } catch (e) {
        if (![403,404].includes(e.status)) throw e;
        valid = false;
      }
      if (!mine && !valid) continue;
      items.push({ id: row.id, mine, version: row.version, agent: row.agent, state: row.state, valid,
        ...(mine ? { reviewer: row.reviewer } : {}) });
    }
    return { files, items };
  }

  function access(root, bind = false) {
    const { ids, chain } = root.material_scope;
    return ids.map(id => {
      const row = db.get('SELECT * FROM swarm_materials WHERE project_id=? AND owner=? AND id=?',
        [root.project_id, root.owner_id, id]);
      const file = check(row);
      if (row.agent !== root.agent_id || (bind ? row.state !== 'enabled' || row.chain !== null :
          row.state !== 'used' || row.chain !== chain)) fail(409);
      if (bind === true) db.run("UPDATE swarm_materials SET state='used',chain=?,updated=? WHERE id=?", [chain, Date.now(), id]);
      return file;
    });
  }
  function prepare(root, ids, save) {
    if (!save || !Array.isArray(ids) || !ids.length || ids.length > 8 ||
        new Set(ids).size !== ids.length || Array.from(ids).some(id => typeof id !== 'string') ||
        root.agent_ids.length !== 1) fail();
    const scope = { ids: [...ids], chain: root.id };
    access({ ...root, material_scope: scope }, 'validate');
    root.limits.max_depth = 0;
    return scope;
  }
  function memory(root) {
    return access(root).map(file => {
      const rel = path.join('files', file.version_id + '.bin');
      const base = fs.realpathSync(store.config.dataDir);
      const target = path.join(base, rel);
      let bytes;
      try {
        if (file.storage_path !== rel || fs.realpathSync(target) !== target ||
            !fs.statSync(target).isFile() || fs.statSync(target).size !== file.size_bytes) fail();
        bytes = fs.readFileSync(target);
      } catch { fail(); }
      if (createHash('sha256').update(bytes).digest('hex') !== file.sha256 || bytes.includes(0)) fail();
      try { return { version_id: file.version_id, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
      catch { fail(); }
    });
  }
  return { request, change, list, prepare, access, memory };
}
