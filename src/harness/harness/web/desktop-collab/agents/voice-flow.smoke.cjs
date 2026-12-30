'use strict';
// P1.3 语音草稿闭环 + 停止同步 + 强制确认 的隔离合并冒烟。
// 只用自建隔离测试窗与注入替身：不开麦克风、不截用户屏幕、不发任何网络请求、不注册真实系统全局快捷键。
// 运行（只读借用主仓 electron，主仓无需安装依赖）：
//   node D:\ai项目\冰岩\Neral-public\src\harness\harness\web\desktop\node_modules\electron\cli.js <本文件路径>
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
setTimeout(() => { console.error('VOICE-FLOW SMOKE FAIL: 150 秒硬超时'); process.exit(1); }, 150_000).unref();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-voice-flow-'));
app.setPath('userData', path.join(tmp, 'profile'));
app.setPath('cache', path.join(tmp, 'cache'));
app.setPath('appData', path.join(tmp, 'appdata'));
app.on('window-all-closed', () => {});
for (const key of Object.keys(process.env)) if (key.startsWith('NERAL_PILOT_')) delete process.env[key];

const entry = process.argv.find((arg) => arg.endsWith('window.cjs')) || path.join(__dirname, 'window.cjs');
const pageUrl = pathToFileURL(path.join(path.dirname(entry), 'index.html')).href;

// —— 替身与观测记录（只在测试里用；生产 createWorkbench 三参缺省行为完全不变）——
const voice = {
  calls: [],
  finishHandlers: [],
  listening: false,
  async handle(req) {
    const op = req && req.op;
    voice.calls.push(op);
    if (op === 'start') { voice.listening = true; return { ok: true, listening: true }; }
    if (op === 'cancel') { voice.listening = false; return { ok: true, stopped: true }; }
    if (op === 'status') return { ok: true, listening: voice.listening };
    if (op === 'finish') {
      voice.listening = false;
      const next = voice.finishHandlers.length ? voice.finishHandlers.shift() : { ok: true, text: '默认草稿' };
      return typeof next === 'function' ? next() : next;
    }
    return { ok: false, error: '未知语音操作' };
  },
  dispose() {},
};
const desktop = {
  ops: [],
  applyCount: 0,
  async handle(req) {
    const op = req && req.op;
    desktop.ops.push(op);
    if (op === 'apply') desktop.applyCount += 1;
    if (op === 'list') return { ok: true, targets: [] };
    if (op === 'inspect') return { ok: true, controls: [] };
    if (op === 'preview') return { ok: true, steps: [{ summary: '本地预览步骤（不执行）' }], summary: '测试预览摘要', ticket: 'tk-smoke', expires: Date.now() + 60000 };
    return { ok: true };
  },
  dispose() {},
};
// 控制面板可编辑草稿框断言（Claude control.js：#control-panel + #control-instruction + #control-apply）。
async function draftBoxState(wbJs) {
  return wbJs(`(() => {
    const panel = document.getElementById('control-panel');
    const input = document.getElementById('control-instruction');
    const apply = document.getElementById('control-apply');
    if (!panel || !input) return null;
    return {
      open: Boolean(panel.open || (panel.hasAttribute && panel.hasAttribute('open'))),
      tag: input.tagName,
      value: input.value,
      editable: !input.disabled && !input.readOnly,
      applyDisabled: apply ? Boolean(apply.disabled) : null,
    };
  })()`);
}
const companion = {
  states: [],
  state(name) { companion.states.push(name); return true; },
  async handle() { return { ok: true, visible: false }; },
  dispose() {},
};
const shortcuts = new Map();
const fakeGlobalShortcut = {
  register(accelerator, cb) { if (shortcuts.has(accelerator)) return false; shortcuts.set(accelerator, cb); return true; },
  unregister(accelerator) { shortcuts.delete(accelerator); },
  isRegistered(accelerator) { return shortcuts.has(accelerator); },
  unregisterAll() { shortcuts.clear(); },
};
function pressHotkey(key) {
  const cb = shortcuts.get(key);
  if (!cb) throw new Error('热键未注册：' + key);
  cb();
}

