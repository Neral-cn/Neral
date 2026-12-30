// 内置桌宠窗口的 preload：桌宠页面在主程序里跑时只挂这一个 preload。
//
// sandbox 模式下 preload 不能 require 相对路径，所以这里自带一份与
// desktop-pet/preload.cjs 完全同构的协议 v1 实现（companion.test.cjs 里有逐条对照测试，
// 与桌宠 preload 的导出比对，防止漂移），再补一条桌宠控制条「入口」行的专用意图通道。
//
// 渲染层只拿到三样东西：
//   window.petDemo       关闭 / 鼠标穿透 / 拖拽（与独立桌宠同名同义）
//   window.petHost       协议 v1：订阅命令、上报事件
//   window.neralCompanion 意图：voice / desktop / stop，只上报，不执行、不授权
const VERSION = 1;
const CHANNEL_COMMAND = 'neral-pet:command';
const CHANNEL_EVENT = 'neral-pet:event';
const CHANNEL_INTENT = 'neral-companion:intent';

// 与 renderer/state.js 的枚举保持一致。
const COMMAND_TYPES = Object.freeze({
  state: Object.freeze(['idle', 'listen', 'think', 'speak', 'wait', 'blocked', 'done']),
  mode: Object.freeze(['daily', 'work']),
  emote: Object.freeze(['wave', 'look', 'doze', 'sigh', 'notice', 'hold', 'plane', 'rest']),
  menu: Object.freeze(['open', 'closed']),
});
const EVENT_TYPES = Object.freeze(['ready', 'snapshot', 'intent']);
const SECTORS = Object.freeze(['new', 'bind', 'check', 'progress', 'pause', 'mode']);
const INTENTS = Object.freeze(['voice', 'desktop', 'stop']);
const SNAPSHOT_KEYS = Object.freeze(['mode', 'state', 'menu', 'animation', 'emote', 'speed']);
const MAX_TEXT = 48;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactlyKeys(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && own.every(key => keys.includes(key));
}

function text(value, max = MAX_TEXT) {
  return typeof value === 'string' && value.length <= max ? value : null;
}

// 入站命令：恰好三个键、v 为 1、type 与 value 都在白名单内，其余一律丢弃。
function sanitizeCommand(raw) {
  if (!isPlainObject(raw) || !exactlyKeys(raw, ['type', 'v', 'value'])) return null;
  if (raw.v !== VERSION) return null;
  if (typeof raw.type !== 'string' || !Object.hasOwn(COMMAND_TYPES, raw.type)) return null;
  const value = text(raw.value, 32);
  if (value === null || !COMMAND_TYPES[raw.type].includes(value)) return null;
  return Object.freeze({ v: VERSION, type: raw.type, value });
}

function sanitizeSnapshot(value) {
  if (!isPlainObject(value) || !exactlyKeys(value, SNAPSHOT_KEYS)) return null;
  const mode = text(value.mode, 32);
  const state = text(value.state, 32);
  const menu = text(value.menu, 32);
  if (!COMMAND_TYPES.mode.includes(mode) || !COMMAND_TYPES.state.includes(state)) return null;
  if (!COMMAND_TYPES.menu.includes(menu)) return null;
  if (value.animation !== null && text(value.animation) === null) return null;
  if (value.emote !== null && !COMMAND_TYPES.emote.includes(value.emote)) return null;
  if (typeof value.speed !== 'number' || !Number.isFinite(value.speed) || value.speed <= 0) return null;
  return Object.freeze({
    mode,
    state,
    menu,
    animation: value.animation === null ? null : value.animation,
    emote: value.emote === null ? null : value.emote,
    speed: value.speed,
  });
}

// 出站事件：由渲染层发起，重新构造对象后再 send，避免把渲染层对象引用交给主进程。
function sanitizeEvent(raw) {
  if (!isPlainObject(raw) || !exactlyKeys(raw, ['type', 'v', 'value'])) return null;
  if (raw.v !== VERSION || typeof raw.type !== 'string' || !EVENT_TYPES.includes(raw.type)) return null;
  if (raw.type === 'intent') {
    const value = text(raw.value, 32);
    return value !== null && SECTORS.includes(value)
      ? Object.freeze({ v: VERSION, type: raw.type, value })
      : null;
  }
  const value = sanitizeSnapshot(raw.value);
  return value ? Object.freeze({ v: VERSION, type: raw.type, value }) : null;
}

