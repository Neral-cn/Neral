// 主程序 ↔ 桌宠渲染层的命令桥。
// 纯模块：不读 DOM、不引用 Electron，便于在 node --test 下用假 pet 与假桥测试。
// 协议版本 1：主程序发 { v: 1, type, value }，渲染层回 { v: 1, type, value }。
import { EMOTES, MODES, STATES, SEASON_ACTIONS } from './state.js';

export const PROTOCOL_VERSION = 1;

// 唯一合法取值。state/mode/emote 直接沿用状态机导出的枚举，emote 额外接受二期动作 ID（走 setSeason）。
export const COMMAND_TYPES = Object.freeze({
  state: Object.freeze([...STATES]),
  mode: Object.freeze([...MODES]),
  emote: Object.freeze([...EMOTES, ...SEASON_ACTIONS]),
  menu: Object.freeze(['open', 'closed']),
});

export const EVENT_TYPES = Object.freeze(['ready', 'snapshot', 'intent']);
// 六芒星菜单六个扇区；intent 事件只转发这几个名字。
export const SECTORS = Object.freeze(['new', 'bind', 'check', 'progress', 'pause', 'mode']);

const MAX_VALUE = 32;
const COMMAND_KEYS = Object.freeze(['type', 'v', 'value']);
const SNAPSHOT_KEYS = Object.freeze(['mode', 'state', 'menu', 'animation', 'emote', 'speed']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function text(value) {
  return typeof value === 'string' && value.length <= MAX_VALUE ? value : null;
}

// 严格白名单：恰好三个键、v 必须为 1、type 在表内、value 必须是该 type 的枚举成员。
// 任何多余键、原型污染、二进制载荷或超长字符串都按非法处理。
export function parseCommand(raw) {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== COMMAND_KEYS.length) return null;
  if (keys.some(key => !COMMAND_KEYS.includes(key))) return null;
  if (raw.v !== PROTOCOL_VERSION) return null;
  if (typeof raw.type !== 'string' || !Object.hasOwn(COMMAND_TYPES, raw.type)) return null;
  const value = text(raw.value);
  if (value === null || !COMMAND_TYPES[raw.type].includes(value)) return null;
  return Object.freeze({ v: PROTOCOL_VERSION, type: raw.type, value });
}

// 只转发白名单字段，状态机内部对象与快照引用都不离开渲染层。
function snapshotValue(pet) {
  const snapshot = pet.snapshot?.();
  if (!isPlainObject(snapshot) && !(snapshot && typeof snapshot === 'object')) return null;
  const value = {
    mode: text(snapshot.mode),
    state: text(snapshot.state),
    menu: text(snapshot.menu),
    animation: snapshot.animation == null ? null : text(snapshot.animation),
    emote: snapshot.emote == null ? null : text(snapshot.emote),
    speed: typeof snapshot.speed === 'number' && Number.isFinite(snapshot.speed) ? snapshot.speed : 1,
  };
  if (!value.mode || !value.state || !value.menu) return null;
  if (Object.keys(value).some(key => !SNAPSHOT_KEYS.includes(key))) return null;
  return Object.freeze(value);
}

function signatureOf(value) {
  return [value.mode, value.state, value.menu, value.animation, value.emote, value.speed].join('|');
}

/**
 * @param {object} options
 * @param {object} options.pet   createPet() 的实例，需有 snapshot/setState/setMode/setEmote/toggleMenu
 * @param {(cb: (command: unknown) => void) => (() => void) | void} [options.subscribe]
 *        订阅主程序命令，返回取消订阅函数；缺省时桌宠独立运行。
 * @param {(event: object) => void} [options.send] 上报事件；缺省时事件被丢弃。
 */
export function createHost({ pet, subscribe, send } = {}) {
  if (!pet || typeof pet !== 'object') throw new Error('pet required');

  let detached = false;
  let unsubscribe = null;
  let lastSignature = '';

  function emit(type, value) {
    if (detached || typeof send !== 'function') return false;
    try {
      send(Object.freeze({ v: PROTOCOL_VERSION, type, value }));
      return true;
    } catch {
      // 主程序已关闭或桥不可用时保持渲染，不向界面抛错。
      return false;
    }
  }

  function sync() {
    if (detached) return false;
    let value;
    try {
      value = snapshotValue(pet);
    } catch {
      return false;
    }
    if (!value) return false;
    const signature = signatureOf(value);
    if (signature === lastSignature) return false;
    lastSignature = signature;
    emit('snapshot', value);
    return true;
  }

  // 应用一条主程序指令；返回是否被接受。非法指令不触碰状态机。
  function apply(raw) {
    if (detached) return false;
    const command = parseCommand(raw);
    if (!command) return false;
    try {
      if (command.type === 'menu') {
        if (pet.snapshot?.()?.menu !== command.value) pet.toggleMenu?.();
      } else if (command.type === 'state') {
        pet.setState?.(command.value);
      } else if (command.type === 'mode') {
        pet.setMode?.(command.value);
      } else if (SEASON_ACTIONS.includes(command.value)) {
        pet.setSeason?.(command.value);
      } else {
        pet.setEmote?.(command.value);
      }
    } catch {
      return false;
    }
    sync();
    return true;
  }

  // 六芒星菜单被点选：给 ui.js 的 onIntent 用，只转发白名单扇区。
  function intent(sector) {
    if (detached) return false;
    const value = text(sector);
    if (value === null || !SECTORS.includes(value)) return false;
    return emit('intent', value);
  }

  function start() {
    if (detached) return false;
    const value = snapshotValue(pet);
    if (value) {
      lastSignature = signatureOf(value);
      emit('ready', value);
    }
    if (typeof subscribe === 'function') {
      try {
        const off = subscribe(command => { apply(command); });
        unsubscribe = typeof off === 'function' ? off : null;
      } catch {
        // 桥不存在时按无监听处理，桌宠照常独立运行。
        unsubscribe = null;
      }
    }
    return true;
  }

  function destroy() {
    if (detached) return;
    detached = true;
    const off = unsubscribe;
    unsubscribe = null;
    if (typeof off === 'function') {
      try { off(); } catch { /* 已断开 */ }
    }
  }

  return { apply, sync, intent, start, destroy, get attached() { return !detached; } };
}
