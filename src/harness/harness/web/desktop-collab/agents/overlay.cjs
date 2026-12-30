'use strict';
// 顶部悬浮球：独立的透明置顶小窗，屏幕上方居中。
// 收起时只有图标可点；展开后是指令输入条（输入框 / 语音 / 停止）。
// 透明区域点击穿透，只有球和输入条区域拦截鼠标。
const { BrowserWindow, screen } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const WIDTH = 720;
const HEIGHT = 184;

function createOverlay({ icon } = {}) {
  const page = pathToFileURL(path.join(__dirname, 'overlay.html')).href;
  let win = null;
  let ignore = true;

  function applyIgnore(next) {
    ignore = Boolean(next);
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(ignore, { forward: true });
  }

  function create() {
    const { workArea } = screen.getPrimaryDisplay();
    win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      x: Math.round(workArea.x + (workArea.width - WIDTH) / 2),
      y: workArea.y + 8,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: false,
      focusable: true,
      show: false,
      backgroundColor: '#00000000',
      title: 'Neral 控制',
      icon,
      webPreferences: {
        preload: path.join(__dirname, 'overlay-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: 'neral-overlay',
      },
    });
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('will-attach-webview', (event) => event.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    win.webContents.session.setPermissionCheckHandler(() => false);
    win.once('ready-to-show', () => {
      if (!win || win.isDestroyed()) return;
      win.showInactive();
      win.setAlwaysOnTop(true);
      applyIgnore(true);
    });
    win.on('blur', () => applyIgnore(true));
    win.on('closed', () => { win = null; });
    win.loadFile(path.join(__dirname, 'overlay.html')).catch(() => {});
  }

  return {
    show() {
      if (!win || win.isDestroyed()) create();
      else { win.showInactive(); win.setAlwaysOnTop(true); }
    },
    send(event) {
      if (win && !win.isDestroyed()) win.webContents.send('neral:overlay:event', event);
    },
    // 主界面「悬浮球」入口：显示并展开输入条、聚焦输入框。
    focusInput() {
      if (!win || win.isDestroyed()) create();
      if (!win || win.isDestroyed()) return;
      const notify = () => { if (win && !win.isDestroyed()) win.webContents.send('neral:overlay:event', { type: 'overlay-focus' }); };
      win.show();
      win.setAlwaysOnTop(true);
      win.focus();
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', notify);
      else notify();
    },
    // 语音草稿只进悬浮球输入框：展开并聚焦方便用户改字回车，不弹工作台大窗。
    deliverDraft(text, error) {
      if (!win || win.isDestroyed()) create();
      if (!win || win.isDestroyed()) return false;
      win.show();
      win.setAlwaysOnTop(true);
      win.focus();
      const event = { type: 'overlay-draft', text: typeof text === 'string' ? text : '' };
      if (error) event.error = String(error);
      win.webContents.send('neral:overlay:event', event);
      return true;
    },
    setIgnore: applyIgnore,
    trusted(event) {
      if (!win || win.isDestroyed() || !event || event.sender !== win.webContents) return false;
      const frame = event.senderFrame;
      if (!frame) return true;
      try { return decodeURI(frame.url) === decodeURI(page); } catch { return false; }
    },
    get window() { return win; },
    dispose() {
      if (win && !win.isDestroyed()) win.destroy();
      win = null;
    },
  };
}

module.exports = { createOverlay, OVERLAY_WIDTH: WIDTH, OVERLAY_HEIGHT: HEIGHT };
