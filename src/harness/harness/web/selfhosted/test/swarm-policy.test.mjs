import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from '../db.mjs';
import { Store } from '../store.mjs';
import { createSwarmPolicy } from '../swarm-policy.mjs';

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = new Store(db, {});
  const createUser = (username) => store.createUser({ username, usernameKey: username, passwordHash: 'fixture' });
  const createProject = (name, userId) => store.createProject({
    name, userId, dataPolicy: 'internal_only', defaultExecutor: 'mcp', goal: '',
  });
  const createAgent = (ownerId, label, executor = 'mcp', tools = []) => store.createAgent({
    ownerId, label, executor, tools, runtime: 'private runtime', modelRoute: 'private model',
  });
  const data = db.transaction(() => {
    const manager = createUser('manager').id;
    const member = createUser('member').id;
    const outsider = createUser('outsider').id;
    const project = createProject('第一项目', manager).id;
    const otherProject = createProject('第二项目', manager).id;
    store.addMember(project, member, 'member');
    store.addMember(otherProject, member, 'reviewer');
    const alpha = createAgent(manager, '调研');
    const beta = createAgent(member, '审核', 'harness');
    const pending = createAgent(member, '待审核', 'mcp', ['unrecognized_tool']);
    const outsideAgent = createAgent(outsider, '其他团队');
    return { manager, member, outsider, project, otherProject, alpha, beta, pending, outsideAgent };
  });
  return { db, store, policy: createSwarmPolicy({ db, store }), ...data };
}

const settings = (overrides = {}) => ({
  enabled: true, specialty: '', allow_from: [], allow_to: [], can_spawn: false, ...overrides,
});

test('project experts are visible to members, disabled by default, and scoped to each project', (t) => {
  const { db, store, policy, project, otherProject, manager, member, outsider, alpha, beta, pending } = fixture(t);
  const all = new Map(policy.list(project, member).map((profile) => [profile.id, profile]));
  assert.deepEqual(new Set(all.keys()), new Set([alpha.id, beta.id, pending.id]));
  assert.deepEqual(all.get(alpha.id), {
    id: alpha.id, owner_id: manager, label: alpha.label, executor: alpha.executor, policy_status: 'eligible',
    enabled: false, specialty: '', allow_from: [], allow_to: [], can_spawn: false,
  });
  assert.equal(all.get(pending.id).policy_status, 'pending');
  assert.throws(() => policy.list(project, outsider), { status: 404, code: 'NOT_FOUND' });

  const saved = policy.save(project, member, beta.id, settings({ specialty: '  审查证据  ', allow_from: [alpha.id] }));
  assert.equal(saved.specialty, '审查证据');
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.allow_from, [alpha.id]);
  assert.deepEqual(createSwarmPolicy({ db, store }).list(project, manager).find((entry) => entry.id === beta.id), saved);
  assert.equal(policy.list(otherProject, member).find((entry) => entry.id === beta.id).enabled, false);
});

test('expert settings require ownership, eligibility, and explicit project Agent IDs', (t) => {
  const { policy, project, manager, member, outsider, alpha, beta, pending, outsideAgent } = fixture(t);
  const forbidden = { status: 403, code: 'FORBIDDEN' };
  assert.throws(() => policy.save(project, manager, beta.id, settings()), forbidden);
  assert.throws(() => policy.save(project, member, pending.id, settings()), forbidden);
  assert.throws(() => policy.save(project, outsider, outsideAgent.id, settings()), { status: 404, code: 'NOT_FOUND' });

  for (const body of [
    undefined, {}, settings({ enabled: 1 }), settings({ can_spawn: 'yes' }), settings({ specialty: 'x'.repeat(501) }),
    settings({ model_route: 'forged' }), settings({ allow_to: '*' }), settings({ allow_to: ['*'] }),
    settings({ allow_to: [beta.id, beta.id] }), settings({ allow_to: [alpha.id] }),
    settings({ allow_from: [outsideAgent.id] }), settings({ allow_from: [pending.id] }),
  ]) {
    assert.throws(() => policy.save(project, manager, alpha.id, body), { status: 422, code: 'VALIDATION_ERROR' });
  }
  assert.equal(policy.list(project, manager).find((entry) => entry.id === alpha.id).enabled, false);
});

