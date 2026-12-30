import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bootstrapAdmin } from '../admin.mjs';
import { loadConfig } from '../config.mjs';
import { createSelfHostedServer } from '../server.mjs';
import { createSwarmPolicy } from '../swarm-policy.mjs';
import { createSwarmRuns } from '../swarm-runs.mjs';
import { discussionAllocation } from '../swarm-runner.mjs';

async function setup(t, factory = createSelfHostedServer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-resume-'));
  // No HTTP listener or frontend build is needed for these internal calls.
  const webRoot = fs.mkdirSync(path.join(dir, 'static'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '');
  const config = loadConfig({ NERAL_DATA_DIR: dir, NERAL_WEB_ROOT: webRoot,
    NERAL_PORT: '0', NERAL_HOST: '127.0.0.1', NERAL_ALLOW_INSECURE_HTTP: '1' });
  const peers = [];
  let app;
  t.after(async () => {
    for (const peer of peers) await peer.stop();
    await app?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await bootstrapAdmin(config, { username: 'admin', password: 'admin-pass-12345' });
  app = factory(config);
  const owner_id = app.store.userByUsernameKey('admin').id;
  const project_id = app.store.createProject({ name: '核对报名', userId: owner_id,
    dataPolicy: 'internal_only', defaultExecutor: 'harness', goal: '' }).id;
  const agent_id = app.store.createAgent({ ownerId: owner_id, label: '统计', executor: 'harness',
    runtime: 'swarm', modelRoute: 'swarm', tools: ['finish'] }).id;
  const grant = can_spawn => createSwarmPolicy(app).save(project_id, owner_id, agent_id, {
    enabled: true, specialty: '', allow_from: [], allow_to: [], can_spawn,
  });
  const history = () => createSwarmRuns(app.db, createSwarmPolicy(app));
  grant(true);
  async function restart() {
    await app.stop();
    app = null;
    app = factory(config);
    return app;
  }
  return { app, peers, restart, grant, history, project_id, owner_id, agent_id };
}

// Serial leaves guarantee the first result is durable before the second starts.
async function startPartial({ app, project_id, owner_id, agent_id }, signal) {
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  const pending = app.runSwarm({
    project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '汇总',
    limits: { max_parallel: 1, max_nodes: 3, max_calls: 6, max_depth: 1, max_output_tokens: 8000 },
  }, { signal, complete(_, messages, opts) {
    const { goal, depth } = JSON.parse(messages[0].content);
    if (goal === '去重') {
      entered.resolve(opts.signal);
      return late.promise;
    }
    opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
    if (depth) return '24 条';
    return ['条数', '去重'].map(goal => ({ name: 'spawn_agent', args: { goal } }));
  } });
  const active = await Promise.race([entered.promise, pending.then(run => assert.fail('未进入去重 ' + run.state))]);
  return { pending, late, active };
}

test('已占用名额与团队、个人上限共同约束本轮分派', () => {
  // Synthetic fixtures, independently checked before inclusion. No model call at test time.
  for (const [team, personal, used, requested, allowed, pending] of [
    [5, 2, 0, 3, 2, 1], [2, 5, 1, 3, 1, 2], [0, 2, 0, 3, 0, 3],
    [5, 3, 3, 3, 0, 3], [5, 5, 2, 3, 3, 0], [4, 5, 2, 3, 2, 1],
  ]) {
    assert.deepEqual(discussionAllocation(Math.min(team, personal), used, requested), { allowed, pending });
  }
});

test('扩权审核单独落盘，须复核本人、授权和双层上限，不能自动补跑', async t => {
  const { app, project_id, owner_id, agent_id, history, grant, restart } = await setup(t);
  const policy = createSwarmPolicy(app);
  const cap = (scope, n) => policy.setDiscussionCap(project_id, owner_id, scope, n);
  cap('team', 1);
  cap('personal', 1);
  const calls = [];
  const run = await app.runSwarm({
    project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '讨论',
    limits: { max_parallel: 2, max_nodes: 3, max_calls: 5, max_depth: 1, max_output_tokens: 8000 },
  }, { complete(_, messages) {
    const turn = JSON.parse(messages[0].content);
    calls.push(turn);
    if (turn.depth) return '已核对行数';
    if (turn.children.length) return '仅核对行数，尚未去重';
    return ['行数', '去重'].map(goal => ({ name: 'spawn_agent', args: { goal } }));
  } });
  assert.equal(calls[0].available_assistants, 1);
  assert.deepEqual(calls.at(-1).pending_expansions, [1]);
  const request = run.expansion_requests[0];
  const runs = history();
  assert.equal(runs.list(project_id, owner_id)[0].partial, true);
  const review = (who, decision) => runs.reviewExpansion(project_id, who, run.id, request.id, decision);
  assert.throws(() => review('other', 'approved'), { status: 404 });
  assert.throws(() => review(owner_id, 'execute'), { status: 422 });
  cap('team', 2);
  assert.throws(() => review(owner_id, 'approved'), { code: 'DISCUSSION_CAP_EXCEEDED' });
  cap('personal', 2);
  grant(false);
  assert.throws(() => review(owner_id, 'approved'), { status: 404 });
  grant(true);
  assert.equal(review(owner_id, 'approved').status, 'approved');
  assert.throws(() => review(owner_id, 'declined'), { code: 'ALREADY_REVIEWED' });
  const reopened = await restart();
  const after = history().get(project_id, owner_id, run.id);
  assert.equal(after.expansion_requests[0].status, 'approved');
  assert.deepEqual(after.usage, run.usage);
  assert.deepEqual(calls.map(turn => turn.goal), ['讨论', '行数', '讨论']);
  const stored = reopened.db.get('SELECT snapshot FROM swarm_runs WHERE id=?', [run.id]);
  assert.deepEqual(JSON.parse(stored.snapshot), run);
});

test('团队和个人取严，范围内讨论，额外助手只申请不执行', async t => {
  const { app, project_id, owner_id, agent_id, history } = await setup(t);
  const policy = createSwarmPolicy(app);
  const member = app.store.createUser({ username: 'reader', usernameKey: 'reader', passwordHash: 'fixture' }).id;
  app.store.addMember(project_id, member, 'member');
  assert.throws(() => policy.setDiscussionCap(project_id, member, 'team', 9), { status: 403 });
  for (const [team, personal, allowed] of [[5, 2, 2], [2, 5, 2], [0, 2, 0], [5, 3, 3]]) {
    policy.setDiscussionCap(project_id, owner_id, 'team', team);
    policy.setDiscussionCap(project_id, owner_id, 'personal', personal);
    const calls = [];
    const run = await app.runSwarm({
      project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '讨论',
      limits: { max_parallel: 2, max_nodes: 4, max_calls: 5, max_depth: 1, max_output_tokens: 12000 },
    }, { complete(_, messages) {
      const { goal, depth, children } = JSON.parse(messages[0].content);
      if (depth) { calls.push(goal); return goal; }
      if (children.length) return children.map(child => child.result).join('/');
      return ['甲', '乙', '丙'].map(goal => ({ name: 'spawn_agent', args: { goal } }));
    } });
    assert.deepEqual(calls, ['甲', '乙', '丙'].slice(0, allowed));
    const saved = history().get(project_id, owner_id, run.id);
    assert.equal(saved.state, allowed ? 'succeeded' : 'failed');
    assert.equal(saved.expansion_requests?.[0].tasks.length ?? 0, 3 - allowed);
    if (allowed < 3) {
      const item = saved.expansion_requests[0];
      assert.equal(item.status, 'pending');
      history().reviewExpansion(project_id, owner_id, run.id, item.id, 'declined');
      assert.equal(history().get(project_id, owner_id, run.id).expansion_requests[0].status, 'declined');
      assert.equal(policy.discussionCap(project_id, owner_id), Math.min(team, personal));
    }
  }
});

test('主动取消保留已完成结果，迟到回复和重开库均不能恢复执行', { timeout: 10000 }, async t => {
  const fixture = await setup(t);
  const { project_id, owner_id, restart, history } = fixture;
  const controller = new AbortController();
  const { pending, late, active } = await startPartial(fixture, controller.signal);
  controller.abort();
  const run = await pending;
  assert.equal(active.aborted, true);
  assert.equal(run.state, 'cancelled');
  assert.ok(!run.interrupted && !run.nodes.some(node => node.interrupted_from));
  assert.deepEqual(run.nodes.map(node => node.state), ['cancelled', 'succeeded', 'cancelled']);
  assert.equal(run.nodes[1].result, '24 条');
  assert.deepEqual(run.usage, { calls: 3, spent: 1610, reserved: 0, unknown: 1 });
  const snapshot = structuredClone(run);
  late.resolve('迟到的 18 人');
  const request = { project_id, owner_id, run_id: run.id, node_ids: [run.nodes[2].id] };
  let retries = 0;
  const reject = app => assert.rejects(app.resumeSwarm(request, {
    complete() { retries++; return '不应执行'; },
  }), { status: 409, code: 'SWARM_NOT_RESUMABLE' });
  await reject(fixture.app);
  await reject(await restart());
  assert.equal(retries, 0);
  const runs = history();
  assert.deepEqual(runs.list(project_id, owner_id).map(row => row.id), [run.id]);
  assert.deepEqual(runs.get(project_id, owner_id, run.id), snapshot);
});

// Reproduce the pre-interrupted_from format in this test's private database.
function storeLegacy(app, run) {
  const legacy = structuredClone(run);
  for (const node of legacy.nodes) {
    if (node.interrupted_from) assert.equal(node.error, 'Swarm 因服务重启中断');
    delete node.interrupted_from;
  }
  const { changes } = app.db.run('UPDATE swarm_runs SET snapshot=? WHERE id=? AND finished=1',
    [JSON.stringify(legacy), run.id]);
  assert.equal(changes, 1);
  return legacy;
}

test('旧快照依据固定中断错误恢复，仅补未完成子任务和汇总', { timeout: 10000 }, async t => {
  const fixture = await setup(t);
  const { project_id, owner_id, restart, history, grant } = fixture;
  const { pending, late } = await startPartial(fixture);
  const writer = await restart();
  const legacy = storeLegacy(writer, await pending);
  late.resolve('迟到的回复');
  const app = await restart();
  const request = { project_id, owner_id, run_id: legacy.id, node_ids: [legacy.nodes[2].id] };
  const calls = [];
  const executor = { complete(_, messages, opts) {
    const { goal, depth, children } = JSON.parse(messages[0].content);
    calls.push(goal);
    opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
    return depth ? '18 人' : children.map(child => child.result).join('/');
  } };
  grant(false);
  await assert.rejects(app.resumeSwarm(request, executor), { status: 404 });
  assert.deepEqual(calls, []);
  grant(true);
  const final = await app.resumeSwarm(request, executor);
  assert.equal(final.state, 'succeeded');
  assert.equal(final.resumed_from, legacy.id);
  assert.deepEqual(final.nodes[1], legacy.nodes[1]);
  assert.deepEqual(final.nodes.map(node => node.attempts), [2, 1, 2]);
  assert.equal(final.result, '24 条/18 人');
  assert.deepEqual(final.usage, { calls: 5, spent: 1620, reserved: 0, unknown: 1 });
  const reopened = await restart();
  await assert.rejects(reopened.resumeSwarm(request, executor), { code: 'SWARM_ALREADY_RESUMED' });
  assert.deepEqual(calls, ['去重', '汇总']);
  const runs = history();
  assert.deepEqual(runs.list(project_id, owner_id).map(row => row.id), [final.id, legacy.id]);
  assert.deepEqual(runs.get(project_id, owner_id, legacy.id), legacy);
});

function competitor(dataDir) {
  const child = fork(new URL('./fixtures/swarm-resume-worker.mjs', import.meta.url), [dataDir],
    { execArgv: [], windowsHide: true, timeout: 12000 });
  const closed = once(child, 'close');
  const receive = async () => {
    const message = await Promise.race([once(child, 'message'), closed.then(() => null)]);
    assert.ok(message, '续跑进程提前退出');
    return message[0];
  };
  return { child, closed, receive };
}

test('两个独立进程竞争同一中断记录，执行中拒绝重复领取且只结算一次', { timeout: 20000 }, async t => {
  const fixture = await setup(t);
  const { project_id, owner_id, restart, history } = fixture;
  const { pending, late } = await startPartial(fixture);
  const app = await restart();
  const source = await pending;
  late.resolve('迟到的回复');
  assert.deepEqual(source.usage, { calls: 3, spent: 1610, reserved: 0, unknown: 1 });
  const request = { project_id, owner_id, run_id: source.id, node_ids: [source.nodes[2].id] };
  const peers = [];
  try {
    for (let i = 0; i < 2; i++) peers.push(competitor(app.config.dataDir));
    const ready = await Promise.all(peers.map(peer => peer.receive()));
    assert.deepEqual(ready, peers.map(({ child }) => ({ type: 'ready', pid: child.pid })));
    assert.equal(new Set([process.pid, ...ready.map(msg => msg.pid)]).size, 3);

    // Both connections are open. Hold the winning turn until the other process responds.
    const replies = peers.map(peer => peer.receive());
    for (const peer of peers) peer.child.send(request);
    const outcomes = await Promise.all(replies);
    const winner = outcomes.findIndex(msg => msg.type === 'executing');
    assert.notEqual(winner, -1);
    assert.deepEqual(outcomes[winner], { type: 'executing', goal: '去重' });
    assert.deepEqual(outcomes[1 - winner], {
      type: 'rejected', status: 409, code: 'SWARM_ALREADY_RESUMED', calls: [],
    });
    const runs = history();
    const rows = runs.list(project_id, owner_id);
    assert.equal(rows.length, 2);
    const active = runs.get(project_id, owner_id, rows[0].id);
    assert.equal(active.state, 'running');
    assert.equal(active.resumed_from, source.id);
    assert.deepEqual(active.usage, { calls: 4, spent: 1610, reserved: 1600, unknown: 1 });
    const finished = peers[winner].receive();
    peers[winner].child.send('finish');
    assert.deepEqual(await finished, { type: 'finished', id: active.id, calls: ['去重', '汇总'] });
    for (const peer of peers) assert.deepEqual(await peer.closed, [0, null]);

    await restart();
    const reopened = history();
    assert.deepEqual(reopened.list(project_id, owner_id).map(row => row.id), [active.id, source.id]);
    assert.deepEqual(reopened.get(project_id, owner_id, source.id), source);
    const final = reopened.get(project_id, owner_id, active.id);
    assert.equal(final.state, 'succeeded');
    assert.equal(final.result, '24 条/18 人');
    assert.deepEqual(final.nodes[1], source.nodes[1]);
    assert.deepEqual(final.nodes.map(n => n.attempts), [2, 1, 2]);
    assert.deepEqual(final.usage, { calls: 5, spent: 1620, reserved: 0, unknown: 1 });
  } finally {
    for (const { child } of peers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.allSettled(peers.map(peer => peer.closed));
  }
});

test('普通失败与服务中断并存时，只选中断节点或全选叶节点均不得续跑', { timeout: 10000 }, async t => {
  const { app, restart, history, project_id, owner_id, agent_id } = await setup(t);
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  const goals = ['普通失败', '等待回复', '接替空位'];
  const pending = app.runSwarm({
    project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '核对',
    limits: { max_parallel: 2, max_nodes: 4, max_calls: 10, max_depth: 1, max_output_tokens: 12000 },
  }, { complete(_, messages, opts) {
    const { goal, depth } = JSON.parse(messages[0].content);
    if (!depth || goal === goals[0]) {
      opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
      if (depth) throw new Error('模拟普通失败');
      return goals.map(goal => ({ name: 'spawn_agent', args: { goal } }));
    }
    // With two slots the third leaf can start only after the failure is saved.
    if (goal === goals[2]) entered.resolve();
    return late.promise;
  } });
  await Promise.race([entered.promise, pending.then(run => assert.fail('未进入第三个子任务 ' + run.state))]);
  const reopened = await restart();
  const run = await pending;
  late.resolve('迟到的结果');
  assert.equal(run.interrupted, true);
  assert.equal(run.state, 'failed');
  assert.deepEqual(run.nodes.map(n => n.interrupted_from), ['waiting_children', undefined, 'running', 'running']);
  assert.equal(run.nodes[1].state, 'failed');
  assert.equal(run.nodes[1].error, '专家调用失败');
  assert.deepEqual(run.usage, { calls: 4, spent: 3210, reserved: 0, unknown: 2 });

  async function checkRejected(server, source) {
    let retries = 0;
    for (const nodes of [source.nodes.slice(2), source.nodes.slice(1)]) {
      await assert.rejects(server.resumeSwarm({
        project_id, owner_id, run_id: source.id, node_ids: nodes.map(n => n.id),
      }, { complete() { retries++; return '不应执行'; } }), {
        status: 409, code: 'SWARM_NOT_RESUMABLE', message: '运行包含非中断失败，无法续跑',
      });
    }
    assert.equal(retries, 0);
    const runs = history();
    assert.deepEqual(runs.list(project_id, owner_id).map(row => row.id), [source.id]);
    assert.deepEqual(runs.get(project_id, owner_id, source.id), source);
  }
  await checkRejected(reopened, run);
  const legacy = storeLegacy(reopened, run);
  await t.test('旧快照也拒绝混有普通失败的运行', async () => checkRejected(await restart(), legacy));
});

test('父汇总连续中断两次，仅最新记录可获授权再汇总，保留子结果和累计预算', async t => {
  const fixture = await setup(t);
  const { restart, grant, history, project_id, owner_id, agent_id } = fixture;
  let { app } = fixture;
  const limits = { max_parallel: 2, max_nodes: 3, max_calls: 6, max_depth: 1, max_output_tokens: 3220 };
  const request = { project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '汇总', limits };
  const resume = run => ({ project_id, owner_id, run_id: run.id, node_ids: [run.nodes[0].id] });
  const calls = [];
  const reports = [];
  const leaves = { 条数: '24 条', 去重: '18 人' };
  function executor(onSummary) {
    return { complete(owner, messages, opts) {
      const { depth, goal, children } = JSON.parse(messages[0].content);
      calls.push([owner, goal]);
      if (!depth && children?.length) {
        reports.push(children.map(child => child.result));
        if (onSummary) return onSummary();
      }
      opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
      if (depth) return leaves[goal];
      if (children?.length) return children.map(child => child.result).join('/');
      return Object.keys(leaves).map(goal => ({ name: 'spawn_agent', args: { goal } }));
    } };
  }

  // Stop the real runner while synthesis holds its reservation. No HTTP listener.
  async function interrupt(start) {
    const entered = Promise.withResolvers();
    const late = Promise.withResolvers();
    const pending = start(executor(() => { entered.resolve(); return late.promise; }));
    await Promise.race([entered.promise, pending.then(run => assert.fail('未进入汇总 ' + run.state))]);
    app = await restart();
    const run = await pending;
    late.resolve('迟到的汇总');
    assert.equal(run.interrupted, true);
    assert.equal(run.nodes[0].interrupted_from, 'running');
    return run;
  }

  const first = await interrupt(options => app.runSwarm(request, options));
  assert.deepEqual(first.usage, { calls: 4, spent: 1615, reserved: 0, unknown: 1 });
  const second = await interrupt(options => app.resumeSwarm(resume(first), options));
  assert.equal(second.resumed_from, first.id);
  assert.deepEqual(second.usage, { calls: 5, spent: 3215, reserved: 0, unknown: 2 });
  assert.deepEqual(second.nodes.slice(1), first.nodes.slice(1));

  const finish = executor();
  const duplicate = { code: 'SWARM_ALREADY_RESUMED' };
  await assert.rejects(app.resumeSwarm(resume(first), finish), duplicate);
  await assert.rejects(app.resumeSwarm({ ...resume(second), node_ids: [second.nodes[1].id] }, finish),
    { code: 'SWARM_NOT_RESUMABLE' });
  grant(false);
  await assert.rejects(app.resumeSwarm(resume(second), finish), { status: 404 });
  assert.equal(calls.length, 5);
  assert.equal(history().list(project_id, owner_id).length, 2);
  grant(true);

  const final = await app.resumeSwarm(resume(second), finish);
  assert.equal(final.state, 'succeeded');
  assert.equal(final.resumed_from, second.id);
  assert.deepEqual(final.resumed_nodes, [first.nodes[0].id]);
  assert.deepEqual(final.nodes.slice(1), first.nodes.slice(1));
  assert.deepEqual(final.nodes.map(node => node.attempts), [4, 1, 1]);
  assert.deepEqual(final.limits, limits);
  assert.deepEqual(final.usage, { calls: 6, spent: 3220, reserved: 0, unknown: 2 });
  assert.equal(final.result, '24 条/18 人');

  app = await restart();
  for (const source of [first, second]) await assert.rejects(app.resumeSwarm(resume(source), finish), duplicate);
  const runs = history();
  assert.deepEqual(runs.list(project_id, owner_id).map(row => row.id), [final.id, second.id, first.id]);
  for (const run of [first, second, final]) assert.deepEqual(runs.get(project_id, owner_id, run.id), run);
  assert.deepEqual(calls, ['汇总', '条数', '去重', '汇总', '汇总', '汇总'].map(goal => [owner_id, goal]));
  assert.deepEqual(reports, Array(3).fill(Object.values(leaves)));
});

async function reviewFixture(t, factory) {
  const fixture = await setup(t, factory);
  const { app, owner_id, project_id, agent_id, history } = fixture;
  const policy = createSwarmPolicy(app);
  const add = (username, role) => {
    const id = app.store.createUser({ username, usernameKey: username, passwordHash: 'fixture' }).id;
    app.store.addMember(project_id, id, role);
    return id;
  };
  const reviewer = add('second', 'manager');
  const other = add('third', 'manager');
  const reader = add('reader', 'reviewer');
  policy.setDiscussionCap(project_id, owner_id, 'personal', 0);
  const run = await app.runSwarm({
    project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '私人目标',
    limits: { max_parallel: 1, max_nodes: 2, max_calls: 3, max_depth: 1, max_output_tokens: 5000 },
  }, { complete: () => [{ name: 'spawn_agent', args: { goal: '私人任务' } }] });
  const request = run.expansion_requests[0].id;
  const runs = history();
  const assign = who => runs.assignReview(project_id, owner_id, run.id, request, who);
  return { ...fixture, policy, reviewer, other, reader, run, request, runs, assign };
}

test('逐单指定管理员，最小披露，撤回换人、越权、旧票和重复决策均受限', async t => {
  const { runs, reviewer, other, reader, owner_id, project_id: p, run, request, assign, policy, grant, app } =
    await reviewFixture(t);
  for (const id of [reader, owner_id, 'unknown']) assert.throws(() => assign(id), { status: 404 });
  assert.throws(() => runs.assignReview(p, other, run.id, request, reviewer), { status: 404 });
  assert.deepEqual(runs.inbox(p, reviewer), []);
  assign(reviewer);
  const [first] = runs.inbox(p, reviewer);
  assert.deepEqual(first, { ticket: first.ticket, requested_limit: 1, can_approve: false });
  assert.equal(runs.get(p, reviewer, run.id), null);
  assert.deepEqual(runs.inbox(p, other), []);
  assert.throws(() => runs.inbox(p, reader), { status: 404 });
  assert.throws(() => runs.reviewExpansion(p, owner_id, run.id, request, 'approved'), { code: 'REVIEW_ASSIGNED' });
  const decide = (who, ticket = first.ticket) => runs.decide(p, who, ticket, 'approved');
  assert.throws(() => decide(other), { status: 404 });
  assert.throws(() => runs.decide('other', reviewer, first.ticket, 'declined'), { status: 404 });
  assert.throws(() => decide(reviewer), { status: 403 });
  assign(null);
  assert.throws(() => decide(reviewer), { status: 404 });
  assign(other);
  const [{ ticket }] = runs.inbox(p, other);
  assert.throws(() => decide(reviewer), { status: 404 });
  policy.setDiscussionCap(p, owner_id, 'personal', 1);
  policy.setDiscussionCap(p, other, 'personal', 0);
  assert.equal(runs.inbox(p, other)[0].can_approve, true);
  grant(false);
  assert.deepEqual(runs.inbox(p, other), []);
  assert.throws(() => decide(other, ticket), { status: 404 });
  grant(true);
  assert.deepEqual(decide(other, ticket), { status: 'approved' });
  assert.deepEqual(runs.inbox(p, other), []);
  assert.throws(() => decide(other, ticket), { status: 409 });
  assert.throws(() => assign(reviewer), { status: 409 });
  assert.equal(app.db.get('SELECT reviewed_by FROM swarm_expansion_reviews').reviewed_by, other);
  assert.deepEqual(JSON.parse(app.db.get('SELECT snapshot FROM swarm_runs').snapshot), run);
});

test('审核中角色变化、停用及移出后再加入不能沿用旧授权', async t => {
  const { app, runs, reviewer, owner_id, project_id: p, assign } = await reviewFixture(t);
  assign(reviewer);
  const [{ ticket }] = runs.inbox(p, reviewer);
  const decline = () => runs.decide(p, reviewer, ticket, 'declined');
  for (const id of [reviewer, owner_id]) {
    app.db.run("UPDATE project_members SET role='reviewer' WHERE user_id=?", [id]);
    assert.throws(decline, { status: 404 });
    app.db.run("UPDATE project_members SET role='manager' WHERE user_id=?", [id]);
    app.db.run('UPDATE users SET disabled_at=1 WHERE id=?', [id]);
    assert.throws(decline, { status: 404 });
    app.db.run('UPDATE users SET disabled_at=NULL WHERE id=?', [id]);
  }
  app.db.run('DELETE FROM project_members WHERE user_id=?', [reviewer]);
  app.store.addMember(p, reviewer, 'manager');
  assert.throws(decline, { status: 404 });
  assign(reviewer);
  const [next] = runs.inbox(p, reviewer);
  app.db.run('DELETE FROM project_members WHERE user_id=?', [owner_id]);
  app.store.addMember(p, owner_id, 'manager');
  assert.equal(app.db.get('SELECT count(*) AS n FROM swarm_review_assignments').n, 0);
  assert.throws(() => runs.decide(p, reviewer, next.ticket, 'declined'), { status: 404 });
});

test('每次运行按调用和输出双重预算取严，拒绝过期覆盖和修改他人设置', async t => {
  const { app, owner_id, project_id: p, agent_id, policy, reader } = await reviewFixture(t);
  const initial = policy.limits(p, owner_id);
  const team = { ...initial.team, max_calls: 2, max_output_tokens: 8 };
  policy.setLimits(p, owner_id, 'team', team);
  assert.throws(() => policy.setLimits(p, owner_id, 'team', team), { status: 409 });
  assert.throws(() => policy.setLimits(p, reader, 'team', team), { status: 403 });
  for (const bad of [{ owner_id }, { max_calls: -1 }, { max_output_tokens: 0.5 }, { assistants: '1' }]) {
    assert.throws(() => policy.setLimits(p, owner_id, 'personal', { ...initial.personal, ...bad }), { status: 422 });
  }
  const set = max_calls => policy.setLimits(p, owner_id, 'personal',
    { ...policy.limits(p, owner_id).personal, max_calls, max_output_tokens: 10 });
  const calls = [];
  const run = () => app.runSwarm({
    project_id: p, owner_id, agent_id, agent_ids: [agent_id], goal: '预算',
    limits: { max_parallel: 1, max_nodes: 3, max_calls: 6, max_depth: 1, max_output_tokens: 2000 },
  }, { complete(_, messages, opts) { calls.push(opts.maxTokens); return '完成'; } });
  set(0);
  assert.equal((await run()).state, 'failed');
  assert.deepEqual(calls, []);
  set(1);
  const root = await run();
  assert.equal(root.limits.max_calls, 1);
  assert.deepEqual(calls, [8]);
  assert.equal(root.usage.spent, 8);
  assert.equal(root.usage.unknown, 1);
  set(null);
  assert.equal((await run()).limits.max_calls, 2);
});

test('收紧预算后拒绝无余额续跑，不消耗后继机会', async t => {
  const fixture = await setup(t);
  const { project_id, owner_id, restart } = fixture;
  const { pending } = await startPartial(fixture);
  const app = await restart();
  const source = await pending;
  const policy = createSwarmPolicy(app);
  const request = { project_id, owner_id, run_id: source.id, node_ids: [source.nodes[2].id] };
  let calls = 0;
  const resume = () => app.resumeSwarm(request, { complete() { calls++; return '完成'; } });
  policy.setLimits(project_id, owner_id, 'team', { ...policy.limits(project_id, owner_id).team, max_calls: 4 });
  await assert.rejects(resume(), { code: 'SWARM_NOT_RESUMABLE' });
  assert.equal(calls, 0);
  policy.setLimits(project_id, owner_id, 'team', { ...policy.limits(project_id, owner_id).team, max_calls: 5 });
  const result = await resume();
  assert.equal(result.limits.max_calls, 5);
  assert.equal(calls, 2);
});

test('临时接入审核路由：双账号 Cookie、CSRF、重放和私人详情隔离', async t => {
  const { createReviewServer } = await import('./fixtures/swarm-review-server.mjs');
  const { app, project_id, owner_id, reviewer, run, request } = await reviewFixture(t, createReviewServer);
  const { hashPassword } = await import('../passwords.mjs');
  const { randomUUID } = await import('node:crypto');
  app.db.run('UPDATE users SET password_hash=? WHERE id=?', [await hashPassword('second-pass-12345'), reviewer]);
  const { port } = await app.start();
  const origin = 'http://127.0.0.1:' + port;
  async function login(username) {
    const session = await fetch(origin + '/api/v1/auth/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: username + '-pass-12345' }) });
    assert.equal(session.status, 200);
    const cookies = session.headers.getSetCookie().map(value => value.split(';')[0]);
    const csrf = cookies.find(c => c.startsWith('neral_csrf=')).split('=')[1];
    return async (path, status, body, key = randomUUID(), token = csrf) => {
      const response = await fetch(origin + '/api/v1/projects/' + project_id + '/swarm' + path, {
        method: body ? 'PUT' : 'GET', body: JSON.stringify(body),
        headers: { Cookie: cookies.join('; '), Origin: origin, 'X-CSRF-Token': token,
          'Content-Type': 'application/json', 'Idempotency-Key': key },
      });
      const data = await response.json();
      assert.equal(response.status, status, path + ' ' + JSON.stringify(data));
      return data;
    };
  }
  const owner = await login('admin');
  const second = await login('second');
  assert.equal((await owner('/agents', 200)).can_review_expansions, true);
  const path = '/runs/' + run.id + '/requests/' + request + '/reviewer';
  await owner(path, 403, { reviewer_id: reviewer }, randomUUID(), 'invalid');
  await second(path, 404, { reviewer_id: owner_id });
  await owner(path, 200, { reviewer_id: reviewer });
  await second('/runs/' + run.id, 404);
  const version = addMaterial(app, project_id, owner_id);
  const body = { version, agent: run.agent_id, reviewer };
  await owner('/materials', 404, { ...body, owner: owner_id });
  await owner('/materials', 200, body);
  const inbox = await second('/reviews', 200);
  const [item] = inbox.materials.items;
  assert.deepEqual(item, { id: item.id, version, agent: run.agent_id, mine: false, valid: true, state: 'pending' });
  const material = '/materials/' + item.id;
  await owner(material, 404, { action: 'approved' });
  await second(material, 200, { action: 'approved' });
  await owner(material, 200, { action: 'enabled' });
  await second(material, 200, { action: 'revoked' });
  await owner('/rates', 200, { input_rate: 0.5, output_rate: 3, revision: 0 });
  await second('/rates', 409, { input_rate: 0, output_rate: 0, revision: 0 });
  const budget = { max_calls: 10, max_output_tokens: 6000, max_input_tokens: 8000, max_cost: 250000, revision: 0 };
  await owner('/shared/team', 200, budget);
  await owner('/shared/team', 409, budget);
  const snapshot = (await second('/reviews', 200)).shared;
  assert.equal(snapshot.team.max_calls, 10);
  assert.equal(snapshot.team.max_input_tokens, 8000);
  assert.equal(snapshot.team.max_cost, 250000);
  assert.equal(snapshot.rates.input_rate, 0.5);
  const [{ ticket }] = inbox.items;
  assert.deepEqual(inbox.items, [{ ticket, requested_limit: 1, can_approve: false }]);
  assert.equal(inbox.limits.personal.assistants, null);
  const decision = { decision: 'approved' };
  const url = '/reviews/' + ticket;
  await second(url, 422, { ...decision, actor: owner_id });
  await second(url, 403, decision);
  const { limits } = await owner('/reviews', 200);
  await owner('/limits/personal', 200, { ...limits.personal, assistants: 1, max_calls: 2 });
  await owner('/limits/personal', 409, limits.personal);
  await owner(url, 404, decision);
  const key = randomUUID();
  assert.deepEqual(await second(url, 200, decision, key), { ok: true });
  assert.deepEqual(await second(url, 200, decision, key), { ok: true });
  await second(url, 409, { decision: 'declined' });
  assert.deepEqual((await second('/reviews', 200)).items, []);
  assert.equal((await owner('/runs/' + run.id, 200)).expansion_requests[0].status, 'approved');
  assert.equal(app.db.get('SELECT count(*) AS n FROM swarm_expansion_reviews').n, 1);
});

test('运行中观察到的较严调用和输出上限不能随策略放宽而反弹', async t => {
  const { app, project_id, owner_id, agent_id } = await setup(t);
  const policy = createSwarmPolicy(app);
  const set = (max_calls, max_output_tokens) => policy.setLimits(project_id, owner_id, 'team',
    { ...policy.limits(project_id, owner_id).team, max_calls, max_output_tokens });
  const reservations = [];
  const result = await app.runSwarm({
    project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '核对',
    limits: { max_parallel: 1, max_nodes: 2, max_calls: 6, max_depth: 1, max_output_tokens: 7000 },
  }, { complete(_, messages, opts) {
    const { depth, children } = JSON.parse(messages[0].content);
    reservations.push(opts.maxTokens);
    opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 2 } });
    if (depth) { set(null, null); return '完成'; }
    if (children.length) return '汇总';
    set(3, 12);
    return [{ name: 'spawn_agent', args: { goal: '子任务' } }];
  } });
  assert.equal(result.state, 'succeeded');
  assert.deepEqual(reservations, [1600, 5, 8]);
  assert.equal(result.limits.max_calls, 3);
  assert.equal(result.limits.max_output_tokens, 12);
  assert.equal(result.usage.spent, 6);
});

function addMaterial(app, project_id, uploader_id, version_id = 'v_test', text = 'private-text') {
  const storage_path = path.join('files', version_id + '.bin');
  fs.mkdirSync(path.join(app.config.dataDir, 'files'), { recursive: true });
  fs.writeFileSync(path.join(app.config.dataDir, storage_path), text);
  app.store.insertVersion({ project_id, uploader_id, version_id, file_id: 'f_test', storage_path,
    name: 'sample.txt', category: 'input', mime: 'text/plain', version_no: version_id === 'v_test' ? 1 : 2,
    sha256: createHash('sha256').update(text).digest('hex'), size_bytes: Buffer.byteLength(text),
    created_at: Date.now(), parent_version_id: null });
  return version_id;
}

function simpleRun({ project_id, owner_id, agent_id }) {
  return { project_id, owner_id, agent_id, agent_ids: [agent_id], goal: '仅分析',
    limits: { max_nodes: 4, max_depth: 2, max_parallel: 2, max_calls: 5, max_output_tokens: 5000 } };
}

test('资料逐版本批准、本人启用、绑定一次，原文不入快照，撤销后详情不可读', async t => {
  const f = await reviewFixture(t);
  const { app, owner_id, project_id: p, agent_id, reviewer, other, policy, history } = f;
  const m = policy.materials;
  const version = addMaterial(app, p, owner_id);
  const body = { version, agent: agent_id, reviewer };
  assert.throws(() => m.request(p, owner_id, { ...body, reviewer: owner_id }), { status: 404 });
  assert.throws(() => m.request(p, owner_id, { ...body, version: 'missing' }), { status: 404 });
  const id = m.request(p, owner_id, body);
  assert.deepEqual(m.list(p, other).items, []);
  assert.throws(() => m.change(p, other, id, 'approved'), { status: 404 });
  assert.throws(() => m.change(p, owner_id, id, 'enabled'), { status: 409 });
  const request = { ...simpleRun(f), material_ids: [id] };
  const seen = [];
  const run = () => app.runSwarm(request, { complete(_, messages, opts) {
    seen.push(JSON.parse(messages[0].content).memory);
    assert.deepEqual(opts.tools.map(t => t.name), ['finish']);
    return '仅保留结论';
  } });
  m.change(p, reviewer, id, 'approved');
  await assert.rejects(run(), { status: 409 });
  m.change(p, owner_id, id, 'enabled');
  addMaterial(app, p, owner_id, 'v_next', 'different');
  policy.shared.set(p, owner_id, 'team', { revision: 0, max_calls: 0, max_output_tokens: null });
  assert.equal((await run()).state, 'failed');
  assert.equal(m.list(p, owner_id).items[0].state, 'enabled');
  policy.shared.set(p, owner_id, 'team', { revision: 1, max_calls: null, max_output_tokens: null });
  const result = await run();
  assert.equal(result.state, 'succeeded');
  assert.deepEqual(seen, [[{ version_id: version, text: 'private-text' }]]);
  assert.ok(!JSON.stringify(history().get(p, owner_id, result.id)).includes('private-text'));
  assert.equal(history().get(p, reviewer, result.id), null);
  await assert.rejects(run(), { status: 409 });
  m.change(p, reviewer, id, 'revoked');
  assert.equal(history().get(p, owner_id, result.id), null);
  assert.equal(seen.length, 1);
});

test('资料校验失败不调用、不扣量，执行中撤权不接收结果', async t => {
  const f = await reviewFixture(t);
  const { app, owner_id, project_id: p, agent_id, reviewer, policy } = f;
  const m = policy.materials;
  const version = addMaterial(app, p, owner_id);
  const target = path.join(app.config.dataDir, 'files', version + '.bin');
  function grant() {
    const id = m.request(p, owner_id, { version, agent: agent_id, reviewer });
    m.change(p, reviewer, id, 'approved');
    m.change(p, owner_id, id, 'enabled');
    return id;
  }
  const before = policy.shared.read(p, owner_id).team.usage;
  fs.writeFileSync(target, 'altered-text');
  let calls = 0;
  await assert.rejects(app.runSwarm({ ...simpleRun(f), material_ids: [grant()] },
    { complete() { calls++; } }), { status: 404 });
  assert.equal(calls, 0);
  assert.deepEqual(policy.shared.read(p, owner_id).team.usage, before);
  fs.writeFileSync(target, 'private-text');
  const id = grant();
  await assert.rejects(app.runSwarm({ ...simpleRun(f), material_ids: [id] },
    { complete() { m.change(p, reviewer, id, 'revoked'); return 'late-secret'; } }), { status: 409 });
  assert.ok(!JSON.stringify(app.db.all('SELECT snapshot FROM swarm_runs')).includes('late-secret'));
});

test('两个服务连接争用项目余额，预留先落盘，结算释放余额，个人配额独立', async t => {
  const f = await setup(t);
  const { app, owner_id, project_id: p, restart } = f;
  const peer = createSelfHostedServer(app.config);
  f.peers.push(peer);
  const shared = createSwarmPolicy(app).shared;
  const other = app.store.createUser({ username: 'peer', usernameKey: 'peer', passwordHash: 'fixture' }).id;
  app.store.addMember(p, other, 'manager');
  const set = (scope, max_calls, max_output_tokens, revision = 0) =>
    shared.set(p, owner_id, scope, { max_calls, max_output_tokens, revision });
  set('team', 2, 10);
  set('personal', 1, null);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const pending = app.runSwarm(simpleRun(f), { complete(_, messages, opts) {
    entered.resolve(opts.maxTokens);
    opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 4 } });
    return gate.promise;
  } });
  assert.equal(await entered.promise, 10);
  const calls = [];
  const run = id => peer.runSwarm({ ...simpleRun(f), owner_id: id },
    { complete(_, messages, opts) { calls.push(opts.maxTokens); return 'done'; } });
  assert.equal((await run(other)).state, 'failed');
  assert.equal(shared.read(p, owner_id).team.usage.reserved, 10);
  gate.resolve('done');
  await pending;
  assert.equal((await run(owner_id)).state, 'failed');
  assert.equal((await run(other)).state, 'succeeded');
  assert.deepEqual(calls, [6]);
  set('team', 3, 20, 1);
  const reopened = await restart();
  const data = createSwarmPolicy(reopened).shared.read(p, owner_id);
  assert.deepEqual(data.team.usage, { calls: 2, spent: 10, unknown: 1, reserved: 0 });
  assert.equal(data.personal.usage.calls, 1);
  assert.equal(data.team.max_calls, 3);
});

