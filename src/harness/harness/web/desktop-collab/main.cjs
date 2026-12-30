// Neral 多人协作单文件桌面入口。
//
// 与 desktop/ 下的 mock 预览版完全隔离：这里启动的是 selfhosted/server.mjs 的正式
// 自托管服务，首管理员只在本机 Electron 窗口中初始化，不提供远程初始化接口。
// 数据目录默认为 %APPDATA%\Neral Collaboration\data，可用 NERAL_DATA_DIR 覆盖；
// 不会写入 asar、资源目录或 portable 的临时解压目录。
const { app, BrowserWindow, Menu, dialog, shell, ipcMain } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { routeProjectId, validateContext } = require('./agents/project-context.cjs');

const APP_NAME = 'Neral Collaboration';
app.setName(APP_NAME);
app.setAppUserModelId('com.neral.collaboration');

// ---------------------------------------------------------------------------
// 参数与环境变量。命令行参数优先于环境变量；未知参数（Chromium/Electron 自带）
// 直接忽略。服务本身仍读取 NERAL_* 环境变量，行为与命令行版一致。
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const options = {};
  const valueOf = (arg, name) => (arg.startsWith(name + '=') ? arg.slice(name.length + 1) : null);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 缺少参数值`);
      index += 1;
      return value;
    };
    if (arg === '--data-dir') options.dataDir = next();
    else if (valueOf(arg, '--data-dir') !== null) options.dataDir = valueOf(arg, '--data-dir');
    else if (arg === '--host') options.host = next();
    else if (valueOf(arg, '--host') !== null) options.host = valueOf(arg, '--host');
    else if (arg === '--port') options.port = next();
    else if (valueOf(arg, '--port') !== null) options.port = valueOf(arg, '--port');
    else if (arg === '--public-url') options.publicUrl = next();
    else if (valueOf(arg, '--public-url') !== null) options.publicUrl = valueOf(arg, '--public-url');
    else if (arg === '--silent' || arg === '--test') options.silent = true;
    else if (arg === '--bootstrap-admin') options.bootstrapOnly = true;
    else if (arg === '--username') options.username = next();
    else if (valueOf(arg, '--username') !== null) options.username = valueOf(arg, '--username');
    else if (arg === '--password') options.password = next();
    else if (valueOf(arg, '--password') !== null) options.password = valueOf(arg, '--password');
    else if (arg === '--password-stdin') options.passwordStdin = true;
    else if (arg === '--position') options.position = next();
    else if (arg === '--no-single-instance') options.noSingleInstance = true;
  }
  return options;
}

const cli = parseArgs(process.argv.slice(1));
if (cli.dataDir) process.env.NERAL_DATA_DIR = path.resolve(cli.dataDir);
if (cli.host) process.env.NERAL_HOST = cli.host;
if (cli.port) process.env.NERAL_PORT = String(cli.port);
if (cli.publicUrl) process.env.NERAL_PUBLIC_URL = cli.publicUrl;

const silent = Boolean(cli.silent || process.env.NERAL_TEST === '1' || process.env.NERAL_SILENT === '1');
if (silent) app.disableHardwareAcceleration();

function defaultDataDir() {
  let appData;
  try {
    appData = app.getPath('appData');
  } catch {
    appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  return path.join(appData, APP_NAME, 'data');
}

const dataDir = path.resolve(process.env.NERAL_DATA_DIR || defaultDataDir());
process.env.NERAL_DATA_DIR = dataDir;
const profileDir = path.join(dataDir, '.electron-profile');

let startupError = null;
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  // Electron 的缓存、锁和会话跟随数据目录，便于隔离测试与多套数据并存。
  app.setPath('userData', profileDir);
} catch (error) {
  startupError = error;
}

// ---------------------------------------------------------------------------
// 内置服务（构建时由 esbuild 打包为 server.cjs）
// ---------------------------------------------------------------------------
const { createSelfHostedServer, loadConfig, bootstrapAdmin } = require('./server.cjs');

const { createNetwork } = require('./network.cjs');
let network = null;
let runtimeConfig = null;
let appServer = null;
let localUrl = '';
let win = null;
let setupWin = null;
let setupBusy = false;
let setupCompleted = false;
let stopping = false;
let localAgents;
// 最近一次可信的项目快照：只保存当前路由项目，导航离开或换项目即清空。
let agentsContext = null;

// 快捷键/启动参数打开时沿用手头快照，但必须与当前窗口路由项目一致，否则按无项目处理。
function contextForWindow() {
  if (!win || win.isDestroyed()) return null;
  const id = routeProjectId(win.webContents.mainFrame?.url || '');
  return id && agentsContext && agentsContext.id === id ? agentsContext : null;
}

// 把快照推给智能体窗口。窗口实现尚未支持 setContext 时只保留本地状态，不影响打开。
function forwardAgentsContext(context) {
  if (!localAgents || typeof localAgents.setContext !== 'function') return false;
  try {
    const pending = localAgents.setContext(context);
    if (pending && typeof pending.catch === 'function') {
      pending.catch(error => console.error('[agents]', error && error.message));
    }
    return true;
  } catch (error) {
    console.error('[agents]', error && error.message);
    return false;
  }
}

// 唯一改动 agentsContext 的入口：先换快照，再同时告诉智能体窗口。
function applyAgentsContext(context) {
  agentsContext = context;
  return forwardAgentsContext(context);
}

// 导航、关窗、渲染进程消失：必须把「没有项目」也推给智能体窗口。
// 只清主进程变量会让已退出的会话继续看到上一个项目的任务。
function clearAgentsContext() {
  return applyAgentsContext(null);
}

// 交付摘要的入参形状：恰好三个键，项目/任务 id 限字符集，rev 必须是安全非负整数。
const DELIVERY_KEYS = Object.freeze(['projectId', 'rev', 'taskId']);
const DELIVERY_ID = /^[\w.:@+-]{1,128}$/;
const DELIVERY_LIMIT = 64 * 1024;

function deliveryRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== DELIVERY_KEYS.length || keys.some(key => !DELIVERY_KEYS.includes(key))) return null;
  const { projectId, taskId, rev } = value;
  if (typeof projectId !== 'string' || !DELIVERY_ID.test(projectId)) return null;
  if (typeof taskId !== 'string' || !DELIVERY_ID.test(taskId)) return null;
  if (!Number.isSafeInteger(rev) || rev < 0) return null;
  return { projectId, taskId, rev };
}

// 当前快照里可读的只有：同一个项目、同一任务、同一版本。
function deliveryTask(projectId, taskId, rev) {
  if (!agentsContext || agentsContext.id !== projectId) return null;
  const task = agentsContext.tasks.find(item => item.id === taskId);
  return task && task.rev === rev ? task : null;
}

function openAgents(context) {
  if (silent || stopping) return false;
  localAgents ??= require('./agents/window.cjs').createWorkbench(path.join(dataDir,'agents'), iconPath());
  const next = context === undefined ? contextForWindow() : context;
  localAgents.show(next);
  // 快捷键/启动参数路径没有经过 IPC，这里补一次转发；同值重复调用是幂等的。
  forwardAgentsContext(next);
  return true;
}

function installAgentsShortcut(window) {
  window.setMenu(null);
  window.webContents.on('before-input-event', (event, key) => {
    if (key.type !== 'keyDown' || key.isAutoRepeat || key.alt || !key.shift ||
        !(key.control || key.meta) || key.code !== 'KeyJ') return;
    event.preventDefault();
    openAgents();
  });
}
let workbenchFallbackTried = false;

function iconPath() {
  // 打包后窗口/任务栏直接使用 EXE 内嵌图标；开发时使用本地图标。
  if (app.isPackaged) return undefined;
  const local = path.join(__dirname, 'build', 'icon.ico');
  return fs.existsSync(local) ? local : undefined;
}

function resolveWebRoot() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'web') : '',
    path.join(__dirname, 'web'),
    path.join(__dirname, 'dist'),
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html')));
  if (!found) throw new Error('缺少前端构建产物（web/index.html），请先构建 harness/web 并重新打包。');
  return found;
}

function localServerUrl(config, address) {
  let host = String(address.address || '');
  if (!host || host === '0.0.0.0' || host === '::' || host === '::0') host = '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const scheme = config.tlsCert && config.tlsKey ? 'https' : 'http';
  return `${scheme}://${host}:${address.port}/`;
}