test('delegation requires both explicit grants and a separate grant for temporary experts', (t) => {
  const { policy, project, manager, member, alpha, beta } = fixture(t);
  const getAuthorized = () => policy.authorize(project, manager, [alpha.id, beta.id]);
  policy.save(project, manager, alpha.id, settings({ allow_to: [beta.id] }));
  policy.save(project, member, beta.id, settings());
  assert.equal(policy.canDelegate(getAuthorized(), alpha.id, beta.id), false);
  assert.equal(policy.canDelegate(getAuthorized(), alpha.id, null), false);

  policy.save(project, member, beta.id, settings({ allow_from: [alpha.id] }));
  assert.deepEqual(policy.authorize(project, manager, [alpha.id])[0].allow_to, []);
  assert.deepEqual(policy.authorize(project, manager, [beta.id])[0].allow_from, []);
  assert.deepEqual(policy.list(project, manager).find(a => a.id === alpha.id).allow_to, [beta.id]);
  assert.equal(policy.canDelegate(getAuthorized(), alpha.id, beta.id), true);
  assert.equal(policy.canDelegate(getAuthorized(), beta.id, alpha.id), false);
  assert.equal(policy.canDelegate(getAuthorized(), alpha.id, alpha.id), false);
  assert.equal(policy.canDelegate(getAuthorized(), 'a_unknown', null), false);

  policy.save(project, manager, alpha.id, settings({ can_spawn: true }));
  assert.equal(policy.canDelegate(getAuthorized(), alpha.id, beta.id), false);
  assert.equal(policy.canDelegate(getAuthorized(), alpha.id, null), true);
});

test('authorization rechecks the run owner and every selected expert against current project state', (t) => {
  const { db, store, policy, project, manager, member, alpha, beta } = fixture(t);
  const forbidden = { status: 403, code: 'FORBIDDEN' };
  const getAuthorized = () => policy.authorize(project, manager, [beta.id, alpha.id]);
  assert.throws(getAuthorized, forbidden);
  policy.save(project, manager, alpha.id, settings({ allow_to: [beta.id] }));
  policy.save(project, member, beta.id, settings({ allow_from: [alpha.id] }));
  assert.deepEqual(getAuthorized().map((profile) => profile.id), [beta.id, alpha.id]);
  assert.deepEqual(policy.authorize(project, manager, []), []);
  assert.throws(() => policy.authorize(project, member, [alpha.id]), forbidden);
  assert.throws(() => policy.authorize(project, manager, [alpha.id, alpha.id]), { status: 422, code: 'VALIDATION_ERROR' });

  db.transaction(() => store.setDisabled(member, true));
  assert.throws(getAuthorized, forbidden);
  assert.equal(policy.list(project, manager).find((entry) => entry.id === beta.id).enabled, false);
  db.transaction(() => store.setDisabled(member, false));

  db.transaction(() => db.run("UPDATE agents SET policy_status='pending' WHERE id=?", [beta.id]));
  assert.throws(getAuthorized, forbidden);
  db.transaction(() => db.run("UPDATE agents SET policy_status='eligible' WHERE id=?", [beta.id]));
  policy.save(project, member, beta.id, settings({ enabled: false }));
  assert.throws(getAuthorized, forbidden);
  policy.save(project, member, beta.id, settings());

  db.transaction(() => store.setDisabled(manager, true));
  assert.throws(getAuthorized, forbidden);
  db.transaction(() => store.setDisabled(manager, false));
  db.transaction(() => db.run("UPDATE project_members SET role='reviewer' WHERE project_id=? AND user_id=?", [project, manager]));
  assert.throws(getAuthorized, forbidden);
  db.transaction(() => db.run("UPDATE project_members SET role='manager' WHERE project_id=? AND user_id=?", [project, manager]));

  db.transaction(() => store.removeMember(project, member));
  assert.throws(getAuthorized, forbidden);
  assert.deepEqual(policy.list(project, manager).find((entry) => entry.id === alpha.id).allow_to, []);
  db.transaction(() => store.addMember(project, member, 'member'));
  assert.throws(getAuthorized, forbidden);
  policy.save(project, member, beta.id, settings());
  db.transaction(() => db.run('DELETE FROM agents WHERE id=?', [beta.id]));
  assert.throws(getAuthorized, forbidden);
});
