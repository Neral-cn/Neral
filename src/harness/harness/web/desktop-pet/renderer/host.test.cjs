const test = require('node:test');
const assert = require('node:assert/strict');

// host.js 与 state.js 是 ESM，测试文件是 cjs；用动态 import 取命名导出。
let createHost, parseCommand, PROTOCOL_VERSION, COMMAND_TYPES, SECTORS;
let stateEnums;
let preload;

test.before(async () => {
  ({ createHost, parseCommand, PROTOCOL_VERSION, COMMAND_TYPES, SECTORS } = await import('./host.js'));
  stateEnums = await import('./state.js');
  preload = require('../preload.cjs');
});

function fakePet(initial = {}) {
  let snapshot = {
    mode: 'daily', state: 'idle', menu: 'closed',
    animation: 'idle_typing', speed: 1, emote: null, ...initial,
  };
  const calls = [];
  const pet = {
    snapshot: () => ({ ...snapshot, internal: 'not-for-ipc' }),
    setState(value) { calls.push(['state', value]); snapshot = { ...snapshot, state: value, animation: value, emote: null }; },
    setMode(value) { calls.push(['mode', value]); snapshot = { ...snapshot, mode: value }; },
    setEmote(value) { calls.push(['emote', value]); snapshot = { ...snapshot, emote: value, animation: value }; },
    setSeason(value) { calls.push(['season', value]); snapshot = { ...snapshot, emote: null, animation: value }; },
    toggleMenu() { calls.push(['menu']); snapshot = { ...snapshot, menu: snapshot.menu === 'open' ? 'closed' : 'open' }; },
  };
  return { pet, calls, snapshot: () => snapshot };
}

function fakeIpc() {
  const handlers = new Map();
  const sent = [];
  return {
    on(channel, fn) { handlers.set(channel, [...(handlers.get(channel) || []), fn]); },
    removeListener(channel, fn) {
      handlers.set(channel, (handlers.get(channel) || []).filter(item => item !== fn));
    },
    send(channel, payload) { sent.push([channel, payload]); },
    fire(channel, payload) {
      const event = { sender: 'webContents', senderFrame: { url: 'file:///index.html' } };
      for (const fn of handlers.get(channel) || []) fn(event, payload);
    },
    count(channel) { return (handlers.get(channel) || []).length; },
    sent,
  };
}

const command = (type, value) => ({ v: 1, type, value });

test('parseCommand 只接受白名单内的三键载荷', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  for (const state of stateEnums.STATES) assert.deepEqual(parseCommand(command('state', state)), { v: 1, type: 'state', value: state });
  for (const mode of stateEnums.MODES) assert.ok(parseCommand(command('mode', mode)));
  for (const emote of stateEnums.EMOTES) assert.ok(parseCommand(command('emote', emote)));
  assert.ok(parseCommand(command('menu', 'open')));
  assert.ok(parseCommand(command('menu', 'closed')));

  const invalid = [
    null, undefined, 'state', 42, [], ['state', 'idle'], {},
    { v: 2, type: 'state', value: 'idle' },
    { v: '1', type: 'state', value: 'idle' },
    { v: 1, type: 'state' },
    { v: 1, type: 'state', value: 'idle', extra: true },
    { v: 1, type: 'unknown', value: 'idle' },
    { v: 1, type: 'state', value: 'daily' },
    { v: 1, type: 'mode', value: 'idle' },
    { v: 1, type: 'menu', value: 'true' },
    { v: 1, type: 'state', value: '' },
    { v: 1, type: 'state', value: ' idle' },
    { v: 1, type: 'state', value: 1 },
    { v: 1, type: 'state', value: 'x'.repeat(64) },
    { v: 1, type: 'state', value: { toString: () => 'idle' } },
  ];
  for (const payload of invalid) assert.equal(parseCommand(payload), null, JSON.stringify(payload));
  assert.ok(Object.isFrozen(parseCommand(command('state', 'listen'))));
});

