const test = require('node:test');
const assert = require('node:assert/strict');

// state.js 是 ESM，测试文件是 cjs；用动态 import 取到命名导出。
let createPet;
test.before(async () => {
  ({ createPet } = await import('./state.js'));
});

const T0 = 1_000_000;

function setup(extra = {}) {
  const changes = [];
  let clock = T0;
  const pet = createPet({
    onChange: (s) => changes.push(s),
    random: () => 0.5,
    now: () => clock,
    ...extra,
  });
  return {
    pet,
    changes,
    at: (t) => clock + t,
    // 把虚拟时钟推进到 T0 + t 再 tick（原有测试按绝对时刻书写）。
    advance(t) {
      clock = T0 + t;
      pet.tick(clock);
    },
    // 相对当前时刻再推进 t 毫秒；中途重新触发计时类动作时用它。
    wait(t) {
      clock += t;
      pet.tick(clock);
    },
  };
}

test('初始快照为日常 idle 打字姿势', async () => {
  const { pet } = setup();
  assert.deepEqual(pet.snapshot(), {
    mode: 'daily',
    state: 'idle',
    menu: 'closed',
    animation: 'idle_typing',
    speed: 1,
    emote: null,
  });
  assert.equal(pet.mode, 'daily');
  assert.equal(pet.state, 'idle');
  assert.equal(pet.menu, 'closed');
});

test('六个非完成状态都能切换，animation 等于 state 名', async () => {
  const { pet } = setup();
  for (const state of ['listen', 'think', 'speak', 'wait', 'blocked']) {
    pet.setState(state);
    assert.equal(pet.state, state);
    assert.equal(pet.snapshot().animation, state);
  }
});

test('双形态切换，speed 随之变化且状态不变', async () => {
  const { pet } = setup();
  assert.equal(pet.snapshot().speed, 1);
  pet.setMode('work');
  assert.equal(pet.mode, 'work');
  assert.equal(pet.snapshot().speed, 1.4);
  pet.setState('think');
  pet.setMode('daily');
  assert.equal(pet.snapshot().speed, 1);
  assert.equal(pet.state, 'think');
});

test('done 播放一次，1.6 秒后回落 idle', async () => {
  const { pet, advance } = setup();
  pet.setState('done');
  assert.equal(pet.state, 'done');
  assert.equal(pet.snapshot().animation, 'done');
  advance(1000);
  assert.equal(pet.state, 'done', '1 秒时仍在播放');
  advance(1599);
  assert.equal(pet.state, 'done', '1.599 秒时仍未回落');
  advance(1600);
  assert.equal(pet.state, 'idle');
  assert.equal(pet.snapshot().animation, 'idle_typing');
});

test('菜单开合中切形态不丢菜单状态', async () => {
  const { pet } = setup();
  pet.toggleMenu();
  assert.equal(pet.menu, 'open');
  pet.setMode('work');
  assert.equal(pet.menu, 'open', '切形态不应关闭菜单');
  assert.equal(pet.mode, 'work');
  pet.toggleMenu();
  assert.equal(pet.menu, 'closed');
});

test('done 播放中直接切 speak 无残留，不再回落', async () => {
  const { pet, advance } = setup();
  pet.setState('done');
  advance(800);
  pet.setState('speak');
  assert.equal(pet.state, 'speak');
  // 原 done 计时应被清除：跨过 1600ms 也不能把 speak 拽回 idle。
  advance(2400);
  assert.equal(pet.state, 'speak', '旧的 done 计时不得残留');
  assert.equal(pet.snapshot().animation, 'speak');
});

test('idle 姿势每 12 秒在 typing 与 board 之间轮换', async () => {
  const { pet, advance } = setup();
  assert.equal(pet.snapshot().animation, 'idle_typing');
  advance(11999);
  assert.equal(pet.snapshot().animation, 'idle_typing');
  advance(12000);
  assert.equal(pet.snapshot().animation, 'idle_board');
  advance(24000);
  assert.equal(pet.snapshot().animation, 'idle_typing');
  assert.equal(pet.state, 'idle');
});