function workbenchUrl() {
  const explicit = String(process.env.NERAL_DESKTOP_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '') + '/';
  if (runtimeConfig?.publicUrl) return runtimeConfig.publicUrl.replace(/\/+$/, '') + '/';
  return localUrl;
}

function userCount() {
  if (!appServer) return 0;
  try {
    return Number(appServer.db.get('SELECT COUNT(*) AS n FROM users').n);
  } catch {
    return 0;
  }
}

function argon2Mode() {
  const native = crypto.argon2;
  if (typeof native !== 'function') return 'noble';
  try {
    native('argon2id', {
      message: Buffer.from('probe'),
      nonce: Buffer.alloc(16, 1),
      memory: 8,
      passes: 1,
      parallelism: 1,
      tagLength: 8,
    }, () => {});
    return 'native';
  } catch (error) {
    if (error && error.code === 'ERR_CRYPTO_ARGON2_NOT_SUPPORTED') return 'noble';
    return 'native-error:' + (error && error.code ? error.code : 'unknown');
  }
}

function writeReadyFile(extra = {}) {
  const file = process.env.NERAL_READY_FILE;
  if (!file) return;
  try {
    const target = path.resolve(file);
    const adminReady = userCount() > 0;
    const payload = {
      pid: process.pid,
      app: APP_NAME,
      version: app.getVersion(),
      dataDir,
      url: localUrl,
      apiBase: localUrl ? new URL('/api/v1', localUrl).toString().replace(/\/$/, '') : '',
      workbenchUrl: localUrl ? workbenchUrl() : '',
      adminReady,
      needsSetup: !adminReady,
      serverStarted: Boolean(appServer),
      host: runtimeConfig?.host ?? null,
      port: runtimeConfig?.port ?? null,
      publicUrl: runtimeConfig?.publicUrl || '',
      tls: Boolean(runtimeConfig?.tlsCert && runtimeConfig?.tlsKey),
      secureCookies: Boolean(runtimeConfig?.secureCookies),
      allowInsecureHttp: Boolean(runtimeConfig?.allowInsecure),
      silent,
      electron: process.versions.electron,
      node: process.versions.node,
      chromium: process.versions.chrome,
      sqlite: appServer ? 'node:sqlite' : 'not-started',
      argon2: argon2Mode(),
      ...extra,
    };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target + '.tmp', JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(target + '.tmp', target);
  } catch (error) {
    console.error('[neral-collab] 写入就绪文件失败:', error.message);
  }
}

