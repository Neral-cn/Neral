'use strict';
// Freefall 接入（Neral 侧）。只做两件事：
//   1. 探测本机真实控制通道：按 Freefall 公开的 v1 协议在 loopback 上做一次 dry-run 握手，
//      不发送画面、不建任务、不申请模型调用，握手完立即断开。
//   2. 在自建的专用窗口里做滚动 / 停止 / 失焦撤权自检；注入只作用于该窗口。
// 不安装任何东西、不读屏、不调用任何系统级输入注入接口、不操作真实桌面。

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const HOST = '127.0.0.1';
const PORT = 8765;
const ENDPOINT = `ws://${HOST}:${PORT}/v1/session`;
const PROTOCOL = 'v1';
const CLIENT_NAME = 'neral-collab';
const PROBE_TIMEOUT_MS = 800;
const SCROLL_STEP_PX = 240;
const LOAD_POLL_MS = 25;
const LOAD_TIMEOUT_MS = 1500;
// 只允许 dry-run：background/drive/guide 都不进入，本模块从不发送真实输入。
const ALLOWED_MODES = Object.freeze(['dry-run']);

const PAGE = '<!doctype html><meta charset="utf-8"><title>Freefall 滚动自检</title>'
  + '<style>html,body{margin:0;background:#f7f3ee;color:#443644;font:13px/1.6 sans-serif}'
  + '#pad{height:4000px;padding:12px}</style><div id="pad">Neral · Freefall 滚动自检窗口，测试结束会自动关闭。</div>';

