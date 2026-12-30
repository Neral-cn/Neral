import { randomUUID } from 'node:crypto';
// Only application state is journaled. Provider replies, prompts and
// credentials are not part of an engine snapshot.
export function authorizeTree(policy, root) {
  if (root.material_scope) policy.materials.access(root);
  const profiles = policy.authorize(root.project_id, root.owner_id, root.agent_ids);
  const cap = policy.discussionCap?.(root.project_id, root.owner_id) ?? Infinity;
  if (root.nodes.length - 1 > cap) {
    throw Object.assign(new Error('当前讨论人数超出授权'), { status: 403, code: 'FORBIDDEN' });
  }
  const agents = new Map(root.nodes.map(n => [n.id, n.agent_id]));
  for (const node of root.nodes) {
    if (node.parent_id && !policy.canDelegate(profiles, agents.get(node.parent_id), node.agent_id)) {
      throw Object.assign(new Error('委托授权已撤销'), { status: 403, code: 'FORBIDDEN' });
    }
  }
  return profiles;
}

function alive(pid) {
  // Signal zero checks existence only. Lack of permission does not prove exit.
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export function createSwarmRuns(db, policy) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS swarm_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      pid INTEGER NOT NULL,
      finished INTEGER NOT NULL,
      snapshot TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS swarm_owner ON swarm_runs(project_id, owner_id);
    CREATE INDEX IF NOT EXISTS swarm_active ON swarm_runs(finished) WHERE finished=0;
    CREATE UNIQUE INDEX IF NOT EXISTS swarm_continuation
      ON swarm_runs(json_extract(snapshot,'$.resumed_from'))
      WHERE json_extract(snapshot,'$.resumed_from') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS swarm_review_assignments (
      ticket TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      reviewer TEXT NOT NULL,
      UNIQUE(run_id,request_id),
      FOREIGN KEY(project_id,reviewer) REFERENCES project_members(project_id,user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS swarm_inbox ON swarm_review_assignments(project_id,reviewer);
    CREATE TRIGGER IF NOT EXISTS swarm_drop_owner_assignments
    AFTER DELETE ON project_members BEGIN
      DELETE FROM swarm_review_assignments WHERE project_id=OLD.project_id AND run_id IN (
        SELECT id FROM swarm_runs WHERE project_id=OLD.project_id AND owner_id=OLD.user_id
      );
    END;
    CREATE TABLE IF NOT EXISTS swarm_expansion_reviews (
      run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('approved','declined')),
      reviewed_by TEXT NOT NULL,
      reviewed_at INTEGER NOT NULL,
      PRIMARY KEY(run_id, request_id)
    );
  `);

  policy.shared?.install();

  function save(root) {
    db.transaction(() => {
      persist(root);
      policy.shared?.journal(root);
    });
  }

  function persist(root) {
    const finished = Number(root.finished_at !== undefined);
    const snapshot = JSON.stringify(root);
    if (root.state === 'queued') {
      db.run('INSERT INTO swarm_runs(id,project_id,owner_id,pid,finished,snapshot) VALUES (?,?,?,?,?,?)',
        [root.id, root.project_id, root.owner_id, process.pid, finished, snapshot]);
    } else {
      const { changes } = db.run('UPDATE swarm_runs SET finished=?,snapshot=? WHERE id=? AND finished=0',
        [finished, snapshot, root.id]);
      if (!changes) throw new Error('Swarm 运行已结束或被移除');
    }
  }

  async function recover() {
    if (!db.get('SELECT 1 FROM swarm_runs WHERE finished=0 LIMIT 1')) return;
    const { interruptRoot } = await import('../../src/swarm/engine.mjs');
    db.transaction(() => {
      for (const row of db.all('SELECT pid,snapshot FROM swarm_runs WHERE finished=0')) {
        if (alive(row.pid)) continue;
        const root = JSON.parse(row.snapshot);
        interruptRoot(root, Date.now());
        save(root);
      }
    });
  }

  // A bounded status listing never includes goals, reports or expert identities.
  function list(project, owner) {
    return db.all(`SELECT id, json_extract(snapshot,'$.state') AS state,
        json_extract(snapshot,'$.updated_at') AS updated_at,
        json_extract(snapshot,'$.usage') AS usage, json_extract(snapshot,'$.limits') AS limits,
        json_extract(snapshot,'$.interrupted') AS interrupted,
        json_array_length(snapshot,'$.expansion_requests') AS omitted
      FROM swarm_runs WHERE project_id=? AND owner_id=? ORDER BY rowid DESC LIMIT 20`,
      [project, owner]).map(row => ({ ...row, usage: JSON.parse(row.usage),
        limits: JSON.parse(row.limits), interrupted: Boolean(row.interrupted),
        ...(row.omitted ? { partial: true } : {}) }));
  }

  function get(project, owner, id) {
    const row = db.get('SELECT snapshot FROM swarm_runs WHERE project_id=? AND owner_id=? AND id=?',
      [project, owner, id]);
    if (!row) return null;
    const root = JSON.parse(row.snapshot);
    let profiles;
    try { profiles = authorizeTree(policy, root); }
    catch (error) {
      if ([403,404,409].includes(error.status)) return null;
      throw error;
    }
    if (root.expansion_requests?.length) {
      const assignments = db.all('SELECT request_id,reviewer FROM swarm_review_assignments WHERE run_id=?', [id]);
      const decisions = db.all('SELECT * FROM swarm_expansion_reviews WHERE run_id=?', [id]);
      for (const item of root.expansion_requests) {
        const parent = root.nodes.find(node => node.id === item.node_id);
        if (!parent || item.tasks.some(task => !policy.canDelegate(profiles, parent.agent_id, task.agent_id))) {
          return null;
        }
        const assignment = assignments.find(a => a.request_id === item.id);
        if (assignment) item.reviewer_id = assignment.reviewer;
        const review = decisions.find(r => r.request_id === item.id);
        if (review) Object.assign(item, { status: review.decision, reviewed_at: review.reviewed_at });
      }
    }
    return root;
  }

  function reject(status, code) {
    throw Object.assign(new Error(code), { status, code });
  }

  function pending(root, requestId) {
    const item = root?.expansion_requests?.find(entry => entry.id === requestId);
    if (!item || item.scope !== 'assistants') reject(404, 'NOT_FOUND');
    if (item.status !== 'pending') reject(409, 'ALREADY_REVIEWED');
    if (root.finished_at === undefined || root.interrupted || root.state === 'cancelled') {
      reject(409, 'RUN_NOT_REVIEWABLE');
    }
    return item;
  }

  // Explicit consent for one request only. Rotate the ticket on every reassignment.
  function assignReview(project, actor, runId, requestId, reviewer) {
    return db.transaction(() => {
      pending(get(project, actor, runId), requestId);
      if (reviewer !== null && (typeof reviewer !== 'string' || reviewer === actor ||
          !policy.isManager(project, reviewer))) reject(404, 'NOT_FOUND');
      db.run('DELETE FROM swarm_review_assignments WHERE run_id=? AND request_id=?', [runId, requestId]);
      if (reviewer !== null) {
        db.run('INSERT INTO swarm_review_assignments VALUES (?,?,?,?,?)',
          [randomUUID(), project, runId, requestId, reviewer]);
      }
    });
  }

  function covered(root, item) {
    return Number.isSafeInteger(item.requested_limit) && item.requested_limit > 0 &&
      item.requested_limit <= policy.discussionCap(root.project_id, root.owner_id);
  }

  // No run ID, owner, current personal cap, goals, agent IDs or task data cross this boundary.
  function assigned(project, actor, ticket) {
    if (!policy.isManager(project, actor)) reject(404, 'NOT_FOUND');
    const row = db.get(`SELECT r.owner_id,a.run_id,a.request_id FROM swarm_review_assignments a
      JOIN swarm_runs r ON r.id=a.run_id AND r.project_id=a.project_id
      WHERE a.project_id=? AND a.reviewer=? AND a.ticket=?`, [project, actor, ticket]);
    if (!row || row.owner_id === actor) reject(404, 'NOT_FOUND');
    const root = get(project, row.owner_id, row.run_id);
    const item = pending(root, row.request_id);
    return { root, item };
  }

  function inbox(project, actor) {
    return db.transaction(() => {
      if (!policy.isManager(project, actor)) reject(404, 'NOT_FOUND');
      const rows = db.all(`SELECT a.ticket FROM swarm_review_assignments a
        WHERE a.project_id=? AND a.reviewer=? AND NOT EXISTS (
          SELECT 1 FROM swarm_expansion_reviews d WHERE d.run_id=a.run_id AND d.request_id=a.request_id)
        ORDER BY a.rowid DESC`, [project, actor]);
      const items = [];
      for (const { ticket } of rows) {
        try {
          const { root, item } = assigned(project, actor, ticket);
          items.push({ ticket, requested_limit: item.requested_limit, can_approve: covered(root, item) });
          if (items.length === 50) break;
        } catch (error) {
          if (error.status !== 404) throw error;
        }
      }
      return items;
    });
  }

  function record(root, item, actor, decision) {
    if (!['approved', 'declined'].includes(decision)) reject(422, 'INVALID_DECISION');
    if (decision === 'approved' && !covered(root, item)) reject(403, 'DISCUSSION_CAP_EXCEEDED');
    const reviewed_at = Date.now();
    db.run('INSERT INTO swarm_expansion_reviews VALUES (?,?,?,?,?)',
      [root.id, item.id, decision, actor, reviewed_at]);
    return { id: item.id, status: decision, reviewed_at };
  }

  function decide(project, actor, ticket, decision) {
    return db.transaction(() => {
      const { root, item } = assigned(project, actor, ticket);
      record(root, item, actor, decision);
      return { status: decision };
    });
  }

  // Legacy internal owner decisions are unavailable while another manager is assigned.
  function reviewExpansion(project, actor, runId, requestId, decision) {
    return db.transaction(() => {
      const root = get(project, actor, runId);
      const item = pending(root, requestId);
      if (item.reviewer_id) reject(403, 'REVIEW_ASSIGNED');
      return record(root, item, actor, decision);
    });
  }

  // BEGIN IMMEDIATE covers the permission check and the first snapshot.
  // The claim survives restart, even if the new run is itself interrupted.
  function resume({ project_id, owner_id, run_id, node_ids }, build) {
    return db.transaction(() => {
      const source = get(project_id, owner_id, run_id);
      if (!source || source.awaiting_materials) {
        throw Object.assign(new Error('运行不存在或无权访问'), { status: 404, code: 'NOT_FOUND' });
      }
      if (db.get("SELECT 1 FROM swarm_runs WHERE json_extract(snapshot,'$.resumed_from')=?", [run_id])) {
        throw Object.assign(new Error('该中断记录已续跑'), { status: 409, code: 'SWARM_ALREADY_RESUMED' });
      }
      const root = build(source, node_ids);
      save(root);
      return root;
    });
  }

  return { save, recover, list, get, resume, assignReview, inbox, decide, reviewExpansion };
}