test('handleKey 1-6 严格映射六个演示状态，不含 idle', async () => {
  // 冻结契约：1-6 = 在听、思考、说话、等待、阻塞、完成。
  const frozen = ['listen', 'think', 'speak', 'wait', 'blocked', 'done'];
  const { pet } = setup();
  for (let i = 1; i <= 6; i += 1) {
    assert.equal(pet.handleKey(String(i)), frozen[i - 1], '按键 ' + i);
    assert.equal(pet.state, frozen[i - 1], '状态 ' + frozen[i - 1]);
  }
  // idle 不在键位内：任何 1-6 都不会回到 idle。
  assert.ok(!frozen.includes('idle'));
});

test('handleKey 映射：1-6 切状态、d/w 切形态、m 切菜单、? 返回 bar', async () => {
  const { pet } = setup();
  const expected = ['listen', 'think', 'speak', 'wait', 'blocked', 'done'];
  for (let i = 1; i <= 6; i += 1) {
    assert.equal(pet.handleKey(String(i)), expected[i - 1]);
    assert.equal(pet.state, expected[i - 1]);
  }
  assert.equal(pet.handleKey('d'), 'daily');
  assert.equal(pet.handleKey('w'), 'work');
  assert.equal(pet.handleKey('m'), 'open');
  assert.equal(pet.handleKey('m'), 'closed');
  assert.equal(pet.handleKey('?'), 'bar');
  assert.equal(pet.handleKey('x'), null);
  assert.equal(pet.handleKey(null), null);
});

test('handleKey 7-0 触发 emote，未定义键仍返回 null', async () => {
  const { pet } = setup();
  assert.equal(pet.handleKey('7'), 'wave');
  assert.equal(pet.emote, 'wave');
  assert.equal(pet.handleKey('8'), 'look');
  assert.equal(pet.emote, 'look');
  assert.equal(pet.handleKey('9'), 'doze');
  assert.equal(pet.emote, 'doze');
  assert.equal(pet.handleKey('0'), 'sigh');
  assert.equal(pet.emote, 'sigh');
  // 7-0 之外的数字仍走状态映射（5 = 阻塞）。
  assert.equal(pet.handleKey('5'), 'blocked', '5 仍是状态键');
  assert.equal(pet.handleKey('7'), 'wave');
});

test('7-0 严格映射 wave、look、doze、sigh', async () => {
  const frozen = { 7: 'wave', 8: 'look', 9: 'doze', 0: 'sigh' };
  for (const [key, name] of Object.entries(frozen)) {
    const { pet } = setup();
    assert.equal(pet.handleKey(key), name, '按键 ' + key);
    assert.equal(pet.emote, name, 'emote 为 ' + name);
    assert.equal(pet.snapshot().animation, name);
  }
});

test('Escape：菜单开着时关闭并返回 menu，否则返回 bar', async () => {
  const { pet } = setup();
  assert.equal(pet.handleKey('Escape'), 'bar', '菜单已关时交给控制条');
  pet.toggleMenu();
  assert.equal(pet.handleKey('Escape'), 'closed');
  assert.equal(pet.menu, 'closed');
  assert.equal(pet.handleKey('Escape'), 'bar');
});

test('每次状态变化都通知 onChange，且快照只多一个 emote 字段', async () => {
  const { pet, changes } = setup();
  pet.setState('listen');
  pet.setMode('work');
  pet.toggleMenu();
  assert.equal(changes.length, 3);
  for (const snap of changes) {
    assert.deepEqual(Object.keys(snap).sort(), ['animation', 'emote', 'menu', 'mode', 'speed', 'state']);
    assert.equal(snap.emote, null);
  }
  // 无变化时 tick 不触发通知。
  const before = changes.length;
  pet.tick(T0 + 10);
  assert.equal(changes.length, before);
});

test('非法入参抛出，不静默改状态', async () => {
  const { pet } = setup();
  assert.throws(() => pet.setMode('weekend'), /unknown mode/);
  assert.throws(() => pet.setState('sleeping'), /unknown state/);
  assert.throws(() => pet.setEmote('dance'), /unknown emote/);
  assert.equal(pet.mode, 'daily');
  assert.equal(pet.state, 'idle');
  assert.equal(pet.emote, null);
});

// ---- v2：emote 动作演示 ----

test('初始 emote 为 null，animation 不受影响', async () => {
  const { pet } = setup();
  assert.equal(pet.emote, null);
  assert.equal(pet.snapshot().emote, null);
  assert.equal(pet.snapshot().animation, 'idle_typing');
});

test('setEmote 后 animation 等于 emote，state 保持不变', async () => {
  const { pet } = setup();
  pet.setState('think');
  pet.setEmote('wave');
  const snap = pet.snapshot();
  assert.equal(snap.emote, 'wave');
  assert.equal(snap.animation, 'wave');
  assert.equal(snap.state, 'think', 'emote 不改变 state');
});