test('apply 只驱动状态机，非法指令不触碰状态', () => {
  const { pet, calls } = fakePet();
  const host = createHost({ pet });

  assert.equal(host.apply(command('state', 'think')), true);
  assert.equal(host.apply(command('mode', 'work')), true);
  assert.equal(host.apply(command('emote', 'wave')), true);
  assert.deepEqual(calls, [['state', 'think'], ['mode', 'work'], ['emote', 'wave']]);

  for (const bad of [command('state', 'nope'), { v: 1, type: 'state', value: 'idle', z: 1 }, { v: 9 }, null]) {
    assert.equal(host.apply(bad), false);
  }
  assert.equal(calls.length, 3);
});

test('菜单命令用 open/closed 幂等切换，不重复取反', () => {
  const { pet, calls, snapshot } = fakePet();
  const host = createHost({ pet });

  assert.equal(host.apply(command('menu', 'open')), true);
  assert.equal(snapshot().menu, 'open');
  assert.equal(host.apply(command('menu', 'open')), true);
  assert.equal(snapshot().menu, 'open');
  assert.deepEqual(calls, [['menu']]);

  assert.equal(host.apply(command('menu', 'closed')), true);
  assert.equal(snapshot().menu, 'closed');
  assert.deepEqual(calls, [['menu'], ['menu']]);
  assert.equal(host.apply(command('menu', 'open')), false === false);
});

test('ready 与 snapshot 只上报白名单字段且重复快照不重发', () => {
  const { pet } = fakePet();
  const events = [];
  const host = createHost({ pet, send: event => events.push(event) });

  host.start();
  assert.deepEqual(events.map(event => event.type), ['ready']);
  assert.deepEqual(Object.keys(events[0].value).sort(),
    ['animation', 'emote', 'menu', 'mode', 'speed', 'state']);
  assert.equal(events[0].value.internal, undefined);
  assert.ok(Object.isFrozen(events[0].value));

  assert.equal(host.sync(), false);
  assert.equal(events.length, 1);

  pet.setState('listen');
  assert.equal(host.sync(), true);
  assert.equal(host.sync(), false);
  assert.deepEqual(events.map(event => event.type), ['ready', 'snapshot']);
  assert.equal(events[1].value.state, 'listen');
  assert.equal(events[1].v, 1);
});

test('intent 只转发六个扇区名字', () => {
  const { pet } = fakePet();
  const events = [];
  const host = createHost({ pet, send: event => events.push(event) });
  host.start();

  for (const sector of SECTORS) assert.equal(host.intent(sector), true);
  assert.deepEqual(events.filter(event => event.type === 'intent').map(event => event.value), [...SECTORS]);
  for (const bad of ['delete', 'NEW', '', 1, null, 'x'.repeat(40)]) assert.equal(host.intent(bad), false);
  assert.equal(events.filter(event => event.type === 'intent').length, SECTORS.length);
});

test('没有主程序时独立运行：无订阅、无发送也不报错', () => {
  const { pet, calls } = fakePet();
  const host = createHost({ pet });
  assert.equal(host.start(), true);
  assert.equal(host.apply(command('state', 'done')), true);
  // apply 已内部同步过快照；重复同步不重发，且没有 send 也不抛错。
  assert.equal(host.sync(), false);
  assert.deepEqual(calls, [['state', 'done']]);
  assert.doesNotThrow(() => host.destroy());
  assert.equal(host.attached, false);
});

test('桥不可用或发送抛错时降级而不中断', () => {
  const { pet, calls } = fakePet();
  const broken = createHost({
    pet,
    subscribe() { throw new Error('bridge missing'); },
    send() { throw new Error('window gone'); },
  });
  assert.doesNotThrow(() => broken.start());
  assert.equal(broken.apply(command('mode', 'work')), true);
  assert.deepEqual(calls, [['mode', 'work']]);
  assert.doesNotThrow(() => broken.destroy());
});