async function shutdown(exitCode = 0) {
  stopping = true;
  if (localAgents) await localAgents.dispose().catch(err => console.error('[agents]',err.message));
  if (appServer) {
    try {
      await appServer.stop();
    } catch {
      // 退出流程不再放大错误。
    }
    appServer = null;
  }
  app.exit(exitCode);
}

function fatal(error, exitCode = 1) {
  const message = error && error.message ? error.message : String(error);
  console.error('[neral-collab]', message);
  writeReadyFile({ error: message });
  if (!silent && app.isReady()) dialog.showErrorBox('Neral 协作启动失败', message);
  shutdown(exitCode);
}

function bootstrapCredentials() {
  const username = process.env.NERAL_BOOTSTRAP_USERNAME || process.env.NERAL_ADMIN_USERNAME || '';
  const password = process.env.NERAL_BOOTSTRAP_PASSWORD || process.env.NERAL_ADMIN_PASSWORD || '';
  if (!username && !password) return null;
  if (!username || !password) {
    throw new Error('NERAL_BOOTSTRAP_USERNAME 与 NERAL_BOOTSTRAP_PASSWORD 需要同时设置');
  }
  return {
    username,
    password,
    position: process.env.NERAL_BOOTSTRAP_POSITION || '系统管理员',
  };
}

function forgetBootstrapPassword() {
  delete process.env.NERAL_BOOTSTRAP_PASSWORD;
  delete process.env.NERAL_ADMIN_PASSWORD;
}

async function readStdinPassword() {
  if (!process.stdin || process.stdin.isTTY) {
    throw new Error('--password-stdin 需要从管道读取密码；也可使用 NERAL_BOOTSTRAP_PASSWORD');
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function runBootstrapCli() {
  if (startupError) throw startupError;
  const config = loadConfig(process.env);
  const username = cli.username || process.env.NERAL_BOOTSTRAP_USERNAME || process.env.NERAL_ADMIN_USERNAME;
  let password = cli.password || process.env.NERAL_BOOTSTRAP_PASSWORD || process.env.NERAL_ADMIN_PASSWORD;
  if (cli.passwordStdin) password = await readStdinPassword();
  if (!username) throw new Error('缺少 --username 或 NERAL_BOOTSTRAP_USERNAME');
  if (!password) throw new Error('缺少密码：请设置 NERAL_BOOTSTRAP_PASSWORD、--password 或 --password-stdin');
  const result = await bootstrapAdmin(config, {
    username,
    password,
    position: cli.position || process.env.NERAL_BOOTSTRAP_POSITION || '系统管理员',
  });
  forgetBootstrapPassword();
  console.log(`[neral-collab] 已创建首个管理员 ${result.username}（user_id ${result.user_id}）`);
  console.log(`[neral-collab] 数据目录：${result.data_dir}`);
  app.exit(0);
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
function installWindowSecurity(contents, allowedOrigin) {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, targetUrl) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      event.preventDefault();
      return;
    }
    if (allowedOrigin && parsed.origin !== allowedOrigin && /^https?:$/i.test(parsed.protocol)) {
      event.preventDefault();
      shell.openExternal(targetUrl).catch(() => undefined);
    }
  });
}

