// P1.3 桌面操控前端冒烟（隔离模拟 bridge，不打开真实麦克风、不截屏、不联网、不碰用户现有窗口）。
// 用法：
//   electron control.smoke.cjs [源码 agents 目录 | resources/app.asar]
// 真实后端 IPC 在集成后由主仓窗口运行；本冒烟通过 window.swarmTest 模拟 onEvent / 延迟乱序回包。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Neral-P13-Control-'));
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
const eventListeners = [];
let targetList = [
  { id: 'w1', title: 'Neral 测试窗口 A', app: 'Neral Test' },
  { id: 'w2', title: 'Neral 测试窗口 B', app: 'Neral Test' },
];
const controlsByTarget = {
  w1: [
    { key: 'search', name: '搜索框', role: 'textbox', actions: ['setValue'] },
    { key: 'go', name: '搜索', role: 'button', actions: ['invoke'] },
    { key: 'mode', name: '模式', role: 'combobox', actions: ['select'] },
    { key: 'visible', name: '显示', role: 'checkbox', actions: ['toggle'] },
    { key: 'results', name: '结果列表', role: 'list', actions: ['scrollUp', 'scrollDown'] },
  ],
  w2: [{ key: 'ok', name: '确认B', role: 'button', actions: ['invoke'] }],
};
const validTickets = new Map();
let seq = 0;
let listening = false;
let petVisible = false;
let nextVoiceText = '把今天天气输入搜索框';
let voiceFinishDelay = 0;
const inspectDelays = new Map();
let deferPreviewOnce = false;
let deferredPreview = null;
const pilotState = { confirmEach: true, hotkey: false, running: false, step: 0 };