test('destroy 退订一次并停止接收命令', () => {
  const { pet, calls } = fakePet();
  let off = 0;
  let deliver = null;
  const host = createHost({
    pet,
    subscribe(listener) { deliver = listener; return () => { off++; }; },
    send() {},
  });
  host.start();
  assert.equal(typeof deliver, 'function');
  deliver(command('state', 'speak'));
  assert.deepEqual(calls, [['state', 'speak']]);

  host.destroy();
  assert.equal(off, 1);
  deliver(command('state', 'wait'));
  assert.equal(host.apply(command('state', 'wait')), false);
  assert.deepEqual(calls, [['state', 'speak']]);
  host.destroy();
  assert.equal(off, 1);
});

test('preload 的命令表与状态机枚举一致，且与 host 判据同步', () => {
  assert.deepEqual(Object.keys(preload.COMMAND_TYPES).sort(), Object.keys(COMMAND_TYPES).sort());
  assert.deepEqual(preload.COMMAND_TYPES.state, [...stateEnums.STATES]);
  assert.deepEqual(preload.COMMAND_TYPES.mode, [...stateEnums.MODES]);
  // preload.cjs 由集成侧接线：若已合入二期白名单则要求与 host 完全一致；否则只要求原 6 个 emote 一致且不拒绝原动作。
  if (preload.COMMAND_TYPES.emote.length === COMMAND_TYPES.emote.length) {
    assert.deepEqual([...preload.COMMAND_TYPES.emote].sort(), [...COMMAND_TYPES.emote].sort());
  } else {
    assert.deepEqual(preload.COMMAND_TYPES.emote, [...stateEnums.EMOTES]);
  }
  assert.deepEqual(preload.COMMAND_TYPES.menu, [...COMMAND_TYPES.menu]);
  assert.deepEqual(preload.SECTORS, [...SECTORS]);
  assert.equal(preload.VERSION, PROTOCOL_VERSION);

  for (const type of Object.keys(COMMAND_TYPES)) {
    for (const value of COMMAND_TYPES[type]) {
      assert.ok(parseCommand(command(type, value)), type + ':' + value);
      if (preload.COMMAND_TYPES[type].includes(value)) {
        assert.ok(preload.sanitizeCommand(command(type, value)), 'preload 接受 ' + type + ':' + value);
      }
    }
  }
  for (const value of stateEnums.SEASON_ACTIONS) {
    assert.deepEqual(parseCommand(command('emote', value)), { v: 1, type: 'emote', value });
  }
  for (const bad of ['plane ', 'Plane', 'rest1', 'unknown-emote']) {
    assert.equal(parseCommand(command('emote', bad)), null);
    assert.equal(preload.sanitizeCommand(command('emote', bad)), null);
  }
  for (const payload of [
    command('state', 'nope'), command('menu', 'true'), { v: 2, type: 'state', value: 'idle' },
    { v: 1, type: 'state', value: 'idle', x: 1 }, null, [], 'state',
  ]) assert.equal(preload.sanitizeCommand(payload), null);
});

test('emote 指令中 plane/rest 走 setSeason，其余 emote 仍走 setEmote，state 语音指令正常打断', () => {
  const { pet, calls } = fakePet();
  const host = createHost({ pet });
  assert.equal(host.apply(command('emote', 'plane')), true);
  assert.equal(host.apply(command('emote', 'rest')), true);
  assert.equal(host.apply(command('emote', 'wave')), true);
  assert.deepEqual(calls, [['season', 'plane'], ['season', 'rest'], ['emote', 'wave']]);
  assert.equal(host.apply(command('emote', 'fly')), false);
  assert.equal(calls.length, 3);

  // 真实状态机端到端：setSeason 播放中收到语音 state 命令立即切到语音动画，emote 字段为 null（兼容 preload 快照白名单）。
  return import('./state.js').then(({ createPet, SEASON_DURATIONS }) => {
    let clock = 0;
    const changes = [];
    const realPet = createPet({ now: () => clock, onChange: (s, restart) => changes.push([s, restart]) });
    const h = createHost({ pet: realPet });
    assert.equal(h.apply(command('emote', 'plane')), true);
    assert.equal(realPet.season, 'plane');
    assert.equal(realPet.snapshot().emote, null);
    assert.equal(realPet.snapshot().animation, 'plane');
    assert.equal(realPet.snapshot().speed, 1);
    h.apply(command('emote', 'plane')); // 协议重播同一动作
    assert.equal(realPet.season, 'plane');
    assert.equal(realPet.snapshot().speed, 1);
    assert.ok(changes.filter(([, restart]) => restart).length >= 2, '重复指令触发重播 restart');
    clock = SEASON_DURATIONS.plane - 1;
    assert.equal(realPet.tick(clock), false);
    assert.equal(realPet.season, 'plane');
    clock = SEASON_DURATIONS.plane;
    realPet.tick(clock);
    assert.equal(realPet.season, null);
    assert.equal(realPet.snapshot().animation, 'idle_typing');

    realPet.setMode('work');
    h.apply(command('emote', 'rest'));
    assert.equal(realPet.snapshot().speed, 1, 'work 形态下 rest 仍 1 倍速');
    h.apply(command('state', 'speak'));
    assert.equal(realPet.season, null);
    assert.equal(realPet.snapshot().animation, 'speak');
  });
});

