// Task 2 状态机实现（v2 增加 emote 动作演示）。
// 纯模块：不碰 DOM、不读时间戳、不注册定时器；一切时间由 tick(t) 注入。
// 同时支持 esbuild（ESM）与 node --test（CJS 动态 import）两种加载方式。

export const MODES = ['daily', 'work'];
export const STATES = ['idle', 'listen', 'think', 'speak', 'wait', 'blocked', 'done'];
// 只有完成态播放一次后回落；其余状态保持循环。
export const LOOPING_STATES = ['idle', 'listen', 'think', 'speak', 'wait', 'blocked'];
export const IDLE_POSES = ['typing', 'board'];

// 一次性动作：播完由 tick 自动清空，回到 idle 常规规则。
// 时长是演示节奏，不是物理时长；timing 全部集中在此表，便于调整。
export const EMOTE_DURATIONS = {
  wave: 1200,
  look: 1600,
  doze: 2400,
  sigh: 1200,
  notice: 900,
  hold: 2000,
};
export const EMOTES = Object.keys(EMOTE_DURATIONS);

const DONE_HOLD_MS = 1600;
const IDLE_ROTATE_MS = 12000;
const SPEED = { daily: 1, work: 1.4 };
// 1-6 依次对应六个可演示状态，顺序取设计稿「在听、思考、说话、等待、阻塞、完成」。
// 注意不含 idle：待机由 done 到时回落进入，没有独立键位。
const KEY_STATES = ['listen', 'think', 'speak', 'wait', 'blocked', 'done'];
// 7/8/9/0 对应前四个 emote；notice 与 hold 只经 setEmote 触发。
const KEY_EMOTES = { 7: 'wave', 8: 'look', 9: 'doze', 0: 'sigh' };
const ANIMATION_OF_IDLE = { typing: 'idle_typing', board: 'idle_board' };

function assertMode(mode) {
  if (!MODES.includes(mode)) throw new TypeError('unknown mode: ' + mode);
}

function assertState(state) {
  if (!STATES.includes(state)) throw new TypeError('unknown state: ' + state);
}

function assertEmote(emote) {
  if (!EMOTES.includes(emote)) throw new TypeError('unknown emote: ' + emote);
}

export function createPet({ onChange, random = Math.random, now = Date.now } = {}) {
  let mode = 'daily';
  let state = 'idle';
  let menu = 'closed';
  let idlePose = 'typing';
  let emote = null;

  // 计时基准：都用绝对时间戳，便于 tick 传任意时刻而无需累加。
  let idleSince = now();
  let doneAt = null;
  let emoteAt = null;

  function animation() {
    // emote 优先：动作期间盖过状态动画，但不动 state 本身。
    if (emote) return emote;
    if (state === 'idle') return ANIMATION_OF_IDLE[idlePose];
    return state;
  }

  function snapshot() {
    return { mode, state, menu, animation: animation(), speed: speedOf(), emote };
  }

  // 动作与完成态固定 1 倍速：它们的时长是按毫秒写死的契约值，
  // 若跟随 work 形态加速，画面会早于计时播完并僵在末帧。仅常规形态随 mode 变。
  function speedOf() {
    if (emote || state === 'done') return 1;
    return SPEED[mode];
  }

  function notify(restart = false) {
    if (typeof onChange === 'function') onChange(snapshot(), restart);
    return snapshot();
  }

  function setMode(next) {
    assertMode(next);
    // 形态切换不重置状态：done 播放中、菜单开着、emote 播放中都保持原样。
    mode = next;
    return notify();
  }

  function setState(next) {
    assertState(next);
    state = next;
    const t = now();
    // 切状态即中断正在播放的 emote：状态优先于动作，避免动作盖住新状态的姿势。
    emote = null;
    emoteAt = null;
    if (next === 'done') {
      doneAt = t;
    } else {
      // 从 done 直接切走：清掉回落计时，避免旧计时把新状态拽回 idle。
      doneAt = null;
    }
    idleSince = t;
    return notify(next === 'done');
  }

  // 触发一次性动作。同一动作正在播放时立即从第一帧重播并重置计时。
  function setEmote(name) {
    if (name === null) {
      emote = null;
      emoteAt = null;
      return notify();
    }
    assertEmote(name);
    emote = name;
    emoteAt = now();
    // restart=true：即使动画名没变，也强制渲染层 setAnimation 从第一帧重播。
    return notify(true);
  }

  function toggleMenu() {
    menu = menu === 'open' ? 'closed' : 'open';
    return notify();
  }

  // 驱动完成态回落、emote 到期与 idle 姿势轮换；返回本次 tick 是否改变了任何状态。
  function tick(t) {
    const at = typeof t === 'number' ? t : now();
    let changed = false;

    if (emote !== null && emoteAt !== null && at - emoteAt >= EMOTE_DURATIONS[emote]) {
      emote = null;
      emoteAt = null;
      changed = true;
    }

    if (state === 'done' && doneAt !== null && at - doneAt >= DONE_HOLD_MS) {
      state = 'idle';
      doneAt = null;
      idleSince = at;
      changed = true;
    }

    // 只有仍在 idle 且没有 emote 时才轮换；动作播放期间不推进姿势。
    if (!emote && state === 'idle' && at - idleSince >= IDLE_ROTATE_MS) {
      const steps = Math.floor((at - idleSince) / IDLE_ROTATE_MS);
      const index = IDLE_POSES.indexOf(idlePose);
      idlePose = IDLE_POSES[(index + steps) % IDLE_POSES.length];
      idleSince += steps * IDLE_ROTATE_MS;
      changed = true;
    }

    if (changed) notify();
    return changed;
  }

  // 返回本次按键生效后的值：状态返回 state，形态返回 mode，菜单返回 menu，
  // emote 返回 emote 名，'?' 与 Escape（菜单已关）返回 'bar'，未识别返回 null。
  function handleKey(key) {
    if (typeof key !== 'string') return null;
    const pressed = key.toLowerCase();

    if (pressed === 'escape') {
      if (menu === 'open') {
        toggleMenu();
        return menu;
      }
      // 菜单已关时把 Esc 交给控制条层处理，状态机只回报目标层。
      return 'bar';
    }
    if (pressed === '?') return 'bar';
    if (pressed === 'm') {
      toggleMenu();
      return menu;
    }
    if (pressed === 'd' || pressed === 'w') {
      setMode(pressed === 'd' ? 'daily' : 'work');
      return mode;
    }
    if (/^[1-6]$/.test(pressed)) {
      const next = KEY_STATES[Number(pressed) - 1];
      setState(next);
      return state;
    }
    if (Object.hasOwn(KEY_EMOTES, pressed)) {
      setEmote(KEY_EMOTES[pressed]);
      return emote;
    }
    return null;
  }

  return {
    get mode() {
      return mode;
    },
    get state() {
      return state;
    },
    get menu() {
      return menu;
    },
    get emote() {
      return emote;
    },
    // 供渲染层判断 done 播放进度；不进入 snapshot 契约。
    get idlePose() {
      return idlePose;
    },
    setMode,
    setState,
    setEmote,
    toggleMenu,
    handleKey,
    tick,
    snapshot,
  };
}