test('emote 盖过 idle 姿势，idle 时 animation 也返回 emote', async () => {
  const { pet } = setup();
  assert.equal(pet.state, 'idle');
  pet.setEmote('hold');
  assert.equal(pet.snapshot().animation, 'hold');
  assert.equal(pet.state, 'idle');
});

test('冻结的六个 emote 名单与时长', async () => {
  const { EMOTE_DURATIONS, EMOTES } = await import('./state.js');
  // 名单冻结为六个，顺序按契约书写。
  assert.deepEqual(EMOTES, ['wave', 'look', 'doze', 'sigh', 'notice', 'hold']);
  assert.deepEqual(EMOTE_DURATIONS, {
    wave: 1200, look: 1600, doze: 2400, sigh: 1200, notice: 900, hold: 2000,
  });
});

test('六个 emote 到时 tick 自动清空并回到原规则', async () => {
  const { EMOTE_DURATIONS } = await import('./state.js');
  assert.equal(Object.keys(EMOTE_DURATIONS).length, 6);
  for (const [name, ms] of Object.entries(EMOTE_DURATIONS)) {
    const { pet, advance } = setup();
    pet.setEmote(name);
    assert.equal(pet.emote, name);
    advance(ms - 1);
    assert.equal(pet.emote, name, name + ' 在 ' + (ms - 1) + 'ms 仍应播放');
    advance(ms);
    assert.equal(pet.emote, null, name + ' 在 ' + ms + 'ms 应清空');
    assert.equal(pet.snapshot().animation, 'idle_typing', name + ' 清空后回到 idle 规则');
  }
});

test('emote 结束仍保持当前 state 的动画', async () => {
  const { pet, advance } = setup();
  pet.setState('blocked');
  pet.setEmote('sigh');
  advance(1200);
  assert.equal(pet.emote, null);
  assert.equal(pet.state, 'blocked');
  assert.equal(pet.snapshot().animation, 'blocked');
});

test('同名 emote 重复触发立即重播并重置计时', async () => {
  const { pet, changes, wait } = setup();
  pet.setEmote('look');
  const afterFirst = changes.length;
  wait(1000);
  assert.equal(pet.emote, 'look');
  // 中途再按同一个键：立即从第一帧重播——产生新通知（restart 快照）并重置计时。
  pet.setEmote('look');
  assert.equal(changes.length, afterFirst + 1, '同名重复触发必须产生重播快照');
  assert.equal(pet.snapshot().animation, 'look');
  // 计时已重置：从第二次触发起算，1599ms 仍在，1600ms 到期。
  wait(1599);
  assert.equal(pet.emote, 'look', '重置计时后 1599ms 仍在播放');
  wait(1);
  assert.equal(pet.emote, null, '1600ms 到期');
});

test('播放中换另一个 emote 立即切换，旧时长不残留', async () => {
  const { pet, wait } = setup();
  pet.setEmote('doze');
  wait(2000);
  pet.setEmote('notice');
  assert.equal(pet.emote, 'notice');
  wait(899);
  assert.equal(pet.emote, 'notice');
  wait(1);
  assert.equal(pet.emote, null, '旧的 doze 计时不得让 notice 提前清除');
});

test('setEmote(null) 立即清空', async () => {
  const { pet } = setup();
  pet.setEmote('hold');
  pet.setEmote(null);
  assert.equal(pet.emote, null);
  assert.equal(pet.snapshot().animation, 'idle_typing');
});

test('emote 播放期间不打断 done 回落，也不推进 idle 姿势', async () => {
  const { pet, advance } = setup();
  pet.setState('done');
  pet.setEmote('doze');
  advance(1600);
  assert.equal(pet.state, 'idle', 'done 仍按 1.6 秒回落');
  assert.equal(pet.emote, 'doze', 'emote 未到期仍播放');
  advance(2400);
  assert.equal(pet.emote, null);
  // idle 姿势轮换从回落时刻起算，此处未到 12 秒不应跳变。
  assert.equal(pet.snapshot().animation, 'idle_typing');
});

