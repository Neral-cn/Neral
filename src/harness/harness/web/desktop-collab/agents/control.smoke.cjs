// Swarm 桌面操控前端冒烟。用法：
//   electron control.smoke.cjs [源码 agents 目录 | resources/app.asar]
// 使用隔离的测试 preload，不打开真实麦克风、不读取或操作用户现有窗口。
// 真实 IPC 版可在集成后由 Pi 的测试窗替换这里的 test bridge。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Neral-Swarm-Control-'));
app.setPath('userData', root);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveBase(arg) {
  if (!arg) return __dirname;
  const absolute = path.resolve(arg);
  if (absolute.endsWith('app.asar')) return path.join(absolute, 'agents');
  if (fs.existsSync(path.join(absolute, 'index.html'))) return absolute;
  return path.join(absolute, 'agents');
}

const FAKE_PRELOAD = String.raw`
const { contextBridge } = require('electron');
const calls = [];
const petListeners = [];
const targets = [
  { id: 'w1', title: 'Neral 测试窗口 A', app: 'Neral Test' },
  { id: 'w2', title: 'Neral 测试窗口 B', app: 'Neral Test' },
];
const controls = [
  { key: 'search', name: '搜索框', role: 'textbox', actions: ['setValue'] },
  { key: 'go', name: '搜索', role: 'button', actions: ['invoke'] },
  { key: 'mode', name: '模式', role: 'combobox', actions: ['select'] },
  { key: 'visible', name: '显示', role: 'checkbox', actions: ['toggle'] },
  { key: 'results', name: '结果列表', role: 'list', actions: ['scrollUp', 'scrollDown'] },
];
let ticket = null;
let seq = 0;
let listening = false;
let petVisible = false;
const desktop = async (req) => {
  calls.push({ api: 'desktop', op: req && req.op, req });
  if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
  if (req.op === 'list') return { ok: true, targets };
  if (req.op === 'inspect') return { ok: true, controls };
  if (req.op === 'stop') return { ok: true };
  if (req.op === 'preview') {
    if (String(req.instruction || '').includes('失败')) return { ok: false, error: '无法理解这条指令' };
    const steps = [];
    if (req.key) {
      const control = controls.find((item) => item.key === req.key);
      if (!control) return { ok: false, error: '控件不存在' };
      if (!control.actions.includes(req.action)) return { ok: false, error: '动作不可用' };
      steps.push({ action: req.action, key: control.key, name: control.name, ...(req.text ? { text: req.text } : {}) });
    } else {
      steps.push({ action: 'setValue', key: 'search', name: '搜索框', text: '今天天气' });
      steps.push({ action: 'invoke', key: 'go', name: '搜索' });
    }
    ticket = 'ticket-' + (++seq);
    return { ok: true, ticket, summary: req.instruction || (steps[0].name + ' ' + (steps[0].text || '')), steps };
  }
  if (req.op === 'apply') {
    if (!ticket || req.ticket !== ticket) return { ok: false, error: '票据已失效，请重新预览' };
    ticket = null;
    return { ok: true, verified: true, detail: '已回读：搜索框内容为 今天天气' };
  }
  return { ok: false, error: '未知操作' };
};
const voice = async (req) => {
  calls.push({ api: 'voice', op: req && req.op, req });
  if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
  if (req.op === 'start') { listening = true; return { ok: true, listening: true }; }
  if (req.op === 'finish') { listening = false; return { ok: true, text: '把今天天气输入搜索框', confidence: 0.99 }; }
  if (req.op === 'cancel') { listening = false; return { ok: true, stopped: true }; }
  if (req.op === 'status') return { ok: true, listening };
  return { ok: false, error: '未知语音操作' };
};
const pet = async (req) => {
  calls.push({ api: 'pet', op: req && req.op, req });
  if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
  if (req.op === 'show') { petVisible = true; return { ok: true }; }
  if (req.op === 'hide') { petVisible = false; return { ok: true }; }
  return { ok: false, error: '未知宠物操作' };
};
const onPet = (callback) => {
  if (typeof callback !== 'function') return () => {};
  petListeners.push(callback);
  return () => {
    const index = petListeners.indexOf(callback);
    if (index >= 0) petListeners.splice(index, 1);
  };
};
const agents = {
  desktop, voice, pet, onPet,
  onEvent: () => () => {},
  detect: async () => [
    { id: 'codex', name: 'Codex', available: true, version: 'test' },
    { id: 'claude', name: 'Claude Code', available: true, version: 'test' },
    { id: 'opencode', name: 'OpenCode', available: true, version: 'test' },
  ],
  list: async () => [],
  pick: async () => null,
  start: async () => { throw new Error('test bridge'); },
  stop: async () => true,
  write: async () => true,
  resize: async () => true,
  attach: async () => ({ session: null, output: '' }),
  open: async () => true,
  status: async () => ({ dirty: false, files: [] }),
  team: async () => ({ project: null, sessions: [], jobs: [], messages: [] }),
  freefall: async () => ({ available: false, running: false, detail: 'test bridge' }),
  embedded: async () => ({ ok: false, error: 'test bridge' }),
};
contextBridge.exposeInMainWorld('neralAgents', agents);
contextBridge.exposeInMainWorld('swarmTest', {
  calls: () => calls.slice(),
  petIntent: (kind) => { for (const callback of petListeners) callback(kind); },
  petVisible: () => petVisible,
});
`;