test('共享预算阻止余额不足的续跑，恢复后只累计新增调用', async t => {
  const f = await setup(t);
  const { pending } = await startPartial(f);
  const app = await f.restart();
  const source = await pending;
  const { project_id: p, owner_id: actor } = f;
  const shared = createSwarmPolicy(app).shared;
  const resume = () => app.resumeSwarm({ project_id: p, owner_id: actor, run_id: source.id,
    node_ids: [source.nodes[2].id] }, { complete: () => 'done' });
  shared.set(p, actor, 'team', { revision: 0, max_calls: 4, max_output_tokens: null });
  await assert.rejects(resume(), { code: 'SHARED_BUDGET' });
  shared.set(p, actor, 'team', { revision: 1, max_calls: 5, max_output_tokens: null });
  const result = await resume();
  assert.equal(result.usage.calls, 5);
  assert.deepEqual(shared.read(p, actor).team.usage, result.usage);
});

test('升级共享账本时只导入各续跑链最新累计量，重复初始化不翻倍', async t => {
  const f = await setup(t);
  const { pending } = await startPartial(f);
  const app = await f.restart();
  const source = await pending;
  const { project_id, owner_id } = f;
  const result = await app.resumeSwarm({ project_id, owner_id, run_id: source.id,
    node_ids: [source.nodes[2].id] }, { complete: () => 'done' });
  app.db.exec('DROP TRIGGER swarm_charge_start; DROP TRIGGER swarm_charge_update; DROP TABLE swarm_shared_usage;');
  const reopened = await f.restart();
  f.history();
  const usage = createSwarmPolicy(reopened).shared.read(project_id, owner_id);
  assert.deepEqual(usage.team.usage, result.usage);
  assert.deepEqual(usage.personal.usage, result.usage);
});

