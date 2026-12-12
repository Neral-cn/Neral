// Uses an installed Chromium browser and an isolated profile without extra npm dependencies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'vite';
import { createConversationHttpHandler } from '../../src/api/conversation-http.mjs';
import { createRunHttpServer } from '../../src/api/run-http-server.mjs';
import { createServiceIdentityValidator } from '../../src/security/policy.mjs';
import { openSQLite } from '../../src/store/run-store.mjs';

const browserPath = [
  process.env.NERAL_TEST_BROWSER,
  join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((file) => file && existsSync(file));
if (!browserPath) {
  console.log('SKIP browser regression: set NERAL_TEST_BROWSER to a Chromium executable.');
  process.exit(0);
}

async function until(check, description) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  assert.fail('Timed out: ' + description);
}

async function connect(url, exceptions) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  };
  socket.onclose = () => {
    for (const waiter of pending.values()) waiter.reject(new Error('Browser disconnected'));
  };
  return {
    close: () => socket.close(),
    command(method, params) {
      return new Promise((resolve, reject) => {
        pending.set(++id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

const temp = mkdtempSync(join(tmpdir(), 'neral-browser-'));
const profile = join(temp, 'browser');
process.env.NERAL_CONFIG_DIR = join(temp, 'config');
delete process.env.API_UPSTREAM;
delete process.env.HARNESS_UPSTREAM;
const exceptions = [];
let browser;
let page;
let server;
let provider;
let deferredReply;
let deferredRequests = 0;
let conversationStore;
let conversationApi;
let desktopServer;

async function startServer(port) {
  const instance = await createServer({
    logLevel: 'error', server: { port, strictPort: true, hmr: false },
    plugins: [{
      name: 'deferred-workbench-delivery',
      enforce: 'pre',
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!deferredReply || req.method !== 'POST' || req.url !== '/api/v1/ai/chat') return next();
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const { message, reasoning_effort, output_budget_multiplier } = JSON.parse(Buffer.concat(chunks));
          assert.match(message, /^生成切页验收\.csv/);
          assert.equal(reasoning_effort, 'high');
          assert.equal(output_budget_multiplier, 1.5);
          deferredRequests += 1;
          await deferredReply.promise;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            model: 'test',
            reply: '交付完成。',
            documents: [{ name: '切页验收.csv', content: '任务,结果\n切页,完成' }],
          }));
        });
      },
    }],
  });
  await instance.listen();
  return instance;
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await page.command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  assert.ok(!exceptionDetails, exceptionDetails?.exception?.description ?? exceptionDetails?.text);
  return result.value;
}
const waitFor = (expression, description = expression) => until(() => evaluate(expression), description);
const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const type = (selector, value) => evaluate(`(() => {
  const input = document.querySelector(${JSON.stringify(selector)});
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
const go = (hash) => evaluate(`location.hash = ${JSON.stringify(hash)}`);

try {
  server = await startServer(0);
  const { port } = server.httpServer.address();
  const url = `http://127.0.0.1:${port}/`;
  browser = spawn(browserPath, [
    '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const activePort = join(profile, 'DevToolsActivePort');
  const debugPort = await until(() => existsSync(activePort) && Number(readFileSync(activePort, 'utf8').split('\n')[0]), 'Chromium debug port');
  const target = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) => response.json())).find(({ type }) => type === 'page');
  page = await connect(target.webSocketDebuggerUrl, exceptions);
  await page.command('Runtime.enable');
  await page.command('Page.navigate', { url });
  await waitFor("!!document.querySelector('.signin-card')");
  await click('.signin-card');
  await waitFor("!!document.querySelector('.projectlink')");
  assert.equal(await evaluate("!!document.querySelector('.home-api .rb-model')"), true);

  // 中文路径通过首页保存后，在工作台的标签和 tooltip 原样显示。
  const workspaceName = 'Neral 测试用工作区.v2';
  const workspacePath = `D:\\项目\\${workspaceName}`;
  await click('.workspace-chip + button');
  await waitFor("!!document.querySelector('dialog[open] [name=path]')");
  await type('dialog [name=path]', workspacePath);
  await click('dialog[open] button[type=submit]');
  await waitFor(`document.querySelector('.workspace-chip')?.title === ${JSON.stringify(workspacePath)}`);
  await go('/p/p_report');
  await waitFor("!!document.querySelector('.wb-workspace')");
  await waitFor(`document.querySelector('.wb-workspace').title === ${JSON.stringify(workspacePath)}`);
  assert.match(await evaluate("document.querySelector('.wb-workspace').textContent"), /Neral 测试用工作区\.v2/);
  await waitFor("!!document.querySelector('.wb-compose-foot .runtime-bar')");
  const runtimeFits = `(() => {
    const runtime = document.querySelector('.wb-compose-foot .runtime-bar');
    const bar = runtime.getBoundingClientRect();
    const input = document.querySelector('.wb-compose-row').getBoundingClientRect();
    const workspace = document.querySelector('.wb-workspace').getBoundingClientRect();
    return bar.top >= input.bottom && bar.left >= workspace.right && bar.right <= input.right + 1
      && runtime.querySelectorAll('.rb-icon').length === 2 && !document.querySelector('.wb-compose-tip');
  })()`;
  assert.ok(await evaluate(runtimeFits), 'Runtime settings must sit below the input and beside the workspace label');
  await page.command('Emulation.setDeviceMetricsOverride', { width: 320, height: 850, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate(runtimeFits), 'Narrow layouts must keep the runtime controls and workspace label in bounds');
  await click('.rb-model');
  await waitFor("!!document.querySelector('.runtime-panel')");
  assert.ok(await evaluate("document.querySelector('.runtime-panel').getBoundingClientRect().bottom < document.querySelector('.runtime-bar').getBoundingClientRect().top"));
  await click('.runtime-panel .rb-actions button');
  await waitFor("!!document.querySelector('dialog.ai-dialog[open] form')");
  assert.equal(await evaluate("!!document.querySelector('dialog.ai-dialog').closest('form')"), false);
  await click('dialog.ai-dialog .close');
  await click('.rb-model');

  // 发送对话，检查两侧位置、换行、长消息和可展开的活动记录。
  await page.command('Emulation.setDeviceMetricsOverride', { width: 500, height: 850, deviceScaleFactor: 1, mobile: false });
  await click('.wb-attach');
  await waitFor("!!document.querySelector('.wb-context button')");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', ctrlKey: true, bubbles: true }))");
  await waitFor("!!document.querySelector('.wb-quick')");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  const message = '请介绍当前进度\n' + 'long'.repeat(130);
  await type('.wb-compose textarea', message);
  await click('.wb-send');
  await waitFor("!!document.querySelector('.wb-message .md') && !document.querySelector('.wb-thinking')");
  const layout = await evaluate(`(() => {
    const thread = document.querySelector('.wb-thread');
    const user = thread.querySelector('.mine');
    const assistant = thread.querySelector('.wb-message:not(.mine)');
    const userRect = user.getBoundingClientRect();
    const assistantRect = assistant.getBoundingClientRect();
    return {
      right: userRect.left > assistantRect.left && getComputedStyle(user).textAlign === 'right'
        && getComputedStyle(assistant).textAlign !== 'right',
      text: user.querySelector('p').textContent,
      wrap: getComputedStyle(user.querySelector('p')).whiteSpace,
      fits: thread.scrollWidth === thread.clientWidth,
      archive: [...assistant.querySelectorAll('button')].some((button) => button.textContent === '存为文档'),
      activity: assistant.querySelector('.wb-activity summary')?.textContent.startsWith('用时'),
    };
  })()`);
  assert.deepEqual(layout, { right: true, text: message, wrap: 'pre-wrap', fits: true, archive: false, activity: true });
  await page.command('Emulation.clearDeviceMetricsOverride');

  // 对话只显示真实写入的文件卡，动作内容留在磁盘和可下载的归档中。
  process.env.NERAL_DESKTOP = '1';
  const documentName = '企划定位与受众调研 v1.md';
  const documentText = '# 调研\n\n' + '实际文档正文。'.repeat(400);
  let modelHistory = [];
  provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    modelHistory = JSON.parse(Buffer.concat(chunks)).messages;
    res.setHeader('Content-Type', 'application/json');
    const replies = {
      请沿用前面的企划目标继续: '已沿用之前的企划目标。',
      报告标题不能改: '记住了，标题保留。',
      把第二段写短一点: '第二段已改短。',
    };
    const content = replies[modelHistory.at(-1).content]
      ?? ('```markdown\n' + JSON.stringify({ actions: [{ type: 'save_document', name: documentName, content: documentText }] }) + '\n```');
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const setup = await evaluate(`Promise.all(Object.entries(${JSON.stringify({
    '/workspace': { path: temp },
    '/ai/config': { provider: 'openai', baseUrl: 'http://127.0.0.1:' + provider.address().port, model: 'test', key: 'test-key' },
  })}).map(([path, data]) => fetch('/api/v1' + path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + localStorage.getItem('neral.session'), 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(data),
  }).then(response => response.status)))`);
  assert.deepEqual(setup, [200, 200]);
  const openPlugins = async () => {
    await click('.wb-plus');
    await evaluate("[...document.querySelectorAll('.wb-plus-root button')].find(button => button.textContent.trim() === '插件').click()");
    await waitFor("!!document.querySelector('.wb-plugins-menu')");
  };
  await page.command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  await openPlugins();
  assert.ok(await evaluate("document.querySelector('.wb-plugins-menu').getBoundingClientRect().left > document.querySelector('.wb-plus-root').getBoundingClientRect().right"));
  await page.command('Emulation.setDeviceMetricsOverride', { width: 320, height: 850, deviceScaleFactor: 1, mobile: false });
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.wb-plus-root')).display"), 'none');
  assert.ok(await evaluate("document.querySelector('.wb-plugins-menu').getBoundingClientRect().right <= innerWidth"));
  await page.command('Emulation.clearDeviceMetricsOverride');
  const skill = '---\nname: report-outline\ndescription: Report outline helper.\n---\nPLUGIN CONTEXT FIXTURE';
  await evaluate(`(() => {
    const file = document.querySelector('input[accept=".md,.json"]');
    const data = new DataTransfer();
    data.items.add(new File([${JSON.stringify(skill)}], 'SKILL.md'));
    file.files = data.files;
    file.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor("document.querySelector('.wb-plugin-item')?.getAttribute('aria-checked') === 'true'");
  await click('.wb-plugin-item');
  assert.equal(await evaluate("!!document.querySelector('[aria-label^=取消选择插件]')"), false);
  await openPlugins();
  await click('.wb-plugin-item');
  await waitFor("!!document.querySelector('[aria-label^=取消选择插件]')");
  await type('.wb-compose textarea', '现在开始写企划定位文档');
  await click('.wb-send');
  await waitFor("!!document.querySelector('.wb-created-files')");
  assert.match(await evaluate("document.querySelector('.wb-created-files').textContent"), /已在工作区新建 1 个文件.*企划定位与受众调研 v1\.md/);
  assert.equal(await evaluate("!!document.querySelector('.wb-thread pre') || document.querySelector('.wb-thread').textContent.includes('实际文档正文')"), false);
  assert.equal(readFileSync(join(temp, documentName), 'utf8'), documentText);
  assert.match(modelHistory.at(-1).content, /PLUGIN CONTEXT FIXTURE/);
  assert.equal(await evaluate("[...document.querySelectorAll('.wb-message:not(.mine) > strong')].at(-1).textContent"), 'Neral');
  await openPlugins();
  assert.equal(await evaluate("document.querySelector('.wb-plugin-model em').textContent"), 'test');
  assert.equal(await evaluate("document.querySelector('.rb-model span').textContent"), 'test');
  assert.equal(await evaluate("document.title"), 'Neral');
  await evaluate("[...document.querySelectorAll('.wb-plugins-menu button')].find(button => button.textContent.trim() === '让 Neral 安装插件').click()");
  await waitFor("!!document.querySelector('dialog[open] input[name=source]')");
  await type('dialog[open] input[name=source]', 'https://localhost/SKILL.md');
  await click('dialog[open] button[type=submit]');
  await waitFor("document.querySelector('dialog[open]').textContent.includes('无法访问该外部插件地址')");
  await click('dialog[open] .close');
  await click('[aria-label^=取消选择插件]');
  const browserToggle = '.runtime-bar button[title^="内置浏览器"]';
  await click(browserToggle);
  await waitFor(`document.querySelector('${browserToggle}').getAttribute('aria-pressed') === 'false'`);
  await type('.wb-compose textarea', '去GitHub找几个宠物插件');
  await click('.wb-send');
  await waitFor("[...document.querySelectorAll('.wb-message:not(.mine)')].at(-1)?.textContent.includes('浏览器')");
  assert.match(await evaluate("[...document.querySelectorAll('.wb-message:not(.mine)')].at(-1).textContent"), /浏览器.*(?:关闭|未启用)/);
  await click(browserToggle);
  await go('/p/p_report/tasks');
  await waitFor("location.hash.endsWith('/tasks') && !document.querySelector('.runtime-bar')");
  await go('/p/p_report');
  await waitFor("document.querySelector('.wb-thread')?.textContent.includes('去GitHub找几个宠物插件')");
  await evaluate("window.beforeChatReload = true");
  await page.command('Page.reload');
  await waitFor("!window.beforeChatReload && document.querySelector('.wb-thread')?.textContent.includes('去GitHub找几个宠物插件')");
  await type('.wb-compose textarea', '？');
  await click('.wb-send');
  await waitFor("[...document.querySelectorAll('.wb-message:not(.mine)')].at(-1)?.textContent.includes('上一轮用的是工作台的GitHub 搜索')");
  assert.match(await evaluate("[...document.querySelectorAll('.wb-message:not(.mine)')].at(-1).textContent"), /浏览器.*(?:关闭|未启用)/);
  await type('.wb-compose textarea', '请沿用前面的企划目标继续');
  await click('.wb-send');
  await waitFor("[...document.querySelectorAll('.wb-message:not(.mine)')].at(-1)?.textContent.includes('已沿用之前的企划目标')");
  assert.ok(modelHistory.some(({ role, content }) => role === 'user' && content === '现在开始写企划定位文档'));
  assert.ok(modelHistory.some(({ role, content }) => role === 'assistant' && /实际 GitHub 搜索/.test(content)));
  assert.equal(await evaluate(`fetch('/api/v1/ai/config', { method: 'DELETE', headers: { Authorization: 'Bearer ' + localStorage.getItem('neral.session') } }).then(response => response.status)`), 200);
  delete process.env.NERAL_DESKTOP;
  await go('/projects');
  await waitFor("!!document.querySelector('.hero-command')");

  // 覆盖首页 React 提交、异步规划、连按回车以及发布后的列表。
  const goal = '华中科技大学少女乐队企划。请你做规划并创建分工';
  await type('.hero-command textarea', `/goal 创建项目：${goal}`);
  await evaluate(`(() => {
    const form = document.querySelector('.hero-command');
    for (let attempt = 0; attempt < 3; attempt++) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await waitFor("document.querySelector('.hero-foot [role=status]')?.textContent === '正在规划…' && document.querySelector('.hero-command button').disabled");
  // 仅进入新建的项目，不重复发送目标。
  await waitFor("location.hash.startsWith('#/p/') && !location.hash.endsWith('/plan') && !!document.querySelector('.wb-compose')");
  assert.equal(await evaluate("document.querySelectorAll('.wb-message.mine').length"), 0);
  const newProjectId = await evaluate("location.hash.split('/')[2]");
  await go(`/p/${newProjectId}/plan`);
  await waitFor("document.querySelectorAll('.table tbody tr').length === 3");
  const tasks = await evaluate("[...document.querySelectorAll('.table tbody tr')].map(row => [...row.cells].slice(0, 4).map(cell => cell.textContent))");
  assert.match(tasks[0][0], /梳理受众与活动目标.*说明目标人群/);
  assert.ok(tasks.every(([, owner, , points]) => owner.includes('管理员') && Number(points) > 0));
  assert.equal(await evaluate("!!document.querySelector('.runtime-bar')"), false);
  await go('/projects');
  await waitFor("document.querySelectorAll('.projectlink').length > 0");
  const projects = await evaluate("[...document.querySelectorAll('.projectlink')].map(link => [link.querySelector('strong').textContent, link.querySelector('.meta').textContent])");
  assert.equal(projects.length, 2);
  assert.ok(projects.some(([name, meta]) => name === '华中科技大学少女乐队企划' && meta.startsWith(goal)));

  // 首页独立对话，无密钥也不能自动进入或新建项目。
  await type('.hero-command textarea', '看看今天的项目进度');
  await click('.hero-command button');
  await waitFor("document.querySelector('.hero-command textarea')?.value === '看看今天的项目进度' && !!document.querySelector('.home-hero .err:not(:empty)')");
  assert.equal(await evaluate("location.hash"), '#/projects');
  assert.equal(await evaluate("document.querySelectorAll('.projectlink').length"), 2);

  // 规划请求失败时保留已建立的项目，并提供打开计划的入口。
  await evaluate(`(() => {
    const originalFetch = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/plan-jobs') && init?.method === 'POST'
      ? Promise.resolve(new Response(JSON.stringify({ message: '规划服务暂不可用' }), { status: 503 }))
      : originalFetch(input, init);
  })()`);
  await type('.hero-command textarea', '创建项目：备用计划。整理活动分工');
  await click('.hero-command button');
  await waitFor("document.querySelector('.home-hero').textContent.includes('项目已创建，规划失败：规划服务暂不可用')");
  assert.equal(await evaluate("document.querySelector('.home-hero a').textContent"), '打开计划');
  assert.ok(await evaluate("[...document.querySelectorAll('.projectlink strong')].some(node => node.textContent === '备用计划')"));

  // 刷新与服务重启后，旧会话继续通过 /me；撤销后普通接口 401 也会登出。
  await page.command('Page.reload');
  await waitFor("!!document.querySelector('.projectlink')");
  await page.command('Page.navigate', { url: 'about:blank' });
  await server.close();
  server = await startServer(port);
  await page.command('Page.navigate', { url });
  await waitFor("!!document.querySelector('.projectlink')");
  const sessions = join(process.env.NERAL_CONFIG_DIR, 'sessions');
  const digest = await evaluate(`crypto.subtle.digest('SHA-256', new TextEncoder().encode(localStorage.getItem('neral.session')))
    .then(buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join(''))`);
  assert.equal(readdirSync(sessions).length, 1);
  assert.equal(readFileSync(join(sessions, digest), 'utf8'), 'u_admin');
  rmSync(join(sessions, digest));
  await go('/me');
  await waitFor("!!document.querySelector('.signin-card')");
  assert.equal(await evaluate("localStorage.getItem('neral.session')"), null);
  await click('.signin-card');
  await go('/projects');
  await waitFor("!!document.querySelector('.projectlink')");
  await click('.mast button.login');
  await waitFor("!!document.querySelector('.signin-card')");
  await page.command('Page.reload');
  await waitFor("!!document.querySelector('.signin-card')");
  assert.equal(await evaluate("localStorage.getItem('neral.session')"), null);
  await evaluate("localStorage.setItem('neral.session', 'invalid-test-session')");
  await page.command('Page.reload');
  await waitFor("!!document.querySelector('.signin-card') && !localStorage.getItem('neral.session')");

  // 使用正式桌面路由和真实 Harness 存储，确认清空客户端历史后仍能续聊。
  const sharedLogin = await fetch(url + 'api/v1/auth/dev-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: '管理员' }),
  }).then((response) => response.json());
  const sharedConfig = await fetch(url + 'api/v1/ai/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sharedLogin.access_token, 'Idempotency-Key': 'formal-conversation-model' },
    body: JSON.stringify({ provider: 'openai', baseUrl: 'http://127.0.0.1:' + provider.address().port, model: 'test', key: 'test-key' }),
  });
  assert.equal(sharedConfig.status, 200);
  conversationStore = await openSQLite(join(temp, 'conversation.sqlite'), { checkpointKey: '42'.repeat(32) });
  const identityValidator = createServiceIdentityValidator([{
    token: sharedLogin.access_token, subject_id: sharedLogin.profile.user_id, subject_type: 'user', project_ids: ['p_report'],
  }]);
  conversationApi = createRunHttpServer({
    identityValidator,
    conversationHandler: createConversationHttpHandler({ conversations: conversationStore.conversations, identityValidator }),
  });
  const { port: conversationPort } = await conversationApi.start();
  desktopServer = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, API_UPSTREAM: url, HARNESS_UPSTREAM: 'http://127.0.0.1:' + conversationPort, NERAL_DESKTOP: '1', HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const [serverLine] = await Promise.race([
    once(desktopServer.stdout, 'data'),
    once(desktopServer, 'exit').then(() => { throw new Error('正式桌面测试服务未能启动'); }),
  ]);
  const desktopOrigin = String(serverLine).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  await page.command('Page.navigate', { url: desktopOrigin + '/#/p/p_report' });
  await waitFor("!!document.querySelector('meta[name=neral-conversations]') && !!document.querySelector('.signin')");
  await evaluate(`localStorage.setItem('neral.session', ${JSON.stringify(sharedLogin.access_token)}); location.reload();`);
  await waitFor("!!document.querySelector('.wb-compose textarea') && !document.querySelector('.wb-chat-hint').textContent.includes('正在读取')");
  await type('.wb-compose textarea', '报告标题不能改');
  await click('.wb-send');
  const stored = await until(async () => {
    const items = await conversationStore.conversations.latest('p_report', sharedLogin.profile.user_id);
    return items.length === 2 ? items : null;
  }, '用户和 Neral 的回复写入服务端会话');
  assert.equal(stored[0].text, '报告标题不能改');
  assert.equal(stored[1].text, '记住了，标题保留。');
  await evaluate(`localStorage.removeItem(${JSON.stringify(`neral.conversation.${JSON.stringify([sharedLogin.profile.user_id, 'p_report'])}`)}); window.beforeServerHistoryReload = true;`);
  await page.command('Page.reload');
  await waitFor("!window.beforeServerHistoryReload && document.querySelector('.wb-thread')?.textContent.includes('报告标题不能改')");
  assert.equal(await evaluate("document.querySelectorAll('.wb-thread .wb-message').length"), 2);
  await type('.wb-compose textarea', '把第二段写短一点');
  await click('.wb-send');
  await waitFor("document.querySelector('.wb-thread')?.textContent.includes('第二段已改短。')");
  assert.ok(modelHistory.some(({ role, content }) => role === 'user' && content === '报告标题不能改'));

  // Keep the real desktop proxy and encrypted conversation API active while the workbench is unmounted.
  const workspaceStatus = await evaluate(`fetch('/api/v1/workspace', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('neral.session'), 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({path: ${JSON.stringify(temp)}}),
  }).then(res => res.status)`);
  assert.equal(workspaceStatus, 200);
  await go('/p/p_report/tasks');
  await waitFor("!document.querySelector('.wb-compose')");
  await evaluate(`(() => {
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (!String(input).endsWith('/api/v1/ai/config') || init?.method !== 'GET' || !response.ok) return response;
      return Response.json({
        ...await response.json(), reasoning_levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], output_budget_boost: true,
      });
    };
  })()`);
  await go('/p/p_report');
  await waitFor("document.querySelector('.wb-workspace')?.textContent.includes('neral-browser-')");
  await waitFor("document.querySelector('.rb-effort')?.getAttribute('aria-label') === '思考强度 自动'");
  await click('.rb-effort');
  await waitFor("document.activeElement?.classList.contains('rb-effort-range')");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.rb-effort-options button')].map(button => button.textContent)"),
    ['关闭', '低', '中', '高', '极高', '最高']);
  assert.equal(await evaluate("document.querySelector('.rb-effort-range').max"), '5');
  for (const value of ['中', '高']) {
    const key = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 };
    await page.command('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
    await page.command('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    await waitFor(`document.querySelector('.rb-effort-range')?.getAttribute('aria-valuetext') === ${JSON.stringify(value)}`);
  }
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.rb-boost svg path')).fill"), 'none');
  await click('.rb-boost');
  await waitFor("document.querySelector('.rb-boost')?.getAttribute('aria-pressed') === 'true'");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.rb-boost svg path')).fill"), 'rgb(0, 0, 0)');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.rb-effort svg path')).fill"), 'rgb(0, 0, 0)');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.rb-boost')).backgroundColor"), 'rgba(0, 0, 0, 0)');
  await click('.rb-effort-reset');
  await waitFor("document.querySelector('.rb-effort-range')?.getAttribute('aria-valuetext') === '自动'");
  assert.equal(await evaluate("document.querySelector('.rb-boost').getAttribute('aria-pressed')"), 'true');
  await evaluate("[...document.querySelectorAll('.rb-effort-options button')].find(button => button.textContent === '高').click()");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await waitFor("document.querySelector('.rb-effort')?.getAttribute('aria-label') === '思考强度 高' && !document.querySelector('.rb-effort-panel')");
  deferredReply = Promise.withResolvers();
  await type('.wb-compose textarea', '生成切页验收.csv');
  await click('.wb-send');
  await until(() => deferredRequests === 1, '收到第一个跨页聊天请求');
  await go('/p/p_report/tasks');
  await waitFor("!document.querySelector('.wb-compose')");
  await go('/p/p_report');
  await waitFor("!!document.querySelector('.wb-thinking') && document.querySelector('.wb-send').disabled");
  await go('/projects');
  await waitFor("!!document.querySelector('.hero-command') && !document.querySelector('.wb-compose')");
  deferredReply.resolve();
  const background = await until(async () => {
    const items = await conversationStore.conversations.latest('p_report', sharedLogin.profile.user_id);
    return items.find(item => item.actions?.some(action => action.file?.name === '切页验收.csv'));
  }, '工作台关闭时仍完成写入与会话同步');
  assert.ok(background.activity.stages.includes('write'));
  assert.equal(readFileSync(join(temp, '切页验收.csv'), 'utf8'), '任务,结果\n切页,完成');
  assert.equal(deferredRequests, 1);
  await go('/p/p_report');
  await waitFor("document.querySelector('.wb-created-files')?.textContent.includes('切页验收.csv') && !document.querySelector('.wb-thinking')");
  await waitFor("document.querySelector('.rb-effort')?.getAttribute('aria-label') === '思考强度 高'");
  await click('.rb-effort');
  await waitFor("document.querySelector('.rb-boost')?.getAttribute('aria-pressed') === 'true'");
  assert.deepEqual(exceptions, []);
  console.log('PASS browser workspace, conversation recovery, background workbench delivery, plugins, runtime layout, planning, and session recovery.');
} finally {
  page?.close();
  if (browser?.exitCode === null && browser.signalCode === null) {
    const exited = once(browser, 'exit');
    browser.kill();
    await exited;
  }
  await server?.close();
  if (desktopServer?.exitCode === null && desktopServer.signalCode === null) {
    const exited = once(desktopServer, 'exit');
    desktopServer.kill();
    await exited;
  }
  await conversationApi?.close();
  await conversationStore?.close();
  if (provider) {
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  }
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch (error) {
    // Edge 子进程有时仍占用临时配置目录；清理失败不影响断言结果。
    console.warn('[cleanup skipped]', error.code);
  }
}
