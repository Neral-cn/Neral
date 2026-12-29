'use strict';
// 内置桌宠（companion）：把 web/desktop-pet 现有的 index.html / bundle.js / 官方原画原样嵌进主程序。
//
// 只做三件事：
//   1. 开窗、显隐、销毁（透明置顶、无边框、无阴影、无光晕）；
//   2. 把执行器状态 state(name) 转成桌宠协议 v1 的 state 命令；
//   3. 把桌宠菜单意图转成统一意图 onIntent('voice' | 'desktop' | 'stop')。
//
// 边界：不申请任何权限（会话权限回调一律拒绝）、不执行任何真实操作、不自动授权、
// 不读写用户已有窗口数据（窗口位置只记在内存里，不落盘、不覆盖独立桌宠的位置文件）。
// 拖拽与穿透复用桌宠自身实现：拖拽控制器取自桌宠目录的 drag.cjs，
// 穿透沿用渲染层 setIgnoreMouse → petDemo:setIgnoreMouse。
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const WIDTH = 480;
const HEIGHT = 640;

// 与 desktop-pet/HOST.md 的协议 v1 完全一致；companion-preload.cjs 里有对照测试防漂移。
const COMMAND_CHANNEL = 'neral-pet:command';
const EVENT_CHANNEL = 'neral-pet:event';
// 桌宠控制条「入口」行的专用意图通道（不属于协议 v1，值只有三个）。
const INTENT_CHANNEL = 'neral-companion:intent';

const PET_STATES = Object.freeze(['idle', 'listen', 'think', 'speak', 'wait', 'blocked', 'done']);
const INTENTS = Object.freeze(['voice', 'desktop', 'stop']);
// 六芒星扇区 → 统一意图。只有「暂停全部」归 companion，其余扇区不在这层处理。
const SECTOR_INTENTS = Object.freeze({ pause: 'stop' });
const SNAPSHOT_KEYS = Object.freeze(['mode', 'state', 'menu', 'animation', 'emote', 'speed']);
// 桌宠目录候选（都相对 agents 目录），按顺序取第一个含 index.html 的：
//   ../pet              约定的打包路径；
//   ../../desktop-pet   开发路径，指向仓库里的桌宠源码；
//   pet                 build-collab 实际复制出的 agents/pet（打包白名单 agents/pet/**）。
// 开发时若跑过一次构建，agents/pet 只是快照，所以排在开发路径之后，避免遮住源码。
const PET_ROOTS = Object.freeze(['../pet', '../../desktop-pet', 'pet']);

function fail(error) {
  return { ok: false, error };
}

/** 找到含 index.html 的桌宠目录；都没有时返回 null。 */
function resolvePetRoot(base = __dirname) {
  for (const relative of PET_ROOTS) {
    const root = path.resolve(base, relative);
    try {
      if (fs.existsSync(path.join(root, 'index.html'))) return root;
    } catch {
      // 目录不可读时按不存在处理，继续找下一个候选。
    }
  }
  return null;
}

function sanitizeSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = (input) => (typeof input === 'string' && input.length <= 32 ? input : null);
  const snapshot = {
    mode: text(value.mode),
    state: text(value.state),
    menu: text(value.menu),
    animation: value.animation == null ? null : text(value.animation),
    emote: value.emote == null ? null : text(value.emote),
    speed: typeof value.speed === 'number' && Number.isFinite(value.speed) ? value.speed : null,
  };
  if (!snapshot.mode || !snapshot.state || !snapshot.menu || snapshot.speed === null) return null;
  return Object.freeze(snapshot);
}

/**
 * @param {object} [options]
 * @param {(intent: 'voice'|'desktop'|'stop') => void} [options.onIntent] 桌宠意图回调；缺省时意图被丢弃。
 * @param {object} [options.electron] 注入用（测试/自建临时应用）；缺省时 require('electron')。
 * @param {string} [options.petRoot] 桌宠目录；缺省时按 ../pet、../../desktop-pet、pet 解析。
 * @param {Function} [options.createDrag] 拖拽控制器工厂；缺省时取桌宠目录的 drag.cjs。
 */