test('资料在中断续跑时复核原版本和授权，撤销阻止续跑，正常恢复不另耗授权', async t => {
  for (const revoke of [false, true]) {
    const f = await reviewFixture(t);
    const { app, owner_id, project_id: p, agent_id, reviewer, policy } = f;
    const version = addMaterial(app, p, owner_id);
    const id = policy.materials.request(p, owner_id, { version, agent: agent_id, reviewer });
    policy.materials.change(p, reviewer, id, 'approved');
    policy.materials.change(p, owner_id, id, 'enabled');
    const entered = Promise.withResolvers();
    const pending = app.runSwarm({ ...simpleRun(f), material_ids: [id] }, {
      complete(_, messages, opts) {
        entered.resolve();
        return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve('late')));
      },
    });
    await entered.promise;
    const reopened = await f.restart();
    const source = await pending;
    const next = createSwarmPolicy(reopened);
    if (revoke) next.materials.change(p, owner_id, id, 'revoked');
    const seen = [];
    const resume = reopened.resumeSwarm({ project_id: p, owner_id, run_id: source.id,
      node_ids: [source.nodes[0].id] }, { complete(_, messages) {
      seen.push(JSON.parse(messages[0].content).memory);
      return 'done';
    } });
    if (revoke) await assert.rejects(resume, { status: 404 });
    else assert.equal((await resume).state, 'succeeded');
    assert.deepEqual(seen, revoke ? [] : [[{ version_id: version, text: 'private-text' }]]);
    assert.equal(next.shared.read(p, owner_id).personal.usage.calls, revoke ? 2 : 3);
  }
});

