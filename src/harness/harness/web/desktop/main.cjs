// Neral 桌面应用：启动内置服务后打开应用窗口，不再经过浏览器。
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const net = require('node:net');
const path = require('node:path');

let win = null;

// 让任务栏与开始菜单按应用身份分组并读取应用图标。
app.setAppUserModelId('com.neral.desktop');

function freePort(from, to) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (error) => {
      if (error.code === 'EADDRINUSE' && from < to) freePort(from + 1, to).then(resolve, reject);
      else reject(error);
    });
    probe.listen(from, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitReady(url, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (response.ok) return true;
    } catch {
      // 服务还没起来。
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function boot() {
  const port = await freePort(Number(process.env.PORT || 4173), Number(process.env.PORT || 4173) + 20);
  process.env.PORT = String(port);
  process.env.HOST = '127.0.0.1';
  process.env.NERAL_DESKTOP = '1';
  const { start } = require('./server.cjs');
  start();
  const url = `http://127.0.0.1:${port}/`;
  if (!(await waitReady(url))) throw new Error('内置服务没有在预期时间内就绪');

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    maximizable: true,
    fullscreenable: true,
    show: false,
    title: 'Neral',
    backgroundColor: '#f7f3ee',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => {
    if (process.env.NERAL_TEST !== '1') win.show();
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.control || input.alt || input.meta || input.shift) return;
    if (input.key === 'F11' || (input.key === 'Escape' && win.isFullScreen())) {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    }
  });
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target).catch(() => undefined);
    return { action: 'deny' };
  });
  await win.loadURL(url);
  Menu.setApplicationMenu(null);
}

// 只允许一个实例，第二次启动时聚焦已有窗口。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(boot).catch((error) => {
    dialog.showErrorBox('Neral 启动失败', String(error && error.message ? error.message : error));
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
}