// Only the host workbench may manage this machine. Browser clients have no network IPC.
ipcMain.handle('neral:network', async (event, action) => {
  const denied = {state:'denied'};
  const contents = win?.webContents;
  if (!network || !contents || stopping || !['status','start','stop'].includes(action) ||
      event.sender!==contents || !event.senderFrame || event.senderFrame!==contents.mainFrame ||
      new URL(event.senderFrame.url).origin!==new URL(localUrl).origin) return denied;
  const cookies = await contents.session.cookies.get({url:localUrl,name:'neral_session'});
  if (!appServer?.isHostAdmin(cookies.find(c=>c.httpOnly)?.value)) return denied;
  return network.request(action);
});

ipcMain.handle('neral:open-agents', (event, context) => {
  const contents = win?.webContents;
  if (!contents || stopping || silent || event.sender !== contents ||
      !event.senderFrame || event.senderFrame !== contents.mainFrame) return false;
  const page = new URL(event.senderFrame.url);
  if (![localUrl, workbenchUrl()].some(url => new URL(url).origin === page.origin) ||
      !/^#\/p\/[^/]+/.test(page.hash)) return false;
  // 载荷必须形状合法，且项目 id 与当前路由一致；否则拒绝，不静默换成别的项目。
  const checked = validateContext(context === undefined ? null : context);
  if (!checked.ok) return false;
  if (checked.value && checked.value.id !== routeProjectId(page.hash)) return false;
  applyAgentsContext(checked.value);
  return openAgents(checked.value);
});

// 主界面「悬浮球」入口：只唤出顶部悬浮球输入框，不打开多智能体工作台窗口。
ipcMain.handle('neral:open-floating-ball', (event) => {
  const contents = win?.webContents;
  if (!contents || stopping || silent || event.sender !== contents ||
      !event.senderFrame || event.senderFrame !== contents.mainFrame) return false;
  try {
    if (new URL(event.senderFrame.url).origin !== new URL(localUrl).origin) return false;
  } catch { return false; }
  localAgents ??= require('./agents/window.cjs').createWorkbench(path.join(dataDir,'agents'), iconPath());
  return typeof localAgents.openOverlay === 'function' && localAgents.openOverlay();
});

// 项目数据更新只替换快照，不主动弹窗；清空（null）用于退项目、退出登录或导航离开。
ipcMain.handle('neral:agents-context', (event, context) => {
  const contents = win?.webContents;
  if (!contents || stopping || silent || event.sender !== contents ||
      !event.senderFrame || event.senderFrame !== contents.mainFrame) return false;
  const page = new URL(event.senderFrame.url);
  if (![localUrl, workbenchUrl()].some(url => new URL(url).origin === page.origin)) return false;
  const checked = validateContext(context);
  if (!checked.ok) return false;
  if (checked.value && checked.value.id !== routeProjectId(page.hash)) return false;
  applyAgentsContext(checked.value);
  return true;
});

// 项目审核桥接：只读「本机已批准且同版本」的交付摘要，且必须由用户在弹出的原生框里明确同意。
ipcMain.handle('neral:read-delivery', async (event, request) => {
  const contents = win?.webContents;
  if (!contents || stopping || silent || !win || win.isDestroyed() ||
      event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame) return null;
  const page = new URL(event.senderFrame.url);
  if (![localUrl, workbenchUrl()].some(url => new URL(url).origin === page.origin)) return null;
  const input = deliveryRequest(request);
  if (!input) return null;
  if (routeProjectId(page.hash) !== input.projectId) return null;
  const task = deliveryTask(input.projectId, input.taskId, input.rev);
  if (!task) return null;
  if (!localAgents || typeof localAgents.readDelivery !== 'function') return null;

  let delivery = null;
  try {
    delivery = await localAgents.readDelivery(input.projectId, input.taskId, input.rev);
  } catch (error) {
    console.error('[agents]', error && error.message);
    return null;
  }
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return null;
  const { id, result, rev } = delivery;
  if (typeof id !== 'string' || !id || id.length > 128) return null;
  if (typeof result !== 'string' || result.length > DELIVERY_LIMIT) return null;
  if (!Number.isSafeInteger(rev) || rev !== input.rev) return null;

  // 读完再确认一次：快照或版本已变就不进入弹框。
  const fresh = deliveryTask(input.projectId, input.taskId, input.rev);
  if (!fresh) return null;
  if (!win || win.isDestroyed()) return null;

  // 默认按钮是取消；不确认就什么都不传。任务名与来源都写进弹框，不自动 approvals。
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: '把交付摘要带回工作台？',
    message: `将「${fresh.title}」的交付摘要返回 Neral 工作台？`,
    detail: `项目：${agentsContext.name}\n任务版本：${input.rev}\n来源：本机已批准的交付，只在本机读取；确认后才会进入工作台对话，不会上传。`,
    buttons: ['返回给工作台', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return null;

  // 弹框期间可能换项目、退登录或任务升版：任一变化都作废，不返回旧摘要。
  if (!deliveryTask(input.projectId, input.taskId, input.rev)) return null;
  if (!win || win.isDestroyed()) return null;
  if (routeProjectId(win.webContents.mainFrame?.url || '') !== input.projectId) return null;
  if (!localAgents || typeof localAgents.readDelivery !== 'function') return null;
  return { id, result, rev };
});

async function openWorkbench() {
  if (silent) return;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
    return;
  }
  const target = workbenchUrl();
  let targetOrigin;
  try {
    targetOrigin = new URL(target).origin;
  } catch {
    targetOrigin = undefined;
  }
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    maximizable: true,
    fullscreenable: true,
    show: false,
    title: APP_NAME,
    backgroundColor: '#f7f3ee',
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname,'network-preload.cjs'),
      additionalArguments: network ? ['--neral-managed-network'] : [],
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  Menu.setApplicationMenu(null);
  installAgentsShortcut(win);
  // 整页刷新或换地址：旧快照不再对应当前路由，要同步告诉智能体窗口，不能只清本地变量。
  win.webContents.on('did-navigate', () => { clearAgentsContext(); });
  // 主页面渲染进程挂掉时渲染层不会再上报，同样按「没有项目」处理。
  win.webContents.on('render-process-gone', () => { clearAgentsContext(); });
  installWindowSecurity(win.webContents, targetOrigin);
  win.once('ready-to-show', () => {
    if (!silent) win.show();
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.control || input.alt || input.meta || input.shift) return;
    if (input.key === 'F11' || (input.key === 'Escape' && win.isFullScreen())) {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    }
  });
  win.webContents.on('did-fail-load', (event, code, description, failedUrl) => {
    if (workbenchFallbackTried || !runtimeConfig?.publicUrl || failedUrl === localUrl) return;
    workbenchFallbackTried = true;
    console.error('[neral-collab] 公共地址加载失败，改用本机地址:', description);
    win.loadURL(localUrl).catch((error) => fatal(error));
  });
  win.on('closed', () => {
    win = null;
    clearAgentsContext();
    if (!silent && !stopping) app.quit();
  });
  try {
    await win.loadURL(target);
  } catch (error) {
    if (!workbenchFallbackTried && runtimeConfig?.publicUrl && target !== localUrl) {
      workbenchFallbackTried = true;
      await win.loadURL(localUrl);
      return;
    }
    throw error;
  }
}