function metered(input, output, observe = () => {}) {
  const complete = (_, messages, opts) => {
    opts.onUsage('openai', { usage: { prompt_tokens: input, completion_tokens: output } });
    observe(opts);
    return 'ok';
  };
  complete.countInput = turn => {
    assert.ok(turn.system && turn.messages.length && turn.tools.length);
    return 10;
  };
  return { complete };
}

test('金额及输入共同预留，未定价阻断，费率锁定，旧客户端不能抹掉新限额', async t => {
  const f = await setup(t);
  const { project_id: p, owner_id: a, app } = f;
  const shared = createSwarmPolicy(app).shared;
  const caps = { max_calls: null, max_output_tokens: null, revision: 0 };
  shared.set(p, a, 'team', { ...caps, max_cost: 50 });
  shared.set(p, a, 'personal', { ...caps, max_input_tokens: 15 });
  const run = opts => app.runSwarm(simpleRun(f), opts);
  await assert.rejects(run(metered(8, 2)), { code: 'SHARED_BUDGET' });
  shared.setRates(p, a, { input_rate: 2, output_rate: 5, revision: 0 });
  shared.set(p, a, 'team', { ...caps, revision: 1 });
  const result = await run(metered(8, 2, opts => {
    assert.equal(opts.maxTokens, 6);
    const bill = shared.read(p, a).team.billing;
    assert.equal(bill.held_input, 10);
    assert.equal(bill.held_cost, 50);
    shared.setRates(p, a, { input_rate: 1, output_rate: 1, revision: 1 });
  }));
  assert.equal(result.billing.cost, 26);
  assert.equal(result.billing.held_cost, 0);
  await assert.rejects(run(metered(1, 1)), { code: 'SHARED_BUDGET' });
  const data = createSwarmPolicy(await f.restart()).shared.read(p, a);
  assert.equal(data.team.billing.cost, 26);
  assert.equal(data.personal.billing.input, 8);
  assert.equal(data.team.max_cost, 50);
});