let win = null;
let wc = null;

const js = (code) => wc.executeJavaScript(code, true);

async function poll(code, label, timeout = 12000, step = 100) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await js(code).catch(() => null);
    if (value) return value;
    if (Date.now() >= deadline) throw Error('超时: ' + label);
    await wait(step);
  }
}

async function calls() {
  return js('window.swarmTest.calls()');
}

async function run() {
  const base = resolveBase(process.argv[2]);
  const page = path.join(base, 'index.html');
  const bundle = path.join(base, 'bundle.js');
  assert.ok(fs.existsSync(page), '缺少 index.html: ' + page);
  assert.ok(fs.existsSync(bundle), '缺少 bundle.js，请先构建: ' + bundle);
  assert.match(fs.readFileSync(bundle, 'utf8'), /control-panel|initControl/, 'bundle.js 未包含桌面操控前端');
  console.log('PANEL_SOURCE', base);

  const preload = path.join(root, 'swarm-test-preload.cjs');
  fs.writeFileSync(preload, FAKE_PRELOAD, 'utf8');
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: true,
    backgroundColor: '#f8f5ef',
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadFile(page);
  await poll('document.readyState === "complete"', '页面加载');
  await js('document.fonts.ready.then(() => true)');

  // 一、入口与面板。
  assert.equal(await js('!!document.getElementById("control-toggle")'), true);
  assert.equal(await js('getComputedStyle(document.getElementById("control-toggle")).backgroundColor !== "rgba(0, 0, 0, 0)"'), true);
  await js('document.getElementById("control-toggle").click()');
  await poll('document.getElementById("control-panel").open === true', '桌面操控面板打开');
  assert.equal(await js('document.getElementById("control-toggle").getAttribute("aria-expanded")'), 'true');

  // 自动 list + inspect。
  await poll('document.querySelectorAll("#control-target option:not([disabled])").length === 2', '目标窗口列表');
  await poll('document.querySelectorAll("#control-controls .control-control").length === 5', '控件列表');
  assert.equal(await js('document.querySelector("#control-target option:checked").textContent'), 'Neral 测试窗口 A');

  // 二、手动预览、确认前不执行。
  await js(`(() => {
    const key = document.getElementById('control-key');
    key.value = 'search';
    key.dispatchEvent(new Event('change', { bubbles: true }));
    const action = document.getElementById('control-action');
    action.value = 'setValue';
    action.dispatchEvent(new Event('change', { bubbles: true }));
    const text = document.getElementById('control-text');
    text.value = '今天天气';
    text.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-manual').click();
  })()`);
  await poll('document.getElementById("control-preview-box").hidden === false', '手动预览出现');
  assert.ok((await js('document.getElementById("control-preview-summary").textContent')).length > 0);
  assert.equal(await js('document.querySelectorAll("#control-preview-steps li").length'), 1);
  assert.equal(await js('document.getElementById("control-apply").disabled'), false);
  assert.equal((await calls()).filter((item) => item.api === 'desktop' && item.op === 'apply').length, 0);
  await js('document.getElementById("control-apply").click()');
  await poll('document.getElementById("control-status").textContent.includes("已执行并回读通过")', '手动执行回读');
  assert.equal((await calls()).filter((item) => item.api === 'desktop' && item.op === 'apply').length, 1);

  // 三、自然中文预览与失败。
  await js('document.querySelector("[data-control-mode=natural]").click()');
  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '把今天天气输入搜索框';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-natural').click();
  })()`);
  await poll('document.getElementById("control-preview-box").hidden === false', '自然预览出现');
  assert.equal(await js('document.querySelectorAll("#control-preview-steps li").length'), 2);
  await js('document.getElementById("control-apply").click()');
  await poll('document.getElementById("control-status").textContent.includes("已执行并回读通过")', '自然执行回读');

  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '失败';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-natural').click();
  })()`);
  await poll('document.getElementById("control-error").hidden === false', '失败提示');
  assert.equal(await js('document.getElementById("control-apply").disabled'), true);

  // 四、按住语音转写，不自动预览/执行。
  const beforeVoiceApply = (await calls()).filter((item) => item.api === 'desktop' && item.op === 'apply').length;
  await js(`(() => {
    const button = document.getElementById('control-voice');
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7 }));
    button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7 }));
  })()`);
  await poll('document.getElementById("control-instruction").value.includes("把今天天气输入搜索框")', '语音转写');
  assert.ok((await calls()).some((item) => item.api === 'voice' && item.op === 'start'));
  assert.ok((await calls()).some((item) => item.api === 'voice' && item.op === 'finish'));
  assert.equal(await js('document.getElementById("control-preview-box").hidden'), true);
  assert.equal((await calls()).filter((item) => item.api === 'desktop' && item.op === 'apply').length, beforeVoiceApply);

  // 五、失焦停止录音。
  await js(`document.getElementById('control-voice').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 8 }))`);
  await poll('document.getElementById("control-voice").classList.contains("is-recording")', '录音中');
  await js('window.dispatchEvent(new Event("blur"))');
  await poll('(window.swarmTest.calls().filter(x=>x.api==="voice"&&x.op==="cancel").length > 0)', '失焦取消录音');
  assert.match(await js('document.getElementById("control-voice-status").textContent'), /失焦|停止/);

  // 六、切页停止录音。
  const cancelsBeforeSwitch = (await calls()).filter((item) => item.api === 'voice' && item.op === 'cancel').length;
  await js(`document.getElementById('control-voice').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 9 }))`);
  await poll('document.getElementById("control-voice").classList.contains("is-recording")', '切页前录音中');
  await js('document.querySelector("[data-control-mode=manual]").click()');
  await poll(`window.swarmTest.calls().filter(x=>x.api==="voice"&&x.op==="cancel").length > ${cancelsBeforeSwitch}`, '切页取消录音');
  assert.match(await js('document.getElementById("control-voice-status").textContent'), /切换|停止/);
  await js('document.querySelector("[data-control-mode=natural]").click()');

  // 七、停止常驻、宠物按钮与意图。
  await js('document.getElementById("control-stop").click()');
  await poll('window.swarmTest.calls().some(x=>x.api==="desktop"&&x.op==="stop")', '停止接口调用');
  await js('document.getElementById("control-pet").click()');
  await poll('window.swarmTest.petVisible() === true', '唤出 Neral 娘');
  assert.match(await js('document.getElementById("control-pet").textContent'), /收起/);
  await js('window.swarmTest.petIntent("desktop")');
  assert.equal(await js('document.getElementById("control-panel").open'), true);
  assert.match(await js('document.getElementById("control-status").textContent'), /宠物请求/);
  await js('window.swarmTest.petIntent("voice")');
  await poll('document.querySelector("[data-control-mode=natural]").classList.contains("is-active")', '宠物语音切页');
  assert.match(await js('document.getElementById("control-voice-status").textContent'), /按住/);
  const stopsBefore = (await calls()).filter((item) => item.api === 'desktop' && item.op === 'stop').length;
  await js('window.swarmTest.petIntent("stop")');
  await poll(`window.swarmTest.calls().filter(x=>x.api==="desktop"&&x.op==="stop").length > ${stopsBefore}`, '宠物停止');

  // 八、小窗。
  win.setMinimumSize(360, 420);
  win.setSize(480, 640);
  await wait(500);
  const metrics = await js(`(() => {
    const panel = document.getElementById('control-panel');
    const rect = panel.getBoundingClientRect();
    const body = panel.querySelector('.control-body');
    const grid = getComputedStyle(panel.querySelector('.control-controls')).gridTemplateColumns;
    return {
      iw: innerWidth,
      ih: innerHeight,
      rect: [rect.left, rect.top, rect.right, rect.bottom],
      panelScroll: [panel.scrollWidth, panel.clientWidth],
      bodyScroll: body ? [body.scrollWidth, body.clientWidth] : null,
      grid,
    };
  })()`);
  assert.ok(metrics.rect[0] >= 0 && metrics.rect[1] >= 0, '小窗面板越界');
  assert.ok(metrics.rect[2] <= metrics.iw + 1 && metrics.rect[3] <= metrics.ih + 1, '小窗面板超出视口');
  assert.ok(metrics.panelScroll[0] <= metrics.panelScroll[1] + 2, '面板横向溢出');
  if (metrics.bodyScroll) assert.ok(metrics.bodyScroll[0] <= metrics.bodyScroll[1] + 2, '正文横向溢出');
  assert.equal(metrics.grid.trim().split(/\s+/).length, 1, '小窗控件未单列');

  // 九、关闭与回读状态保留。
  await js('document.querySelector("[data-control-close]").click()');
  await poll('document.getElementById("control-panel").open === false', '面板关闭');
  assert.equal(await js('document.getElementById("control-toggle").getAttribute("aria-expanded")'), 'false');
  console.log('PASS isolated control UI, no real microphone, no user windows');
}

app.whenReady().then(run).then(() => 0, (error) => {
  console.error(error);
  return 1;
}).then(async (code) => {
  await wait(300);
  app.exit(code);
});