function result(available, running, detail) {
  return { available: Boolean(available), running: Boolean(running), detail: String(detail) };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function errorText(error) {
  if (!error) return '未知错误';
  const message = typeof error === 'string' ? error : error.message;
  return String(message || error).slice(0, 200);
}

function defaultProbePort(host, port, timeoutMs) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function defaultCreateWindow() {
  let electron = null;
  try {
    electron = require('electron');
  } catch {
    return null;
  }
  const { app, BrowserWindow } = electron || {};
  if (!app || !BrowserWindow || typeof app.isReady !== 'function' || !app.isReady()) return null;
  const win = new BrowserWindow({
    width: 320,
    height: 200,
    show: true,
    frame: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    title: 'Freefall 滚动自检（自动关闭）',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE)).catch(() => {});
  return win;
}

/**
 * 同步返回 { status, test, stop }，三者都可 await，结果均为 { available, running, detail }。
 * options 仅用于测试注入，正式调用 createFreefall() 即可。
 */
function createFreefall(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : PROBE_TIMEOUT_MS;
  const probePort = options.probePort || defaultProbePort;
  const createWindow = options.createWindow || defaultCreateWindow;
  const exists = options.exists || (target => { try { return fs.existsSync(target); } catch { return false; } });
  const wait = options.sleep || sleep;
  const socketImpl = () => (Object.hasOwn(options, 'WebSocketImpl') ? options.WebSocketImpl : globalThis.WebSocket);

  const state = { running: false, aborted: false, revoked: false, socket: null, window: null, lastAvailable: false };

  function installRoot() {
    const candidates = [
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Freefall'),
      env.ProgramFiles && path.join(env.ProgramFiles, 'Freefall'),
      env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Freefall'),
    ].filter(Boolean);
    for (const candidate of candidates) if (exists(candidate)) return candidate;
    return null;
  }

  function installText() {
    const root = installRoot();
    return root ? `本机检测到 Freefall 安装目录 ${root}。` : '本机未检测到 Freefall 安装目录。';
  }

  function blockedReason() {
    const parts = [];
    if (platform !== 'win32') parts.push('Freefall 的 Windows 客户端是独立的 Rust 程序（freefall-windows），当前平台不是 Windows。');
    else parts.push('Freefall 的 Windows 端仍是预览版、MSI 未签名，Neral 不自动安装，需要用户自行安装并在 Freefall 中授权。');
    parts.push('Neral 只做 dry-run 握手，不读屏、不建任务、不发送真实输入。');
    return parts.join('');
  }

  async function status() {
    if (state.running) {
      state.lastAvailable = true;
      return result(true, true, '自检进行中：只在专用测试窗口内滚动，可随时 stop()。');
    }
    if (!socketImpl()) {
      return result(false, false, '当前运行时不支持 WebSocket，无法连接 Freefall 控制通道（需要 Node 22+ 或 Electron 主进程）。' + installText());
    }
    let listening = false;
    try {
      listening = await probePort(HOST, PORT, timeoutMs);
    } catch {
      listening = false;
    }
    if (!listening) {
      return result(false, false, `未检测到 Freefall 控制通道 ${ENDPOINT}（${PROTOCOL}）：本机没有正在监听的 Freefall 脑端。${installText()}${blockedReason()}`);
    }
    return result(true, false, `${ENDPOINT} 正在监听（${PROTOCOL}）。该结果只表示端口可达，握手与授权状态请用 test() 确认。`);
  }

  function handshake() {
    return new Promise(resolve => {
      const Impl = socketImpl();
      if (!Impl) return resolve({ ok: false, detail: '运行时不支持 WebSocket' });
      let socket = null;
      let settled = false;
      let timer = null;
      const done = (value, close) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (close !== false && socket) {
          try { socket.close(); } catch { /* 已断开 */ }
        }
        if (state.socket === socket) state.socket = null;
        resolve(value);
      };
      try {
        socket = new Impl(ENDPOINT);
      } catch (error) {
        return resolve({ ok: false, detail: '连接失败：' + errorText(error) });
      }
      state.socket = socket;
      timer = setTimeout(() => done({ ok: false, detail: `握手超时（${timeoutMs}ms）` }), timeoutMs);

      socket.onopen = () => {
        // 只声明 dry-run：脑端据此规划事件但不落任何输入，且我们不发画面帧。
        const frame = {
          type: 'session.create',
          id: 'neral-status-1',
          session: null,
          ts: Date.now(),
          data: {
            client: CLIENT_NAME,
            mode: ALLOWED_MODES[0],
            modes: [...ALLOWED_MODES],
            platform: 'windows',
            capabilities: [],
            app_notes: false,
            confirmations: false,
          },
        };
        try {
          socket.send(JSON.stringify(frame));
        } catch (error) {
          done({ ok: false, detail: '握手帧发送失败：' + errorText(error) });
        }
      };
      socket.onmessage = event => {
        let message = null;
        try {
          message = JSON.parse(typeof event.data === 'string' ? event.data : '');
        } catch {
          return;
        }
        if (!message || typeof message !== 'object') return;
        if (message.type === 'session.created') {
          const data = message.data;
          if (!data || typeof data.session !== 'string' || !data.session || typeof data.brain !== 'string') {
            return done({ ok: false, detail: '脑端 session.created 字段不符，放弃接入' });
          }
          const provider = typeof data.provider === 'string' && data.provider ? `，provider ${data.provider}` : '';
          return done({ ok: true, detail: `已按 ${PROTOCOL} 完成 dry-run 握手（brain ${data.brain}${provider}），未发送画面、未建任务` });
        }
        if (message.type === 'error') {
          const text = message.data && (message.data.message || message.data.code);
          return done({ ok: false, detail: '脑端拒绝握手：' + (typeof text === 'string' ? text : '未知错误') });
        }
      };
      socket.onerror = () => done({ ok: false, detail: '控制通道连接出错' });
      socket.onclose = () => done({ ok: false, detail: '控制通道在握手完成前被关闭' }, false);
    });
  }

  async function readScrollY(win) {
    try {
      const value = await win.webContents.executeJavaScript('Math.round(window.scrollY) || 0');
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  async function waitLoaded(win) {
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (state.aborted || win.isDestroyed?.()) return false;
      try {
        if (await win.webContents.executeJavaScript('document.readyState') === 'complete') return true;
      } catch { /* 页面还没准备好 */ }
      await wait(LOAD_POLL_MS);
    }
    return false;
  }

  // 唯一的注入点：只对传入的专用窗口发一条滚轮事件。失焦撤销后一律拒绝，不换窗口重试。
  function injectWheel(win) {
    if (state.aborted) throw new Error('已停止');
    if (state.revoked) throw new Error('窗口失焦，注入权限已撤销');
    win.webContents.sendInputEvent({
      type: 'mouseWheel', x: 40, y: 40, deltaX: 0, deltaY: -SCROLL_STEP_PX, canScroll: true,
    });
  }

  function destroyWindow(win) {
    if (!win) return;
    if (state.window === win) state.window = null;
    try {
      if (!win.isDestroyed?.()) win.destroy();
    } catch { /* 已销毁 */ }
  }

  async function windowScrollCheck() {
    let win = null;
    let syntheticBlur = false;
    try {
      win = createWindow();
    } catch (error) {
      return { ok: false, detail: '专用窗口创建失败：' + errorText(error) };
    }
    if (!win) return { ok: false, detail: '没有可用的 Electron 窗口环境，未做专用窗口自检' };
    state.window = win;
    state.revoked = false;
    const onBlur = () => { state.revoked = true; };
    try {
      win.on('blur', onBlur);
      if (!await waitLoaded(win)) return { ok: false, detail: '专用窗口页面未在限时内就绪' };
      if (state.aborted) return { ok: false, detail: 'stop() 已中止自检' };
      win.focus();
      const before = await readScrollY(win);
      if (state.revoked) return { ok: false, detail: '聚焦后窗口失焦，注入权限已撤销' };
      injectWheel(win);
      await wait(LOAD_POLL_MS);
      const after = await readScrollY(win);
      if (state.revoked) return { ok: false, detail: '滚动过程中窗口失焦，已撤销并停止' };
      if (!(after > before)) {
        return { ok: false, detail: `专用窗口未滚动（${before} → ${after}）；不在真实桌面重试` };
      }
      // 失焦撤权：先让窗口真的失焦，事件没到就用同一处理器模拟一次，确认后续注入被拒绝。
      try { win.blur(); } catch { /* 已不可用 */ }
      await wait(LOAD_POLL_MS);
      if (!state.revoked) {
        syntheticBlur = true;
        try { win.emit?.('blur'); } catch { /* 无事件接口 */ }
      }
      if (!state.revoked) return { ok: false, detail: '失焦撤销未生效，拒绝报告通过' };
      let refused = false;
      try {
        injectWheel(win);
      } catch {
        refused = true;
      }
      if (!refused) return { ok: false, detail: '失焦后仍发生注入，安全检查失效' };
      const tail = syntheticBlur ? '（失焦由本地事件模拟）' : '';
      return { ok: true, detail: `专用窗口滚动到 ${after}px，失焦后注入被拒绝${tail}` };
    } finally {
      win.removeListener?.('blur', onBlur);
      destroyWindow(win);
    }
  }

  async function test() {
    if (state.running) {
      state.lastAvailable = true;
      return result(true, true, '已有自检在进行，先 stop()。');
    }
    state.running = true;
    state.aborted = false;
    state.revoked = false;
    let protocol = { ok: false, detail: '未尝试' };
    let windowed = { ok: false, detail: '未执行' };
    try {
      // 先探测端口：没有脑端时直接给出阻碍，不去新建一个必然失败的连接。
      let listening = false;
      try {
        listening = await probePort(HOST, PORT, timeoutMs);
      } catch {
        listening = false;
      }
      if (state.aborted) return result(false, false, 'stop() 已中止自检：未做窗口内滚动。');
      protocol = listening
        ? await handshake()
        : { ok: false, detail: `${ENDPOINT} 未监听，本机没有运行的 Freefall 脑端` };
      if (state.aborted) return result(false, false, 'stop() 已中止自检：未做窗口内滚动。');
      windowed = await windowScrollCheck();
      state.lastAvailable = protocol.ok;
      const parts = [`控制协议：${protocol.detail}`, `专用窗口：${windowed.detail}`];
      if (!protocol.ok) parts.push(blockedReason());
      const detail = parts.join('；');
      return result(protocol.ok, false, detail.endsWith('。') ? detail : detail + '。');
    } catch (error) {
      state.lastAvailable = false;
      return result(false, false, '自检失败：' + errorText(error));
    } finally {
      state.running = false;
      const socket = state.socket;
      state.socket = null;
      if (socket) {
        try { socket.close(); } catch { /* 已断开 */ }
      }
      destroyWindow(state.window);
    }
  }

  async function stop() {
    state.aborted = true;
    state.running = false;
    state.revoked = true;
    const socket = state.socket;
    state.socket = null;
    if (socket) {
      try { socket.close(); } catch { /* 已断开 */ }
    }
    const win = state.window;
    state.window = null;
    if (win) destroyWindow(win);
    return result(state.lastAvailable, false, '已停止：专用窗口已关闭、控制通道已断开，未触碰真实桌面。');
  }

  return { status, test, stop };
}

module.exports = {
  createFreefall,
  ENDPOINT,
  PROTOCOL,
  CLIENT_NAME,
  ALLOWED_MODES,
  HOST,
  PORT,
};