test('超额、撤权和金额溢出按实际结算一次，拒绝负费率', async t => {
  const f = await setup(t);
  const { project_id: p, owner_id: a, app } = f;
  const shared = createSwarmPolicy(app).shared;
  assert.throws(() => shared.setRates(p, a, { input_rate: -1, output_rate: 1, revision: 0 }), { status: 422 });
  shared.setRates(p, a, { input_rate: 10000, output_rate: 1, revision: 0 });
  await assert.rejects(app.runSwarm(simpleRun(f), metered(999999999999, 1, () =>
    app.db.run("UPDATE project_members SET role='member' WHERE user_id=?", [a]))), { status: 403 });
  const b = app.db.get('SELECT * FROM swarm_bills');
  assert.equal(b.cost, Number.MAX_SAFE_INTEGER);
  assert.equal(b.input, 999999999999);
  assert.equal(b.held_cost, 0);
  assert.equal(b.held_input, 0);
});

test('两份独立 SQLite 共享末位预算、费率、个人映射、版本冲突和重启重放', async t => {
  const a = await setup(t), b = await setup(t);
  const file = path.join(b.app.config.dataDir, 'budget.sqlite');
  const one = createSwarmPolicy(a.app).shared;
  const two = createSwarmPolicy(b.app).shared;
  const pool = one.bind(a.project_id, file, { [a.owner_id]: 'same' });
  two.bind(b.project_id, file, { [b.owner_id]: 'same' }, pool);
  const team = { revision: 0, max_calls: 1, max_input_tokens: 10, max_output_tokens: 9, max_cost: 30 };
  one.set(a.project_id, a.owner_id, 'team', team);
  one.setRates(a.project_id, a.owner_id, { revision: 0, input_rate: 2, output_rate: 2 });
  assert.throws(() => two.set(b.project_id, b.owner_id, 'team', team), { status: 409 });
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const complete = async (_, messages, opts) => {
    entered.resolve(opts.maxTokens);
    await gate.promise;
    opts.onUsage('openai', { usage: { prompt_tokens: 7, completion_tokens: 2 } });
    return 'private-report';
  };
  complete.countInput = () => 10;
  const pending = a.app.runSwarm(simpleRun(a), { complete });
  assert.equal(await entered.promise, 5);
  const remote = () => two.read(b.project_id, b.owner_id);
  assert.equal(remote().personal.billing.held_cost, 30);
  let calls = 0;
  await assert.rejects(b.app.runSwarm(simpleRun(b), metered(1, 1, () => calls++)), { code: 'SHARED_BUDGET' });
  gate.resolve();
  await pending;
  assert.equal(calls, 0);
  assert.equal(remote().team.billing.cost, 18);
  assert.equal(remote().personal.billing.held_cost, 0);
  assert.equal(remote().team.usage.calls, 1);
  assert.equal(b.app.db.get('SELECT count(*) AS n FROM swarm_runs WHERE snapshot LIKE ?', ['%private-report%']).n, 0);
  const next = createSwarmPolicy(await a.restart()).shared;
  assert.equal(next.read(a.project_id, a.owner_id).team.billing.cost, 18);
  assert.equal(remote().team.usage.calls, 1);
  two.set(b.project_id, b.owner_id, 'team', { ...team, revision: 1, max_calls: 2, max_input_tokens: 20, max_cost: 60 });
  await b.app.runSwarm(simpleRun(b), metered(10, 3));
  assert.equal(next.read(a.project_id, a.owner_id).personal.billing.cost, 44);
  assert.equal(remote().team.usage.calls, 2);
});