async function openSetup() {
  if (silent) return;
  if (setupWin) {
    setupWin.focus();
    return;
  }
  setupWin = new BrowserWindow({
    width: 560,
    height: 760,
    resizable: false,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: '初始化 Neral 协作',
    backgroundColor: '#f7f3ee',
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      devTools: !app.isPackaged,
    },
  });
  installAgentsShortcut(setupWin);
  setupWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  setupWin.webContents.on('will-navigate', (event) => event.preventDefault());
  setupWin.once('ready-to-show', () => {
    if (!silent) setupWin.show();
  });
  setupWin.on('closed', () => {
    setupWin = null;
    if (setupCompleted) {
      openWorkbench().catch((error) => fatal(error));
    } else if (!silent) {
      app.quit();
    }
  });
  await setupWin.loadFile(path.join(__dirname, 'setup.html'));
}

// ---------------------------------------------------------------------------
// 首次初始化：只接受本机 setup 窗口发来的 IPC；服务端没有远程初始化路由。
// ---------------------------------------------------------------------------
ipcMain.handle('neral:setup-context', (event) => {
  if (!setupWin || event.sender !== setupWin.webContents) throw new Error('无效的初始化请求');
  return {
    dataDir,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    serverUrl: localUrl,
    publicUrl: runtimeConfig?.publicUrl || '',
  };
});