function buildPreview(req) {
  const id = req.id || 'none';
  const pool = controlsByTarget[id] || controlsByTarget.w1;
  const steps = [];
  if (req.key) {
    const control = pool.find((item) => item.key === req.key) || pool[0];
    steps.push({ action: req.action, key: control.key, name: control.name, ...(req.text ? { text: req.text } : {}) });
  } else {
    steps.push({ action: 'setValue', key: 'search', name: '搜索框', text: '今天天气' });
    steps.push({ action: 'invoke', key: 'go', name: '搜索' });
  }
  const ticket = 'ticket-' + (++seq);
  const meta = { id, summary: '[' + id + '] ' + (req.instruction || (req.key + ' ' + req.action)), unverified: String(req.instruction || '').includes('未验证') };
  validTickets.set(ticket, meta);
  return { ok: true, ticket, summary: meta.summary, steps };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const desktop = async (req) => {
  calls.push({ api: 'desktop', op: req && req.op, req });
  if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
  if (req.op === 'list') return { ok: true, targets: targetList };
  if (req.op === 'inspect') {
    const delay = inspectDelays.get(req.id) || 0;
    if (delay > 0) await sleep(delay);
    return { ok: true, controls: controlsByTarget[req.id] || controlsByTarget.w1 };
  }
  if (req.op === 'stop') return { ok: true };
  if (req.op === 'preview') {
    if (String(req.instruction || '').includes('失败')) return { ok: false, error: '无法理解这条指令' };
    if (deferPreviewOnce) {
      deferPreviewOnce = false;
      return new Promise((resolve) => { deferredPreview = { resolve, req }; });
    }
    return buildPreview(req);
  }
  if (req.op === 'apply') {
    const meta = validTickets.get(req.ticket);
    if (!meta) return { ok: false, error: '票据已失效，请重新预览' };
    validTickets.delete(req.ticket);
    calls.push({ api: 'desktop', op: 'apply:meta', req: { ticket: req.ticket, previewTargetId: meta.id } });
    if (meta.unverified) return { ok: true, verified: false, detail: '控件值与预期不一致（模拟未验证）' };
    return { ok: true, verified: true, detail: '已回读：搜索框内容为 今天天气' };
  }
  return { ok: false, error: '未知操作' };
};
const voice = async (req) => {
  calls.push({ api: 'voice', op: req && req.op, req });
  if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
  if (req.op === 'start') { listening = true; return { ok: true, listening: true }; }
  if (req.op === 'finish') {
    if (voiceFinishDelay > 0) await sleep(voiceFinishDelay);
    listening = false;
    return { ok: true, text: nextVoiceText, confidence: 0.99 };
  }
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
const pilot = async (req) => {
  calls.push({ api: 'pilot', op: req && req.op, req });
  if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
  if (req.op === 'status') return { ok: true, running: pilotState.running, step: pilotState.step, confirmEach: pilotState.confirmEach, hotkey: pilotState.hotkey };
  if (req.op === 'config') {
    if (typeof req.confirmEach === 'boolean') pilotState.confirmEach = req.confirmEach;
    if (typeof req.hotkey === 'boolean') pilotState.hotkey = req.hotkey;
    return { ok: true, confirmEach: pilotState.confirmEach, hotkey: pilotState.hotkey };
  }
  if (req.op === 'run') { pilotState.running = true; return { ok: true, running: true, step: 1 }; }
  if (req.op === 'stop') { pilotState.running = false; return { ok: true, running: false }; }
  return { ok: false, error: '未知 pilot 操作' };
};
const onPet = (callback) => {
  if (typeof callback !== 'function') return () => {};
  petListeners.push(callback);
  return () => {
    const index = petListeners.indexOf(callback);
    if (index >= 0) petListeners.splice(index, 1);
  };
};
const onEvent = (callback) => {
  if (typeof callback !== 'function') return () => {};
  eventListeners.push(callback);
  return () => {
    const index = eventListeners.indexOf(callback);
    if (index >= 0) eventListeners.splice(index, 1);
  };
};
const agents = {
  desktop, voice, pet, pilot, onPet, onEvent,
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
  emitEvent: (event) => { for (const callback of eventListeners.slice()) callback(event); },
  petVisible: () => petVisible,
  setNextVoiceText: (text) => { nextVoiceText = String(text); },
  setVoiceFinishDelay: (ms) => { voiceFinishDelay = Number(ms) || 0; },
  setInspectDelay: (id, ms) => { inspectDelays.set(id, Number(ms) || 0); },
  deferNextPreview: () => { deferPreviewOnce = true; },
  hasDeferredPreview: () => Boolean(deferredPreview),
  resolveDeferredPreview: () => {
    if (!deferredPreview) return false;
    const item = deferredPreview;
    deferredPreview = null;
    item.resolve(buildPreview(item.req));
    return true;
  },
});
`;

let win = null;
let wc = null;

const js = (code) => wc.executeJavaScript(code, true);

async function poll(code, label, timeout = 12000, step = 80) {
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
const countApi = (all, api, op) => all.filter((item) => item.api === api && (op === undefined || item.op === op)).length;
const applyCount = async () => countApi(await calls(), 'desktop', 'apply');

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
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadFile(page);
  await poll('document.readyState === "complete"', '页面加载');
  await js('document.fonts.ready.then(() => true)');

  // 一、入口（保留 P13 图标式桌面操控入口）、纸墨面板、目标窗口与桌宠反馈条。
  assert.equal(await js('!!document.getElementById("control-toggle")'), true);
  assert.equal(await js('!!document.querySelector("#control-toggle.control-entry svg")'), true, '桌面操控图标入口存在');
  await js('document.getElementById("control-toggle").click()');
  await poll('document.getElementById("control-panel").open === true', '桌面操控面板打开');
  assert.equal(await js('document.getElementById("control-toggle").getAttribute("aria-expanded")'), 'true');
  await poll('document.querySelectorAll("#control-target option:not([disabled])").length === 2', '目标窗口列表');
  await poll('document.querySelectorAll("#control-controls .control-control").length === 5', '控件列表');
  assert.equal(await js('document.querySelector("#control-target option:checked").textContent'), 'Neral 测试窗口 A');
  assert.match(await js('document.getElementById("control-target-current").textContent'), /当前目标.*测试窗口 A/);
  assert.equal(await js('getComputedStyle(document.getElementById("control-pet-feedback")).boxShadow'), 'none', '桌宠反馈条无光晕阴影');
  assert.equal(await js('document.getElementById("control-flow-state").textContent.length > 0'), true);

  // 二、手动预览 → 等待确认 → 已核验（确认前绝不 apply）。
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
  await poll('document.getElementById("control-flow-state").dataset.flow === "awaiting"', '手动预览等待确认');
  assert.equal(await js('document.getElementById("control-flow-state").textContent'), '等待确认');
  assert.equal(await js('document.getElementById("control-preview-box").hidden'), false);
  assert.match(await js('document.getElementById("control-preview-target").textContent'), /测试窗口 A/);
  assert.equal(await js('document.getElementById("control-apply").disabled'), false);
  assert.equal(await applyCount(), 0, '预览后确认前不得执行 apply');
  await js('document.getElementById("control-apply").click()');
  await poll('document.getElementById("control-flow-state").dataset.flow === "verified"', '手动已核验');
  assert.equal(await js('document.getElementById("control-flow-state").textContent'), '已核验');
  assert.match(await js('document.getElementById("control-status").textContent'), /已核验/);
  assert.equal(await applyCount(), 1);
  assert.equal(await js('document.getElementById("control-apply").disabled'), true, '执行后票据作废');

  // 三、未验证状态与预览失败。
  await js('document.querySelector("[data-control-mode=natural]").click()');
  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '未验证天气';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-natural').click();
  })()`);
  await poll('document.getElementById("control-flow-state").dataset.flow === "awaiting"', '未验证场景预览就绪');
  await js('document.getElementById("control-apply").click()');
  await poll('document.getElementById("control-flow-state").dataset.flow === "unverified"', '回读未通过显示未验证');
  assert.equal(await js('document.getElementById("control-flow-state").textContent'), '未验证');
  assert.match(await js('document.getElementById("control-status").textContent'), /未验证/);
  assert.equal(await js('document.getElementById("control-error").hidden'), false);
  assert.equal(await js('document.getElementById("control-apply").disabled'), true);

  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '失败';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-natural').click();
  })()`);
  await poll('document.getElementById("control-error").hidden === false', '预览失败提示');
  assert.equal(await js('document.getElementById("control-apply").disabled'), true);
  assert.notEqual(await js('document.getElementById("control-flow-state").dataset.flow'), 'awaiting');

  // 四、按住说话松手 → 本地自然中文自动预览（可编辑），绝不自动 apply、不走 pilot。
  const beforeVoiceApply = await applyCount();
  await js(`window.swarmTest.setNextVoiceText('把今天天气输入搜索框');
    (() => {
      const button = document.getElementById('control-voice');
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7 }));
      button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7 }));
    })()`);
  await poll('document.getElementById("control-instruction").value.includes("把今天天气输入搜索框")', '按住说话转写回填');
  await poll('document.getElementById("control-flow-state").dataset.flow === "awaiting"', '按住说话目标已选自动预览');
  assert.ok((await calls()).some((item) => item.api === 'voice' && item.op === 'start'));
  assert.ok((await calls()).some((item) => item.api === 'voice' && item.op === 'finish'));
  assert.equal(await js('document.querySelector("[data-control-mode=natural]").classList.contains("is-active")'), true);
  assert.equal(await js('document.getElementById("control-instruction").disabled || document.getElementById("control-instruction").readOnly'), false, '转写可编辑');
  const voicePreviews = (await calls()).filter((c) => c.api === 'desktop' && c.op === 'preview' && c.req && c.req.instruction === '把今天天气输入搜索框');
  assert.ok(voicePreviews.length > 0, '按住说话走本地 desktop preview 自然路径');
  assert.equal(countApi(await calls(), 'pilot', 'run'), 0, '按住说话不走 pilot');
  assert.equal(await applyCount(), beforeVoiceApply, '自动预览绝不自动 apply');

  // 改字使票据失效 → 手动预览 → 已核验。
  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '点击搜索按钮';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await js('document.getElementById("control-apply").disabled'), true, '改字后旧票据失效');
  await js('document.getElementById("control-preview-natural").click()');
  await poll('document.getElementById("control-flow-state").dataset.flow === "awaiting"', '修改后手动预览就绪');

  // 五、失焦停止录音与切页停止录音（沿用原约束）。
  await js(`window.swarmTest.setNextVoiceText('不应出现'); document.getElementById('control-voice').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 8 }))`);
  await poll('document.getElementById("control-voice").classList.contains("is-recording")', '录音中');
  await js('window.dispatchEvent(new Event("blur"))');
  await poll('(window.swarmTest.calls().filter(x=>x.api==="voice"&&x.op==="cancel").length > 0)', '失焦取消录音');
  assert.match(await js('document.getElementById("control-voice-status").textContent'), /失焦|停止/);

  const cancelsBeforeSwitch = (await calls()).filter((item) => item.api === 'voice' && item.op === 'cancel').length;
  await js(`document.getElementById('control-voice').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 9 }))`);
  await poll('document.getElementById("control-voice").classList.contains("is-recording")', '切页前录音中');
  await js('document.querySelector("[data-control-mode=manual]").click()');
  await poll(`window.swarmTest.calls().filter(x=>x.api==="voice"&&x.op==="cancel").length > ${cancelsBeforeSwitch}`, '切页取消录音');
  assert.match(await js('document.getElementById("control-voice-status").textContent'), /切换|停止/);
  await js('document.querySelector("[data-control-mode=natural]").click()');

  // 六、热键 voice-draft（面板关闭时自动打开、目标已选自动预览、绝不走 pilot 或自动 apply）。
  await js('document.querySelector("[data-control-close]").click()');
  await poll('document.getElementById("control-panel").open === false', '面板先关闭');
  const applyBeforeHotkey = await applyCount();
  await js(`window.swarmTest.emitEvent({ type: 'voice-draft', text: '把今天天气输入搜索框' })`);
  await poll('document.getElementById("control-panel").open === true', 'voice-draft 自动打开面板');
  await poll('document.getElementById("control-instruction").value === "把今天天气输入搜索框" && document.getElementById("control-flow-state").dataset.flow === "awaiting"', '热键草稿回填并自动预览');
  assert.equal(await js('document.querySelector("[data-control-mode=natural]").classList.contains("is-active")'), true);
  assert.equal(countApi(await calls(), 'pilot', 'run'), 0, '热键转写绝不走 pilot');
  assert.equal(await applyCount(), applyBeforeHotkey, '热键自动预览不自动 apply');

  // 七、拒绝过期异步回包：慢预览在改字后才返回，不得生成票据或覆盖新状态。
  await js('window.swarmTest.deferNextPreview()');
  await js(`window.swarmTest.emitEvent({ type: 'voice-draft', text: '慢速旧草稿不应生效' })`);
  await poll('window.swarmTest.hasDeferredPreview() === true', '慢预览已挂起');
  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '改字后的新草稿';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await js('document.getElementById("control-apply").disabled'), true);
  await js('window.swarmTest.resolveDeferredPreview()');
  await wait(350);
  assert.equal(await js('document.getElementById("control-preview-box").hidden'), true, '过期慢预览未弹出预览框');
  assert.equal(await js('document.getElementById("control-apply").disabled'), true, '过期慢预览未复活票据');
  assert.notEqual(await js('document.getElementById("control-flow-state").dataset.flow'), 'awaiting');

  // 过期预览在换窗后返回：不得覆盖当前窗口的新预览。
  await js('window.swarmTest.deferNextPreview()');
  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '窗口A慢草稿';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-natural').click();
  })()`);
  await poll('window.swarmTest.hasDeferredPreview() === true', '窗口A预览挂起');
  await js(`(() => {
    const sel = document.getElementById('control-target');
    sel.value = 'w2';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  // 自然中文换窗后指令非空会自动预览窗口 B（新预览序号更新）。
  await poll('document.getElementById("control-flow-state").dataset.flow === "awaiting" && document.getElementById("control-preview-summary").textContent.includes("[w2]")', '窗口B预览就绪');
  await js('window.swarmTest.resolveDeferredPreview()'); // 窗口A的慢回包迟到
  await wait(300);
  assert.match(await js('document.getElementById("control-preview-summary").textContent'), /\[w2\]/, '窗口A迟到预览未覆盖窗口B');
  assert.match(await js('document.getElementById("control-preview-target").textContent'), /测试窗口 B/);
  await js('document.getElementById("control-apply").click()');
  await poll('document.getElementById("control-flow-state").dataset.flow === "verified"', '窗口B确认执行已核验');
  const metaCalls = (await calls()).filter((c) => c.api === 'desktop' && c.op === 'apply:meta');
  assert.equal(metaCalls.at(-1).req.previewTargetId, 'w2', 'apply 用的是当前窗口 B 的票据而非旧窗口票据');

  // 过期 inspect 回包不覆盖新窗口控件。
  await js(`(() => {
    window.swarmTest.setInspectDelay('w1', 450);
    const sel = document.getElementById('control-target');
    sel.value = 'w1';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    setTimeout(() => {
      window.swarmTest.setInspectDelay('w2', 0);
      sel.value = 'w2';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, 40);
  })()`);
  await wait(650);
  assert.equal(await js('document.getElementById("control-target").value'), 'w2');
  assert.equal(await js('document.querySelectorAll("#control-controls .control-control").length'), 1, 'w1 迟到的 inspect 未覆盖 w2 控件');
  assert.equal(await js('document.querySelector("#control-controls .control-control strong").textContent'), '确认B');

  // 八、voice-draft 无目标时要求显式选窗，选窗后才自动预览。
  await js(`(() => {
    const sel = document.getElementById('control-target');
    sel.value = '';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await js('document.querySelector("[data-control-close]").click()');
  await poll('document.getElementById("control-panel").open === false', '关闭面板准备无目标测试');
  const previewsBeforeNoTarget = countApi(await calls(), 'desktop', 'preview');
  const applyBeforeNoTarget = await applyCount();
  await js(`window.swarmTest.emitEvent({ type: 'voice-draft', text: '在搜索框输入你好' })`);
  await poll('document.getElementById("control-panel").open === true && document.getElementById("control-instruction").value === "在搜索框输入你好"', '无目标草稿已回填');
  await poll('document.querySelectorAll("#control-target option:not([disabled])").length === 2', '窗口选项已加载但未代选');
  await wait(300);
  assert.equal(await js('document.getElementById("control-target").value'), '', '无目标时不代选窗口');
  assert.equal(await js('document.getElementById("control-target-hint").hidden'), false, '显示显式选窗提示');
  assert.equal(await js('document.getElementById("control-target-section").classList.contains("is-target-required")'), true);
  assert.match(await js('document.getElementById("control-status").textContent'), /目标窗口/);
  assert.equal(countApi(await calls(), 'desktop', 'preview'), previewsBeforeNoTarget, '无目标时绝不生成预览');
  assert.equal(await applyCount(), applyBeforeNoTarget);

  // 用户显式选窗后自动生成预览，仍不自动 apply。
  await js(`(() => {
    const sel = document.getElementById('control-target');
    sel.value = 'w1';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await poll('document.getElementById("control-flow-state").dataset.flow === "awaiting"', '显式选窗后自动预览');
  assert.equal(await js('document.getElementById("control-target-hint").hidden'), true);
  assert.match(await js('document.getElementById("control-preview-summary").textContent'), /\[w1\]/);
  assert.equal(await applyCount(), applyBeforeNoTarget, '选窗自动预览仍不自动 apply');

  // 九、voice-draft 携带 error：回填草稿并显示错误，不自动预览、不走 pilot。
  await js('document.getElementById("control-apply").click()');
  await poll('document.getElementById("control-flow-state").dataset.flow === "verified"', '选窗预览可执行核验');
  const previewsBeforeErr = countApi(await calls(), 'desktop', 'preview');
  await js(`window.swarmTest.emitEvent({ type: 'voice-draft', text: '半句草稿', error: '听写超时（模拟）' })`);
  await poll('document.getElementById("control-error").textContent.includes("听写超时（模拟）")', 'voice-draft error 展示');
  await wait(250);
  assert.equal(await js('document.getElementById("control-instruction").value'), '半句草稿');
  assert.equal(await js('document.getElementById("control-apply").disabled'), true);
  assert.equal(countApi(await calls(), 'desktop', 'preview'), previewsBeforeErr, '带 error 的草稿不自动预览');
  assert.equal(countApi(await calls(), 'pilot', 'run'), 0, 'voice-draft 全程不走 pilot');

  // 十、迟到语音转写（已失焦取消）被拒绝。
  await js(`window.swarmTest.setNextVoiceText('迟到的转写不应填入'); window.swarmTest.setVoiceFinishDelay(300);`);
  await js(`(() => {
    const b = document.getElementById('control-voice');
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 21 }));
    b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 21 }));
  })()`);
  await wait(60);
  await js('window.dispatchEvent(new Event("blur"))'); // 失焦取消，epoch 失效
  await wait(400);
  assert.notEqual(await js('document.getElementById("control-instruction").value'), '迟到的转写不应填入', '已取消的迟到转写被拒绝');
  await js('window.swarmTest.setVoiceFinishDelay(0)');

  // 十一、停止随时可用：预览挂起时停止也立即生效，迟到预览不复活票据。
  await js('window.swarmTest.deferNextPreview()');
  await js(`(() => {
    const field = document.getElementById('control-instruction');
    field.value = '挂起中的预览';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('control-preview-natural').click();
  })()`);
  await poll('window.swarmTest.hasDeferredPreview() === true', '停止测试预览挂起');
  assert.equal(await js('document.getElementById("control-stop").disabled'), false, '常驻停止绝不置灰');
  assert.equal(await js('document.getElementById("control-stop-panel").disabled'), false, '面板内停止绝不置灰');
  await js('document.getElementById("control-stop-panel").click()');
  await poll('document.getElementById("control-flow-state").dataset.flow === "stopped"', '停止状态已停止');
  assert.equal(await js('document.getElementById("control-flow-state").textContent'), '已停止');
  await js('window.swarmTest.resolveDeferredPreview()');
  await wait(250);
  assert.equal(await js('document.getElementById("control-flow-state").dataset.flow'), 'stopped', '停止后迟到预览不得改状态');
  assert.equal(await js('document.getElementById("control-apply").disabled'), true);

  // 十二、智能模式：全屏图发给模型的明确提示 + 强制确认不可取消勾选。
  await js('document.querySelector("[data-control-mode=smart]").click()');
  await poll('document.querySelector("[data-control-pane=smart]").hidden === false', '智能模式面板打开');
  assert.match(await js('document.getElementById("control-pilot-privacy").textContent'), /全屏.*模型|模型.*全屏/);
  assert.match(await js('document.getElementById("control-pilot-privacy").textContent'), /全屏图将发给模型/);
  assert.match(await js('document.getElementById("control-pilot-privacy").textContent'), /发给模型|发送给模型/);
  assert.equal(await js('document.getElementById("control-pilot-confirm").checked'), true);
  assert.equal(await js('document.getElementById("control-pilot-confirm").disabled'), true, '强制确认勾选框锁定');
  await js(`(() => {
    const c = document.getElementById('control-pilot-confirm');
    c.checked = false;
    c.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(200);
  assert.equal(await js('document.getElementById("control-pilot-confirm").checked'), true, '尝试取消强制确认被恢复');
  assert.equal((await calls()).filter((c) => c.api === 'pilot' && c.op === 'config' && c.req.confirmEach === false).length, 0, '绝不向后台发送关闭确认');
  await js('document.querySelector("[data-control-mode=natural]").click()');

  // 十三、宠物按钮与意图联动。
  await js('document.getElementById("control-pet").click()');
  await poll('window.swarmTest.petVisible() === true', '唤出 Neral 娘');
  await js('window.swarmTest.petIntent("desktop")');
  assert.equal(await js('document.getElementById("control-panel").open'), true);
  await js('window.swarmTest.petIntent("voice")');
  await poll('document.querySelector("[data-control-mode=natural]").classList.contains("is-active")', '宠物语音切页');
  assert.match(await js('document.getElementById("control-voice-status").textContent'), /按住/);
  await js('window.swarmTest.petIntent("stop")');
  await poll('document.getElementById("control-flow-state").dataset.flow === "stopped"', '宠物 stop 意图已停止');

  // 十四、小窗布局。
  win.setMinimumSize(360, 420);
  win.setSize(480, 640);
  await wait(500);
  const metrics = await js(`(() => {
    const panel = document.getElementById('control-panel');
    const rect = panel.getBoundingClientRect();
    const body = panel.querySelector('.control-body');
    const grid = getComputedStyle(panel.querySelector('.control-controls')).gridTemplateColumns;
    return {
      iw: innerWidth, ih: innerHeight,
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

  // 十五、关闭面板与 aria 状态。
  await js('document.querySelector("[data-control-close]").click()');
  await poll('document.getElementById("control-panel").open === false', '面板关闭');
  assert.equal(await js('document.getElementById("control-toggle").getAttribute("aria-expanded")'), 'false');
  console.log('PASS P1.3 isolated control UI smoke (mock bridge), no real microphone, no screenshots, no network, no user windows');
}

app.whenReady().then(run).then(() => 0, (error) => {
  console.error(error);
  return 1;
}).then(async (code) => {
  await wait(300);
  app.exit(code);
});