test('金额和输入不足均不占用续跑资格，未知总量保守计入', async t => {
  const f = await setup(t);
  const { pending } = await startPartial(f);
  const app = await f.restart();
  const source = await pending;
  const { project_id, owner_id } = f;
  const shared = createSwarmPolicy(app).shared;
  const set = (revision, max_input_tokens, max_cost) => shared.set(project_id, owner_id, 'team',
    { revision, max_input_tokens, max_cost, max_calls: null, max_output_tokens: null });
  const resume = () => app.resumeSwarm({ project_id, owner_id, run_id: source.id,
    node_ids: [source.nodes[2].id] }, metered(10, 2));
  set(0, 0, null);
  await assert.rejects(resume(), { code: 'SHARED_BUDGET' });
  set(1, null, 100);
  await assert.rejects(resume(), { code: 'SHARED_BUDGET' });
  shared.setRates(project_id, owner_id, { revision: 0, input_rate: 1, output_rate: 1 });
  set(2, null, 0);
  await assert.rejects(resume(), { code: 'SHARED_BUDGET' });
  shared.setRates(project_id, owner_id, { revision: 1, input_rate: 0, output_rate: 0.1 });
  set(3, null, 1);
  await assert.rejects(resume(), { code: 'SHARED_BUDGET' });
  shared.setRates(project_id, owner_id, { revision: 2, input_rate: 1, output_rate: 1 });
  set(4, null, 100);
  assert.equal((await resume()).billing.cost, 24);
  set(5, null, null);
  const run = await app.runSwarm(simpleRun(f), { complete(_, msgs, opts) {
    opts.onUsage('openai', { usage: { total_tokens: 20000 } });
    return 'late';
  } });
  assert.equal(run.state, 'failed');
  assert.equal(run.billing.estimated, 1);
  assert.ok(run.billing.cost >= 20000);
});

