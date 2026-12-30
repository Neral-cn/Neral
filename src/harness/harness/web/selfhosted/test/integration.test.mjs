// 正式自托管模式端到端集成测试。
// 覆盖：管理员 bootstrap、登录限速、Cookie + CSRF、邀请注册与并发一次性、
// 项目/计划/任务/上传/验收、SSE 断线补收与 410、幂等重放、越权、退出与重启恢复。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { bootstrapAdmin, resetPassword } from '../admin.mjs';
import { loadConfig } from '../config.mjs';
import { digestToken } from '../passwords.mjs';
import { createSelfHostedServer } from '../server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..', '..');
const dist = path.join(webDir, 'dist');
const PASSWORD = 'admin-pass-12345';
const MEMBER_PASSWORD = 'member-pass-12345';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeConfig(dataDir) {
  const config = loadConfig({
    ...process.env,
    NERAL_DATA_DIR: dataDir,
    NERAL_WORKSPACE_ROOT: path.join(dataDir, "workspaces"),
    NERAL_HOST: '127.0.0.1',
    NERAL_PORT: '0',
    NERAL_ALLOW_INSECURE_HTTP: '1',
    NERAL_SESSION_HOURS: '1',
    NERAL_LOGIN_USER_LIMIT: '3',
    NERAL_LOGIN_IP_LIMIT: '20',
    NERAL_TRUST_PROXY: '0',
    NERAL_WEB_ROOT: '',
  });
  // 测试里缩小事件保留窗口，便于验证过期游标。
  config.eventRetention = 4;
  return config;
}

