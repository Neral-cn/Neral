'use strict';
// 内置桌宠 companion 的离线测试：全部用自建的假 Electron 应用跑，
// 不启动真实窗口、不碰用户已有窗口数据、不联网。
//
//   node --test companion.test.cjs
//
// 覆盖：窗口与安全选项、执行器状态转发、桌宠意图转发、可信窗口绑定、
// 显隐与销毁、权限一律拒绝、preload 与桌宠 preload 的协议一致性、
// 以及 renderer/ui.js 的「入口」行联动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const companionModule = require('./companion.cjs');
const companionPreload = require('./companion-preload.cjs');

const PET_ROOT = path.resolve(__dirname, '../../desktop-pet');
const INDEX_FILE = path.join(PET_ROOT, 'index.html');
const INDEX_URL = pathToFileURL(INDEX_FILE).href;
const SNAPSHOT = Object.freeze({
  mode: 'daily',
  state: 'idle',
  menu: 'closed',
  animation: 'idle_typing',
  emote: null,
  speed: 1,
});

// —— 自建临时应用：假 Electron，只实现 companion 用到的那部分 ——
function createFakeElectron() {
  const handlers = new Map();
  const listeners = new Map();
  const windows = [];

  const ipcMain = {
    handle(channel, fn) {
      if (handlers.has(channel)) throw new Error('重复注册 ' + channel);
      handlers.set(channel, fn);
    },
    removeHandler(channel) { handlers.delete(channel); },
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
    },
    removeListener(channel, fn) { listeners.get(channel)?.delete(fn); },
    // 测试侧驱动
    invoke(channel, event, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error('未注册 ' + channel);
      return fn(event, ...args);
    },
    emit(channel, event, ...args) {
      for (const fn of [...(listeners.get(channel) || [])]) fn(event, ...args);
    },
    get handlerCount() { return handlers.size; },
    get listenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };

  class FakeWindow {
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.visible = false;
      this.hidden = false;
      this.position = [0, 0];
      this.ignore = null;
      this.alwaysOnTop = false;
      this.loaded = null;
      this.sent = [];
      this.events = new Map();
      this.windowOpenHandler = null;
      this.permissionRequest = null;
      this.permissionCheck = null;
      this.menu = 'default';
      this.webContents = {
        send: (channel, payload) => { this.sent.push({ channel, payload }); },
        on() {},
        setWindowOpenHandler: (fn) => { this.windowOpenHandler = fn; },
        session: {
          setPermissionRequestHandler: (fn) => { this.permissionRequest = fn; },
          setPermissionCheckHandler: (fn) => { this.permissionCheck = fn; },
        },
      };
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setPosition(x, y) { this.position = [x, y]; }
    getPosition() { return [...this.position]; }
    setMenu(menu) { this.menu = menu; }
    setIgnoreMouseEvents(ignore, options) { this.ignore = { ignore, options }; }
    setAlwaysOnTop(value) { this.alwaysOnTop = value; }
    showInactive() { this.visible = true; this.hidden = false; }
    hide() { this.hidden = true; this.visible = false; }
    isVisible() { return this.visible && !this.hidden && !this.destroyed; }
    destroy() { this.destroyed = true; this.fire('closed'); }
    loadFile(file) { this.loaded = file; return Promise.resolve(); }
    once(type, fn) { this.on(type, fn); }
    on(type, fn) {
      if (!this.events.has(type)) this.events.set(type, []);
      this.events.get(type).push(fn);
    }
    fire(type, ...args) { for (const fn of this.events.get(type) || []) fn(...args); }
  }

  const screen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    getCursorScreenPoint: () => ({ x: 400, y: 300 }),
  };

  return { BrowserWindow: FakeWindow, ipcMain, screen, windows };
}

function trusted(win, url = INDEX_URL) {
  return { sender: win.webContents, senderFrame: { url } };
}