test('preload 订阅：事件对象不外泄、可退订、最后一人退订后摘掉监听', () => {
  const ipc = fakeIpc();
  const host = preload.createPetHost(ipc);
  const first = [];
  const second = [];

  const offFirst = host.onCommand(payload => first.push(payload));
  const offSecond = host.onCommand(payload => second.push(payload));
  assert.equal(ipc.count(preload.CHANNEL_COMMAND), 1, '同一通道只挂一个 handler');

  const raw = command('state', 'listen');
  // 假事件对象带 sender/senderFrame；订阅者只能拿到重新构造的载荷。
  ipc.fire(preload.CHANNEL_COMMAND, raw);

  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(first[0].sender, undefined);
  assert.equal(first[0].senderFrame, undefined);
  assert.deepEqual(Object.keys(first[0]).sort(), ['type', 'v', 'value']);
  assert.deepEqual(first[0], { v: 1, type: 'state', value: 'listen' });
  assert.ok(Object.isFrozen(first[0]));

  // 载荷里夹带 Electron 字段属于非法形状，整体丢弃。
  ipc.fire(preload.CHANNEL_COMMAND, { ...command('state', 'listen'), sender: 'leak' });
  assert.equal(first.length, 1, '夹带额外字段的载荷被丢弃');

  ipc.fire(preload.CHANNEL_COMMAND, { v: 1, type: 'state', value: 'admin' });
  assert.equal(first.length, 1, '非法值被丢弃');

  const throwing = host.onCommand(() => { throw new Error('subscriber'); });
  assert.doesNotThrow(() => ipc.fire(preload.CHANNEL_COMMAND, command('state', 'wait')));
  assert.equal(second.length, 2);
  throwing();

  offFirst();
  offFirst();
  assert.equal(host.listenerCount, 1);
  assert.equal(ipc.count(preload.CHANNEL_COMMAND), 1);

  offSecond();
  assert.equal(host.listenerCount, 0);
  assert.equal(ipc.count(preload.CHANNEL_COMMAND), 0, '最后一个订阅者退订后移除监听');
  ipc.fire(preload.CHANNEL_COMMAND, command('state', 'done'));
  assert.equal(second.length, 2);
});