test('小数费率合并后向上取微元，缺失上报按预留结算', async t => {
  const f = await setup(t);
  const shared = createSwarmPolicy(f.app).shared;
  const { project_id: p, owner_id: a } = f;
  shared.setRates(p, a, { revision: 0, input_rate: 0.125, output_rate: 0.75 });
  shared.set(p, a, 'team', { revision: 0, max_calls: null, max_output_tokens: null, max_cost: 5 });
  const { complete } = metered(10, 5);
  const unknown = Object.assign((_, messages, opts) => {
    assert.equal(opts.maxTokens, 5);
    return 'done';
  }, { countInput: complete.countInput });
  const result = await f.app.runSwarm(simpleRun(f), { complete: unknown });
  assert.equal(result.billing.cost, 5);
  assert.equal(result.billing.estimated, 1);
  await assert.rejects(f.app.runSwarm(simpleRun(f), { complete }), { code: 'SHARED_BUDGET' });
});

test('跨库拒绝错误池标识、遗漏成员和隐式改价，个人用量保持分离', async t => {
  const a = await setup(t), b = await setup(t);
  const file = path.join(b.app.config.dataDir, 'pool.db');
  const one = createSwarmPolicy(a.app).shared;
  const two = createSwarmPolicy(b.app).shared;
  const id = one.bind(a.project_id, file, { [a.owner_id]: 'alice' });
  const bind = pool => two.bind(b.project_id, file, { [b.owner_id]: 'bob' }, pool);
  assert.throws(() => bind('wrong'), { code: 'BUDGET_POOL' });
  two.setRates(b.project_id, b.owner_id, { input_rate: 1, output_rate: 2, revision: 0 });
  assert.throws(() => bind(id), { code: 'BUDGET_POOL' });
  one.setRates(a.project_id, a.owner_id, { input_rate: 1, output_rate: 2, revision: 0 });
  bind(id);
  const missing = b.app.store.createUser({ username: 'missing', usernameKey: 'missing', passwordHash: 'fixture' }).id;
  b.app.store.addMember(b.project_id, missing, 'manager');
  assert.throws(() => two.read(b.project_id, missing), { code: 'BUDGET_POOL' });
  await a.app.runSwarm(simpleRun(a), metered(5, 2));
  const remote = two.read(b.project_id, b.owner_id);
  assert.equal(remote.team.billing.cost, 9);
  assert.equal(remote.personal.billing.cost, 0);
});

test('只有总量时金额采用高价侧上界，估算超额不能继续委派', async t => {
  const f = await setup(t);
  const shared = createSwarmPolicy(f.app).shared;
  shared.setRates(f.project_id, f.owner_id, { revision: 0, input_rate: 1, output_rate: 10 });
  const req = simpleRun(f);
  req.limits.max_output_tokens = 100;
  const complete = Object.assign((_, messages, opts) => {
    opts.onUsage('openai', { usage: { total_tokens: 200 } });
    return 'discard';
  }, { countInput: () => 100 });
  const result = await f.app.runSwarm(req, { complete });
  assert.equal(result.state, 'failed');
  assert.equal(result.billing.cost, 2000);
  assert.equal(result.billing.estimated, 1);
});
