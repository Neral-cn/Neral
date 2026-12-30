import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../db.mjs';
import { Store } from '../store.mjs';
import { createSwarmPolicy } from '../swarm-policy.mjs';
import { runSwarm } from '../swarm-runner.mjs';

const delegate = (agent_id, goal) => ({ name: 'delegate_task', args: { agent_id, goal } });
const spawn = goal => ({ name: 'spawn_agent', args: { goal } });
const finish = result => [{ name: 'finish', args: { result } }];
const charge = (options, count) => options.onUsage('openai', { usage: { prompt_tokens: 10, completion_tokens: count } });

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = new Store(db, {});
  const policy = createSwarmPolicy({ db, store });
  const user = name => store.createUser({ username: name, usernameKey: name, passwordHash: 'fixture' }).id;
  const agent = (ownerId, label) => store.createAgent({
    ownerId, label, executor: 'harness', tools: ['finish'], runtime: 'private', modelRoute: 'private',
  }).id;
  const { owner, member, project, a, b, c } = db.transaction(() => {
    const owner = user('manager'), member = user('member');
    const project = store.createProject({
      name: '验收', userId: owner, dataPolicy: 'internal_only', defaultExecutor: 'harness', goal: '',
    }).id;
    store.addMember(project, member, 'member');
    return { owner, member, project, a: agent(owner, 'A'), b: agent(member, 'B'), c: agent(member, 'C') };
  });
  const grant = (id, overrides) => policy.save(project, id === a ? owner : member, id, {
    enabled: true, specialty: '', allow_from: [], allow_to: [], can_spawn: false, ...overrides,
  });
  grant(a, { allow_to: [b, c], can_spawn: true });
  grant(b, { allow_from: [a], allow_to: [c], can_spawn: true });
  grant(c, { allow_from: [b] });
  const limits = { max_depth: 2, max_parallel: 2, max_nodes: 6, max_calls: 8, max_output_tokens: 8000 };
  const calls = [];
  function run(respond, overrides = {}, options = {}) {
    return runSwarm(policy, {
      project_id: project, owner_id: owner, agent_id: a, agent_ids: [a, b, c], goal: 'root',
      ...overrides, limits: { ...limits, ...overrides.limits },
    }, { ...options, complete(userId, messages, opts) {
      const payload = JSON.parse(messages[0].content);
      calls.push({ ...payload, userId, max: opts.maxTokens, tools: opts.tools.map(tool => tool.name) });
      return respond(payload, opts);
    } });
  }
  return { a, b, c, member, grant, run, calls, policy, project, owner };
}

test('讨论中收紧后再放宽，后续委派仍沿用本轮已观察到的较低上限', async t => {
  const { run, calls, b, policy, project, owner } = fixture(t);
  const limit = n => policy.setDiscussionCap(project, owner, 'team', n);
  limit(5);
  const result = await run(({ goal, children }, opts) => {
    charge(opts, 5);
    if (children.length) return finish('仅汇总已完成部分');
    if (goal === 'root') {
      limit(2);
      return [delegate(b, '核对')];
    }
    if (goal === '核对') {
      limit(5);
      return [spawn('行数'), spawn('去重'), spawn('口径')];
    }
    return '24 条';
  });
  assert.equal(result.discussion_cap, 2);
  assert.equal(calls[1].available_assistants, 1);
  assert.deepEqual(calls.map(turn => turn.goal), ['root', '核对', '行数', '核对', 'root']);
  assert.deepEqual(result.expansion_requests[0].tasks.map(task => task.goal), ['去重', '口径']);
  assert.equal(policy.discussionCap(project, owner), 5);
});

test('并行委派、逐层汇总，临时助手只能交付，报告按委派顺序呈现', async t => {
  const { run, calls, b, c } = fixture(t);
  const gate = Promise.withResolvers();
  let concurrent = 0, peak = 0;
  const result = await run(async ({ goal, children }, opts) => {
    charge(opts, 7);
    if (children.length) return finish(goal + '(' + children.map(child => child.result).join(',') + ')');
    if (goal === 'root') return [delegate(b, 'check'), spawn('fast')];
    if (goal === 'detail') return '18';
    peak = Math.max(peak, ++concurrent);
    if (goal === 'fast') gate.resolve();
    else await gate.promise;
    concurrent--;
    return goal === 'fast' ? 'ok' : [delegate(c, 'detail')];
  });
  assert.equal(peak, 2);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.result, 'root(check(18),ok)');
  assert.deepEqual(result.usage, { calls: 6, spent: 42, reserved: 0, unknown: 0 });
  assert.deepEqual(calls[0].available_experts.map(p => p.id), [b]);
  assert.deepEqual(calls.find(p => p.goal === 'fast').tools, ['finish']);
  assert.ok(calls.filter(p => p.children.length).every(p => p.tools.length === 1));
  assert.ok(calls.every(p => !JSON.stringify(p).includes('private')));
});