test('播放 wave 中 setState(speak)：snapshot.emote 为 null、animation 为 speak', async () => {
  const { pet } = setup();
  pet.setEmote('wave');
  assert.equal(pet.snapshot().emote, 'wave');
  assert.equal(pet.snapshot().animation, 'wave');
  pet.setState('speak');
  const snap = pet.snapshot();
  assert.equal(snap.emote, null, 'setState 须立即清除 emote');
  assert.equal(snap.animation, 'speak', 'animation 回到新状态');
  assert.equal(snap.state, 'speak');
});

test('切状态立即清除正在播放的 emote 与计时', async () => {
  const { pet, changes, wait } = setup();
  pet.setEmote('notice');
  assert.equal(pet.emote, 'notice');
  pet.setState('speak');
  // 切状态即中断，不留残余动画。
  assert.equal(pet.emote, null, '切状态应清空 emote');
  assert.equal(pet.snapshot().animation, 'speak');

  // 旧 emote 的到期时刻不得再触发任何清理通知。
  const before = changes.length;
  wait(2000);
  assert.equal(changes.length, before, '旧 emote 计时已清除，不应再通知');
  assert.equal(pet.snapshot().animation, 'speak');
});

test('切状态清除 emote 后，idle 轮换恢复正常计时', async () => {
  const { pet, wait } = setup();
  pet.setEmote('doze');
  pet.setState('idle');
  assert.equal(pet.emote, null);
  // 从切到 idle 起算 12 秒轮换到 board。
  wait(12000);
  assert.equal(pet.snapshot().animation, 'idle_board');
});

test('切形态不影响正在播放的 emote', async () => {
  const { pet } = setup();
  pet.setEmote('wave');
  pet.setMode('work');
  assert.equal(pet.emote, 'wave', '切形态应保留 emote');
  assert.equal(pet.snapshot().animation, 'wave');
  assert.equal(pet.snapshot().speed, 1);
  pet.setEmote(null);
  assert.equal(pet.snapshot().speed, 1.4);
});

test('handleKey 数字键切状态同样清除 emote，d/w 保留', async () => {
  const { pet } = setup();
  pet.setEmote('wave');
  pet.handleKey('w');
  assert.equal(pet.emote, 'wave', 'w 切形态保留 emote');
  pet.handleKey('3');
  assert.equal(pet.emote, null, '数字键切状态清除 emote');
  assert.equal(pet.state, 'speak');
});

// ---- 速度契约：动作与完成态固定 1 倍速，保证与写死的毫秒时长对齐 ----

test('六个 emote 在工作形态下仍固定 1 倍速', async () => {
  const { EMOTE_DURATIONS } = await import('./state.js');
  for (const name of Object.keys(EMOTE_DURATIONS)) {
    const { pet } = setup();
    pet.setMode('work');
    assert.equal(pet.snapshot().speed, 1.4, '常规状态先确认是加速的');
    pet.setEmote(name);
    assert.equal(pet.snapshot().speed, 1, name + ' 应固定 1 倍速');
  }
});

test('done 在工作形态下固定 1 倍速，回落不会被 1.4 倍速打折', async () => {
  const { pet, advance } = setup();
  pet.setMode('work');
  pet.setState('done');
  assert.equal(pet.snapshot().speed, 1, 'done 固定 1 倍速');
  advance(1599);
  assert.equal(pet.state, 'done', '1599ms 仍在播放');
  advance(1600);
  assert.equal(pet.state, 'idle', '1600ms 按时回落');
});

test('动作结束后恢复形态倍速', async () => {
  const { pet, wait } = setup();
  pet.setMode('work');
  pet.setEmote('notice');
  assert.equal(pet.snapshot().speed, 1);
  wait(900);
  assert.equal(pet.emote, null);
  assert.equal(pet.snapshot().speed, 1.4, '动作结束回到 work 形态倍速');
});

test('同名重复触发带 restart 强制重播，切形态不带；换动作靠动画名切换', async () => {
  // restart 为真时渲染层会强制 setAnimation，即从第 1 帧重播。
  const restarts = [];
  const pet = createPet({
    now: () => T0,
    onChange: (_snapshot, restart) => restarts.push(Boolean(restart)),
  });
  pet.setEmote('wave');
  pet.setEmote('wave'); // 同名重复触发：立即重播（最终裁定）
  pet.setMode('work'); // 切形态：只换速度，不重播
  pet.setMode('daily');
  pet.setState('speak'); // 换动作：靠动画名变化切换，无需 restart
  assert.deepEqual(restarts, [true, true, false, false, false], '只有重复触发要求重播');
});