function createCompanion(options = {}) {
  const onIntent = typeof options.onIntent === 'function' ? options.onIntent : null;
  const petRoot = options.petRoot || resolvePetRoot();
  // 显式传 electron（含 null / false）时不再回退 require('electron')，便于离线自测。
  const injected = Object.hasOwn(options, 'electron') ? options.electron : undefined;
  let electron = injected || null;

  let win = null;
  let drag = null;
  let disposed = false;
  let rendererReady = false;
  let desiredState = 'idle';
  let ignoreMouse = true;
  let lastSnapshot = null;
  let indexUrl = '';

  function loadElectron() {
    if (electron) return electron;
    if (injected !== undefined) return null;
    try {
      electron = require('electron');
    } catch {
      electron = null;
    }
    return electron;
  }

  function alive() {
    return Boolean(win && !win.isDestroyed());
  }

  // 只认本窗口主框架：sender 必须等于本窗口 webContents，帧 URL 必须就是桌宠 index.html。
  // 旧版 Electron 没有 senderFrame 时退回仅校验 sender；已销毁的窗口一律不可信。
  function trusted(event) {
    if (!alive() || !event || event.sender !== win.webContents) return false;
    const frame = event.senderFrame;
    if (!frame) return true;
    try {
      return decodeURI(frame.url) === decodeURI(indexUrl);
    } catch {
      return false;
    }
  }

  function applyIgnore(ignore) {
    ignoreMouse = Boolean(ignore);
    if (alive()) win.setIgnoreMouseEvents(ignoreMouse, { forward: true });
  }

  function send(type, value) {
    if (!alive() || !rendererReady) return false;
    try {
      win.webContents.send(COMMAND_CHANNEL, { v: 1, type, value });
      return true;
    } catch {
      return false;
    }
  }

  function pushState() {
    return send('state', desiredState);
  }

  function emitIntent(name) {
    if (disposed || !onIntent) return false;
    try {
      onIntent(name);
      return true;
    } catch (error) {
      console.error('[companion] 意图回调失败:', error && error.message ? error.message : error);
      return false;
    }
  }

  function onPetEvent(event, payload) {
    if (!trusted(event)) return false;
    if (!payload || typeof payload !== 'object' || payload.v !== 1 || typeof payload.type !== 'string') return false;
    if (payload.type === 'intent') {
      const value = payload.value;
      if (typeof value !== 'string' || !Object.hasOwn(SECTOR_INTENTS, value)) return false;
      return emitIntent(SECTOR_INTENTS[value]);
    }
    if (payload.type === 'ready') {
      const snapshot = sanitizeSnapshot(payload.value);
      if (!snapshot) return false;
      rendererReady = true;
      lastSnapshot = snapshot;
      pushState();
      return true;
    }
    if (payload.type === 'snapshot') {
      const snapshot = sanitizeSnapshot(payload.value);
      if (!snapshot) return false;
      lastSnapshot = snapshot;
      return true;
    }
    return false;
  }

  function onCompanionIntent(event, value) {
    if (!trusted(event)) return false;
    if (typeof value !== 'string' || !INTENTS.includes(value)) return false;
    return emitIntent(value);
  }

  function teardownIpc() {
    const el = loadElectron();
    const ipcMain = el && el.ipcMain;
    if (!ipcMain) return;
    for (const channel of ['petDemo:close', 'petDemo:setIgnoreMouse', 'petDemo:beginDrag', 'petDemo:dragTo', 'petDemo:endDrag']) {
      try {
        ipcMain.removeHandler(channel);
      } catch {
        // 已被别处移除。
      }
    }
    ipcMain.removeListener(EVENT_CHANNEL, onPetEvent);
    ipcMain.removeListener(INTENT_CHANNEL, onCompanionIntent);
  }

  function installIpc() {
    const el = loadElectron();
    const ipcMain = el && el.ipcMain;
    if (!ipcMain) return false;
    ipcMain.handle('petDemo:close', (event) => {
      if (!trusted(event)) return false;
      destroyWindow();
      return true;
    });
    ipcMain.handle('petDemo:setIgnoreMouse', (event, ignore) => {
      if (!trusted(event)) return false;
      applyIgnore(ignore);
      return true;
    });
    ipcMain.handle('petDemo:beginDrag', (event) => {
      if (!trusted(event) || !drag) return false;
      return drag.begin();
    });
    ipcMain.handle('petDemo:dragTo', (event) => {
      if (!trusted(event) || !drag) return false;
      return drag.moveTo();
    });
    ipcMain.handle('petDemo:endDrag', (event) => {
      if (!trusted(event) || !drag) return false;
      return drag.end();
    });
    ipcMain.on(EVENT_CHANNEL, onPetEvent);
    ipcMain.on(INTENT_CHANNEL, onCompanionIntent);
    return true;
  }

  function destroyWindow() {
    if (!win) return;
    const target = win;
    win = null;
    rendererReady = false;
    drag = null;
    try {
      if (!target.isDestroyed()) target.destroy();
    } catch {
      // 窗口已随应用退出消失。
    }
  }

  function initialPosition(screen) {
    const { workArea } = screen.getPrimaryDisplay();
    return {
      x: workArea.x + workArea.width - WIDTH - 24,
      y: workArea.y + workArea.height - HEIGHT,
    };
  }

  function open() {
    const el = loadElectron();
    if (!el || !el.BrowserWindow) throw Error('桌宠需要在 Electron 主进程里打开');
    const indexFile = petRoot ? path.join(petRoot, 'index.html') : '';
    if (!indexFile || !fs.existsSync(indexFile)) {
      throw Error('未找到桌宠资源目录（../pet、../../desktop-pet 或 agents/pet）');
    }
    const { BrowserWindow, screen } = el;
    indexUrl = pathToFileURL(indexFile).href;
    const dragFile = path.join(petRoot, 'drag.cjs');
    if (typeof options.createDrag !== 'function' && !fs.existsSync(dragFile)) {
      throw Error('桌宠目录缺少 drag.cjs，无法复用拖拽');
    }
    const factory = typeof options.createDrag === 'function'
      ? options.createDrag
      : require(dragFile).createDragController;

    win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: false,
      focusable: true,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'companion-preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    });
    const target = win;
    // 显式在构造参数里传 x/y 会让 Windows 把窗口撑大 4px；创建后再定位。
    const start = initialPosition(screen);
    target.setPosition(start.x, start.y);
    if (typeof target.setMenu === 'function') target.setMenu(null);
    const contents = target.webContents;
    if (typeof contents.setWindowOpenHandler === 'function') {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    // 绝不自动授权：任何权限请求与权限检查一律拒绝。
    const session = contents.session;
    if (session && typeof session.setPermissionRequestHandler === 'function') {
      session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    }
    if (session && typeof session.setPermissionCheckHandler === 'function') {
      session.setPermissionCheckHandler(() => false);
    }

    drag = factory({
      getCursorPoint: () => screen.getCursorScreenPoint(),
      getWindowPosition: () => target.getPosition(),
      setWindowPosition: (x, y) => target.setPosition(x, y),
      // 位置只留在内存里：不写也不读用户已有的窗口位置文件。
      persist: () => {},
    });

    target.once('ready-to-show', () => {
      if (win !== target || target.isDestroyed()) return;
      target.showInactive();
      // Windows 上 show 之后 topmost 标志可能被系统丢掉，显示后补一次断言。
      target.setAlwaysOnTop(true);
      applyIgnore(true);
    });
    // 失焦即恢复穿透，并可靠结束拖拽，防止渲染层漏掉 pointerup 后拖拽状态悬挂。
    target.on('blur', () => {
      applyIgnore(true);
      if (drag) drag.end();
    });
    // 移动后重申穿透状态：Windows 移动透明窗口后可能丢掉穿透样式。
    target.on('moved', () => applyIgnore(ignoreMouse));
    target.on('closed', () => {
      if (win === target) {
        win = null;
        rendererReady = false;
        drag = null;
      }
    });

    const loading = target.loadFile(indexFile);
    if (loading && typeof loading.catch === 'function') {
      loading.catch((error) => console.error('[companion] 桌宠页面加载失败:', error && error.message));
    }
  }

  /**
   * 桌宠操作入口（window.neralAgents.pet(req)）。
   * show：没有窗口就创建，已有就显示；hide：隐藏但保留实例；status：只报告。
   */
  async function handle(req) {
    if (disposed) return fail('桌宠已停用');
    // 入参必须恰好只有 op 一个键：多带字段、数组、字符串一律拒绝。
    const plain = Boolean(req) && typeof req === 'object' && !Array.isArray(req);
    const keys = plain ? Object.keys(req) : [];
    const op = plain && keys.length === 1 && Object.hasOwn(req, 'op') && typeof req.op === 'string' ? req.op : null;
    if (op === 'show') {
      try {
        if (alive()) {
          win.showInactive();
          win.setAlwaysOnTop(true);
        } else {
          open();
        }
        return { ok: true, visible: true };
      } catch (error) {
        return fail(error && error.message ? error.message : '桌宠无法打开');
      }
    }
    if (op === 'hide') {
      if (alive()) win.hide();
      return { ok: true, visible: false };
    }
    if (op === 'status') {
      return {
        ok: true,
        visible: Boolean(alive() && win.isVisible()),
        ready: rendererReady,
        state: desiredState,
        snapshot: lastSnapshot,
      };
    }
    return fail('未知桌宠操作');
  }

  /** 执行器状态 → 桌宠状态；非法名字一律拒绝。窗口未就绪时记住状态，就绪后补发。 */
  function state(name) {
    if (disposed || typeof name !== 'string' || !PET_STATES.includes(name)) return false;
    desiredState = name;
    return pushState();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    teardownIpc();
    destroyWindow();
    lastSnapshot = null;
  }

  installIpc();

  return { handle, state, dispose };
}

module.exports = {
  createCompanion,
  resolvePetRoot,
  PET_STATES,
  INTENTS,
  SECTOR_INTENTS,
  SNAPSHOT_KEYS,
  COMMAND_CHANNEL,
  EVENT_CHANNEL,
  INTENT_CHANNEL,
  PET_ROOTS,
  WIDTH,
  HEIGHT,
};