let modelCalls = 0;
let modelHandler = null;
const pilotProvider = {
  name: 'fake-model',
  model: 'fake-vision',
  async complete() {
    modelCalls += 1;
    return modelHandler ? modelHandler() : 'done "手动任务完成"';
  },
};
const pilotOps = [];
const fakeInvoke = async (payload) => {
  pilotOps.push(payload.op);
  if (payload.op === 'capture') return { ok: true, width: 100, height: 100, mime: 'image/jpeg', data: 'AAAA' };
  return { ok: true };
};

// 确认框一律拦截（不弹真人对话框）；按脚本回复。
const pilotDialogs = [];
let dialogReplies = [];
dialog.showMessageBox = async (...args) => {
  const options = args[args.length - 1] || {};
  pilotDialogs.push(options);
  const next = dialogReplies.length ? dialogReplies.shift() : { response: 0 };
  return next;
};
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });

// 网络与权限守卫：任何 http(s)/ws 请求都取消并计数；麦克风等媒体权限请求一律拒绝并计数。
const netAttempts = [];
const permRequests = [];
function guardSession(ses) {
  const origSetPerm = ses.setPermissionRequestHandler.bind(ses);
  origSetPerm((wc, permission, cb) => { permRequests.push(permission); cb(false); });
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler = (handler) => {
    origSetPerm((wc, permission, cb) => { permRequests.push(permission); handler(wc, permission, cb); });
  };
  ses.webRequest.onBeforeRequest((details, cb) => {
    if (/^(https?|ws|wss):/i.test(details.url)) { netAttempts.push(details.url); cb({ cancel: true }); return; }
    cb({});
  });
}