function makeClient(base) {
  const jar = new Map();
  async function request(method, pathname, { body, headers = {}, key, raw = false, expect, csrf = true } = {}) {
    const requestHeaders = { Origin: base, ...headers };
    if (jar.size) requestHeaders.Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    if (method !== 'GET' && body !== undefined && !raw) requestHeaders['Content-Type'] = 'application/json';
    if (key) requestHeaders['Idempotency-Key'] = key;
    const csrfValue = jar.get('neral_csrf');
    if (method !== 'GET' && csrfValue && csrf) requestHeaders['X-CSRF-Token'] = csrfValue;
    const response = await fetch(base + pathname, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      redirect: 'manual',
    });
    for (const item of response.headers.getSetCookie()) {
      const pair = item.split(';')[0];
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = decodeURIComponent(pair.slice(index + 1));
      if (/max-age=0/i.test(item)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (expect !== undefined) {
      assert.equal(response.status, expect, `${method} ${pathname} -> ${response.status}: ${text.slice(0, 500)}`);
    }
    return { status: response.status, body: data, headers: response.headers, text, setCookie: response.headers.getSetCookie() };
  }
  return {
    jar,
    request,
    get: (pathname, options) => request('GET', pathname, options),
    post: (pathname, body, options) => request('POST', pathname, { ...options, body }),
    patch: (pathname, body, options) => request('PATCH', pathname, { ...options, body }),
    put: (pathname, body, options) => request('PUT', pathname, { ...options, body }),
    csrf: () => jar.get('neral_csrf'),
  };
}

async function waitForEvent(response, predicate, label) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timeout: true }), 5000);
  });
  try {
    for (;;) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result.timeout || result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
        if (dataLine) {
          let event;
          try { event = JSON.parse(dataLine.slice(5).trim()); } catch { event = null; }
          if (event && predicate(event)) return event;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
  assert.fail(`等待事件超时：${label}`);
}

test('Swarm 在途查询、正常停服与异常退出，连续恢复不重放或重复计费', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-run-restart-'));
  const config = makeConfig(dir);
  let app;
  const start = async () => {
    app = createSelfHostedServer(config);
    const { port } = await app.start();
    const client = makeClient('http://127.0.0.1:' + port);
    await client.post('/api/v1/auth/login', { username: 'admin', password: PASSWORD }, { expect: 200 });
    return client;
  };
  const stop = async () => { await app.stop(); app = null; };
  t.after(async () => {
    if (app) await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await bootstrapAdmin(config, { username: 'admin', password: PASSWORD });
  const admin = await start();
  const owner_id = app.store.userByUsernameKey('admin').id;
  const project_id = app.store.createProject({ name: '中断测试', userId: owner_id,
    dataPolicy: 'internal_only', defaultExecutor: 'harness', goal: '' }).id;
  const agent_id = app.store.createAgent({ ownerId: owner_id, label: '统计', executor: 'harness',
    runtime: 'swarm', modelRoute: 'swarm', tools: ['finish'] }).id;
  const pathBase = `/api/v1/projects/${project_id}/swarm`;
  const runs = pathBase + '/runs';
  await admin.put(pathBase + '/agents/' + agent_id, { enabled: true, specialty: '',
    allow_from: [], allow_to: [], can_spawn: true }, { key: 'settings', expect: 200 });
  const request = { project_id, agent_id, owner_id, agent_ids: [agent_id], goal: '核查',
    limits: { max_parallel: 2, max_nodes: 6, max_calls: 8, max_depth: 1, max_output_tokens: 12000 } };
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  const pending = app.runSwarm(request, { complete() { started.resolve(); return delayed.promise; } });
  await started.promise;
  const running = (await admin.get(runs, { expect: 200 })).body.items[0];
  assert.equal(running.state, 'running');
  assert.equal(running.usage.reserved, 1600);
  const second = createSelfHostedServer(config);
  try {
    await second.start();
    assert.equal((await admin.get(runs + '/' + running.id, { expect: 200 })).body.state, 'running');
  } finally { await second.stop(); }
  await stop();
  const interrupted = await pending;
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.usage.reserved, 0);
  delayed.resolve('迟到的回复');

  // Exit only this isolated fixture, after a completed leaf frees a third slot.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createSelfHostedServer } from './server.mjs';
    const app = createSelfHostedServer({ dataDir: process.argv[1], dbFile: process.argv[2],
      filesDir: process.argv[3], uploadsDir: process.argv[4], workspaceRoot: process.argv[5] });
    await app.runSwarm(JSON.parse(process.argv[6]), { complete(_, messages, opts) {
      const { depth, goal } = JSON.parse(messages[0].content);
      if (goal === 'exit') process.exit(42);
      if (goal === 'pending') return new Promise(() => {});
      opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
      if (depth) return '已核对 18 人';
      return ['done', 'pending', 'exit', 'queued'].map(goal => ({ name: 'spawn_agent', args: { goal } }));
    } });
  `, dir, config.dbFile, config.filesDir, config.uploadsDir, config.workspaceRoot, JSON.stringify(request)],
  { cwd: path.dirname(here), encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 42, child.stderr);
  let prior;
  for (let i = 0; i < 2; i++) {
    const client = await start();
    const items = (await client.get(runs, { expect: 200 })).body.items;
    assert.equal(items.length, 2);
    assert.equal(items[0].interrupted, true);
    assert.deepEqual((await client.get(runs + '/' + running.id, { expect: 200 })).body, interrupted);
    const run = (await client.get(runs + '/' + items[0].id, { expect: 200 })).body;
    assert.equal(run.state, 'failed');
    assert.deepEqual(run.nodes.map(n => n.state), ['failed', 'succeeded', 'failed', 'failed', 'failed']);
    assert.equal(run.nodes[1].result, '已核对 18 人');
    assert.deepEqual(run.usage, { calls: 4, spent: 3210, reserved: 0, unknown: 2 });
    if (prior) assert.deepEqual(run, prior);
    prior = run;
    await stop();
  }

  await t.test('手动续跑复核授权，两个实例仅执行一次，重启后仍保留原记录与累计预算', async () => {
    const client = await start();
    const node_ids = prior.nodes.slice(2).map(node => node.id);
    const resume = { project_id, owner_id, run_id: prior.id, node_ids };
    const calls = [];
    const executor = { complete(owner, messages, opts) {
      const { goal, depth, children } = JSON.parse(messages[0].content);
      calls.push([owner, goal]);
      opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
      return depth ? goal : children.map(child => child.result).join('/');
    } };
    await assert.rejects(app.resumeSwarm({ ...resume, owner_id: 'other' }, executor), { status: 404 });
    await assert.rejects(app.resumeSwarm({ ...resume, project_id: 'other' }, executor), { status: 404 });
    await assert.rejects(app.resumeSwarm({ ...resume, limits: request.limits }, executor), { status: 422 });
    await assert.rejects(app.resumeSwarm({ ...resume, node_ids: node_ids.slice(1) }, executor),
      { code: 'SWARM_NOT_RESUMABLE' });
    const setSpawn = can_spawn => client.put(pathBase + '/agents/' + agent_id, {
      enabled: true, specialty: '', allow_from: [], allow_to: [], can_spawn,
    }, { key: 'spawn-' + can_spawn, expect: 200 });
    await setSpawn(false);
    await assert.rejects(app.resumeSwarm(resume, executor), { status: 404 });
    await setSpawn(true);
    assert.deepEqual(calls, []);
    assert.equal((await client.get(runs, { expect: 200 })).body.items.length, 2);

    const peer = createSelfHostedServer(config);
    let resumed;
    try {
      await peer.start();
      const outcomes = await Promise.allSettled([app, peer].map(server => server.resumeSwarm(resume, executor)));
      assert.deepEqual(outcomes.map(o => o.reason?.code ?? o.status).sort(), ['SWARM_ALREADY_RESUMED', 'fulfilled']);
      resumed = outcomes.find(o => o.status === 'fulfilled').value;
    } finally { await peer.stop(); }
    assert.notEqual(resumed.id, prior.id);
    assert.equal(resumed.resumed_from, prior.id);
    assert.deepEqual(resumed.resumed_nodes, node_ids);
    assert.equal(resumed.state, 'succeeded');
    assert.equal(resumed.result, '已核对 18 人/pending/exit/queued');
    assert.deepEqual(resumed.nodes[1], prior.nodes[1]);
    assert.deepEqual(resumed.nodes.map(n => n.attempts), [2, 1, 2, 2, 1]);
    assert.deepEqual(resumed.limits, prior.limits);
    assert.deepEqual(resumed.usage, { calls: 8, spent: 3230, reserved: 0, unknown: 2 });

    await stop();
    const restarted = await start();
    await assert.rejects(app.resumeSwarm(resume, executor), { code: 'SWARM_ALREADY_RESUMED' });
    assert.deepEqual(calls, ['pending', 'exit', 'queued', request.goal].map(goal => [owner_id, goal]));
    assert.equal((await restarted.get(runs, { expect: 200 })).body.items.length, 3);
    for (const run of [prior, resumed]) {
      assert.deepEqual((await restarted.get(runs + '/' + run.id, { expect: 200 })).body, run);
    }
  });
});

test('自托管多人协作闭环', async (t) => {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), '请先执行 npm run build');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-selfhosted-'));
  const config = makeConfig(dataDir);
  let app;
  const state = {};
  const start = async () => {
    app = createSelfHostedServer(config);
    const address = await app.start();
    return `http://127.0.0.1:${address.port}`;
  };
  const stop = async () => {
    if (app) {
      await app.stop();
      app = null;
    }
  };
  t.after(async () => {
    await stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await t.test('首个管理员只能 bootstrap 一次', async () => {
    const created = await bootstrapAdmin(config, { username: 'admin', password: PASSWORD });
    assert.equal(created.username, 'admin');
    await assert.rejects(() => bootstrapAdmin(config, { username: 'other', password: PASSWORD }), /bootstrap 只能执行一次/);
    await assert.rejects(() => resetPassword(config, { username: 'admin', password: 'short' }), /至少需要 10 个字符/);
  });

  let base = await start();
  t.after(stop);

  await t.test('静态入口与 mock 接口隔离', async () => {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /neral-mode" content="production/);
    assert.match(html, /neral-selfhosted/);
    const devLogin = await fetch(base + '/api/v1/auth/dev-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ username: '管理员' }),
    });
    assert.equal(devLogin.status, 404);
    const devUsers = await fetch(base + '/api/v1/auth/dev-users');
    assert.equal(devUsers.status, 404);
  });

  const admin = makeClient(base);

  await t.test('登录失败统一提示并按账号限速', async () => {
    const wrong = await admin.post('/api/v1/auth/login', { username: 'admin', password: 'wrong-pass-123' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, 'INVALID_CREDENTIALS');
    assert.equal(wrong.body.message, '账号或密码有误');

    const ghost = makeClient(base);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await ghost.post('/api/v1/auth/login', { username: 'ghost', password: 'wrong-pass-123' });
      assert.equal(result.status, 401);
    }
    const limited = await ghost.post('/api/v1/auth/login', { username: 'ghost', password: 'wrong-pass-123' });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, 'RATE_LIMITED');
    assert.ok(limited.body.retry_after_seconds > 0);
  });

  await t.test('登录建立 HttpOnly 会话与 CSRF Cookie，/me 可恢复', async () => {
    const login = await admin.post('/api/v1/auth/login', { username: 'admin', password: PASSWORD }, { expect: 200 });
    assert.equal(login.body.profile.username, 'admin');
    assert.equal(login.body.profile.user_id.startsWith('u_'), true);
    const sessionCookie = login.setCookie.find((item) => item.startsWith('neral_session='));
    const csrfCookie = login.setCookie.find((item) => item.startsWith('neral_csrf='));
    assert.match(sessionCookie, /HttpOnly/i);
    assert.match(sessionCookie, /SameSite=Lax/i);
    assert.doesNotMatch(csrfCookie, /HttpOnly/i);
    state.adminId = login.body.profile.user_id;
    const me = await admin.get('/api/v1/me', { expect: 200 });
    assert.equal(me.body.user_id, state.adminId);
    assert.ok(admin.csrf());
  });

  await t.test('写请求缺少 CSRF 被拒绝，同键同参幂等', async () => {
    const noCsrf = await admin.request('POST', '/api/v1/projects', {
      body: { name: '客户调研', data_policy: 'internal_only', default_executor: 'mcp' },
      key: 'project-create-1',
      csrf: false,
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.body.code, 'CSRF_INVALID');

    const created = await admin.post('/api/v1/projects', { name: '客户调研', data_policy: 'internal_only', default_executor: 'mcp' }, { key: 'project-create-1', expect: 201 });
    state.projectId = created.body.id;
    const replay = await admin.post('/api/v1/projects', { name: '客户调研', data_policy: 'internal_only', default_executor: 'mcp' }, { key: 'project-create-1', expect: 201 });
    assert.equal(replay.body.id, state.projectId);
    const list = await admin.get('/api/v1/projects', { expect: 200 });
    assert.equal(list.body.items.filter((item) => item.id === state.projectId).length, 1);
    assert.equal(list.body.items.find((item) => item.id === state.projectId).role, 'manager');
  });

  await t.test('一次性邀请注册与并发兑换', async () => {
    const invite = await admin.post(`/api/v1/projects/${state.projectId}/invites`, { project_role: 'member', ttl_minutes: 60 }, { key: 'invite-1', expect: 201 });
    const token = new URL(invite.body.invite_url.replace('/#/', '/')).searchParams.get('token');
    assert.ok(token);
    state.inviteRaw = token;

    const member = makeClient(base);
    const registered = await member.post('/api/v1/auth/register', { username: '李雷', password: MEMBER_PASSWORD, invite_token: token }, { expect: 201 });
    assert.equal(registered.body.project_id, state.projectId);
    assert.equal(registered.body.role, 'member');
    state.memberId = registered.body.profile.user_id;
    state.member = member;
    const me = await member.get('/api/v1/me', { expect: 200 });
    assert.equal(me.body.username, '李雷');

    const usedAgain = await makeClient(base).post('/api/v1/auth/register', { username: '韩梅梅', password: MEMBER_PASSWORD, invite_token: token });
    assert.equal(usedAgain.status, 409);
    assert.equal(usedAgain.body.code, 'INVITE_USED');

    // 并发兑换同一条新邀请，只允许一个成功。
    const second = await admin.post(`/api/v1/projects/${state.projectId}/invites`, { project_role: 'member', ttl_minutes: 60 }, { key: 'invite-2', expect: 201 });
    const secondToken = new URL(second.body.invite_url.replace('/#/', '/')).searchParams.get('token');
    const [left, right] = await Promise.all([
      makeClient(base).post('/api/v1/auth/register', { username: '王小明', password: MEMBER_PASSWORD, invite_token: secondToken }),
      makeClient(base).post('/api/v1/auth/register', { username: '赵敏', password: MEMBER_PASSWORD, invite_token: secondToken }),
    ]);
    const statuses = [left.status, right.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const members = await admin.get(`/api/v1/projects/${state.projectId}/members`, { expect: 200 });
    assert.equal(members.body.items.length, 3);

    // 过期邀请被拒绝。
    const expired = await admin.post(`/api/v1/projects/${state.projectId}/invites`, { project_role: 'member', ttl_minutes: 5 }, { key: 'invite-3', expect: 201 });
    const expiredToken = new URL(expired.body.invite_url.replace('/#/', '/')).searchParams.get('token');
    app.store.db.run('UPDATE invites SET expires_at=? WHERE token_hash=?', [Date.now() - 1000, digestToken(expiredToken)]);
    const tooLate = await makeClient(base).post('/api/v1/auth/register', { username: '晚到', password: MEMBER_PASSWORD, invite_token: expiredToken });
    assert.equal(tooLate.status, 409);
    assert.equal(tooLate.body.code, 'INVITE_EXPIRED');

    const forbiddenInvite = await member.post(`/api/v1/projects/${state.projectId}/invites`, { project_role: 'member', ttl_minutes: 60 }, { key: 'invite-denied' });
    assert.equal(forbiddenInvite.status, 403);
  });

  await t.test('Swarm 专家由本人配置，项目内可见，写入遵循会话和幂等约束', async () => {
    const path = `/api/v1/projects/${state.projectId}/swarm/agents`;
    const member = state.member;
    const register = (client, label) => client.post('/api/v1/agents', {
      label, executor: 'harness', runtime: 'swarm', model_route: 'swarm', tools: ['finish'],
    }, { key: 'register-' + label, expect: 201 });
    const source = (await register(admin, 'Review')).body.id;
    const target = (await register(member, 'Stats')).body.id;
    state.expertId = target;
    const url = path + '/' + target;
    const profile = { enabled: true, specialty: '  统计  ', allow_from: [source], allow_to: [], can_spawn: false };
    await makeClient(base).get(path, { expect: 401 });
    const directory = (await member.get(path, { expect: 200 })).body;
    assert.equal(directory.user_id, state.memberId);
    assert.equal(directory.can_start, false);
    assert.equal(directory.items.find(item => item.id === target).enabled, false);
    await admin.put(url, profile, { key: 'other-owner', expect: 403 });
    await member.put(url, profile, { key: 'no-csrf', csrf: false, expect: 403 });
    await member.put(url, profile, { expect: 400 });
    await member.put(url, { ...profile, allow_from: ['unknown'] }, { key: 'invalid', expect: 422 });
    const saved = (await member.put(url, profile, { key: 'save', expect: 200 })).body;
    assert.equal(saved.specialty, '统计');
    assert.deepEqual(saved.allow_from, [source]);
    assert.equal(saved.can_spawn, false);
    assert.deepEqual((await member.put(url, profile, { key: 'save', expect: 200 })).body, saved);
    await member.put(url, { ...profile, can_spawn: true }, { key: 'save', expect: 409 });
    assert.deepEqual((await admin.get(path, { expect: 200 })).body.items.find(item => item.id === target), saved);
    assert.equal('model_route' in saved || 'runtime' in saved, false);

    // Read the grants written via the same routes as the project panel.
    // This internal call deliberately has no production model or public route.
    await admin.put(path + '/' + source, {
      ...profile, specialty: '复核', allow_from: [], allow_to: [target],
    }, { key: 'allow-stats', expect: 200 });
    const calls = [];
    const run = await app.runSwarm({
      project_id: state.projectId, owner_id: state.adminId, agent_id: source, agent_ids: [source, target],
      goal: '汇总', limits: { max_depth: 1, max_nodes: 2, max_calls: 3, max_parallel: 1, max_output_tokens: 256 },
    }, { complete(owner, messages, { onUsage, tools }) {
      const { expert, children } = JSON.parse(messages[0].content);
      calls.push([owner, expert.id, tools.map(tool => tool.name)]);
      onUsage('openai', { usage: { prompt_tokens: 12, completion_tokens: 7 } });
      if (expert.id === target) return '合计 18 人';
      if (children.length) return '复核后：' + children[0].result;
      return [{ name: 'delegate_task', args: { agent_id: target, goal: '统计' } }];
    } });
    assert.equal(run.result, '复核后：合计 18 人');
    state.runId = run.id;
    const runs = `/api/v1/projects/${state.projectId}/swarm/runs`;
    const detail = runs + '/' + run.id;
    const list = (await admin.get(runs, { expect: 200 })).body.items;
    assert.equal(list[0].id, run.id);
    assert.equal(list[0].state, 'succeeded');
    assert.ok(!('goal' in list[0]) && !('nodes' in list[0]) && !('result' in list[0]));
    assert.deepEqual((await admin.get(detail, { expect: 200 })).body, run);
    await makeClient(base).get(detail, { expect: 401 });
    await member.get(runs, { expect: 403 });
    await member.get(detail, { expect: 403 });
    const setMemberRole = role => app.db.run('UPDATE project_members SET role=? WHERE project_id=? AND user_id=?',
      [role, state.projectId, state.memberId]);
    setMemberRole('manager');
    try {
      assert.deepEqual((await member.get(runs, { expect: 200 })).body.items, []);
      await member.get(detail, { expect: 404 });
    } finally { setMemberRole('member'); }
    const other = app.store.createProject({ name: '隔离项目', userId: state.adminId,
      dataPolicy: 'internal_only', defaultExecutor: 'mcp', goal: '' });
    await admin.get(detail.replace(state.projectId, other.id), { expect: 404 });
    await member.put(url, { ...profile, allow_from: [] }, { key: 'revoke', expect: 200 });
    await admin.get(detail, { expect: 404 });
    await member.put(url, profile, { key: 'restore', expect: 200 });
    assert.deepEqual(run.usage, { calls: 3, spent: 21, reserved: 0, unknown: 0 });
    assert.deepEqual(calls, [
      [state.adminId, source, ['finish', 'delegate_task']],
      [state.adminId, target, ['finish']],
      [state.adminId, source, ['finish']],
    ]);
  });

  await t.test('模板规划、计划分工与任务就绪', async () => {
    const job = await admin.post(`/api/v1/projects/${state.projectId}/plan-jobs`, {
      method: 'template', template_id: 'research-report', goal: '完成客户调研报告', source_version_ids: [], base_plan_rev: 0,
    }, { key: 'plan-1', expect: 202 });
    assert.equal(job.body.state, 'published');
    const head = await admin.get(`/api/v1/projects/${state.projectId}/plan`, { expect: 200 });
    assert.equal(head.body.active_plan_rev, 1);
    const tasks = await admin.get(`/api/v1/projects/${state.projectId}/tasks`, { expect: 200 });
    assert.equal(tasks.body.items.length, 3);
    state.tasks = tasks.body.items;

    const ops = tasks.body.items.map((task) => ({
      op: 'edit', task_id: task.id, fields: { owner_id: state.memberId, executor: task.depends_on.length ? 'harness' : 'mcp' },
    }));
    const patched = await admin.patch(`/api/v1/projects/${state.projectId}/plan`, {
      base_plan_rev: 1, base_edit_seq: head.body.edit_seq, reason: '分配成员', ops,
    }, { key: 'plan-patch-1', expect: 202 });
    assert.equal(patched.body.state, 'published');
    assert.equal(patched.body.published_rev, 2);

    const after = await admin.get(`/api/v1/projects/${state.projectId}/tasks`, { expect: 200 });
    const byDeps = after.body.items.find((task) => task.depends_on.length === 0);
    assert.equal(byDeps.state, 'ready');
    assert.equal(byDeps.owner_id, state.memberId);
    state.workTask = byDeps;
  });

  await t.test('成员领取、上传、提交，管理员实时收到事件并验收', async () => {
    const member = state.member;
    const claimed = await member.post(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/claims`, { task_rev: state.workTask.task_rev }, { key: 'claim-1', expect: 201 });
    state.lease = claimed.body;

    const bytes = Buffer.from('# 调研交付\n\n结论：预算收紧是主要阻力。\n', 'utf8');
    const upload = await member.post(`/api/v1/projects/${state.projectId}/uploads`, {
      name: '调研交付.md', category: 'report', size_bytes: bytes.length, sha256: sha256(bytes),
    }, { key: 'upload-init-1', expect: 201 });
    state.uploadId = upload.body.upload_id;
    const written = await member.request('PUT', `/api/v1/projects/${state.projectId}/uploads/${upload.body.upload_id}/content`, {
      raw: true, body: bytes, headers: { 'Content-Type': 'application/octet-stream' }, expect: 204,
    });
    assert.equal(written.status, 204);
    const committed = await member.post(`/api/v1/projects/${state.projectId}/uploads/${upload.body.upload_id}/commit`, undefined, { key: 'upload-commit-1', expect: 201 });
    state.versionId = committed.body.version_id;
    assert.equal(committed.body.sha256, sha256(bytes));

    // 管理员在另一处打开 SSE，随后成员提交。
    const cursor = (await admin.get(`/api/v1/projects/${state.projectId}/progress`, { expect: 200 })).body.event_cursor;
    const streamResponse = await fetch(`${base}/api/v1/projects/${state.projectId}/events?after=${cursor}`, {
      headers: { Cookie: `neral_session=${admin.jar.get('neral_session')}`, Accept: 'text/event-stream' },
    });
    assert.equal(streamResponse.status, 200);

    const submitted = await member.post(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/submissions`, {
      task_rev: state.lease.task_rev, lease_id: state.lease.lease_id, fence: state.lease.fence,
      file_version_ids: [state.versionId], summary: '已完成调研交付。',
    }, { key: 'submit-1', expect: 201 });
    state.submissionId = submitted.body.id;

    const event = await waitForEvent(streamResponse, (item) => item.type === 'task.submitted', 'task.submitted');
    assert.equal(event.task_id, state.workTask.id);

    const submissions = await admin.get(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/submissions`, { expect: 200 });
    assert.equal(submissions.body.items.length, 1);
    assert.equal(submissions.body.items[0].state, 'in_review');

    const taskNow = await admin.get(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}`, { expect: 200 });
    const reviewed = await admin.post(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/reviews`, {
      task_rev: taskNow.body.task_rev, submission_id: state.submissionId, decision: 'accept', note: '通过',
    }, { key: 'review-1', expect: 200 });
    assert.equal(reviewed.body.state, 'accepted');
    const progress = await admin.get(`/api/v1/projects/${state.projectId}/progress`, { expect: 200 });
    assert.ok(progress.body.accepted_points >= 2);
  });

  await t.test('幂等重放不重复写入，同键异参返回 409', async () => {
    const before = await admin.get(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/submissions`, { expect: 200 });
    const replay = await state.member.post(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/submissions`, {
      task_rev: state.lease.task_rev, lease_id: state.lease.lease_id, fence: state.lease.fence,
      file_version_ids: [state.versionId], summary: '已完成调研交付。',
    }, { key: 'submit-1', expect: 201 });
    assert.equal(replay.body.id, state.submissionId);
    const after = await admin.get(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/submissions`, { expect: 200 });
    assert.equal(after.body.items.length, before.body.items.length);

    const conflict = await state.member.post(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/submissions`, {
      task_rev: state.lease.task_rev, lease_id: state.lease.lease_id, fence: state.lease.fence,
      file_version_ids: [state.versionId], summary: '不同的请求体',
    }, { key: 'submit-1' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'KEY_REUSED');
  });

  await t.test('文件下载、项目隔离与事件权限', async () => {
    const raw = await fetch(`${base}/api/v1/projects/${state.projectId}/file-versions/${state.versionId}/content`, {
      headers: { Cookie: `neral_session=${state.member.jar.get('neral_session')}` },
    });
    assert.equal(raw.status, 200);
    const rawBytes = Buffer.from(await raw.arrayBuffer());
    assert.equal(sha256(rawBytes), raw.headers.get('x-file-sha256'));
    assert.match(raw.headers.get('content-disposition'), /attachment/);

    // 管理员新建的另一个项目对成员不可见。
    const other = await admin.post('/api/v1/projects', { name: '私密项目', data_policy: 'internal_only', default_executor: 'mcp' }, { key: 'project-other', expect: 201 });
    state.otherProjectId = other.body.id;
    const denied = await state.member.get(`/api/v1/projects/${other.body.id}/tasks`);
    assert.equal(denied.status, 404);
    const deniedEvents = await state.member.get(`/api/v1/projects/${other.body.id}/events?after=0`);
    assert.equal(deniedEvents.status, 404);
    const list = await state.member.get('/api/v1/projects', { expect: 200 });
    assert.equal(list.body.items.some((item) => item.id === other.body.id), false);
    assert.equal(list.body.items.some((item) => item.id === state.projectId), true);
  });

  await t.test('事件补收与过期游标返回 410', async () => {
    const all = await state.member.get(`/api/v1/projects/${state.projectId}/events?after=0`);
    // retention=4，事件已大量产生，从 0 补收应过期。
    assert.equal(all.status, 410);
    assert.equal(all.body.code, 'CURSOR_EXPIRED');
    const progress = await state.member.get(`/api/v1/projects/${state.projectId}/progress`, { expect: 200 });
    const current = await fetch(`${base}/api/v1/projects/${state.projectId}/events?after=${progress.body.event_cursor - 1}`, {
      headers: { Cookie: `neral_session=${state.member.jar.get('neral_session')}`, Accept: 'text/event-stream' },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(current.status, 200);
    const replayedEvent = await waitForEvent(current, (event) => event.seq === progress.body.event_cursor, '补收最新项目事件');
    assert.equal(replayedEvent.seq, progress.body.event_cursor);
  });

  await t.test('退出撤销会话并使 SSE 结束', async () => {
    const cursor = (await admin.get(`/api/v1/projects/${state.projectId}/progress`, { expect: 200 })).body.event_cursor;
    const streamResponse = await fetch(`${base}/api/v1/projects/${state.projectId}/events?after=${cursor}`, {
      headers: { Cookie: `neral_session=${admin.jar.get('neral_session')}`, Accept: 'text/event-stream' },
    });
    assert.equal(streamResponse.status, 200);
    const reader = streamResponse.body.getReader();
    const logout = await admin.post('/api/v1/auth/logout', undefined, { expect: 204 });
    assert.equal(logout.status, 204);
    assert.equal(admin.jar.get('neral_session'), undefined);
    const me = await admin.get('/api/v1/me');
    assert.equal(me.status, 401);
    const ended = await Promise.race([
      reader.read().then((result) => result.done || result.value !== undefined),
      new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    assert.equal(Boolean(ended), true);
    await reader.cancel().catch(() => undefined);
  });

  await t.test('重启后账号、会话、任务、文件、事件与幂等回执保留', async () => {
    const memberJar = new Map(state.member.jar);
    await stop();
    base = await start();
    // 成员的服务端会话在重启后仍有效；把旧 Cookie 带到新的端口。
    const member = makeClient(base);
    for (const [name, value] of memberJar) member.jar.set(name, value);
    state.member = member;
    const me = await member.get('/api/v1/me', { expect: 200 });
    assert.equal(me.body.user_id, state.memberId);
    const directory = await member.get(`/api/v1/projects/${state.projectId}/swarm/agents`, { expect: 200 });
    assert.equal(directory.body.items.find(item => item.id === state.expertId).specialty, '统计');

    const admin2 = makeClient(base);
    const login = await admin2.post('/api/v1/auth/login', { username: 'admin', password: PASSWORD }, { expect: 200 });
    const prior = await admin2.get(`/api/v1/projects/${state.projectId}/swarm/runs/${state.runId}`, { expect: 200 });
    assert.equal(prior.body.result, '复核后：合计 18 人');
    state.admin2 = admin2;
    assert.equal(login.body.profile.user_id, state.adminId);

    const files = await admin2.get(`/api/v1/projects/${state.projectId}/file-versions`, { expect: 200 });
    assert.equal(files.body.items.some((item) => item.version_id === state.versionId), true);
    const raw = await fetch(`${base}/api/v1/projects/${state.projectId}/file-versions/${state.versionId}/content`, {
      headers: { Cookie: `neral_session=${admin2.jar.get('neral_session')}` },
    });
    assert.equal(raw.status, 200);
    assert.equal(sha256(Buffer.from(await raw.arrayBuffer())), files.body.items.find((item) => item.version_id === state.versionId).sha256);

    const progress = await admin2.get(`/api/v1/projects/${state.projectId}/progress`, { expect: 200 });
    assert.ok(progress.body.accepted_points >= 2);
    const head = await admin2.get(`/api/v1/projects/${state.projectId}/plan`, { expect: 200 });
    assert.ok(head.body.active_plan_rev >= 2);

    // 幂等回执重启后仍能重放。
    const replay = await state.member.post(`/api/v1/projects/${state.projectId}/uploads/${state.uploadId}/commit`, undefined, { key: 'upload-commit-1', expect: 201 });
    assert.equal(replay.body.version_id, state.versionId);
    const versions = await admin2.get(`/api/v1/projects/${state.projectId}/file-versions`, { expect: 200 });
    assert.equal(versions.body.items.filter((item) => item.version_id === state.versionId).length, 1);

    // 事件游标在重启后继续递增，当前游标可正常订阅。
    const next = await fetch(`${base}/api/v1/projects/${state.projectId}/events?after=${progress.body.event_cursor - 1}`, {
      headers: { Cookie: `neral_session=${state.member.jar.get('neral_session')}`, Accept: 'text/event-stream' },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(next.status, 200);
    await waitForEvent(next, (event) => event.seq === progress.body.event_cursor, '重启后补收项目事件');
  });

  await t.test('模型配置可用，本机工作区与其他 mock 能力仍被禁用', async () => {
    const ai = await state.admin2.get('/api/v1/ai/config');
    assert.equal(ai.status, 200);
    assert.equal(ai.body.configured, false);
    const workspace = await state.admin2.get('/api/v1/workspace');
    assert.equal(workspace.status, 501);
    const plugins = await state.admin2.get('/api/v1/chat-plugins');
    assert.equal(plugins.status, 501);
    const dispatch = await state.admin2.post(`/api/v1/projects/${state.projectId}/tasks/${state.workTask.id}/dispatch`, {}, { key: 'dispatch-disabled' });
    assert.equal(dispatch.status, 501);
  });
});
