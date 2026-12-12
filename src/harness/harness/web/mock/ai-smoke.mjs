// 模型接入的端到端自检：用一个本地的 OpenAI 兼容替身验证配置、测试、对话、模型规划与模型生成交付。
// 运行：node mock/ai-smoke.mjs
import http from 'node:http';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockApi } from './api.mjs';

const configDir = mkdtempSync(join(tmpdir(), 'neral-ai-e2e-'));
process.env.NERAL_CONFIG_DIR = configDir;
process.env.NERAL_DESKTOP = '1';
const workspaceDir = join(configDir, '测试 工作区');
mkdirSync(workspaceDir);
const documentText = '# 调研规划\n\n> 目标与风险\n\n- 里程碑一\n- 里程碑二';
const animation = '<!doctype html><html><head><style>@keyframes roll { to { transform: rotate(1turn) } }</style></head><body>测试动画</body></html>';

const PLAN = {
  tasks: [
    { title: '模型需求梳理', acceptance: '列出范围、目标与验收标准。', points: 2, effort_hours: 8, skills: ['研究'], executor: 'mcp' },
    { title: '模型数据清洗', acceptance: '给出原始依据与可复核的结果。', points: 3, effort_hours: 16, skills: ['分析'], executor: 'mcp', depends_on: [0] },
    { title: '模型报告交付', acceptance: '整合结论并给出行动建议。', points: 5, effort_hours: 24, skills: ['撰写'], executor: 'harness', depends_on: [0, 1] },
  ],
};

// 本地替身：OpenAI 兼容的 /v1/chat/completions 与 /v1/models。
const provider = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url.endsWith('/models')) {
    if (req.headers.authorization !== 'Bearer sk-test-abcd') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '无效的 API Key' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }, { id: 'fake-model-mini' }] }));
    return;
  }
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw || '{}');
  const messages = body.messages ?? [];
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  if (lastUser === '权限测试') {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'sk-test-abcd' } }));
    return;
  }
  if (lastUser === '输出额度测试' || lastUser === '空回复测试') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ finish_reason: lastUser === '输出额度测试' ? 'length' : 'stop', message: { content: null, reasoning_content: '内部推理' } }],
    }));
    return;
  }
  let content = '可用';
  if (system.includes('规划助手')) {
    if (lastUser.includes('模拟模型失败')) {
      res.writeHead(503).end();
      return;
    }
    content = JSON.stringify(PLAN);
  }
  else if (system.includes('交付撰写助手')) content = '## 模型交付\n\n这是模型生成的正文，包含结论与下一步建议。';
  else if (system.includes('Neral 娘')) content = '我在呀～';
  else if (system.includes('项目协作与开发助手')) {
    const actions = { actions: [
      { type: 'save_document', name: lastUser === '越界案例' ? '../越界.md' : '调研规划.md', content: documentText },
    ] };
    if (lastUser === '现在该做什么？') {
      actions.actions.push({ type: 'add_task', title: '模型新增任务', acceptance: '可复核的结果', points: 2, effort_hours: 8, skills: ['研究'], executor: 'mcp' });
      content = '## 计划建议\n\n先补齐范围。\n' + JSON.stringify(actions);
    } else if (lastUser === '重新做一个动画') {
      assert.match(system, /单文件 HTML/);
      content = JSON.stringify({ reply: '动画已生成。', actions: [{ type: 'save_document', name: '测试动画.html', content: animation }] });
    } else if (lastUser === '截断案例') {
      content = '文档已写好。\n```markdown\n' + JSON.stringify(actions).slice(0, -8);
    } else {
      content = '```action\n' + JSON.stringify(actions) + '\n```';
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
});
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerUrl = `http://127.0.0.1:${provider.address().port}/v1`;