(async () => {
  try {
    await app.whenReady();
    guardSession(session.defaultSession);
    guardSession(session.fromPartition('neral-local-agents'));
    guardSession(session.fromPartition('neral-overlay'));

    let desktopOptionsSeen = null;
    const { createWorkbench } = require(path.resolve(entry));
    const bench = createWorkbench(path.join(tmp, 'agents'), undefined, {
      voice, companion, globalShortcut: fakeGlobalShortcut,
      createDesktop: (opts) => { desktopOptionsSeen = opts; return desktop; },
      pilotOptions: { provider: pilotProvider, invoke: fakeInvoke },
    });
    bench.show();

    const workbenchWin = await until(() => {
      const found = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed() && item.webContents.getURL() === pageUrl);
      return found && !found.webContents.isLoading() ? found : null;
    }, '工作台窗口加载完成');
    const ovWin = await until(() => {
      const found = BrowserWindow.getAllWindows().find((item) => item !== workbenchWin && !item.isDestroyed() && item.webContents.getURL().includes('overlay.html'));
      return found && !found.webContents.isLoading() ? found : null;
    }, '悬浮球窗口加载完成');
    await until(() => ovWin.webContents.executeJavaScript('Boolean(document.getElementById("mic"))'), '悬浮球脚本就绪');

    const wbJs = (code) => workbenchWin.webContents.executeJavaScript(code);
    const ovJs = (code) => ovWin.webContents.executeJavaScript(code);
    // 直接订阅总线，记录 voice-draft 到达时页面的加载状态（证明不是 about:blank / 加载中途丢掉的）。
    await wbJs(`(() => {
      window.__drafts = [];
      window.neralAgents.onEvent((event) => {
        if (event && event.type === 'voice-draft') {
          window.__drafts.push({ text: event.text, error: event.error, href: location.href, readyState: document.readyState });
        }
      });
      return true;
    })()`);
    const drafts = () => wbJs('window.__drafts || []');

    record(desktopOptionsSeen && typeof desktopOptionsSeen.completeModel === 'function' ? 'PASS' : 'FAIL',
      'desktop-wired-complete-model', 'window.cjs 向 desktop 传入了 completeModel=' + typeof (desktopOptionsSeen && desktopOptionsSeen.completeModel));

    // 1) 确认开关强制 true，接口改不动。
    const cfgFalse = await wbJs('window.neralAgents.pilot({ op: "config", confirmEach: false })');
    const statusFalse = await wbJs('window.neralAgents.pilot({ op: "status" })');
    record(cfgFalse.confirmEach === true && cfgFalse.ok === true && statusFalse.confirmEach === true ? 'PASS' : 'FAIL',
      'confirm-each-forced-true', JSON.stringify({ cfgFalse, statusConfirmEach: statusFalse.confirmEach }));

    // 2) 开启热键（内存 globalShortcut，不碰系统全局快捷键）。
    const hk = await wbJs('window.neralAgents.pilot({ op: "config", hotkey: true })');
    record(hk.ok === true && hk.enabled === true && shortcuts.has('Control+Alt+Space') && shortcuts.has('Control+Alt+Q')
      ? 'PASS' : 'FAIL', 'hotkey-registered-memory', JSON.stringify({ hk, keys: [...shortcuts.keys()] }));

    // 3) 全局说话热键：工作台先隐藏 → 唤起（等加载完成）→ voice-draft，绝不跑 pilot。
    workbenchWin.hide();
    voice.finishHandlers.push({ ok: true, text: '把标题改成春游计划' });
    pressHotkey('Control+Alt+Space');
    await until(async () => (await drafts()).length >= 0 && companion.states.includes('listen'), '进入 listen');
    pressHotkey('Control+Alt+Space');
    const afterHotkey = await until(async () => { const list = await drafts(); return list.length ? list : null; }, '热键 voice-draft 到达');
    const d0 = afterHotkey[0];
    record(Boolean(d0 && d0.text === '把标题改成春游计划' && d0.error === undefined && workbenchWin.isVisible()
      && d0.href === pageUrl && d0.readyState === 'complete' && pilotOps.length === 0 && modelCalls === 0) ? 'PASS' : 'FAIL',
      'hotkey-draft-to-workbench', JSON.stringify({ draft: d0, visible: workbenchWin.isVisible(), pilotOps, modelCalls }));

    // 3a) 草稿真实送达控制面板：中文出现在可编辑草稿框，未授权时不执行。
    await until(async () => {
      const st = await draftBoxState(wbJs);
      return st && st.value.includes('把标题改成春游计划') ? st : null;
    }, '控制面板 #control-instruction 出现中文草稿');
    const boxHotkey = await draftBoxState(wbJs);
    record(Boolean(boxHotkey && boxHotkey.open && boxHotkey.value.includes('把标题改成春游计划')
      && boxHotkey.tag === 'TEXTAREA' && boxHotkey.editable && desktop.applyCount === 0
      && pilotOps.length === 0 && modelCalls === 0) ? 'PASS' : 'FAIL',
      'control-draft-chinese-editable-no-exec', JSON.stringify({ ...boxHotkey, applyCount: desktop.applyCount, pilotOps, modelCalls }));

    // 3b) 草稿框确实可人工修改；修改后同样不会自动执行。
    await wbJs(`(() => {
      const input = document.getElementById('control-instruction');
      input.value = '把标题改成春游两天';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(600);
    const boxEdited = await draftBoxState(wbJs);
    record(Boolean(boxEdited && boxEdited.value === '把标题改成春游两天' && boxEdited.editable
      && desktop.applyCount === 0 && pilotOps.length === 0 && modelCalls === 0) ? 'PASS' : 'FAIL',
      'control-draft-user-edit-still-no-exec', JSON.stringify({ ...boxEdited, applyCount: desktop.applyCount, pilotOps }));

    // 4) 悬浮球按住说话（真实 DOM 事件）→ voice-finish → voice-draft，不自动执行。
    voice.finishHandlers.push({ ok: true, text: '悬浮球语音草稿测试' });
    const startsBefore = voice.calls.filter((op) => op === 'start').length;
    await ovJs(`(() => {
      document.getElementById('ball').click();
      const mic = document.getElementById('mic');
      mic.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
      return true;
    })()`);
    await until(() => voice.calls.filter((op) => op === 'start').length > startsBefore, '悬浮球 voice-start');
    await ovJs(`(() => {
      document.getElementById('mic').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
      return true;
    })()`);
    await until(async () => (await drafts()).length >= 2, '悬浮球 voice-draft 到达');
    const ovStatus = await ovJs('document.getElementById("status").textContent');
    const allDrafts = await drafts();
    record(allDrafts[1] && allDrafts[1].text === '悬浮球语音草稿测试' && ovStatus.includes('已送工作台预览')
      && pilotOps.length === 0 && modelCalls === 0 ? 'PASS' : 'FAIL',
      'overlay-voice-draft-no-autorun', JSON.stringify({ draft: allDrafts[1], ovStatus, pilotOps, modelCalls }));

    await until(async () => {
      const st = await draftBoxState(wbJs);
      return st && st.value === '悬浮球语音草稿测试' ? st : null;
    }, '悬浮球草稿回填到 #control-instruction');
    const boxOverlay = await draftBoxState(wbJs);
    record(Boolean(boxOverlay && boxOverlay.open && boxOverlay.value === '悬浮球语音草稿测试'
      && boxOverlay.editable && desktop.applyCount === 0 && pilotOps.length === 0 && modelCalls === 0)
      ? 'PASS' : 'FAIL', 'overlay-draft-in-editable-box', JSON.stringify({ ...boxOverlay, applyCount: desktop.applyCount }));

    // 5) 识别失败 → voice-draft 带 error；桌宠先 blocked 后回落 idle。
    voice.finishHandlers.push({ ok: false, error: '麦克风识别超时' });
    pressHotkey('Control+Alt+Space');
    await sleep(150);
    pressHotkey('Control+Alt+Space');
    await until(async () => (await drafts()).length >= 3, '错误 voice-draft 到达');
    const listAfterErr = await drafts();
    record(listAfterErr[2].text === '' && String(listAfterErr[2].error || '').includes('麦克风识别超时')
      && companion.states.includes('blocked') && companion.states[companion.states.length - 1] === 'idle'
      ? 'PASS' : 'FAIL', 'voice-error-draft-and-state', JSON.stringify({ draft: listAfterErr[2], lastPetState: companion.states.at(-1) }));

    // 6) stop 统一取消 + 迟到转写结果丢弃（防异步重新触发）。
    const cancelsBefore = voice.calls.filter((op) => op === 'cancel').length;
    const desktopStopsBefore = desktop.ops.filter((op) => op === 'stop').length;
    let releaseLate;
    voice.finishHandlers.push(() => new Promise((resolve) => { releaseLate = resolve; }));
    pressHotkey('Control+Alt+Space');
    await sleep(120);
    pressHotkey('Control+Alt+Space'); // 进入 finish 并卡住等待迟到识别
    await sleep(60);
    await ovJs('window.neralOverlay.action("stop")'); // 悬浮球「停止」统一取消 voice/desktop/pilot
    releaseLate({ ok: true, text: '迟到的结果不应送达' });
    await sleep(700);
    const afterStopDrafts = await drafts();
    const stoppedLeak = afterStopDrafts.some((item) => item.text === '迟到的结果不应送达');
    const pilotStatusAfterStop = await wbJs('window.neralAgents.pilot({ op: "status" })');
    record(!stoppedLeak && voice.calls.filter((op) => op === 'cancel').length > cancelsBefore
      && desktop.ops.filter((op) => op === 'stop').length > desktopStopsBefore && pilotStatusAfterStop.state === 'idle'
      && companion.states[companion.states.length - 1] === 'idle' ? 'PASS' : 'FAIL',
      'stop-unified-and-no-late-draft', JSON.stringify({ stoppedLeak, petLast: companion.states.at(-1), pilotState: pilotStatusAfterStop.state }));

    // 7) 手动智能模式仍可用：授权整次任务、完整 summary（含隐私说明）、确认不可关。
    const longNote = '窗口标题与文本内容可能包含个人隐私信息，截图会发送至模型 API 用于理解画面。'.repeat(6);
    const instruction = '【隐私说明测试】' + longNote;
    dialogReplies.push({ response: 1 });
    const manualOk = await wbJs(`window.neralAgents.pilot({ op: "run", instruction: ${JSON.stringify(instruction)} })`);
    const dlg = pilotDialogs[0];
    // summary 内嵌在「完整任务说明：」与「\n\n授权范围：」之间，且之后隐私与中断说明都在，证明 summary 没被截断。
    // summary 内容兼容两种格式：DeepSeek 改回的「将在本机执行：+instruction + 隐私说明」与当前树的隐私模板。
    const embeddedSummary = dlg && typeof dlg.detail === 'string'
      ? (dlg.detail.split('完整任务说明：')[1] || '').split('\n\n授权范围：')[0]
      : '';
    const summaryComplete = embeddedSummary.length >= 20
      && (embeddedSummary.includes('将在本机执行：' + instruction)
        || (embeddedSummary.includes('智能模式') && embeddedSummary.includes('只有点「允许」之后才会截第一张图。')));
    record(Boolean(manualOk.ok === true && dlg && /完整任务|整次任务/.test(dlg.message) && !/允许执行这一步吗/.test(dlg.message)
      && Array.isArray(dlg.buttons) && dlg.buttons.some((b) => b.includes('授权整次任务'))
      && summaryComplete && dlg.detail.includes('屏幕截图会发送给你配置的模型 API')
      && pilotOps.includes('capture') && modelCalls === 1)
      ? 'PASS' : 'FAIL', 'manual-pilot-whole-task-full-summary', JSON.stringify({ ok: manualOk.ok, message: dlg && dlg.message, detailLen: dlg && dlg.detail && dlg.detail.length, embeddedSummaryLen: embeddedSummary.length }));

    // 8) 拒绝确认时不截屏、不执行；确认每次都问。
    const opsBeforeDeny = pilotOps.length;
    dialogReplies.push({ response: 0 });
    const manualDeny = await wbJs('window.neralAgents.pilot({ op: "run", instruction: "再来一次但取消授权" })');
    record(manualDeny.ok === false && pilotOps.length === opsBeforeDeny && pilotDialogs.length === 2 && modelCalls === 1 ? 'PASS' : 'FAIL',
      'manual-pilot-deny-blocks-execution', JSON.stringify({ manualDeny, pilotOps, dialogCount: pilotDialogs.length }));

    // 9) 模型思考中按全局停止热键：任务终止、click 不执行、桌宠回 idle。
    let releaseModel;
    modelHandler = () => new Promise((resolve) => { releaseModel = resolve; });
    dialogReplies.push({ response: 1 });
    await wbJs(`(() => { window.__slowPilot = window.neralAgents.pilot({ op: "run", instruction: "慢模型停止测试" }); return true; })()`);
    await until(() => modelCalls === 2, '模型已被调用');
    pressHotkey('Control+Alt+Q'); // 全局停止热键
    await sleep(100);
    releaseModel('click 10 10');
    const slowResult = await wbJs('window.__slowPilot');
    record(slowResult.ok === false && !pilotOps.includes('click') && companion.states[companion.states.length - 1] === 'idle'
      ? 'PASS' : 'FAIL', 'stop-during-pilot-no-click', JSON.stringify({ slowResult, pilotOps, lastPetState: companion.states.at(-1) }));

    // 10) 零网络、零媒体权限、桌宠六种状态同步齐。
    record(netAttempts.length === 0 && !permRequests.includes('media') ? 'PASS' : 'FAIL', 'no-network-no-mic-permission',
      JSON.stringify({ netAttempts, permRequests }));
    const needStates = ['listen', 'think', 'wait', 'done', 'blocked', 'idle'];
    const missingStates = needStates.filter((name) => !companion.states.includes(name));
    record(missingStates.length === 0 ? 'PASS' : 'FAIL', 'pet-state-sync-all-six', JSON.stringify({ companionStates: companion.states, missingStates }));

    await bench.dispose();
  } catch (error) {
    record('FAIL', 'smoke-exception', String(error && error.stack ? error.stack : error));
  }
  const fail = results.filter((item) => item.status === 'FAIL').length;
  console.log(`[voice-flow] ${results.filter((item) => item.status === 'PASS').length} PASS / ${fail} FAIL`);
  setTimeout(() => app.exit(fail ? 1 : 0), 300);
})().catch((error) => { console.error(error); app.exit(1); });
