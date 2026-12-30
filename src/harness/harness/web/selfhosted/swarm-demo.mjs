// Local fixture only. Never load a user's database, API config or network listener.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapAdmin } from './admin.mjs';
import { loadConfig } from './config.mjs';
import { createSelfHostedServer } from './server.mjs';
import { createSwarmPolicy } from './swarm-policy.mjs';

// Synthetic registration IDs. Six people submitted a second entry.
const ids = [...Array.from({ length: 18 }, (_, i) => i + 1), 2, 4, 6, 8, 10, 12];
const checks = new Map([
  ['核对报名行数', () => '收到 ' + ids.length + ' 条报名记录'],
  ['按报名人编号去重', () => '按报名人编号去重后为 ' + new Set(ids).size + ' 人'],
]);

async function demo(config) {
  await bootstrapAdmin(config, { username: 'demo', password: randomUUID() });
  let app = createSelfHostedServer(config);
  try {
    const owner_id = app.store.userByUsernameKey('demo').id;
    const project_id = app.store.createProject({ name: '报名核查', userId: owner_id,
      dataPolicy: 'internal_only', defaultExecutor: 'harness', goal: '' }).id;
    const agent_id = app.store.createAgent({ ownerId: owner_id, label: '统计', executor: 'harness',
      runtime: 'swarm', modelRoute: 'swarm', tools: ['finish'] }).id;
    const grant = can_spawn => createSwarmPolicy(app).save(project_id, owner_id, agent_id, {
      enabled: true, specialty: '', allow_from: [], allow_to: [], can_spawn,
    });
    grant(true);
    const entered = Promise.withResolvers();
    const calls = [];
    const executor = { complete(_, messages, opts) {
      const { goal, depth, children } = JSON.parse(messages[0].content);
      const phase = depth ? goal : children.length ? '汇总' : '分派';
      calls.push(phase);
      if (phase === '汇总' && calls.length === 4) {
        entered.resolve();
        return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve('已停止'), { once: true }));
      }
      opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
      if (depth) return checks.get(goal)();
      if (children.length) return children.map(child => child.result).join('，') + '。';
      return [...checks.keys()].map(goal => ({ name: 'spawn_agent', args: { goal } }));
    } };
    const pending = app.runSwarm({ project_id, owner_id, agent_id, agent_ids: [agent_id],
      goal: '核对报名人数和记录数', limits: {
        max_parallel: 2, max_nodes: 3, max_depth: 1, max_calls: 5, max_output_tokens: 8000,
      } }, executor);
    await Promise.race([entered.promise, pending.then(run => assert.fail('未进入汇总 ' + run.state))]);
    await app.stop();
    app = null;
    const source = await pending;
    assert.equal(source.interrupted, true);
    app = createSelfHostedServer(config);
    const request = { project_id, owner_id, run_id: source.id, node_ids: [source.nodes[0].id] };
    grant(false);
    await assert.rejects(app.resumeSwarm(request, executor), { status: 404 });
    grant(true);
    const final = await app.resumeSwarm(request, executor);
    await assert.rejects(app.resumeSwarm(request, executor), { code: 'SWARM_ALREADY_RESUMED' });
    assert.equal(final.state, 'succeeded');
    assert.deepEqual(final.nodes.slice(1), source.nodes.slice(1));
    assert.deepEqual(calls, ['分派', ...checks.keys(), '汇总', '汇总']);
    assert.deepEqual(final.usage, { calls: 5, spent: 1620, reserved: 0, unknown: 1 });
    console.log([
      '# 报名统计核查 · 离线草稿 v1',
      '',
      '演示项目「报名核查」 · 模拟任务 REG-01 v1 · 整理人甲 · 待项目负责人确认',
      '',
      final.result,
      '如果统计参与人数，建议按唯一编号计数。如果统计提交次数，建议按记录行数计数。',
      '请项目负责人决定对外采用哪一项。此草稿尚未上传或提交审核。',
      '',
      '## 复核依据',
      '',
      '虚构样本按提交顺序列出报名人编号，每个编号代表一条记录。',
      '',
      ids.join('、'),
      '',
      '## 离线运行记录',
      '',
      calls.join(' → '),
      '',
      '首次汇总中断。撤权后续跑被拒，恢复授权后仅重试汇总，重复领取被拒。',
      '模拟调用 ' + final.usage.calls + ' 次，累计扣减 ' + final.usage.spent +
        ' 个输出 token，其中中断的 1 次按预留上限扣减 1600。当前预留为 0。',
    ].join('\n'));
  } finally {
    await app?.stop();
  }
}

if (process.argv.length !== 3 || process.argv[2] !== '--resume-demo') {
  console.error('运行包含一次明确续跑的离线演示，请使用 node selfhosted/swarm-demo.mjs --resume-demo');
  process.exitCode = 2;
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-swarm-demo-'));
  try {
    // The server constructor requires a static root even without a listener.
    const webRoot = fs.mkdtempSync(path.join(dir, 'static-'));
    fs.writeFileSync(path.join(webRoot, 'index.html'), '');
    await demo(loadConfig({ NERAL_DATA_DIR: dir, NERAL_WEB_ROOT: webRoot }));
  }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