const api = createMockApi({ baseUrl: 'http://127.0.0.1:5173' });
const server = http.createServer(async (req, res) => {
  if (!(await api.handle(req, res))) res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/api/v1`;
let seq = 0;
const client = (token) => async (method, path, body, { expect = 200 } = {}) => {
  const headers = { Authorization: `Bearer ${token}` };
  if (method !== 'GET') headers['Idempotency-Key'] = 'k' + ++seq;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, expect, `${method} ${path} -> ${response.status} ${await response.clone().text()}`);
  return response.json();
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, label, timeout = 10000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('等待超时：' + label);
    await wait(100);
  }
};

try {
  const login = await (await fetch(base + '/auth/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: '管理员' }) })).json();
  const admin = client(login.access_token);

  // 配置：保存后接口只返回掩码，测试连调用生效。
  const saved = await admin('PUT', '/ai/config', { provider: 'openai', baseUrl: providerUrl, model: 'fake-model', key: 'sk-test-abcd', label: '本地替身' });
  assert.equal(saved.configured, true);
  assert.equal(saved.keyHint, '••••abcd');
  assert.ok(!JSON.stringify(saved).includes('sk-test-abcd'));
  const test = await admin('POST', '/ai/test');
  assert.equal(test.ok, true);
  assert.equal(test.sample, '可用');

  // 模型列表：既可以用未保存的草稿（只填 Key 就先拉列表），也可以读已保存的配置。
  const draftModels = await admin('POST', '/ai/models', { provider: 'openai', baseUrl: providerUrl, key: 'sk-test-abcd' });
  assert.deepEqual(draftModels.models, ['fake-model', 'fake-model-mini']);
  const savedModels = await admin('POST', '/ai/models', {});
  assert.deepEqual(savedModels.models, ['fake-model', 'fake-model-mini']);
  await admin('POST', '/ai/models', { provider: 'openai', baseUrl: providerUrl, key: 'sk-wrong' }, { expect: 502 });

  // 对话带项目上下文。
  const ask = (message) => admin('POST', '/ai/chat', { project_id: 'p_report', message });
  const missingWorkspace = await ask('请写调研文档');
  assert.match(missingWorkspace.reply, /未能保存/);
  assert.match(missingWorkspace.actions[0].summary, /先选择/);
  assert.ok(!missingWorkspace.actions[0].file);
  await admin('PUT', '/workspace', { path: workspaceDir });
  const chat = await admin('POST', '/ai/chat', { project_id: 'p_report', message: '现在该做什么？' });
  assert.match(chat.reply, /计划建议/);
  assert.ok(!chat.reply.includes('```action'), '动作块应从回复里去掉');
  assert.ok(chat.actions.some((item) => item.summary === '已保存文档「调研规划.md」'), JSON.stringify(chat.actions));
  assert.ok(chat.actions.some((item) => item.summary === '新增任务「模型新增任务」'), JSON.stringify(chat.actions));
  assert.ok(!chat.reply.includes('"actions"'), '裸 JSON 动作应从回复里去掉');
  const afterChat = await admin('GET', '/projects/p_report/tasks?limit=100');
  assert.ok(afterChat.items.some((task) => task.title === '模型新增任务'), '对话动作应写入项目');
  const files = await admin('GET', '/projects/p_report/file-versions?limit=100');
  assert.ok(files.items.some((file) => file.name === '调研规划.md'), '对话保存的文档应进入项目文件');
  assert.equal(readFileSync(join(workspaceDir, '调研规划.md'), 'utf8'), documentText);
  const cardFile = chat.actions.find((item) => item.file).file;
  assert.ok(files.items.some((file) => file.version_id === cardFile.version_id));
  const duplicate = await ask('再保存一个同名文档');
  assert.equal(duplicate.reply, '', '仅有动作时也不能将 JSON 回显到对话');
  assert.equal(duplicate.actions[0].file.name, '调研规划 (2).md');
  assert.equal(readFileSync(join(workspaceDir, '调研规划 (2).md'), 'utf8'), documentText);
  const truncated = await ask('截断案例');
  assert.match(truncated.reply, /不完整，未执行/);
  assert.deepEqual(truncated.actions, []);
  const animationReply = await ask('重新做一个动画');
  assert.equal(animationReply.reply, '动画已生成。');
  assert.equal(readFileSync(join(workspaceDir, animationReply.actions[0].file.name), 'utf8'), animation);
  assert.match(animationReply.actions[0].file.name, /\.html$/);
  for (const [message, code] of [['输出额度测试', 'AI_OUTPUT_LIMIT'], ['空回复测试', 'AI_EMPTY_RESPONSE'], ['权限测试', 'AI_ACCESS_DENIED']]) {
    const failure = await admin('POST', '/ai/chat', { project_id: 'p_report', message }, { expect: 502 });
    assert.equal(failure.code, code);
    assert.doesNotMatch(failure.message, /内部推理|sk-test-abcd/);
  }
  const traversal = await ask('越界案例');
  assert.match(traversal.actions[0].summary, /文件名/);
  assert.equal(existsSync(join(configDir, '越界.md')), false);
  process.env.NERAL_DESKTOP = '0';
  assert.match((await ask('保存文档')).actions[0].summary, /桌面版/);
  process.env.NERAL_DESKTOP = '1';
  assert.equal(existsSync(join(workspaceDir, '调研规划 (3).md')), false);
  // 手动保存文档接口。
  const manual = await admin('POST', '/projects/p_report/documents', { name: '手动文档', content: ['# 手动', '', '内容'].join('\n') }, { expect: 201 });
  assert.equal(manual.name, '手动文档.md');
  assert.equal(readFileSync(join(workspaceDir, manual.name), 'utf8'), '# 手动\n\n内容');

  // 工具箱闲聊：同一套模型配置，带上角色设定和当前情况。
  const companion = await admin('POST', '/ai/companion', { message: '你好呀', history: [{ role: 'user', content: '在吗' }], context: '现在是 12:00' });
  assert.equal(companion.reply, '我在呀～');
  assert.equal(companion.via, 'host');
  await admin('POST', '/ai/companion', { message: '' }, { expect: 422 });

  // 模型规划：任务标题来自模型返回的 JSON。
  const head = await admin('GET', '/projects/p_report/plan');
  const job = await admin('POST', '/projects/p_report/plan-jobs', {
    source_version_ids: ['v_plan'], goal: '用模型规划一份新的调研计划', method: 'llm', base_plan_rev: head.active_plan_rev,
  }, { expect: 202 });
  const published = await until(async () => {
    const value = await admin('GET', `/projects/p_report/plan-jobs/${job.id}`);
    return ['published', 'failed'].includes(value.state) ? value : null;
  }, '模型规划完成');
  assert.equal(published.state, 'published');
  const tasks = await admin('GET', '/projects/p_report/tasks?limit=100');
  const titles = tasks.items.map((task) => task.title);
  assert.deepEqual(titles.slice(-3), ['模型需求梳理', '模型数据清洗', '模型报告交付']);

  // 仅有目标也会调用模型，模型失败则使用匹配目标的模板。
  await Promise.all([
    ['软件交付', '模型需求梳理'],
    ['乐队演出。模拟模型失败', '梳理受众与活动目标'],
  ].map(async ([goal, firstTitle]) => {
    const project = await admin('POST', '/projects', { name: goal, goal, data_policy: 'internal_only', default_executor: 'mcp' }, { expect: 201 });
    const path = '/projects/' + project.id;
    const job = await admin('POST', path + '/plan-jobs', {
      source_version_ids: [], goal, method: 'llm', base_plan_rev: project.plan_rev,
    }, { expect: 202 });
    const finished = await until(async () => {
      const value = await admin('GET', path + '/plan-jobs/' + job.id);
      return ['published', 'failed'].includes(value.state) ? value : null;
    }, '仅按目标规划');
    assert.equal(finished.state, 'published');
    const { items } = await admin('GET', path + '/tasks');
    assert.equal(items[0].title, firstTitle);
    assert.ok(items.every((task) => task.owner_id === 'u_admin' && task.points > 0 && task.acceptance));
    const { items: projects } = await admin('GET', '/projects');
    assert.equal(projects.find(({ id }) => id === project.id).goal, goal);
  }));

  // 托管运行：先验收数据清洗，触发的运行由模型生成交付。
  const clean = tasks.items.find((task) => task.id === 't_clean');
  const claimed = await admin('POST', '/projects/p_report/tasks/t_clean/claims', { task_rev: clean.task_rev }, { expect: 201 });
  const submission = await admin('POST', '/projects/p_report/tasks/t_clean/submissions', {
    task_rev: claimed.task_rev, lease_id: claimed.lease_id, fence: claimed.fence, summary: '清洗完成', file_version_ids: ['v_interview'],
  }, { expect: 201 });
  await admin('POST', '/projects/p_report/tasks/t_clean/reviews', { task_rev: claimed.task_rev, submission_id: submission.id, decision: 'accept', note: '通过' });

  const run = await until(async () => {
    const result = await admin('GET', '/projects/p_report/runs?task_id=t_write');
    return result.items[0] ?? null;
  }, '运行创建');
  const question = await until(async () => {
    const detail = await admin('GET', `/projects/p_report/runs/${run.id}/detail`);
    return detail.run.state === 'waiting_user' && detail.question?.kind === 'clarify' ? detail : null;
  }, '运行等待回答');
  await admin('POST', `/projects/p_report/runs/${run.id}/resume`, { expected_step: question.run.step, answer: '读者是管理层，重点写预算。' });
  const done = await until(async () => {
    const detail = await admin('GET', `/projects/p_report/runs/${run.id}/detail`);
    return ['succeeded', 'failed'].includes(detail.run.state) ? detail : null;
  }, '运行结束');
  assert.equal(done.run.state, 'succeeded', JSON.stringify(done.run));
  const file = done.artifacts[0];
  assert.equal(file.name, '撰写报告.md');
  const content = await (await fetch(`${base}/projects/p_report/file-versions/${file.version_id}/content`, { headers: { Authorization: `Bearer ${login.access_token}` } })).text();
  assert.match(content, /这是模型生成的正文/);
  const stepNames = done.steps.map((step) => step.name).join('|');
  assert.match(stepNames, /模型生成交付/);

  console.log('PASS 模型接入：配置与掩码、连通性测试、上下文对话、模型规划和模板回退、模型生成交付。');
} finally {
  server.close();
  provider.close();
  rmSync(configDir, { recursive: true, force: true });
}
