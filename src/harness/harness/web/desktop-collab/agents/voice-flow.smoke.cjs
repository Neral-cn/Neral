'use strict';
// P1.3 精简 UI 冒烟：删掉工作台「桌面操控」弹窗后，只留顶部悬浮球。
// 验证：语音转写只进悬浮球输入框当可编辑草稿（不弹工作台、不自动执行）；
// 草稿回车 / 打字提交才走模型执行，且授权整次任务；拒绝授权或停止绝不执行；统一 stop 作废迟到结果。
// 隔离运行：不开麦、不截用户屏、不发网络、不注册系统全局热键（全部注入替身）。
// 运行：node <主仓 electron>/cli.js <本文件路径> [<app.asar 或 agents/window.cjs>]
const { app, BrowserWindow, session, dialog } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const results = [];
const record = (status, name, detail) => {
  results.push({ status, name });
  console.log(status.padEnd(4) + ' ' + name + ' | ' + detail);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error('超时等待：' + label);
}
setTimeout(() => { console.error('SMOKE FAIL: 120 秒硬超时'); process.exit(1); }, 120_000).unref();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-ball-only-'));
app.setPath('userData', path.join(tmp, 'profile'));
app.setPath('cache', path.join(tmp, 'cache'));
app.setPath('appData', path.join(tmp, 'appdata'));
app.on('window-all-closed', () => {});
for (const key of Object.keys(process.env)) if (key.startsWith('NERAL_PILOT_')) delete process.env[key];

const archive = process.argv.find((arg) => arg.endsWith('app.asar'));
const entry = archive ? path.resolve(archive, 'agents', 'window.cjs')
  : path.resolve(process.argv.find((arg) => arg.endsWith('window.cjs')) || path.join(__dirname, 'window.cjs'));
console.log('[ball-only] ' + entry);
const pageUrl = pathToFileURL(path.join(path.dirname(entry), 'index.html')).href;

const voice = {
  calls: [], startHandlers: [], finishHandlers: [],
  async handle(req) {
    const op = req && req.op;
    voice.calls.push(op);
    if (op === 'start') return voice.startHandlers.length ? voice.startHandlers.shift()() : { ok: true, listening: true };
    if (op === 'cancel') return { ok: true, stopped: true };
    if (op === 'status') return { ok: true, listening: false };
    if (op === 'finish') {
      const next = voice.finishHandlers.length ? voice.finishHandlers.shift() : { ok: true, text: '默认草稿' };
      return typeof next === 'function' ? next() : next;
    }
    return { ok: false, error: '未知语音操作' };
  },
  dispose() {},
};
const desktop = {
  ops: [],
  async handle(req) { desktop.ops.push(req && req.op); return { ok: true }; },
  dispose() {},
};
const companion = {
  states: [],
  state(name) { companion.states.push(name); return true; },
  async handle() { return { ok: true, visible: false }; },
  dispose() {},
};
const shortcuts = new Map();
const fakeGlobalShortcut = {
  register(key, cb) { if (shortcuts.has(key)) return false; shortcuts.set(key, cb); return true; },
  unregister(key) { shortcuts.delete(key); },
  unregisterAll() { shortcuts.clear(); },
};
const pressHotkey = (key) => shortcuts.get(key)?.();

let modelCalls = 0;
let holdModel = null;
const pilotProvider = { name: 'fake-model', model: 'fake-vision', async complete() { modelCalls += 1; return holdModel ? new Promise((resolve) => { holdModel.resolve = resolve; }) : 'done "已完成草稿任务"'; } };
const pilotOps = [];
const fakeInvoke = async (payload) => {
  pilotOps.push(payload.op);
  return payload.op === 'capture' ? { ok: true, width: 100, height: 100, mime: 'image/jpeg', data: 'AAAA' } : { ok: true };
};
const dialogs = [];
let dialogReplies = [];
dialog.showMessageBox = async (...args) => {
  const opts = args[args.length - 1] || {};
  dialogs.push(opts);
  return dialogReplies.length ? dialogReplies.shift() : { response: 0 };
};
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });

const netAttempts = [], permRequests = [];
function guardSession(ses) {
  ses.webRequest.onBeforeRequest((details, cb) => {
    if (/^(https?|ws|wss):/i.test(details.url)) { netAttempts.push(details.url); cb({ cancel: true }); return; }
    cb({});
  });
  ses.setPermissionRequestHandler((_wc, permission, cb) => { permRequests.push(permission); cb(false); });
  ses.setPermissionCheckHandler(() => false);
}

(async () => {
  let bench = null;
  try {
    await app.whenReady();
    guardSession(session.defaultSession);
    guardSession(session.fromPartition('neral-local-agents'));
    guardSession(session.fromPartition('neral-overlay'));

    const { createWorkbench } = require(path.resolve(entry));
    bench = createWorkbench(path.join(tmp, 'agents'), undefined, {
      voice, desktop, companion, globalShortcut: fakeGlobalShortcut,
      pilotOptions: { provider: pilotProvider, invoke: fakeInvoke },
    });
    bench.show();

    const workbenchWin = await until(() => {
      const w = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed() && item.webContents.getURL() === pageUrl);
      return w && !w.webContents.isLoading() ? w : null;
    }, '工作台加载');
    const ovWin = await until(() => BrowserWindow.getAllWindows().find((item) => item !== workbenchWin && !item.isDestroyed() && item.webContents.getURL().includes('overlay.html')), '悬浮球窗口');
    await until(() => ovWin.webContents.executeJavaScript('Boolean(document.getElementById("prompt")) && document.getElementById("prompt").value === "" || Boolean(document.getElementById("prompt"))'), '悬浮球就绪');
    const wbJs = (code) => workbenchWin.webContents.executeJavaScript(code);
    const ovJs = (code) => ovWin.webContents.executeJavaScript(code);
    const ovDraftState = () => ovJs(`({
      open: document.getElementById('root').dataset.open,
      value: document.getElementById('prompt').value,
      status: document.getElementById('status').textContent,
      tone: document.getElementById('status').dataset.tone || '',
      editable: !document.getElementById('prompt').disabled && !document.getElementById('prompt').readOnly,
    })`);
    await sleep(300);

    // 1) 工作台不再存在「桌面操控」弹窗与入口按钮。
    const leftover = await wbJs('Boolean(document.querySelector("#control-panel, #control-toggle, #control-stop"))');
    record(leftover === false && (await wbJs('typeof window.neralAgents.pilot')) === 'function' ? 'PASS' : 'FAIL',
      'control-popup-removed-from-workbench', JSON.stringify({ leftoverControlDom: leftover }));

    // 1b) 主界面入口 bench.openOverlay()：展开悬浮球并聚焦输入框，不打开工作台窗口。
    workbenchWin.hide();
    const openRet = bench.openOverlay();
    await until(async () => (await ovDraftState()).open === 'true' && ovWin.isVisible(), 'openOverlay 展开悬浮球');
    await sleep(100);
    const focused = await ovJs('document.activeElement && document.activeElement.id');
    record(openRet === true && focused === 'prompt' && !workbenchWin.isVisible() ? 'PASS' : 'FAIL',
      'main-entry-openOverlay-expands-ball-only', JSON.stringify({ openRet, focused, workbenchVisible: workbenchWin.isVisible() }));

    // 2) 全局说话热键转写：填入悬浮球可编辑草稿、不弹工作台、不执行。
    workbenchWin.hide();
    const hk = await wbJs('window.neralAgents.pilot({ op: "config", hotkey: true })');
    void hk;
    // 开启热键后工作台隐藏不影响悬浮球草稿。
    voice.finishHandlers.push({ ok: true, text: '把标题改成春游计划' });
    pressHotkey('Control+Alt+Space');
    await sleep(120);
    pressHotkey('Control+Alt+Space');
    await until(async () => (await ovDraftState()).value === '把标题改成春游计划', '热键语音填入悬浮球草稿');
    const s1 = await ovDraftState();
    record(s1.open === 'true' && s1.value === '把标题改成春游计划' && s1.editable && !workbenchWin.isVisible() && pilotOps.length === 0 && modelCalls === 0
      ? 'PASS' : 'FAIL', 'hotkey-voice-draft-in-ball-no-run', JSON.stringify({ ...s1, workbenchVisible: workbenchWin.isVisible(), pilotOps, modelCalls }));

    // 3) 草稿可人工修改，未回车前始终不执行。
    await ovJs(`(() => { const p = document.getElementById('prompt'); p.value = '改成春游两天'; p.dispatchEvent(new Event('input')); return true; })()`);
    await sleep(500);
    const s2 = await ovDraftState();
    record(s2.value === '改成春游两天' && s2.editable && pilotOps.length === 0 && modelCalls === 0 ? 'PASS' : 'FAIL',
      'ball-draft-user-edit-no-autorun', JSON.stringify({ value: s2.value, pilotOps }));

    // 4) 悬浮球按住说话（真实 DOM 事件）同样只进草稿。
    voice.finishHandlers.push({ ok: true, text: '悬浮球语音草稿测试' });
    const startsBefore = voice.calls.filter((op) => op === 'start').length;
    await ovJs(`(() => {
      const mic = document.getElementById('mic');
      mic.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
      return true;
    })()`);
    await until(() => voice.calls.filter((op) => op === 'start').length > startsBefore, '悬浮球开始说话');
    await ovJs(`(() => {
      document.getElementById('mic').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
      return true;
    })()`);
    await until(async () => (await ovDraftState()).value === '悬浮球语音草稿测试', '悬浮球语音草稿填入');
    record((await ovDraftState()).value === '悬浮球语音草稿测试' && pilotOps.length === 0 && modelCalls === 0 ? 'PASS' : 'FAIL',
      'mic-voice-draft-in-ball-no-run', JSON.stringify({ pilotOps }));

    // 4b) 模拟冷启动：用户先松手，再收到 start 回复，只能排队一次 finish。
    const micEvents = (...names) => ovJs(`(() => {
      for (const name of ${JSON.stringify(names)}) {
        document.getElementById('mic').dispatchEvent(new PointerEvent(name, { bubbles: true, button: 0, pointerId: 2 }));
      }
    })()`);
    let releaseStart;
    const fastFrom = voice.calls.length;
    voice.startHandlers.push(() => new Promise((resolve) => { releaseStart = resolve; }));
    voice.finishHandlers.push({ ok: true, text: '快速松开的草稿' });
    await micEvents('pointerdown', 'pointerup', 'lostpointercapture', 'pointerup');
    await until(() => releaseStart, '等待冷启动');
    await ovJs('window.neralOverlay.action("ignore", true)'); // 等待前面的 IPC 送达
    const waited = voice.calls.slice(fastFrom).join() === 'start';
    releaseStart({ ok: true, listening: true });
    await until(async () => (await ovDraftState()).value === '快速松开的草稿', '等待快按草稿');
    record(waited && voice.calls.slice(fastFrom).join() === 'start,finish' && !modelCalls ? 'PASS' : 'FAIL',
      'mic-release-waits-for-start-once', JSON.stringify(voice.calls.slice(fastFrom)));

    // 4c) 取消正在启动的录音后立即再按。旧 start 迟到不得结束新录音或覆写草稿。
    let lateStart;
    const cancelFrom = voice.calls.length;
    voice.startHandlers.push(() => new Promise((resolve) => { lateStart = resolve; }));
    await micEvents('pointerdown', 'pointercancel', 'pointerup');
    await until(() => lateStart && voice.calls.slice(cancelFrom).includes('cancel'), '取消启动中的录音');
    voice.finishHandlers.push({ ok: true, text: '重新按住后的草稿' });
    await micEvents('pointerdown');
    await until(() => ovJs('document.getElementById("mic").dataset.listening === "true"'), '新录音就绪');
    lateStart({ ok: true, listening: true });
    await micEvents('pointerup');
    await until(async () => (await ovDraftState()).value === '重新按住后的草稿', '新录音未被旧请求打断');
    record(voice.calls.slice(cancelFrom).join() === 'start,cancel,start,finish' && !modelCalls ? 'PASS' : 'FAIL',
      'mic-cancel-discards-stale-start', JSON.stringify(voice.calls.slice(cancelFrom)));

    // 4d) 启动失败不得发 finish，也不能把机读码当错误文案显示。
    const errorFrom = voice.calls.length;
    voice.startHandlers.push(() => ({ ok: false, error: 'voice_timeout', message: '语音服务没有响应，请重试' }));
    await micEvents('pointerdown', 'pointerup');
    await until(async () => (await ovDraftState()).tone === 'error', '显示启动失败');
    const startError = await ovDraftState();
    record(voice.calls.slice(errorFrom).join() === 'start' && startError.status.includes('没有响应') &&
      startError.value === '重新按住后的草稿' && !modelCalls ? 'PASS' : 'FAIL',
      'mic-start-error-preserves-draft', JSON.stringify(startError));

    // 5) 识别失败在悬浮球显示错误，不弹窗不执行。
    voice.finishHandlers.push({ ok: false, error: 'recognize_timeout', message: '麦克风识别超时' });
    pressHotkey('Control+Alt+Space');
    await sleep(120);
    pressHotkey('Control+Alt+Space');
    await until(async () => (await ovDraftState()).status.includes('识别超时'), '悬浮球显示语音错误');
    const sErr = await ovDraftState();
    record(sErr.status.includes('识别超时') && pilotOps.length === 0 && companion.states.includes('blocked') ? 'PASS' : 'FAIL',
      'voice-error-on-ball', JSON.stringify({ status: sErr.status, tone: sErr.tone }));

    // 6) 统一 stop：取消 voice/desktop/pilot，迟到的转写不覆盖草稿。
    await ovJs('window.neralOverlay.action("stop")');
    const cancelsBefore = voice.calls.filter((op) => op === 'cancel').length;
    const stopsBefore = desktop.ops.filter((op) => op === 'stop').length;
    let releaseLate;
    voice.finishHandlers.push(() => new Promise((resolve) => { releaseLate = resolve; }));
    await ovJs('window.neralOverlay.action("voice-start")');
    const finPromise = ovJs('window.neralOverlay.action("voice-finish")');
    await sleep(60);
    await ovJs('window.neralOverlay.action("stop")');
    releaseLate({ ok: true, text: '迟到草稿不应填入' });
    await finPromise;
    await sleep(300);
    const sStop = await ovDraftState();
    record(sStop.value !== '迟到草稿不应填入' && voice.calls.filter((op) => op === 'cancel').length > cancelsBefore
      && desktop.ops.filter((op) => op === 'stop').length > stopsBefore && companion.states.at(-1) === 'idle'
      ? 'PASS' : 'FAIL', 'stop-unified-drops-late-transcript', JSON.stringify({ value: sStop.value, lastPet: companion.states.at(-1) }));

    // 7) 悬浮球草稿回车提交 → 授权整次任务（summary 完整含指令）→ 模型执行完成。
    const instruction = '【隐私说明测试】点击测试按钮，核对完整授权说明。' + '补充说明文字。'.repeat(20);
    await ovJs(`(() => { document.getElementById('prompt').value = ${JSON.stringify(instruction)}; return true; })()`);
    dialogReplies.push({ response: 1 });
    await ovJs(`document.getElementById('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
    await until(async () => (await ovDraftState()).status.startsWith('完成'), '悬浮球任务完成');
    const sRun = await ovDraftState();
    const dlg = dialogs[0];
    record(Boolean(sRun.status.includes('已完成草稿任务') && dlg && /整次任务|完整任务/.test(dlg.message)
      && dlg.detail.includes('将在本机执行：' + instruction) && pilotOps.includes('capture') && modelCalls === 1)
      ? 'PASS' : 'FAIL', 'ball-submit-confirm-then-run', JSON.stringify({ status: sRun.status, detailHasInstruction: dlg && dlg.detail.includes(instruction) }));

    // 7b) 安全回归：任务运行中收到入口展开与语音草稿，停止按钮绝不能被藏起来。
    holdModel = {};
    await ovJs(`document.getElementById('prompt').value = '慢任务运行中保护停止按钮'`);
    dialogReplies.push({ response: 1 });
    await ovJs(`document.getElementById('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
    await until(() => modelCalls === 2 && holdModel.resolve, '慢模型调用开始');
    await until(() => ovJs('!document.getElementById("stop").hidden'), '停止按钮已显示');
    bench.openOverlay(); // 触发 overlay-focus
    // 运行中触发一次语音草稿（启动后立即结束说话 → overlay-draft）
    voice.finishHandlers.push({ ok: true, text: '运行中到达的语音草稿' });
    pressHotkey('Control+Alt+Space');
    await sleep(100);
    pressHotkey('Control+Alt+Space');
    await sleep(300);
    const duringRun = await ovJs(`({ running: document.getElementById('root').dataset.state, stopHidden: document.getElementById('stop').hidden, status: document.getElementById('status').textContent })`);
    await ovJs('window.neralOverlay.action("stop")'); // 真正停止后停止按钮才可收起
    holdModel.resolve('done "停止后不应执行的动作"');
    holdModel = null;
    await until(async () => (await ovJs('document.getElementById("root").dataset.state')) === 'idle', '真正停止后悬浮球回到 idle');
    const afterRealStop = await ovJs('document.getElementById("root").dataset.state');
    record(duringRun.running === 'running' && duringRun.stopHidden === false && afterRealStop === 'idle' ? 'PASS' : 'FAIL',
      'running-keeps-stop-button-visible', JSON.stringify({ duringRun, afterRealStop }));
    await sleep(200);

    // 8) 拒绝授权绝不执行，pilotConfirmEach 关不掉。
    const opsBefore = pilotOps.length;
    dialogReplies.push({ response: 0 });
    await ovJs(`document.getElementById('prompt').value = '再执行一次'`);
    await ovJs(`document.getElementById('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
    await sleep(300);
    const cfgOff = await wbJs('window.neralAgents.pilot({ op: "config", confirmEach: false })');
    record(pilotOps.length === opsBefore && modelCalls === 2 && dialogs.length === 3 && cfgOff.confirmEach === true ? 'PASS' : 'FAIL',
      'ball-deny-blocks-and-confirm-forced', JSON.stringify({ pilotOps, dialogCount: dialogs.length, confirmEach: cfgOff.confirmEach }));

    // 9) 零网络、零媒体权限、桌宠六种状态同步齐。
    record(netAttempts.length === 0 && !permRequests.includes('media') ? 'PASS' : 'FAIL', 'no-network-no-mic', JSON.stringify({ netAttempts, permRequests }));
    const missing = ['listen', 'think', 'wait', 'done', 'blocked', 'idle'].filter((name) => !companion.states.includes(name));
    record(missing.length === 0 ? 'PASS' : 'FAIL', 'pet-states-synced', JSON.stringify({ missing, states: [...new Set(companion.states)] }));

    await bench.dispose();
    bench = null;
  } catch (error) {
    record('FAIL', 'smoke-exception', String(error && error.stack ? error.stack : error));
    try { await bench?.dispose(); } catch { /* 已释放 */ }
  }
  const fail = results.filter((item) => item.status === 'FAIL').length;
  console.log(`[ball-only] ${results.filter((item) => item.status === 'PASS').length} PASS / ${fail} FAIL`);
  setTimeout(() => app.exit(fail ? 1 : 0), 300);
})().catch((error) => { console.error(error); app.exit(1); });