function createPetHost(ipcRenderer) {
  const listeners = new Set();
  let handler = null;

  // 事件对象只在本闭包内出现：订阅者拿到的是重新构造并冻结的载荷，
  // 拿不到 sender、senderFrame 或其他 Electron 内部引用。
  function onIpcCommand(event, payload) {
    const command = sanitizeCommand(payload);
    if (!command) return;
    for (const listener of [...listeners]) {
      try {
        listener(command);
      } catch {
        // 一个订阅者出错不影响其他订阅者与界面。
      }
    }
  }

  function attach() {
    if (handler || !ipcRenderer || typeof ipcRenderer.on !== 'function') return;
    handler = onIpcCommand;
    ipcRenderer.on(CHANNEL_COMMAND, handler);
  }

  function detach() {
    if (!handler) return;
    const current = handler;
    handler = null;
    try { ipcRenderer.removeListener(CHANNEL_COMMAND, current); } catch { /* 已销毁 */ }
  }

  // 返回取消订阅函数；必须可重复调用，最后一次退订后不再挂着 IPC 监听。
  function onCommand(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    attach();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (!listeners.size) detach();
    };
  }

  function sendEvent(event) {
    if (!ipcRenderer || typeof ipcRenderer.send !== 'function') return false;
    const clean = sanitizeEvent(event);
    if (!clean) return false;
    try {
      ipcRenderer.send(CHANNEL_EVENT, clean);
      return true;
    } catch {
      // 主程序不可用或窗口正在关闭。
      return false;
    }
  }

  return { onCommand, sendEvent, get listenerCount() { return listeners.size; } };
}

// 控制条「入口」行：只上报意图名字，主程序决定是否执行；这里不做任何真实操作。
function createCompanionBridge(ipcRenderer) {
  function intent(name) {
    if (!ipcRenderer || typeof ipcRenderer.send !== 'function') return false;
    if (typeof name !== 'string' || !INTENTS.includes(name)) return false;
    try {
      ipcRenderer.send(CHANNEL_INTENT, name);
      return true;
    } catch {
      return false;
    }
  }
  return { intent };
}

// node --test 用这个导出；Electron sandbox preload 里没有 module，必须守卫住，
// 否则后续 exposeInMainWorld 与原有拖拽入口会整体失效。
if (typeof module === 'object' && module && module.exports) {
  module.exports = {
    VERSION,
    COMMAND_TYPES,
    EVENT_TYPES,
    SECTORS,
    INTENTS,
    SNAPSHOT_KEYS,
    CHANNEL_COMMAND,
    CHANNEL_EVENT,
    CHANNEL_INTENT,
    sanitizeCommand,
    sanitizeEvent,
    createPetHost,
    createCompanionBridge,
  };
}

// 仅在 Electron preload 环境下装配；node --test 直接 require 本文件时跳过。
let electron = null;
try {
  electron = typeof require === 'function' ? require('electron') : null;
} catch {
  electron = null;
}

if (electron && typeof electron === 'object') {
  const { contextBridge, ipcRenderer } = electron;

  if (contextBridge && ipcRenderer) {
    contextBridge.exposeInMainWorld('petDemo', {
      close: () => ipcRenderer.invoke('petDemo:close'),
      setIgnoreMouse: (ignore) => ipcRenderer.invoke('petDemo:setIgnoreMouse', Boolean(ignore)),
      beginDrag: () => ipcRenderer.invoke('petDemo:beginDrag'),
      dragTo: (x, y) => ipcRenderer.invoke('petDemo:dragTo', x, y),
      endDrag: () => ipcRenderer.invoke('petDemo:endDrag'),
    });

    const bridge = createPetHost(ipcRenderer);
    contextBridge.exposeInMainWorld('petHost', {
      version: VERSION,
      onCommand: listener => bridge.onCommand(listener),
      sendEvent: event => bridge.sendEvent(event),
    });

    const companion = createCompanionBridge(ipcRenderer);
    contextBridge.exposeInMainWorld('neralCompanion', {
      version: VERSION,
      intent: name => companion.intent(name),
    });
  }
}
