// Neral 娘桌面宠物 · 动画原型主进程。
// 只做透明置顶窗口与鼠标穿透开关；不注册任何系统级快捷键、不申请任何权限。
const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createDragController } = require('./drag.cjs');

const WIDTH = 480;
const HEIGHT = 640;
const INDEX_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;

app.setName('Neral Pet');

let win = null;
let lastIgnore = true; // 当前穿透状态；初始即穿透，由 ready-to-show 应用。

// —— 拖拽接线 ——
// 唯一坐标源：系统光标 DIP 位置；渲染层传来的坐标一律不用（分数缩放下
// 双坐标源换算舍入会形成 setPosition 追赶回馈，表现为按住不动窗口自己下滑）。
// cursorOverride 仅供冒烟/测试注入，正常运行恒为 null。
let cursorOverride = null;
const drag = createDragController({
  getCursorPoint: () => (cursorOverride ? cursorOverride() : screen.getCursorScreenPoint()),
  getWindowPosition: () => win.getPosition(),
  setWindowPosition: (x, y) => win.setPosition(x, y),
  persist: () => savePosition(),
});

// 记住上次拖动位置；首次启动落在右下角，避开任务栏。
function positionFile() {
  return path.join(app.getPath('userData'), 'pet-window.json');
}

function storedPosition() {
  try {
    const value = JSON.parse(fs.readFileSync(positionFile(), 'utf8'));
    if (Number.isInteger(value?.x) && Number.isInteger(value?.y)) return value;
  } catch { /* 首次启动没有记录 */ }
  return null;
}

function initialPosition() {
  const { workArea } = screen.getPrimaryDisplay();
  const stored = storedPosition();
  const x = stored ? stored.x : workArea.x + workArea.width - WIDTH - 24;
  const y = stored ? stored.y : workArea.y + workArea.height - HEIGHT;
  return {
    x: Math.min(Math.max(x, workArea.x), workArea.x + workArea.width - WIDTH),
    y: Math.min(Math.max(y, workArea.y), workArea.y + workArea.height - HEIGHT),
  };
}

function savePosition() {
  if (!win || win.isDestroyed()) return;
  try {
    const [x, y] = win.getPosition();
    fs.writeFileSync(positionFile(), JSON.stringify({ x, y }));
  } catch { /* 位置保存失败不影响使用 */ }
}

function applyIgnore(ignore) {
  lastIgnore = Boolean(ignore);
  if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(lastIgnore, { forward: true });
}

// IPC 只接受本窗口主框架的调用：sender 必须是本窗口，帧 URL 必须是本页 index.html。
// 旧版 Electron 缺 senderFrame 时退回仅校验 sender；已销毁的帧一律不可信。
function trusted(event) {
  if (!win || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  if (!frame) return true;
  try {
    return decodeURI(frame.url) === decodeURI(INDEX_URL);
  } catch {
    return false;
  }
}

function teardownIpc() {
  ipcMain.removeHandler('petDemo:close');
  ipcMain.removeHandler('petDemo:setIgnoreMouse');
  ipcMain.removeHandler('petDemo:beginDrag');
  ipcMain.removeHandler('petDemo:dragTo');
  ipcMain.removeHandler('petDemo:endDrag');
  ipcMain.removeListener('neral-pet:event', handleHostEvent);
}

function createWindow() {
  const start = initialPosition();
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
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // 显式在构造参数里传 x/y 会让 Windows 把窗口撑大 4px；创建后再定位。
  win.setPosition(start.x, start.y);
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  win.once('ready-to-show', () => {
    win.showInactive();
    // Windows 上 show 之后 topmost 标志可能被系统丢掉，显示后补两次断言。
    win.setAlwaysOnTop(true);
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.setAlwaysOnTop(true);
    }, 400);
    applyIgnore(true);
  });
  // 失焦即恢复穿透：窗口不在前台时点击应落回桌面；同时可靠结束拖拽，
  // 防止渲染层错过 pointerup/lostpointercapture 后主进程拖拽状态悬挂。
  win.on('blur', () => {
    applyIgnore(true);
    drag.end();
  });
  // 拖动（含 -webkit-app-region: drag 的 CSS 拖拽）结束后重申当前穿透状态，
  // 修复 Windows 在移动透明窗口后可能丢失鼠标穿透样式的问题；同时记住位置。
  win.on('moved', () => {
    applyIgnore(lastIgnore);
    savePosition();
  });
  win.on('closed', () => {
    teardownIpc();
    win = null;
  });
  win.loadFile(path.join(__dirname, 'index.html'));
}

ipcMain.handle('petDemo:close', (event) => {
  if (!trusted(event)) return false;
  win.close();
  return true;
});

ipcMain.handle('petDemo:setIgnoreMouse', (event, ignore) => {
  if (!trusted(event)) return false;
  applyIgnore(ignore);
  return true;
});

// 按住角色拖动窗口：锚点取系统光标 DIP 与窗口当前位置的偏移，此后固定。
ipcMain.handle('petDemo:beginDrag', (event) => {
  if (!trusted(event) || !win || win.isDestroyed()) return false;
  return drag.begin();
});

// 渲染层传来的坐标参数刻意忽略：窗口目标只由系统光标与固定锚点决定。
ipcMain.handle('petDemo:dragTo', (event) => {
  if (!trusted(event)) return false;
  return drag.moveTo();
});

ipcMain.handle('petDemo:endDrag', (event) => {
  if (!trusted(event)) return false;
  return drag.end();
});

// —— 主程序预留接口（契约见 HOST.md；preload 订阅与 core 接线由 Pi 负责）——
// 主 → 渲染：send('neral-pet:command', { v:1, type, value })，type ∈ state|mode|emote|menu
// 渲染 → 主：ipcMain.on('neral-pet:event') 接收 { v:1, type, value }，type ∈ ready|snapshot|intent
const COMMAND_TYPES = new Set(['state', 'mode', 'emote', 'menu']);
const EVENT_TYPES = new Set(['ready', 'snapshot', 'intent']);
let lastHostEvent = null;

function sendPetCommand(type, value) {
  if (!win || win.isDestroyed() || !COMMAND_TYPES.has(type)) return false;
  win.webContents.send('neral-pet:command', { v: 1, type, value });
  return true;
}

function handleHostEvent(event, payload) {
  if (!trusted(event)) return false;
  if (!payload || payload.v !== 1 || !EVENT_TYPES.has(payload.type)) return false;
  lastHostEvent = { v: 1, type: payload.type, value: payload.value, at: Date.now() };
  return true;
}

ipcMain.on('neral-pet:event', handleHostEvent);

const locked = app.requestSingleInstanceLock();
if (!locked) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(createWindow);
  app.on('before-quit', () => {
    if (win && !win.isDestroyed()) win.destroy();
  });
  app.on('will-quit', teardownIpc);
  app.on('window-all-closed', () => app.quit());
}

// 仅供冒烟/测试注入使用（setCursorOverride 固定光标做确定性拖拽断言；
// sendPetCommand/handleHostEvent 验证预留接口双向载荷）。正常运行时
// Electron 不读取这些导出。
module.exports = {
  __test: {
    sendPetCommand,
    getLastHostEvent: () => (lastHostEvent ? { ...lastHostEvent } : null),
    handleHostEvent,
    setCursorOverride: fn => { cursorOverride = typeof fn === 'function' ? fn : null; },
  },
};