function setup(extra = {}) {
  const electron = createFakeElectron();
  const intents = [];
  const drags = [];
  const companion = companionModule.createCompanion({
    electron,
    petRoot: PET_ROOT,
    onIntent: (name) => { intents.push(name); },
    createDrag: (hooks) => {
      drags.push(hooks);
      return { begin: () => true, moveTo: () => true, end: () => true, isActive: () => false };
    },
    ...extra,
  });
  return { electron, intents, drags, companion };
}

async function shown(extra) {
  const context = setup(extra);
  const result = await context.companion.handle({ op: 'show' });
  assert.equal(result.ok, true);
  const win = context.electron.windows.at(-1);
  // 模拟页面加载完成。
  win.fire('ready-to-show');
  return { ...context, win };
}

function ready(electron, win) {
  electron.ipcMain.emit('neral-pet:event', trusted(win), { v: 1, type: 'ready', value: SNAPSHOT });
}

test('桌宠目录：../pet 优先，其次开发路径，最后 build-collab 复制出的 agents/pet', () => {
  assert.equal(companionModule.resolvePetRoot(), PET_ROOT);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-root-'));
  try {
    const agents = path.join(base, 'desktop-collab', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    assert.equal(companionModule.resolvePetRoot(agents), null);

    // 只有 agents/pet（打包后的实际布局）时也要能找到。
    const inAgents = path.join(agents, 'pet');
    fs.mkdirSync(inAgents, { recursive: true });
    fs.writeFileSync(path.join(inAgents, 'index.html'), '');
    assert.equal(companionModule.resolvePetRoot(agents), inAgents);

    // 开发路径优先于 agents/pet：跑过一次构建后，agents/pet 只是快照，不能遮住源码。
    const dev = path.join(base, 'desktop-pet');
    fs.mkdirSync(dev, { recursive: true });
    fs.writeFileSync(path.join(dev, 'index.html'), '');
    assert.equal(companionModule.resolvePetRoot(agents), dev);

    const packaged = path.join(base, 'desktop-collab', 'pet');
    fs.mkdirSync(packaged, { recursive: true });
    fs.writeFileSync(path.join(packaged, 'index.html'), '');
    assert.equal(companionModule.resolvePetRoot(agents), packaged);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('show：透明置顶无边框窗口，复用桌宠页面与 companion-preload，位置落在工作区内', async () => {
  const { electron, companion, win } = await shown();
  const options = win.options;
  assert.equal(options.transparent, true);
  assert.equal(options.frame, false);
  assert.equal(options.alwaysOnTop, true);
  assert.equal(options.skipTaskbar, true);
  assert.equal(options.hasShadow, false);
  assert.equal(options.webPreferences.preload, path.join(__dirname, 'companion-preload.cjs'));
  assert.equal(options.webPreferences.contextIsolation, true);
  assert.equal(options.webPreferences.sandbox, true);
  assert.equal(options.webPreferences.nodeIntegration, false);
  assert.equal(win.loaded, INDEX_FILE);
  assert.equal(win.menu, null);
  assert.equal(win.visible, true);
  assert.equal(win.alwaysOnTop, true);
  // 初始即穿透，且带 forward。
  assert.deepEqual(win.ignore, { ignore: true, options: { forward: true } });
  assert.ok(win.position[0] >= 0 && win.position[0] + companionModule.WIDTH <= 1920);
  assert.ok(win.position[1] >= 0 && win.position[1] + companionModule.HEIGHT <= 1040);
  // 重复 show 复用同一窗口。
  await companion.handle({ op: 'show' });
  assert.equal(electron.windows.length, 1);
  companion.dispose();
});

test('窗口安全：拒绝新窗口、拒绝导航、拒绝 webview、权限一律不授权', async () => {
  const { electron, companion, win } = await shown();
  assert.deepEqual(win.windowOpenHandler({ url: 'https://example.com' }), { action: 'deny' });
  assert.equal(typeof win.permissionRequest, 'function');
  assert.equal(typeof win.permissionCheck, 'function');
  const answers = [];
  win.permissionRequest({}, 'media', (value) => answers.push(value));
  assert.deepEqual(answers, [false]);
  assert.equal(win.permissionCheck({}, 'media'), false);
  assert.equal(electron.ipcMain.handlerCount, 5);
  companion.dispose();
});

test('state：执行器状态跟随桌宠；未就绪时记住、就绪后补发；非法名字拒绝', async () => {
  const { electron, companion, win } = await shown();
  assert.equal(companion.state('blocked'), false);
  assert.equal(win.sent.length, 0);

  ready(electron, win);
  assert.deepEqual(win.sent.at(-1), {
    channel: 'neral-pet:command',
    payload: { v: 1, type: 'state', value: 'blocked' },
  });

  assert.equal(companion.state('think'), true);
  assert.deepEqual(win.sent.at(-1).payload, { v: 1, type: 'state', value: 'think' });

  for (const name of ['speak', 'wait', 'done', 'idle', 'listen']) {
    assert.equal(companion.state(name), true);
    assert.equal(win.sent.at(-1).payload.value, name);
  }

  const before = win.sent.length;
  for (const name of ['', 'running', 'THINK', null, undefined, 42, {}]) {
    assert.equal(companion.state(name), false);
  }
  assert.equal(win.sent.length, before);
  companion.dispose();
});

test('桌宠协议事件：只把「暂停全部」转成 stop，其余扇区与非法载荷丢弃', async () => {
  const { electron, companion, intents, win } = await shown();
  const channel = companionModule.EVENT_CHANNEL;

  electron.ipcMain.emit(channel, trusted(win), { v: 1, type: 'intent', value: 'pause' });
  assert.deepEqual(intents, ['stop']);

  for (const sector of ['new', 'bind', 'check', 'progress', 'mode']) {
    electron.ipcMain.emit(channel, trusted(win), { v: 1, type: 'intent', value: sector });
  }
  assert.deepEqual(intents, ['stop']);

  const junk = [
    null,
    'pause',
    { v: 2, type: 'intent', value: 'pause' },
    { v: 1, type: 'intent' },
    { v: 1, type: 'intent', value: 42 },
    { v: 1, type: 'unknown', value: 'pause' },
    { v: 1, type: 'intent', value: 'toString' },
  ];
  for (const payload of junk) {
    electron.ipcMain.emit(channel, trusted(win), payload);
  }
  assert.deepEqual(intents, ['stop']);
  companion.dispose();
});

test('入口行意图：voice / desktop / stop 原样转发，其它值丢弃', async () => {
  const { electron, companion, intents, win } = await shown();
  const channel = companionModule.INTENT_CHANNEL;
  for (const name of companionModule.INTENTS) {
    electron.ipcMain.emit(channel, trusted(win), name);
  }
  assert.deepEqual(intents, ['voice', 'desktop', 'stop']);

  for (const value of ['pause', 'VOICE', '', null, undefined, 7, { name: 'voice' }, ['voice']]) {
    electron.ipcMain.emit(channel, trusted(win), value);
  }
  assert.deepEqual(intents, ['voice', 'desktop', 'stop']);
  companion.dispose();
});

test('可信窗口绑定：别的发送者、别的页面、窗口销毁后一律不转发', async () => {
  const { electron, companion, intents, win } = await shown();
  const channel = companionModule.INTENT_CHANNEL;
  const event = companionModule.EVENT_CHANNEL;

  // 别的 webContents。
  electron.ipcMain.emit(channel, { sender: { fake: true }, senderFrame: { url: INDEX_URL } }, 'voice');
  // 本窗口但帧 URL 不是桌宠页面。
  electron.ipcMain.emit(channel, trusted(win, 'file:///elsewhere/index.html'), 'voice');
  // 没有 senderFrame 的旧事件对象里夹带 senderFrame 字段也不认。
  electron.ipcMain.emit(channel, { sender: win.webContents, senderFrame: { url: 'about:blank' } }, 'voice');
  electron.ipcMain.emit(event, { sender: { fake: true } }, { v: 1, type: 'intent', value: 'pause' });
  assert.deepEqual(intents, []);

  electron.ipcMain.emit(channel, trusted(win), 'voice');
  assert.deepEqual(intents, ['voice']);

  // 窗口销毁后同样不可信。
  electron.ipcMain.invoke('petDemo:close', trusted(win));
  electron.ipcMain.emit(channel, trusted(win), 'desktop');
  assert.deepEqual(intents, ['voice']);
  companion.dispose();
});

test('穿透与拖拽复用：petDemo 通道只认本窗口，位置不落盘', async () => {
  const { electron, companion, drags, win } = await shown();
  assert.equal(drags.length, 1);
  const hooks = drags[0];
  for (const name of ['getCursorPoint', 'getWindowPosition', 'setWindowPosition', 'persist']) {
    assert.equal(typeof hooks[name], 'function');
  }
  // 拖拽唯一坐标源是系统光标；persist 必须是空操作，不写用户数据。
  assert.deepEqual(hooks.getCursorPoint(), { x: 400, y: 300 });
  assert.deepEqual(hooks.getWindowPosition(), win.getPosition());
  assert.equal(hooks.persist(), undefined);

  assert.equal(electron.ipcMain.invoke('petDemo:setIgnoreMouse', trusted(win), false), true);
  assert.deepEqual(win.ignore, { ignore: false, options: { forward: true } });
  assert.equal(electron.ipcMain.invoke('petDemo:setIgnoreMouse', { sender: {} }, false), false);
  assert.deepEqual(win.ignore, { ignore: false, options: { forward: true } });

  assert.equal(electron.ipcMain.invoke('petDemo:beginDrag', trusted(win)), true);
  assert.equal(electron.ipcMain.invoke('petDemo:dragTo', trusted(win), 1, 2), true);
  assert.equal(electron.ipcMain.invoke('petDemo:endDrag', trusted(win)), true);
  assert.equal(electron.ipcMain.invoke('petDemo:beginDrag', { sender: {} }), false);

  // 失焦恢复穿透。
  win.fire('blur');
  assert.deepEqual(win.ignore, { ignore: true, options: { forward: true } });
  companion.dispose();
});

test('handle：show / hide / status / 未知操作，销毁后一律拒绝', async () => {
  const { electron, companion, win } = await shown();
  const status = await companion.handle({ op: 'status' });
  assert.equal(status.ok, true);
  assert.equal(status.visible, true);
  assert.equal(status.ready, false);
  assert.equal(status.state, 'idle');

  const hidden = await companion.handle({ op: 'hide' });
  assert.deepEqual(hidden, { ok: true, visible: false });
  assert.equal(win.isVisible(), false);
  assert.equal(win.isDestroyed(), false);

  await companion.handle({ op: 'show' });
  assert.equal(win.isVisible(), true);
  assert.equal(electron.windows.length, 1);

  for (const req of [undefined, null, 'show', 42, ['show'], { op: 'open' }, { op: 'show', extra: 1 }, {}]) {
    const result = await companion.handle(req);
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, 'string');
  }

  // 退出按钮关窗后再 show 会重建。
  electron.ipcMain.invoke('petDemo:close', trusted(win));
  assert.equal(win.isDestroyed(), true);
  const again = await companion.handle({ op: 'show' });
  assert.equal(again.ok, true);
  assert.equal(electron.windows.length, 2);

  companion.dispose();
  assert.equal(electron.ipcMain.handlerCount, 0);
  assert.equal(electron.ipcMain.listenerCount, 0);
  assert.equal(electron.windows.at(-1).isDestroyed(), true);
  const after = await companion.handle({ op: 'show' });
  assert.equal(after.ok, false);
  assert.equal(companion.state('think'), false);
});

test('缺 Electron 或缺桌宠资源时只报错，不抛异常', async () => {
  const withoutElectron = companionModule.createCompanion({ electron: null, petRoot: PET_ROOT });
  const first = await withoutElectron.handle({ op: 'show' });
  assert.equal(first.ok, false);
  assert.match(first.error, /Electron/);
  withoutElectron.dispose();

  const missingRoot = path.join(os.tmpdir(), 'companion-missing-' + process.pid);
  const withoutRoot = companionModule.createCompanion({ electron: createFakeElectron(), petRoot: missingRoot });
  const second = await withoutRoot.handle({ op: 'show' });
  assert.equal(second.ok, false);
  assert.match(second.error, /桌宠资源目录/);
  withoutRoot.dispose();
});

test('源码边界：不写用户窗口数据、不弹确认框、不自动授权', () => {
  const source = fs.readFileSync(path.join(__dirname, 'companion.cjs'), 'utf8');
  for (const forbidden of ['pet-window.json', 'writeFile', 'showMessageBox', 'dialog', 'openExternal']) {
    assert.equal(source.includes(forbidden), false, 'companion.cjs 不应出现 ' + forbidden);
  }
  assert.equal(source.includes('setPermissionRequestHandler'), true);
  assert.equal(source.includes('callback(false)'), true);
});

test('companion-preload：与桌宠 preload 的协议 v1 完全一致', () => {
  const petPreload = require(path.join(PET_ROOT, 'preload.cjs'));
  assert.equal(companionPreload.VERSION, petPreload.VERSION);
  assert.equal(companionPreload.CHANNEL_COMMAND, petPreload.CHANNEL_COMMAND);
  assert.equal(companionPreload.CHANNEL_EVENT, petPreload.CHANNEL_EVENT);
  assert.deepEqual(companionPreload.COMMAND_TYPES, petPreload.COMMAND_TYPES);
  assert.deepEqual(companionPreload.EVENT_TYPES, petPreload.EVENT_TYPES);
  assert.deepEqual(companionPreload.SECTORS, petPreload.SECTORS);

  const commands = [
    { v: 1, type: 'state', value: 'think' },
    { v: 1, type: 'state', value: 'idle' },
    { v: 1, type: 'mode', value: 'work' },
    { v: 1, type: 'emote', value: 'wave' },
    { v: 1, type: 'menu', value: 'open' },
    { v: 1, type: 'menu', value: 'closed' },
    { v: 1, type: 'state', value: 'nope' },
    { v: 1, type: 'nope', value: 'think' },
    { v: 2, type: 'state', value: 'think' },
    { v: 1, type: 'state' },
    { v: 1, type: 'state', value: 'think', extra: 1 },
    { v: 1, type: 'state', value: 'x'.repeat(33) },
    { v: 1, type: 'state', value: 42 },
    null,
    'state',
    ['state'],
    { type: 'state', value: 'think', v: 1 },
  ];
  for (const payload of commands) {
    assert.deepEqual(
      companionPreload.sanitizeCommand(payload),
      petPreload.sanitizeCommand(payload),
      '命令校验应一致：' + JSON.stringify(payload)
    );
  }

  const events = [
    { v: 1, type: 'ready', value: SNAPSHOT },
    { v: 1, type: 'snapshot', value: SNAPSHOT },
    { v: 1, type: 'intent', value: 'pause' },
    { v: 1, type: 'intent', value: 'voice' },
    { v: 1, type: 'intent', value: 'nope' },
    { v: 1, type: 'snapshot', value: { ...SNAPSHOT, speed: 0 } },
    { v: 1, type: 'snapshot', value: { ...SNAPSHOT, extra: 1 } },
    { v: 1, type: 'snapshot', value: null },
    { v: 1, type: 'ready' },
    null,
  ];
  for (const payload of events) {
    assert.deepEqual(
      companionPreload.sanitizeEvent(payload),
      petPreload.sanitizeEvent(payload),
      '事件校验应一致：' + JSON.stringify(payload)
    );
  }
});

test('第二期白名单：两份 preload 放行 plane/rest，拒绝伪造值；打包按目录 glob 收进两个包', () => {
  const petPreload = require(path.join(PET_ROOT, 'preload.cjs'));
  for (const preload of [companionPreload, petPreload]) {
    for (const value of ['plane', 'rest']) {
      const clean = preload.sanitizeCommand({ v: 1, type: 'emote', value });
      assert.deepEqual(clean, { v: 1, type: 'emote', value });
      assert.ok(Object.isFrozen(clean));
      const snapEvent = preload.sanitizeEvent({ v: 1, type: 'snapshot', value: { ...SNAPSHOT, animation: value, emote: value, speed: 1 } });
      assert.ok(snapEvent && snapEvent.value, '快照事件应允许 emote=' + value);
      assert.equal(snapEvent.value.emote, value);
      assert.equal(snapEvent.value.animation, value);
    }
    for (const bad of ['plane2', 'restful', 'Plane', 'download']) {
      assert.equal(preload.sanitizeCommand({ v: 1, type: 'emote', value: bad }), null);
      assert.equal(preload.sanitizeEvent({ v: 1, type: 'snapshot', value: { ...SNAPSHOT, emote: bad } }), null);
    }
  }

  const petPkg = JSON.parse(fs.readFileSync(path.join(PET_ROOT, 'package.json'), 'utf8'));
  assert.ok(petPkg.build.files.includes('assets/pet/season2/**'), '独立桌宠包 files 需含 assets/pet/season2/**');

  const collabRoot = path.join(__dirname, '..');
  const collabPkg = JSON.parse(fs.readFileSync(path.join(collabRoot, 'package.json'), 'utf8'));
  assert.ok(collabPkg.build.files.includes('agents/pet/assets/pet/season2/**'), '主程序包 files 需含 agents/pet/assets/pet/season2/**');

  const buildSource = fs.readFileSync(path.join(collabRoot, 'build-collab.mjs'), 'utf8');
  assert.match(buildSource, /assets['"],\s*['"]pet['"],\s*['"]season2/, 'copyPetAssets 应按目录复制 season2');
  assert.match(buildSource, /fs\.cpSync\(season2,/, 'copyPetAssets 需用 cpSync 整目录复制');
});

test('companion-preload：命令订阅可退订，事件与意图只发白名单值', () => {
  const sent = [];
  const fake = {
    on() {},
    removeListener() {},
    send: (channel, payload) => { sent.push({ channel, payload }); },
  };
  const host = companionPreload.createPetHost(fake);
  const seen = [];
  const off = host.onCommand((command) => seen.push(command));
  assert.equal(host.listenerCount, 1);
  off();
  off();
  assert.equal(host.listenerCount, 0);

  assert.equal(host.sendEvent({ v: 1, type: 'intent', value: 'pause' }), true);
  assert.equal(host.sendEvent({ v: 1, type: 'intent', value: 'voice' }), false);
  assert.deepEqual(sent, [{ channel: 'neral-pet:event', payload: { v: 1, type: 'intent', value: 'pause' } }]);

  const bridge = companionPreload.createCompanionBridge(fake);
  for (const name of ['voice', 'desktop', 'stop']) assert.equal(bridge.intent(name), true);
  for (const name of ['pause', '', 'VOICE', null, 42, {}]) assert.equal(bridge.intent(name), false);
  assert.deepEqual(sent.slice(1), [
    { channel: 'neral-companion:intent', payload: 'voice' },
    { channel: 'neral-companion:intent', payload: 'desktop' },
    { channel: 'neral-companion:intent', payload: 'stop' },
  ]);
});

// —— renderer/ui.js 的「入口」行联动：自建最小 DOM 验证，不启动真实窗口 ——
function stubElement(tag, id, registry) {
  const handlers = new Map();
  return {
    tagName: tag,
    id: id || '',
    className: '',
    type: '',
    textContent: '',
    hidden: false,
    inert: false,
    dataset: {},
    children: [],
    append(...nodes) {
      for (const node of nodes) {
        this.children.push(node);
        if (node.id) registry.set(node.id, node);
      }
    },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    setAttribute(name, value) { this[name] = String(value); },
    getAttribute(name) { return this[name] ?? null; },
    addEventListener(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
    },
    removeEventListener(type, fn) { handlers.get(type)?.delete(fn); },
    click() { for (const fn of [...(handlers.get('click') || [])]) fn({ button: 0 }); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0 }; },
    contains() { return false; },
    getContext() { return { getImageData: () => ({ data: [] }) }; },
    setPointerCapture() {},
    releasePointerCapture() {},
  };
}

function stubDom() {
  const registry = new Map();
  for (const id of ['stage', 'pet-hit', 'pet-bar', 'pet-menu', 'pet-badges', 'pet-toast', 'pet-menu-toggle', 'pet-exit', 'pet']) {
    registry.set(id, stubElement('div', id, registry));
  }
  const document = {
    getElementById: (id) => registry.get(id) || null,
    querySelectorAll: () => [],
    createElement: (tag) => stubElement(tag, '', registry),
    documentElement: stubElement('html', '', registry),
    elementFromPoint: () => null,
  };
  const window = {
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    focus() {},
  };
  return { document, window, registry };
}

function stubPet() {
  const snapshot = { mode: 'daily', state: 'idle', menu: 'closed', animation: 'idle_typing', emote: null, speed: 1 };
  return {
    snapshot: () => ({ ...snapshot }),
    setState() {},
    setMode() {},
    setEmote() {},
    toggleMenu() {},
    handleKey: () => null,
  };
}

test('renderer/ui.js：控制条补出「入口」行，点击只上报意图名字', async () => {
  const dom = stubDom();
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  try {
    const { createUi } = await import(pathToFileURL(path.join(PET_ROOT, 'renderer', 'ui.js')).href);
    const intents = [];
    dom.window.neralCompanion = { intent: (name) => { intents.push(name); return true; } };
    const ui = createUi({ pet: stubPet() });

    const row = dom.registry.get('pet-companion-row');
    assert.ok(row, '应当补出入口行');
    assert.equal(row.className, 'pet-bar-row');
    const buttons = row.children.filter((node) => node.tagName === 'button');
    assert.deepEqual(buttons.map((button) => button.dataset.companion), ['desktop', 'voice', 'stop']);
    assert.deepEqual(buttons.map((button) => button.textContent), ['桌面操控', '语音', '停止']);

    for (const button of buttons) button.click();
    assert.deepEqual(intents, ['desktop', 'voice', 'stop']);
    const toast = dom.registry.get('pet-toast');
    assert.equal(toast.hidden, false);
    assert.equal(toast.textContent, '已请求：停止');

    // 同一 DOM 再建一次不会重复补行。
    createUi({ pet: stubPet() });
    assert.equal(dom.registry.get('pet-bar').children.filter((node) => node.id === 'pet-companion-row').length, 1);

    // 主程序未接入：只提示，不抛错、不执行任何操作。
    delete dom.window.neralCompanion;
    for (const button of buttons) button.click();
    assert.equal(toast.textContent, '主程序未接入，入口不可用');
    assert.deepEqual(intents, ['desktop', 'voice', 'stop']);

    // 桥抛错同样降级。
    dom.window.neralCompanion = { intent: () => { throw new Error('bridge down'); } };
    for (const button of buttons) button.click();
    assert.equal(toast.textContent, '主程序未接入，入口不可用');

    ui.destroy();
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
