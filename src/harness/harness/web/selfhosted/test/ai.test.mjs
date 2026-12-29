// 自托管模式的每用户模型接入回归：加密配置、账号隔离、聊天动作、文档入库、
// 模型规划、数据策略、重启恢复。使用本地 OpenAI 兼容替身，不消耗真实 API。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { tokenCounts } from '../usage.mjs';
import { bootstrapAdmin } from '../admin.mjs';
import { loadConfig } from '../config.mjs';
import { createSelfHostedServer, readHostAiConfig } from '../server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', '..', 'dist');
const PASSWORD = 'admin-pass-12345';
const MEMBER_PASSWORD = 'member-pass-12345';
const ADMIN_KEY = 'sk-admin-test-1234';
const MEMBER_KEY = 'sk-member-test-5678';

function makeConfig(dataDir) {
  return loadConfig({
    ...process.env,
    NERAL_DATA_DIR: dataDir,
    NERAL_WORKSPACE_ROOT: path.join(dataDir, "workspaces"),
    NERAL_HOST: '127.0.0.1',
    NERAL_PORT: '0',
    NERAL_ALLOW_INSECURE_HTTP: '1',
    NERAL_SESSION_HOURS: '1',
    NERAL_TRUST_PROXY: '0',
    NERAL_WEB_ROOT: '',
  });
}