test('成员越权、未选中接单专家和失效资格均在调用前拒绝', async t => {
  const { run, calls, b, member, grant } = fixture(t);
  await assert.rejects(run(null, { owner_id: member }), { status: 403 });
  await assert.rejects(run(null, { agent_ids: [b] }), { status: 422 });
  grant(b, { enabled: false });
  await assert.rejects(run(null), { status: 403 });
  assert.equal(calls.length, 0);
});

test('工具可见不代表任意目标可用，混入单向授权时整批拒绝', async t => {
  const { run, calls, b, c } = fixture(t);
  const result = await run((_, opts) => {
    charge(opts, 9);
    return [delegate(b, 'valid'), delegate(c, 'invalid')];
  });
  assert.equal(result.state, 'failed');
  assert.match(result.error, /授权/);
  assert.equal(result.nodes.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(result.usage.spent, 9);
});

test('执行期间撤销已使用的授权，阻止结果回传和上级汇总', async t => {
  const { run, calls, b, grant } = fixture(t);
  await assert.rejects(run(({ goal }, opts) => {
    charge(opts, 1);
    if (goal === 'root') return [delegate(b, 'check')];
    grant(b, { allow_from: [] });
    return '受限结果';
  }), { status: 403 });
  assert.deepEqual(calls.map(p => p.goal), ['root', 'check']);
});

test('两个候选只够先运行一个，释放余量后继续，未知用量按预留扣除', async t => {
  const { run, calls } = fixture(t);
  const result = await run(({ goal, children }, opts) => {
    if (children.length) { charge(opts, 1); return 'summary'; }
    if (goal === 'root') { charge(opts, 2); return [spawn('one'), spawn('two')]; }
    if (goal === 'one') charge(opts, 0);
    return goal;
  }, { limits: { max_output_tokens: 4, max_calls: 4 } });
  assert.equal(result.result, 'summary');
  assert.deepEqual(calls.map(p => [p.goal, p.max]), [['root', 4], ['one', 1], ['two', 1], ['root', 1]]);
  assert.deepEqual(result.usage, { calls: 4, spent: 4, reserved: 0, unknown: 1 });
});

test('调用次数须覆盖最终汇总，超额的委托批次不执行', async t => {
  const { run, calls } = fixture(t);
  const result = await run((_, opts) => {
    charge(opts, 1);
    return [spawn('one'), spawn('two')];
  }, { limits: { max_calls: 3 } });
  assert.equal(calls[0].max_children, 1);
  assert.match(result.error, /预算/);
  assert.equal(calls.length, 1);
  assert.equal(result.nodes.length, 1);
});

test('输出计入思考 token，超过预留按实际值记账且不得继续派生', async t => {
  const { run } = fixture(t);
  const result = await run((_, opts) => {
    opts.onUsage('gemini', { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 3 } });
    return [spawn('never')];
  }, { limits: { max_output_tokens: 6 } });
  assert.equal(result.state, 'failed');
  assert.match(result.error, /预留/);
  assert.deepEqual(result.usage, { calls: 1, spent: 7, reserved: 0, unknown: 0 });
});

test('取消时释放全部预留，即使执行器没有及时响应也不再接收结果', async t => {
  const { run, calls } = fixture(t);
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  const result = await run(({ goal }, opts) => {
    if (goal === 'root') { charge(opts, 2); return [spawn('one'), spawn('two')]; }
    if (goal === 'two') controller.abort();
    return gate.promise;
  }, {}, { signal: controller.signal });
  gate.resolve('late');
  assert.equal(calls.length, 3);
  assert.equal(result.state, 'cancelled');
  assert.ok(result.nodes.every(n => n.state === 'cancelled' && !n.result));
  assert.deepEqual(result.usage, { calls: 3, spent: 3202, reserved: 0, unknown: 2 });
});

test('第一个子任务触发叫停时，同批尚未启动的任务不会发出', async t => {
  const { run, calls } = fixture(t);
  const controller = new AbortController();
  const result = await run(({ goal }, opts) => {
    if (goal === 'root') { charge(opts, 1); return [spawn('first'), spawn('never')]; }
    controller.abort();
    return 'late';
  }, {}, { signal: controller.signal });
  assert.equal(result.state, 'cancelled');
  assert.deepEqual(calls.map(p => p.goal), ['root', 'first']);
  assert.equal(result.usage.reserved, 0);
});

test('两个并行节点争用仅剩的委派名额，结算时再次核对调用预算', async t => {
  const { run, calls, b } = fixture(t);
  const result = await run(({ goal, children }, opts) => {
    charge(opts, 1);
    if (children.length || goal === 'leaf') return 'ok';
    if (goal === 'root') return [delegate(b, 'left'), delegate(b, 'right')];
    return [spawn('leaf')];
  }, { limits: { max_calls: 6 } });
  assert.equal(result.state, 'failed');
  assert.match(result.error, /预算/);
  assert.equal(calls.filter(p => p.goal === 'leaf').length, 1);
  assert.equal(result.nodes.length, 4);
  assert.equal(result.usage.reserved, 0);
  assert.ok(result.usage.calls <= 6);
});
