// hotkey.test.cjs：createHotkey 单元测试——用假 globalShortcut 覆盖
// 注册成功、键覆盖、参数校验、注册失败回滚、重复注册冲突、注销与幂等。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHotkey, DEFAULT_KEYS } = require('./hotkey.cjs');

// 假 globalShortcut：记录注册/注销与触发的回调；可注入失败行为。
function fakeShortcut({ failOn = null, registerReturnsFalse = false } = {}) {
  const state = {
    registered: new Map(), // accelerator -> handler
    registerCalls: [],
    unregisterCalls: [],
    failOn,
    registerReturnsFalse,
  };
  const api = {
    register(accelerator, handler) {
      state.registerCalls.push(accelerator);
      if (state.failOn && state.failOn.includes(accelerator)) throw new Error('pretend occupied');
      if (state.registerReturnsFalse) return false;
      state.registered.set(accelerator, handler);
      return true;
    },
    unregister(accelerator) {
      state.unregisterCalls.push(accelerator);
      state.registered.delete(accelerator);
      return true;
    },
    // 测试辅助：模拟系统触发。
    fire(accelerator) {
      const handler = state.registered.get(accelerator);
      if (!handler) throw new Error('not registered: ' + accelerator);
      handler();
    },
  };
  return { api, state };
}

const noop = () => {};

test('注册成功：默认两键，回调各就各位', () => {
  const { api, state } = fakeShortcut();
  const talks = [];
  const stops = [];
  const hotkey = createHotkey({ onTalk: () => talks.push(1), onStop: () => stops.push(1), globalShortcut: api });
  assert.equal(hotkey.ok, true);
  assert.deepEqual(hotkey.keys, { talk: DEFAULT_KEYS.talk, stop: DEFAULT_KEYS.stop });
  assert.deepEqual(state.registerCalls, [DEFAULT_KEYS.talk, DEFAULT_KEYS.stop]);
  api.fire(DEFAULT_KEYS.talk);
  api.fire(DEFAULT_KEYS.stop);
  assert.equal(talks.length, 1);
  assert.equal(stops.length, 1);
  hotkey.dispose();
  assert.deepEqual([...state.registered.keys()], [], 'dispose 后全部注销');
});

test('keys 覆盖默认组合键', () => {
  const { api, state } = fakeShortcut();
  const hotkey = createHotkey({ onTalk: noop, onStop: noop, keys: { talk: 'CommandOrControl+Shift+V' }, globalShortcut: api });
  assert.equal(hotkey.ok, true);
  assert.equal(hotkey.keys.talk, 'CommandOrControl+Shift+V');
  assert.equal(hotkey.keys.stop, DEFAULT_KEYS.stop, '未覆盖的键保持默认');
  assert.deepEqual(state.registerCalls, ['CommandOrControl+Shift+V', DEFAULT_KEYS.stop]);
  hotkey.dispose();
});

test('参数校验：缺回调 / 缺 globalShortcut / 键形状非法 / 两键相同', () => {
  const { api } = fakeShortcut();
  assert.deepEqual(createHotkey({ onStop: noop, globalShortcut: api }), { ok: false, error: 'onTalk_required' });
  assert.deepEqual(createHotkey({ onTalk: noop, globalShortcut: api }), { ok: false, error: 'onStop_required' });
  assert.deepEqual(createHotkey({ onTalk: noop, onStop: noop }), { ok: false, error: 'globalShortcut_unavailable' });
  assert.deepEqual(createHotkey({ onTalk: noop, onStop: noop, keys: 'x', globalShortcut: api }), { ok: false, error: 'keys_invalid' });
  assert.deepEqual(createHotkey({ onTalk: noop, onStop: noop, keys: { talk: '' }, globalShortcut: api }), { ok: false, error: 'keys_invalid' });
  const same = 'Control+Alt+P';
  assert.deepEqual(createHotkey({ onTalk: noop, onStop: noop, keys: { talk: same, stop: same }, globalShortcut: api }),
    { ok: false, error: 'keys_conflict' });
});

test('注册失败返回 {ok:false,error}，且已注册的键全部回滚（不留半开）', () => {
  // 停止键失败：说话键已注册，必须回滚注销。
  const { api, state } = fakeShortcut({ failOn: [DEFAULT_KEYS.stop] });
  const result = createHotkey({ onTalk: noop, onStop: noop, globalShortcut: api });
  assert.equal(result.ok, false);
  assert.match(result.error, /register_failed:stop:/);
  assert.deepEqual(state.unregisterCalls, [DEFAULT_KEYS.talk], '说话键必须被回滚注销');
  assert.equal(state.registered.size, 0);
  // 说话键失败：直接失败，无残留。
  const { api: api2, state: state2 } = fakeShortcut({ failOn: [DEFAULT_KEYS.talk] });
  const result2 = createHotkey({ onTalk: noop, onStop: noop, globalShortcut: api2 });
  assert.equal(result2.ok, false);
  assert.match(result2.error, /register_failed:talk:/);
  assert.equal(state2.registered.size, 0);
});

test('register 返回 false 也按失败处理（个别封装不抛异常）', () => {
  const { api, state } = fakeShortcut({ registerReturnsFalse: true });
  const result = createHotkey({ onTalk: noop, onStop: noop, globalShortcut: api });
  assert.equal(result.ok, false);
  assert.match(result.error, /register_failed:talk:/);
  assert.equal(state.registered.size, 0);
});

test('dispose 幂等；注销后系统不再触发回调', () => {
  const { api, state } = fakeShortcut();
  let fired = 0;
  const hotkey = createHotkey({ onTalk: () => { fired += 1; }, onStop: noop, globalShortcut: api });
  assert.equal(hotkey.ok, true);
  hotkey.dispose();
  hotkey.dispose(); // 幂等
  assert.deepEqual(state.unregisterCalls, [DEFAULT_KEYS.talk, DEFAULT_KEYS.stop], '每键恰好注销一次');
  assert.throws(() => api.fire(DEFAULT_KEYS.talk), /not registered/, '注销后不可再触发');
  assert.equal(fired, 0);
});