ipcMain.handle('neral:setup-admin', async (event, payload) => {
  if (!setupWin || event.sender !== setupWin.webContents) return { ok: false, error: '无效的初始化请求' };
  if (setupCompleted) return { ok: false, error: '首个管理员已经初始化，请直接登录。' };
  if (setupBusy) return { ok: false, error: '正在创建管理员，请稍候。' };
  if (!payload || typeof payload !== 'object') return { ok: false, error: '提交内容无效。' };
  const username = typeof payload.username === 'string' ? payload.username : '';
  const password = typeof payload.password === 'string' ? payload.password : '';
  const confirm = typeof payload.confirm === 'string' ? payload.confirm : '';
  if (!username || !password) return { ok: false, error: '用户名和密码不能为空。' };
  if (username.length > 128 || password.length > 2048) return { ok: false, error: '提交内容过长。' };
  if (password !== confirm) return { ok: false, error: '两次输入的密码不一致。' };
  setupBusy = true;
  try {
    const result = await bootstrapAdmin(runtimeConfig, { username, password, position: '系统管理员' });
    setupCompleted = true;
    forgetBootstrapPassword();
    writeReadyFile({ adminReady: true, needsSetup: false });
    setTimeout(() => {
      if (setupWin) setupWin.close();
      else openWorkbench().catch((error) => fatal(error));
    }, 900);
    return { ok: true, username: result.username };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : '初始化失败。' };
  } finally {
    setupBusy = false;
  }
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
async function boot() {
  if (startupError) throw startupError;
  runtimeConfig = loadConfig(process.env);
  runtimeConfig.webRoot = resolveWebRoot();

  const managed = runtimeConfig.host==='127.0.0.1' && !runtimeConfig.tlsCert &&
    !runtimeConfig.publicUrl && !process.env.NERAL_DESKTOP_URL && !silent;
  if (managed) {
    runtimeConfig.networkInstance = crypto.randomUUID();
    runtimeConfig.trustProxy = true;
  }
  appServer = createSelfHostedServer(runtimeConfig);
  const address = await appServer.start();
  localUrl = localServerUrl(runtimeConfig, address);
  if (managed) {
    network = createNetwork({port:address.port,db:appServer.db,instance:runtimeConfig.networkInstance});
    runtimeConfig.resolveInviteOrigin = network.inviteOrigin;
  }

  if (userCount() === 0) {
    const credentials = bootstrapCredentials();
    if (credentials) {
      try {
        await bootstrapAdmin(runtimeConfig, credentials);
        forgetBootstrapPassword();
      } catch (error) {
        if (userCount() === 0) {
          if (silent) throw error;
          dialog.showErrorBox('自动初始化管理员失败', error.message || String(error));
        }
      }
    }
  }

  writeReadyFile();
  if (silent) {
    console.log(JSON.stringify({
      event: 'ready',
      url: localUrl,
      workbenchUrl: workbenchUrl(),
      dataDir,
      adminReady: userCount() > 0,
      port: runtimeConfig.port,
      host: runtimeConfig.host,
    }));
    return;
  }

  if (userCount() === 0) await openSetup();
  else await openWorkbench();
}

if (cli.bootstrapOnly) {
  app.whenReady().then(runBootstrapCli).catch((error) => {
    console.error('[neral-collab]', error && error.message ? error.message : error);
    app.exit(1);
  });
} else {
  const locked = cli.noSingleInstance ? true : app.requestSingleInstanceLock();
  if (!locked) {
    app.quit();
  } else {
    app.on('second-instance', (_event, argv) => {
      if (argv.includes('--agents') && app.isReady()) return openAgents();
      if (!win && !setupWin && localAgents && !appServer) return openAgents();
      const target = win || setupWin;
      if (target) {
        if (target.isMinimized()) target.restore();
        target.focus();
      }
    });
    app.whenReady().then(() => process.argv.includes('--agents') && !silent ? openAgents() : boot()).catch((error) => fatal(error));
  }
}

app.on('window-all-closed', () => {
  if (!silent) app.quit();
});

app.on('before-quit', (event) => {
  if (stopping || (!appServer && !localAgents)) return;
  event.preventDefault();
  shutdown(0);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    shutdown(0);
  });
}
