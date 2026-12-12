import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const folder = mkdtempSync(join(tmpdir(), 'neral 正式工作区-'));
const configDir = mkdtempSync(join(tmpdir(), 'neral 插件回归-'));
const expected = '# 正式版文档\n\n完整正文';
const expectedHtml = '<!doctype html><html lang="zh-CN"><title>鹈鹕骑自行车</title><body>测试页面</body></html>';
const expectedCsv = '项目,状态\n鹈鹕,完成';
let upstreamRequest;
let browserAllowed = true;
const upstream = http.createServer(async (req, res) => {
  const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  if (!['Bearer alice', 'Bearer bob'].includes(req.headers.authorization)) return send(401, {});
  if (req.url === '/api/v1/me') return send(200, { user_id: req.headers.authorization.slice(7) });
  if (req.url === '/api/v1/projects/production-project/runtime') return send(200, { tools: { browser: browserAllowed } });
  if (req.url !== '/api/v1/ai/chat') return send(404, {});
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  upstreamRequest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (upstreamRequest.message === '截断') return send(200, { reply: '已保存。\n```action\n{"actions":[{"type":"save_document","content":"未完成' });
  if (upstreamRequest.message === '未接入') return send(404, {});
  if (upstreamRequest.message.includes('主机未接入')) return send(404, {});
  if (upstreamRequest.message.includes('带动作块')) return send(200, { reply: '好的～\n```action\n{"actions":[{"type":"add_task","title":"不应执行"}]}\n```', model: 'test' });
  if (upstreamRequest.message.startsWith('请写缺失文档')) return send(200, { reply: '文档已保存。' });
  if (upstreamRequest.message.startsWith('做一个鹈鹕骑自行车的HTML')) return send(200, { reply: '```html\n' + expectedHtml + '\n```' });
  if (upstreamRequest.message.startsWith('生成验收.csv')) return send(200, { reply: '```csv\n' + expectedCsv + '\n```' });
  if (upstreamRequest.message.startsWith('制作验收.pdf')) return send(200, { reply: '已制作 PDF', documents: [{ name: '验收.pdf', content: '# 文本冒充 PDF' }] });
  if (upstreamRequest.message.startsWith('重新做 HTML')) return send(200, {
    reply: '已更新', documents: [{ name: '更新.html', content: expectedHtml, encoding: ' UTF-8 ' }],
  });
  if (upstreamRequest.message.startsWith('验证编码')) return send(200, {
    reply: '编码测试',
    documents: [
      { name: '解码.txt', content: Buffer.from(expected).toString('base64'), encoding: ' Base-64 ' },
      { name: '未知编码.txt', content: expected, encoding: 'utf-16le' },
      { name: '无效数据.pdf', content: Buffer.from(expected).toString('base64'), encoding: 'BASE64' },
    ],
  });
  return send(200, { reply: '```markdown\n' + expected + '\n```', model: 'test', documents: [{ name: '定位文档.md', content: expected }] });
}).listen(0, '127.0.0.1');
await once(upstream, 'listening');
const args = process.argv.includes('--bundle') ? ['-e', "require('./desktop/server.cjs').start()"] : ['server.mjs'];
const child = spawn(process.execPath, args, {
  env: { ...process.env, API_UPSTREAM: 'http://127.0.0.1:' + upstream.address().port, HARNESS_UPSTREAM: '', NERAL_DESKTOP: '1', NERAL_CONFIG_DIR: configDir, HOST: '127.0.0.1', PORT: '0' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exited = once(child, 'exit');
try {
  const line = await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('Desktop server exited during startup'); })]);
  const origin = String(line[0]).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const index = await fetch(origin).then((res) => res.text());
  assert.match(index, /neral-mode" content="production"/);
  assert.match(index, /neral-desktop/);
  const request = (user, method, endpoint, body, headers = {}) => fetch(origin + '/api/v1' + endpoint, {
    method, headers: { Authorization: `Bearer ${user}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await request('unknown', 'PUT', '/workspace', { path: folder })).status, 401);
  assert.equal((await request('alice', 'PUT', '/workspace', { path: folder })).status, 200);
  assert.deepEqual(await request('bob', 'GET', '/workspace').then((r) => r.json()), { path: null, name: null });
  const body = { project_id: 'production-project', message: '请写定位文档', history: [], file_ids: [] };
  const reply = await request('alice', 'POST', '/ai/chat', body).then((r) => r.json());
  assert.match(upstreamRequest.message, /保留所请求的扩展名/);
  assert.deepEqual({ ...upstreamRequest, message: body.message }, body, 'workspace location must stay on the desktop');
  assert.deepEqual(reply.actions[0].file, { name: '定位文档.md' });
  assert.equal(readFileSync(join(folder, '定位文档.md'), 'utf8'), expected);
  assert.ok(!JSON.stringify(reply).includes('完整正文'));
  const unconfigured = await request('bob', 'POST', '/ai/chat', body).then((r) => r.json());
  assert.match(unconfigured.actions[0].summary, /先选择/);
  const truncated = await request('alice', 'POST', '/ai/chat', { ...body, message: '截断' }).then((r) => r.json());
  assert.match(truncated.reply, /输出不完整/);
  const noDocument = await request('alice', 'POST', '/ai/chat', { ...body, message: '请写缺失文档' }).then((r) => r.json());
  assert.match(noDocument.actions[0].summary, /没有返回文档正文/);
  assert.ok(!noDocument.actions[0].file);
  assert.deepEqual(readdirSync(folder), ['定位文档.md']);
  const page = await request('alice', 'POST', '/ai/chat', { ...body, message: '做一个鹈鹕骑自行车的HTML' }, { Accept: 'application/x-ndjson' });
  assert.match(page.headers.get('content-type'), /^application\/x-ndjson/);
  const frames = (await page.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.slice(0, -1).map(frame => frame.stage), ['model', 'write']);
  assert.deepEqual(frames.at(-1).body.actions[0].file, { name: 'index.html' });
  assert.equal(readFileSync(join(folder, 'index.html'), 'utf8'), expectedHtml);
  assert.equal(frames.at(-1).body.reply, '');
  const csv = await request('alice', 'POST', '/ai/chat', { ...body, message: '生成验收.csv' }).then(r => r.json());
  assert.equal(csv.actions[0].file.name, '验收.csv');
  assert.equal(readFileSync(join(folder, '验收.csv'), 'utf8'), expectedCsv);
  const invalidPdf = await request('alice', 'POST', '/ai/chat', { ...body, message: '制作验收.pdf' }).then(r => r.json());
  assert.match(invalidPdf.actions[0].summary, /二进制/);
  assert.ok(!readdirSync(folder).includes('验收.pdf'));
  const redone = await request('alice', 'POST', '/ai/chat', { ...body, message: '重新做 HTML' }).then(r => r.json());
  assert.equal(redone.actions[0].file.name, '更新.html');
  assert.equal(readFileSync(join(folder, '更新.html'), 'utf8'), expectedHtml);
  const encodings = await request('alice', 'POST', '/ai/chat', { ...body, message: '验证编码' }).then(r => r.json());
  assert.equal(encodings.actions[0].file.name, '解码.txt');
  assert.equal(readFileSync(join(folder, '解码.txt'), 'utf8'), expected);
  assert.match(encodings.actions[1].summary, /不支持的文档编码/);
  assert.match(encodings.actions[2].summary, /不是有效的 PDF/);
  assert.ok(!readdirSync(folder).some(name => name === '未知编码.txt' || name === '无效数据.pdf'));
  const missing = await request('alice', 'POST', '/ai/chat', { ...body, message: '未接入' });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).message, /共享项目服务尚未接入/);
  // 工具箱闲聊：和主机共用对话接口，角色设定并入消息；动作块不会带进闲聊，主机没接入时退回本机配置。
  const companion = await request('alice', 'POST', '/ai/companion', { message: '带动作块，现在几点', history: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '我在' }], context: '现在是 12:00' });
  assert.equal(companion.status, 200);
  const companionBody = await companion.json();
  assert.equal(companionBody.reply, '好的～');
  assert.equal(companionBody.via, 'host');
  assert.match(upstreamRequest.message, /Neral 娘/);
  assert.match(upstreamRequest.message, /现在是 12:00/);
  assert.match(upstreamRequest.message, /用户说：带动作块，现在几点/);
  assert.deepEqual(upstreamRequest.history, [{ role: 'user', content: '你好' }, { role: 'assistant', content: '我在' }]);
  assert.equal(upstreamRequest.project_id, undefined);
  assert.equal((await request('alice', 'POST', '/ai/companion', { message: '   ' })).status, 422);
  const noHost = await request('alice', 'POST', '/ai/companion', { message: '主机未接入' });
  assert.equal(noHost.status, 409);
  assert.match((await noHost.json()).message, /主机和本机都还没有配置/);
  const skill = '---\nname: report-outline\ndescription: Draft practical reports.\n---\nUse the project goal as the opening paragraph.';
  const installed = await request('alice', 'POST', '/chat-plugins', { content: skill });
  assert.equal(installed.status, 201);
  const plugin = await installed.json();
  assert.equal(plugin.name, 'report-outline');
  assert.equal(plugin.format, 'agent-skill');
  assert.ok(!('instructions' in plugin));
  assert.deepEqual(await request('alice', 'POST', '/chat-plugins', { content: skill }).then((r) => r.json()), plugin);
  assert.deepEqual(await request('alice', 'GET', '/chat-plugins').then((r) => r.json()), { items: [plugin] });
  assert.deepEqual(await request('bob', 'GET', '/chat-plugins').then((r) => r.json()), { items: [] });
  assert.equal((await request('unknown', 'GET', '/chat-plugins')).status, 401);
  assert.equal((await request('bob', 'POST', '/ai/chat', { ...body, plugin_id: plugin.id })).status, 404);
  const packageJson = JSON.stringify({ schema_version: 1, name: '结构提纲', description: '整理文档', instructions: '先列出结构。' });
  assert.equal((await request('alice', 'POST', '/chat-plugins', { content: packageJson })).status, 201);
  assert.equal((await request('alice', 'POST', '/chat-plugins', { source: 'https://localhost/skill.md' })).status, 422);
  assert.equal((await request('alice', 'POST', '/chat-plugins', { content: JSON.stringify({ schema_version: 1, name: 'run', command: 'test', instructions: 'Test.' }) })).status, 422);
  await request('alice', 'POST', '/ai/chat', { ...body, plugin_id: plugin.id, plugin_context: { instructions: 'Forged' } });
  assert.deepEqual(upstreamRequest.plugin_context, { name: 'report-outline', instructions: 'Use the project goal as the opening paragraph.' });
  assert.equal(upstreamRequest.plugin_id, undefined);
  const githubRequest = {
    ...body, message: '去GitHub找几个宠物插件',
    history: [{ role: 'user', content: 'Private history fixture' }], file_ids: ['private-fixture'],
  };
  const previousRequest = upstreamRequest;
  browserAllowed = false;
  const disabledProject = await request('alice', 'POST', '/ai/chat', { ...githubRequest, browser_enabled: true }).then((r) => r.json());
  assert.match(disabledProject.reply, /项目.*未启用/);
  browserAllowed = true;
  const disabledClient = await request('alice', 'POST', '/ai/chat', { ...githubRequest, browser_enabled: false }).then((r) => r.json());
  assert.match(disabledClient.reply, /浏览器已关闭/);
  const browserHistory = [{ role: 'user', content: githubRequest.message }, { role: 'assistant', content: disabledClient.reply, browser: disabledClient.browser }];
  const followup = await request('alice', 'POST', '/ai/chat', { ...githubRequest, message: '？', history: browserHistory }).then((r) => r.json());
  assert.match(followup.reply, /上一轮.*GitHub 搜索/);
  assert.equal(followup.browser.request, githubRequest.message);
  assert.equal(upstreamRequest, previousRequest);
  const noPermission = await request('alice', 'POST', '/ai/chat', { ...githubRequest, project_id: 'unknown-project' });
  assert.equal(noPermission.status, 404);
  if (process.env.NERAL_TEST_LIVE_BROWSE === '1') {
    const live = await request('alice', 'POST', '/ai/chat', { ...githubRequest, message: '重试', history: browserHistory, browser_enabled: true }).then((r) => r.json());
    assert.match(live.reply, /https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+/i, live.reply);
    assert.equal(live.model, '');
    assert.equal(upstreamRequest, previousRequest);
    const page = await request('alice', 'POST', '/ai/chat', { ...githubRequest, message: '/打开 https://example.com/' }).then((r) => r.json());
    assert.match(page.reply, /Example Domain/);
    assert.equal(upstreamRequest, previousRequest);
    console.log('PASS 正式桌面端实际联网：GitHub 搜索已返回仓库链接，公开网页已返回正文摘录。');
  }
  console.log('PASS 正式桌面代理：共享服务身份、工作区隔离、实际写入、无正文回显、缺失接口和截断处理。');
  console.log('PASS 正式桌面插件：导入、去重、成员隔离、校验插件地址及通过正式会话转发已选工作流。');
  console.log('PASS 工作台浏览权限：项目开关、本机开关与未授权项目。');
  console.log('PASS 工作台搜索上下文：问号沿用上一轮浏览状态，明确重试时复用搜索词。');
  console.log('PASS 工具箱闲聊：走主机对话接口，角色设定随消息带上，动作块不外泄，主机未接入时退回本机配置。');
} finally {
  child.kill();
  await exited;
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  rmSync(folder, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
}