function makeClient(base) {
  const jar = new Map();
  async function request(method, pathname, { body, headers = {}, key, expect } = {}) {
    const requestHeaders = { Origin: base, ...headers };
    if (jar.size) requestHeaders.Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    if (method !== 'GET' && body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    if (key) requestHeaders['Idempotency-Key'] = key;
    const csrfValue = jar.get('neral_csrf');
    if (method !== 'GET' && csrfValue) requestHeaders['X-CSRF-Token'] = csrfValue;
    const response = await fetch(base + pathname, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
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
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (expect !== undefined) assert.equal(response.status, expect, `${method} ${pathname} -> ${response.status}: ${text.slice(0, 500)}`);
    return { status: response.status, body: data, text, headers: response.headers };
  }
  return {
    jar,
    request,
    get: (pathname, options) => request('GET', pathname, options),
    post: (pathname, body, options) => request('POST', pathname, { ...options, body }),
    put: (pathname, body, options) => request('PUT', pathname, { ...options, body }),
    delete: (pathname, options) => request('DELETE', pathname, options),
  };
}

const until = async (fn, label, timeout = 8000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('等待超时：' + label);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

test('自托管每用户模型接入', async (t) => {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), '请先执行 npm run build');
  const authHeaders = [];
  const provider = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      const auth = String(req.headers.authorization || '');
      if (auth.includes('sk-bad')) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: '无效的 API Key' } }));
        return;
      }
      const models = auth.includes(MEMBER_KEY) ? ['fake-model-b'] : ['fake-model-a', 'fake-model-b'];
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      return;
    }
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const auth = String(req.headers.authorization || '');
    authHeaders.push(auth);
    if (auth.includes('sk-bad')) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: '无效的 API Key' } }));
      return;
    }
    const system = body.messages?.find((message) => message.role === 'system')?.content ?? '';
    const lastUser = [...(body.messages || [])].reverse().find((message) => message.role === 'user')?.content ?? '';
    let content = '可用';
    if (system.includes('根据 instruction 编辑')) {
      content = JSON.stringify({content:JSON.parse(lastUser).content + ' · 修改完成'});
    } else if (system.includes('项目规划助手')) {
      content = JSON.stringify({
        tasks: [
          { title: 'AI 需求梳理', acceptance: '列出范围与验收标准', points: 2, effort_hours: 8, skills: ['研究'], executor: 'mcp' },
          { title: 'AI 方案撰写', acceptance: '交付完整方案', points: 3, effort_hours: 12, skills: ['撰写'], executor: 'mcp', depends_on: [0] },
        ],
      });
    } else if (system.includes('项目协作与开发助手')) {
      const actions = lastUser.includes('成员尝试改计划')
        ? [
          { type: 'add_task', title: '成员越权任务', acceptance: '不应执行', points: 1, effort_hours: 1, skills: ['研究'], executor: 'mcp' },
          { type: 'save_document', name: '成员文档.md', content: '# 成员文档\n\n成员保存的正文', category: 'report' },
        ]
        : [
          { type: 'save_document', name: 'AI方案.md', content: '# AI方案\n\n正文内容', category: 'report' },
          { type: 'add_task', title: '模型新增任务', acceptance: '可复核的结果', points: 2, effort_hours: 8, skills: ['研究'], executor: 'mcp' },
        ];
      content = '```action\n' + JSON.stringify({ actions }) + '\n```';
    } else if (system.includes('Neral 娘')) {
      content = '我在呀～';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      usage: {prompt_tokens:10, completion_tokens:5,total_tokens:15},
      choices: [{ message: { role: 'assistant', content } }],
    }));
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const providerUrl = `http://127.0.0.1:${provider.address().port}/v1`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-selfhosted-ai-'));
  const config = makeConfig(dataDir);
  let app = null;
  let base = '';
  const start = async () => {
    app = createSelfHostedServer(config);
    const address = await app.start();
    base = `http://127.0.0.1:${address.port}`;
    return base;
  };
  const stop = async () => {
    if (app) {
      await app.stop();
      app = null;
    }
  };
  t.after(async () => {
    await stop();
    provider.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await bootstrapAdmin(config, { username: 'admin', password: PASSWORD });
  await start();
  const admin = makeClient(base);
  await admin.post('/api/v1/auth/login', { username: 'admin', password: PASSWORD }, { expect: 200 });
  const me = await admin.get('/api/v1/me', { expect: 200 });
  const adminId = me.body.user_id;

  const project = await admin.post('/api/v1/projects', {
    name: 'AI 多人协作', data_policy: 'cloud_allowed', default_executor: 'mcp',
  }, { key: 'ai-project', expect: 201 });
  const projectId = project.body.id;

  const invite = await admin.post(`/api/v1/projects/${projectId}/invites`, { project_role: 'member', ttl_minutes: 60 }, { key: 'ai-invite', expect: 201 });
  const token = new URL(invite.body.invite_url.replace('/#/', '/')).searchParams.get('token');
  const member = makeClient(base);
  const registered = await member.post('/api/v1/auth/register', { username: '李雷', password: MEMBER_PASSWORD, invite_token: token }, { expect: 201 });
  const memberId = registered.body.profile.user_id;

  await t.test('仅主机管理员的活动会话可管理组网，项目邀请采用已验证的 HTTPS 地址',async()=>{
    assert.equal(app.isHostAdmin(admin.jar.get('neral_session')),true);
    assert.equal(app.isHostAdmin(member.jar.get('neral_session')),false);
    assert.equal(app.isHostAdmin('invalid'),false);
    const endpoint='/api/v1/projects/'+projectId+'/invites';
    const data={project_role:'member',ttl_minutes:60};
    try {
      app.config.resolveInviteOrigin=async()=> 'https://lab.testeam.ts.net';
      const link=await admin.post(endpoint,data,{key:'net-invite',expect:201});
      assert.equal(new URL(link.body.invite_url).origin,'https://lab.testeam.ts.net');
      app.config.resolveInviteOrigin=async()=>null;
      await admin.post(endpoint,data,{key:'net-unavailable',expect:409});
    } finally { delete app.config.resolveInviteOrigin; }
  });

  await t.test('两个账号各自保存加密的 API 配置，互不覆盖', async () => {
    const adminSaved = await admin.put('/api/v1/ai/config', {
      provider: 'openai', baseUrl: providerUrl, model: 'fake-model-a', key: ADMIN_KEY, label: '管理员模型',
    }, { key: 'ai-config-admin', expect: 200 });
    assert.equal(adminSaved.body.configured, true);
    assert.equal(adminSaved.body.keyHint, '••••1234');
    assert.ok(!adminSaved.text.includes(ADMIN_KEY));

    const memberSaved = await member.put('/api/v1/ai/config', {
      provider: 'openai', baseUrl: providerUrl, model: 'fake-model-b', key: MEMBER_KEY, label: '成员模型',
    }, { key: 'ai-config-member', expect: 200 });
    assert.equal(memberSaved.body.keyHint, '••••5678');

    const adminStatus = await admin.get('/api/v1/ai/config', { expect: 200 });
    const memberStatus = await member.get('/api/v1/ai/config', { expect: 200 });
    assert.equal(adminStatus.body.model, 'fake-model-a');
    assert.equal(memberStatus.body.model, 'fake-model-b');
    assert.equal(adminStatus.body.keyHint, '••••1234');
    assert.equal(memberStatus.body.keyHint, '••••5678');

    const adminRow = app.store.db.get('SELECT key_cipher FROM ai_configs WHERE user_id=?', [adminId]);
    const memberRow = app.store.db.get('SELECT key_cipher FROM ai_configs WHERE user_id=?', [memberId]);
    assert.ok(!adminRow.key_cipher.includes(ADMIN_KEY));
    assert.ok(!memberRow.key_cipher.includes(MEMBER_KEY));

    const models = await admin.post('/api/v1/ai/models', {}, { key: 'ai-models-admin', expect: 200 });
    assert.deepEqual(models.body.models, ['fake-model-a', 'fake-model-b']);
    const bad = await admin.post('/api/v1/ai/models', { provider: 'openai', baseUrl: providerUrl, key: 'sk-bad' }, { key: 'ai-models-bad' });
    assert.equal(bad.status, 502);
    assert.equal(bad.body.code, 'UPSTREAM_UNAVAILABLE');
  });

  await t.test('本机智能操作复用主界面配置：优先主机管理员，解密后交给本机进程', async () => {
    const row = readHostAiConfig(app.config);
    assert.equal(row.key, ADMIN_KEY);
    assert.equal(row.baseUrl, providerUrl);
    assert.equal(row.model, 'fake-model-a');

    // 管理员没配模型时回退到最近更新的账号，避免主界面有配置却显示未配置。
    app.store.db.run('DELETE FROM ai_configs WHERE user_id=?', [adminId]);
    const fallback = readHostAiConfig(app.config);
    assert.equal(fallback.key, MEMBER_KEY);
    await admin.put('/api/v1/ai/config', {
      provider: 'openai', baseUrl: providerUrl, model: 'fake-model-a', key: ADMIN_KEY, label: '管理员模型',
    }, { key: 'ai-config-restore', expect: 200 });
  });

  await t.test('管理员聊天：文档入项目文件，任务动作生效', async () => {
    authHeaders.length = 0;
    const chat = await admin.post('/api/v1/ai/chat', {
      project_id: projectId, message: '请写一份方案，并存成 AI方案.md',
    }, { key: 'ai-chat-admin', expect: 200 });
    assert.ok(authHeaders[0].includes(ADMIN_KEY), '管理员聊天应使用管理员自己的 Key');
    assert.ok(chat.body.actions.some((action) => action.file?.name === 'AI方案.md'));
    assert.ok(chat.body.actions.some((action) => action.summary === '新增任务「模型新增任务」'));

    const files = await admin.get(`/api/v1/projects/${projectId}/file-versions?limit=100`, { expect: 200 });
    const file = files.body.items.find((item) => item.name === 'AI方案.md');
    assert.ok(file);
    const content = await admin.get(`/api/v1/projects/${projectId}/file-versions/${file.version_id}/content`, { expect: 200 });
    assert.match(content.text, /# AI方案/);

    const tasks = await admin.get(`/api/v1/projects/${projectId}/tasks?limit=100`, { expect: 200 });
    assert.ok(tasks.body.items.some((task) => task.title === '模型新增任务'));
  });

  await t.test('成员聊天使用自己的 Key，且不能通过动作越权改计划', async () => {
    authHeaders.length = 0;
    const chat = await member.post('/api/v1/ai/chat', {
      project_id: projectId, message: '成员尝试改计划，同时保存成员文档.md',
    }, { key: 'ai-chat-member', expect: 200 });
    assert.ok(authHeaders[0].includes(MEMBER_KEY), '成员聊天应使用成员自己的 Key');
    assert.ok(chat.body.actions.some((action) => action.summary === '需要项目管理员权限，未执行'));
    assert.ok(chat.body.actions.some((action) => action.file?.name === '成员文档.md'));
    const tasks = await admin.get(`/api/v1/projects/${projectId}/tasks?limit=100`, { expect: 200 });
    assert.ok(!tasks.body.items.some((task) => task.title === '成员越权任务'));
  });

  await t.test('自定义地址不沿用其他目标的密钥，失败的试连不覆盖已保存的连接', async () => {
    const changed = {provider:'openai', baseUrl:providerUrl+'/other', model:'my-model'};
    await member.post('/api/v1/ai/models', changed, {key:'different-target',expect:422});
    await member.put('/api/v1/ai/config', changed, {key:'different-save',expect:422});
    await member.post('/api/v1/ai/test', {...changed, key:'sk-bad'}, {key:'draft-fail',expect:502});
    assert.equal((await member.get('/api/v1/ai/config')).body.model,'fake-model-b');
  });

  await t.test('成员用自己的 API 编辑主机文件，旧版本被拒绝，重试幂等，原件保留', async () => {
    const root = '/api/v1/projects/'+projectId;
    const v1 = (await admin.post(root+'/documents',{name:'shared.md',content:'原文'},{key:'doc-new',expect:201})).body;
    const file = path.join(config.workspaceRoot,projectId,v1.file_id,v1.name);
    assert.equal(fs.readFileSync(file,'utf8'),'原文');
    const edit = root+'/workspace/'+v1.file_id;
    const data = {base_version_id:v1.version_id,content:'原文'};
    const draft = await member.post(edit+'/draft',{...data,instruction:'修改'}, {key:'edit-ai', expect:200});
    assert.equal(authHeaders.at(-1),'Bearer '+MEMBER_KEY);
    assert.equal(draft.body.content,'原文 · 修改完成');
    assert.equal(fs.readFileSync(file,'utf8'),'原文');
    const body = {...data,content:draft.body.content};
    const saved = await member.put(edit+'/text',body,{key:'edit-save',expect:201});
    assert.equal(saved.body.parent_version_id,v1.version_id);
    assert.equal(saved.body.uploader_id,memberId);
    assert.equal(fs.readFileSync(file,'utf8'),body.content);
    const replay = await member.put(edit+'/text',body,{key:'edit-save',expect:201});
    assert.equal(replay.body.version_id,saved.body.version_id);
    await admin.put(edit+'/text',data,{key:'edit-conflict',expect:409});
    assert.equal((await admin.get(edit+'/text?version_id='+v1.version_id)).body.content,'原文');
    fs.writeFileSync(file,'外部修改');
    await member.put(edit+'/text',{...body,base_version_id:saved.body.version_id},{key:'edit-external',expect:409});
    assert.equal(fs.readFileSync(file,'utf8'),'外部修改');
  });

  await t.test('用量仅统计本人成功的模型请求，按模型分组', async () => {
    const mine = (await member.get('/api/v1/ai/usage?range=1',{expect:200})).body.items;
    assert.equal(mine.length,1);
    assert.equal(mine[0].model,'fake-model-b');
    assert.equal(mine[0].calls,2);
    assert.equal(mine[0].total,30);
    assert.equal(mine[0].missing,0);
    const other = (await admin.get('/api/v1/ai/usage?range=all',{expect:200})).body.items;
    assert.deepEqual(other.map(x=>x.model),['fake-model-a']);
    assert.equal(other[0].total,15);
  });

  await t.test('首页个人对话与项目、账号隔离，刷新恢复，旧窗口不能覆盖或恢复已清空对话',async()=>{
    const url='/api/v1/ai/home';
    const snapshot=async()=> (await member.get('/api/v1/projects',{expect:200})).body;
    const before=await snapshot();
    const first=await member.post(url,{revision:0,message:'私人讨论',project_id:projectId,history:[{role:'user',content:'不要载入'}]},{expect:200});
    assert.deepEqual(first.body.messages.map(m=>m.content),['私人讨论','可用']);
    assert.equal(first.body.messages[1].model,'fake-model-b');
    assert.deepEqual((await admin.get(url,{expect:200})).body.messages,[]);
    assert.deepEqual((await member.get(url,{expect:200})).body,first.body);
    await member.post(url,{revision:0,message:'旧消息'},{expect:409});
    await member.post(url,{revision:1,message:'继续'},{expect:200});
    await member.delete(url+'?revision=1',{expect:409});
    await member.delete(url+'?revision=2',{expect:200});
    await member.post(url,{revision:2,message:'旧窗口'},{expect:409});
    assert.deepEqual((await member.get(url,{expect:200})).body,{messages:[],revision:3});
    assert.deepEqual(await snapshot(),before);
  });

  await t.test('模型规划：管理员自己的配置拆解任务', async () => {
    authHeaders.length = 0;
    const head = await admin.get(`/api/v1/projects/${projectId}/plan`, { expect: 200 });
    const job = await admin.post(`/api/v1/projects/${projectId}/plan-jobs`, {
      method: 'llm', goal: '完成 AI 方案', source_version_ids: [], base_plan_rev: head.body.active_plan_rev,
    }, { key: 'ai-plan-job', expect: 202 });
    const finished = await until(async () => {
      const current = await admin.get(`/api/v1/projects/${projectId}/plan-jobs/${job.body.id}`, { expect: 200 });
      return ['published', 'failed'].includes(current.body.state) ? current.body : null;
    }, '模型规划完成');
    assert.equal(finished.state, 'published');
    assert.ok(authHeaders.some((auth) => auth.includes(ADMIN_KEY)));
    const tasks = await admin.get(`/api/v1/projects/${projectId}/tasks?limit=100`, { expect: 200 });
    assert.ok(tasks.body.items.some((task) => task.title === 'AI 需求梳理'));
    assert.ok(tasks.body.items.some((task) => task.title === 'AI 方案撰写'));
  });

  await t.test('数据策略：仅内网项目拒绝公网模型地址', async () => {
    const internal = await admin.post('/api/v1/projects', {
      name: '仅内网项目', data_policy: 'internal_only', default_executor: 'mcp',
    }, { key: 'ai-project-internal', expect: 201 });
    await admin.put('/api/v1/ai/config', {
      provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', key: ADMIN_KEY, label: '临时公网',
    }, { key: 'ai-config-public', expect: 200 });
    const blocked = await admin.post('/api/v1/ai/chat', {
      project_id: internal.body.id, message: '写一份方案',
    }, { key: 'ai-chat-blocked' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'CLOUD_NOT_ALLOWED');
    await admin.put('/api/v1/ai/config', {
      provider: 'openai', baseUrl: providerUrl, model: 'fake-model-a', key: ADMIN_KEY, label: '管理员模型',
    }, { key: 'ai-config-restore', expect: 200 });
  });

  await t.test('工具箱闲聊使用当前账号的模型', async () => {
    const companion = await admin.post('/api/v1/ai/companion', { message: '你好呀', history: [] }, { key: 'ai-companion', expect: 200 });
    assert.equal(companion.body.reply, '我在呀～');
    assert.equal(companion.body.via, 'host');
  });

  await t.test('重启后每用户配置仍可用，删除只影响本人', async () => {
    await stop();
    await start();
    const admin2 = makeClient(base);
    await admin2.post('/api/v1/auth/login', { username: 'admin', password: PASSWORD }, { expect: 200 });
    const status = await admin2.get('/api/v1/ai/config', { expect: 200 });
    assert.equal(status.body.configured, true);
    assert.equal(status.body.keyHint, '••••1234');

    const member2 = makeClient(base);
    await member2.post('/api/v1/auth/login', { username: '李雷', password: MEMBER_PASSWORD }, { expect: 200 });
    await member2.delete('/api/v1/ai/config', { key: 'ai-config-delete', expect: 200 });
    const cleared = await member2.get('/api/v1/ai/config', { expect: 200 });
    assert.equal(cleared.body.configured, false);
    const still = await admin2.get('/api/v1/ai/config', { expect: 200 });
    assert.equal(still.body.configured, true);

    const noKey = await member2.post('/api/v1/ai/chat', {
      project_id: projectId, message: '你好',
    }, { key: 'ai-chat-no-key' });
    assert.equal(noKey.status, 409);
    assert.equal(noKey.body.code, 'AI_NOT_CONFIGURED');
  });
});

test('各协议用量兼容缓存、思考、仅总数和未上报', () => {
  assert.deepEqual(tokenCounts('anthropic', { usage: { input_tokens: 11, cache_read_input_tokens: 5,
    cache_creation_input_tokens: 4, output_tokens: 7 } }), { input: 20, output: 7, total: 27, missing: 0, partial: 0 });
  assert.deepEqual(tokenCounts('gemini', { usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4,
    thoughtsTokenCount: 3, totalTokenCount: 16 } }), { input: 9, output: 7, total: 16, missing: 0, partial: 0 });
  assert.deepEqual(tokenCounts('openai', { usage: { total_tokens: 120 } }),
    { input: 0, output: 0, total: 120, missing: 0, partial: 1 });
  assert.deepEqual(tokenCounts('openai', {}), { input: 0, output: 0, total: 0, missing: 1, partial: 0 });
});