test('preload 上报事件：只接受 ready/snapshot/intent 的规范载荷', () => {
  const ipc = fakeIpc();
  const host = preload.createPetHost(ipc);
  const snapshot = {
    mode: 'daily', state: 'idle', menu: 'closed', animation: 'idle_typing', emote: null, speed: 1,
  };

  assert.equal(host.sendEvent({ v: 1, type: 'ready', value: snapshot }), true);
  assert.equal(host.sendEvent({ v: 1, type: 'snapshot', value: snapshot }), true);
  assert.equal(host.sendEvent({ v: 1, type: 'intent', value: 'check' }), true);
  assert.equal(ipc.sent.length, 3);
  assert.equal(ipc.sent[0][0], preload.CHANNEL_EVENT);

  const rejected = [
    { v: 1, type: 'intent', value: 'rm-rf' },
    { v: 1, type: 'ready', value: { ...snapshot, extra: 1 } },
    { v: 1, type: 'ready', value: { ...snapshot, state: 'hacked' } },
    { v: 1, type: 'ready', value: { ...snapshot, speed: 0 } },
    { v: 1, type: 'ready', value: { ...snapshot, emote: 'fly' } },
    { v: 1, type: 'command', value: snapshot },
    { v: 2, type: 'intent', value: 'new' },
    { v: 1, type: 'intent', value: 5 },
    { v: 1, type: 'intent', value: 'new', x: 1 },
    null, 'ready', [],
  ];
  for (const event of rejected) assert.equal(host.sendEvent(event), false, JSON.stringify(event));
  assert.equal(ipc.sent.length, 3);
  // 发送的是重新构造的对象，不是渲染层传入的引用。
  assert.notEqual(ipc.sent[0][1].value, snapshot);
  assert.ok(Object.isFrozen(ipc.sent[0][1]));
});

test('sandbox preload 没有 module 时仍装配 petDemo 与 petHost', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'preload.cjs'), 'utf8');
  const exposed = {};
  let attached = 0;
  const ipcRenderer = {
    on() { attached++; }, removeListener() {}, send() {}, invoke: async () => true,
  };
  // 不注入 module / exports，模拟 Electron sandbox preload 环境。
  const context = {
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
      ipcRenderer,
    }),
    console,
  };
  assert.doesNotThrow(() => vm.runInNewContext(source, context));
  assert.deepEqual(Object.keys(exposed).sort(), ['petDemo', 'petHost']);
  assert.equal(exposed.petHost.version, 1);
  assert.equal(typeof exposed.petHost.onCommand, 'function');
  assert.equal(typeof exposed.petHost.sendEvent, 'function');
  assert.equal(typeof exposed.petDemo.beginDrag, 'function');

  const off = exposed.petHost.onCommand(() => {});
  assert.equal(attached, 1);
  off();
  // 载荷在 context 内构造，保证原型与本 realm 一致（Electron 交给 preload 的也是本 realm 对象）。
  const payload = vm.runInNewContext(`({
    v: 1, type: 'ready',
    value: { mode: 'daily', state: 'idle', menu: 'closed', animation: 'idle_typing', emote: null, speed: 1 },
  })`, context);
  assert.equal(exposed.petHost.sendEvent(payload), true);
});

test('主程序到渲染层整条链路：命令生效并回报快照', () => {
  const ipc = fakeIpc();
  const bridge = preload.createPetHost(ipc);
  const { pet, calls } = fakePet();
  const host = createHost({
    pet,
    subscribe: listener => bridge.onCommand(listener),
    send: event => bridge.sendEvent(event),
  });

  assert.doesNotThrow(() => host.start());
  assert.deepEqual(ipc.sent.map(([channel, event]) => [channel, event.type]),
    [[preload.CHANNEL_EVENT, 'ready']]);

  ipc.fire(preload.CHANNEL_COMMAND, command('mode', 'work'));
  assert.deepEqual(calls, [['mode', 'work']]);
  assert.equal(ipc.sent.at(-1)[1].type, 'snapshot');
  assert.equal(ipc.sent.at(-1)[1].value.mode, 'work');

  ipc.fire(preload.CHANNEL_COMMAND, command('emote', 'hold'));
  assert.deepEqual(calls.at(-1), ['emote', 'hold']);
  assert.equal(ipc.sent.at(-1)[1].value.animation, 'hold');

  host.intent('progress');
  assert.deepEqual(ipc.sent.at(-1)[1], { v: 1, type: 'intent', value: 'progress' });

  host.destroy();
  assert.equal(ipc.count(preload.CHANNEL_COMMAND), 0);
  ipc.fire(preload.CHANNEL_COMMAND, command('state', 'blocked'));
  assert.deepEqual(calls.at(-1), ['emote', 'hold']);
  assert.equal(host.apply(command('state', 'blocked')), false);
});
