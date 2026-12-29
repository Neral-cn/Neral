'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  createPilot,
  parseLine,
  parseActions,
  scalePoint,
  envProvider,
  NOT_CONFIGURED,
} = require('./pilot.cjs');

const DIR = path.join(__dirname, 'native');

// 假执行器：记录每次请求，capture 返回固定截图。
function fakeRuntime(options = {}) {
  const calls = [];
  const shot = options.shot || {
    ok: true,
    width: 1280,
    height: 720,
    mime: 'image/png',
    data: 'AAAA',
    screen: { width: 2560, height: 1440 },
  };
  const invoke = async (payload) => {
    calls.push(payload);
    if (payload.op === 'capture') {
      const next = typeof options.shotFor === 'function' ? options.shotFor(calls.length) : shot;
      return next;
    }
    if (options.rejectOn && options.rejectOn(payload)) return { ok: false, error: '拒绝' };
    return { ok: true };
  };
  return { invoke, calls };
}

// 假 provider：按脚本逐次返回模型文本。
function scriptedProvider(replies) {
  const seen = [];
  let index = 0;
  return {
    seen,
    name: 'fake',
    complete: async (args) => {
      seen.push(args);
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
}

function harness(options = {}) {
  const runtime = options.runtime || fakeRuntime();
  const emitted = [];
  const confirmed = [];
  const pilot = createPilot({
    dir: DIR,
    confirm: async (info) => {
      confirmed.push(info);
      return options.approve == null ? true : options.approve;
    },
    emit: (name) => emitted.push(name),
    provider: options.provider,
    maxSteps: options.maxSteps,
    invoke: runtime.invoke,
  });
  return { pilot, runtime, emitted, confirmed };
}

// ---- 动作解析 ----

test('解析 move / click / double / drag / scroll', () => {
  assert.deepEqual(parseLine('move 10 20').action, { type: 'move', x: 10, y: 20 });
  assert.deepEqual(parseLine('click 5 6').action, { type: 'click', x: 5, y: 6, button: 'left', count: 1 });
  assert.deepEqual(parseLine('click 5 6 right').action, { type: 'click', x: 5, y: 6, button: 'right', count: 1 });
  assert.deepEqual(parseLine('click 5 6 left x2').action, { type: 'click', x: 5, y: 6, button: 'left', count: 2 });
  assert.deepEqual(parseLine('double 7 8').action, { type: 'double', x: 7, y: 8 });
  assert.deepEqual(parseLine('drag 1 2 3 4').action, { type: 'drag', x1: 1, y1: 2, x2: 3, y2: 4 });
  assert.deepEqual(parseLine('scroll 1 2 0 -3').action, { type: 'scroll', x: 1, y: 2, dx: 0, dy: -3 });
});

test('解析 type 的引号与转义', () => {
  assert.deepEqual(parseLine('type "你好"').action, { type: 'type', text: '你好' });
  assert.deepEqual(parseLine('type "a\\nb"').action, { type: 'type', text: 'a\nb' });
  assert.deepEqual(parseLine('type "C:\\\\Temp"').action, { type: 'type', text: 'C:\\Temp' });
  assert.equal(parseLine('type 裸文本').ok, false);
  assert.equal(parseLine('type ""').ok, false);
});

test('解析 press 组合键与别名', () => {
  assert.deepEqual(parseLine('press ctrl+t').action, { type: 'key', keys: ['control', 't'] });
  assert.deepEqual(parseLine('press ctrl + shift + s').action, { type: 'key', keys: ['control', 'shift', 's'] });
  assert.deepEqual(parseLine('press pgdn').action, { type: 'key', keys: ['pagedown'] });
  assert.deepEqual(parseLine('press cmd++').action, { type: 'key', keys: ['cmd', '+'] });
});

test('动词别名归一', () => {
  assert.deepEqual(parseLine('doubleclick 1 2').action, { type: 'double', x: 1, y: 2 });
  assert.deepEqual(parseLine('hover 3 4').action, { type: 'move', x: 3, y: 4 });
  assert.deepEqual(parseLine('finish "搞定"').action, { type: 'done', summary: '搞定' });
});

test('非法行被拒绝而非猜', () => {
  assert.equal(parseLine('').ok, false);
  assert.equal(parseLine('click 10').ok, false);
  assert.equal(parseLine('click 10 20 sideways').ok, false);
  assert.equal(parseLine('explode 1 2').ok, false);
  assert.equal(parseLine('wait 99999').ok, false);
});

test('parseActions 遇任何一行非法即整批拒绝', () => {
  assert.equal(parseActions('click 1 2\nclick 3 4').ok, true);
  assert.equal(parseActions('click 1 2\n乱写一行').ok, false);
  assert.equal(parseActions('').ok, false);
  assert.equal(parseActions('# 注释\nclick 1 2').ok, true);
});

// ---- 坐标换算 ----

test('截图缩放后坐标按比例换到屏幕像素', () => {
  const shot = { width: 1280, height: 720, screen: { width: 2560, height: 1440 } };
  assert.deepEqual(scalePoint(shot, 100, 200), { x: 200, y: 400 });
});

test('尺寸一致时不换算', () => {
  const shot = { width: 1920, height: 1080, screen: { width: 1920, height: 1080 } };
  assert.deepEqual(scalePoint(shot, 10, 20), { x: 10, y: 20 });
});

test('缺少 screen 时原样返回', () => {
  assert.deepEqual(scalePoint({ width: 800, height: 600 }, 5, 6), { x: 5, y: 6 });
  assert.deepEqual(scalePoint(null, 5, 6), { x: 5, y: 6 });
});

// ---- 主循环 ----

test('一轮：截图 → 模型 → 点击 → 再截图 → done', async () => {
  const provider = scriptedProvider(['click 10 20', 'done "完成"']);
  const { pilot, runtime, emitted } = harness({ provider });

  const out = await pilot.handle({ op: 'run', instruction: '点一下那个按钮' });
  assert.equal(out.ok, true);
  assert.equal(out.done, true);
  assert.equal(out.summary, '完成');

  const ops = runtime.calls.map((c) => c.op);
  assert.deepEqual(ops, ['capture', 'click', 'capture']);
  // 点击坐标已换算：10*2=20, 20*2=40
  assert.deepEqual(
    { x: runtime.calls[1].x, y: runtime.calls[1].y, button: runtime.calls[1].button, count: runtime.calls[1].count },
    { x: 20, y: 40, button: 'left', count: 1 },
  );
  assert.ok(emitted.includes('listen'));
  assert.ok(emitted.includes('think'));
  assert.ok(emitted.includes('done'));
  pilot.dispose();
});

test('多个动作按顺序执行，double 变成 count=2', async () => {
  const provider = scriptedProvider(['move 1 2\ndouble 5 6\ntype "hi"', 'done']);
  const { pilot, runtime } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, true);
  const ops = runtime.calls.map((c) => c.op).filter((op) => op !== 'capture');
  assert.deepEqual(ops, ['move', 'click', 'type']);
  const click = runtime.calls.find((c) => c.op === 'click');
  assert.equal(click.count, 2);
  pilot.dispose();
});

test('步数上限：达到即停止且不宣称完成', async () => {
  const provider = scriptedProvider(['click 1 1']);
  const { pilot, runtime } = harness({ provider, maxSteps: 3 });
  const out = await pilot.handle({ op: 'run', instruction: '一直点' });
  assert.equal(out.ok, false);
  assert.match(out.error, /上限/);
  assert.equal(provider.seen.length, 3, '模型恰好调用 maxSteps 次');
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 3);
  pilot.dispose();
});

test('模型报错不自动重试', async () => {
  const provider = scriptedProvider([new Error('网络断了')]);
  const { pilot, emitted } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, false);
  assert.match(out.error, /模型调用失败/);
  assert.equal(provider.seen.length, 1, '只调用一次');
  assert.ok(emitted.includes('blocked'));
  pilot.dispose();
});

test('模型输出无法解析时报错停止', async () => {
  const provider = scriptedProvider(['这不是命令行']);
  const { pilot, runtime } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, false);
  assert.match(out.error, /无法解析/);
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 0);
  pilot.dispose();
});

test('未配置模型 API 时明确失败，不伪造结果', async () => {
  const { pilot } = harness({ provider: null });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, false);
  assert.equal(out.error, NOT_CONFIGURED);
  pilot.dispose();
});

test('系统确认拒绝则整体取消，不执行动作', async () => {
  const provider = scriptedProvider(['click 1 1']);
  const { pilot, runtime, confirmed } = harness({ provider, approve: false });
  const out = await pilot.handle({ op: 'run', instruction: '点按钮' });
  assert.equal(out.ok, false);
  assert.match(out.error, /取消/);
  assert.equal(confirmed.length, 1);
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 0);
  pilot.dispose();
});

test('确认只做一次，后续步骤不再打扰', async () => {
  const provider = scriptedProvider(['click 1 1', 'click 2 2', 'done']);
  const { pilot, confirmed } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '点两下' });
  assert.equal(out.ok, true);
  // 每步都要确认：两步写操作就是两次。
  assert.equal(confirmed.length, 2);
  assert.match(confirmed[0].summary, /点击/);
  assert.match(confirmed[1].summary, /点击/);
  pilot.dispose();
});

test('中途拒绝确认即停止，后续步骤不执行也不重试', async () => {
  const runtime = fakeRuntime();
  const provider = scriptedProvider(['click 1 1\nclick 2 2\nclick 3 3']);
  let asked = 0;
  const pilot = createPilot({
    dir: DIR,
    // 只有第一步放行，第二步起拒绝。
    confirm: async () => { asked += 1; return asked === 1; },
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });

  const out = await pilot.handle({ op: 'run', instruction: '点三下' });
  assert.equal(out.ok, false);
  assert.match(out.error, /取消/);
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 1, '拒绝后不再执行');
  assert.equal(asked, 2, '被拒绝一次后即停止，不再询问');
  pilot.dispose();
});

test('stop 中断运行中的循环', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const provider = {
    name: 'slow',
    complete: async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
      }
      return 'click 1 1';
    },
  };
  const { pilot, runtime, emitted } = harness({ provider });

  const running = pilot.handle({ op: 'run', instruction: '慢慢来' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await pilot.handle({ op: 'stop' });
  release();

  const out = await running;
  assert.equal(out.ok, false);
  assert.match(out.error, /已停止/);
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 0, 'stop 后不得点击');
  assert.ok(emitted.includes('idle'));
  pilot.dispose();
});

test('status 反映运行状态与配置', async () => {
  const provider = scriptedProvider(['done']);
  const { pilot } = harness({ provider });
  const idle = await pilot.handle({ op: 'status' });
  assert.equal(idle.ok, true);
  assert.equal(idle.state, 'idle');
  assert.equal(idle.configured, true);

  const missing = harness({ provider: null });
  const off = await missing.pilot.handle({ op: 'status' });
  assert.equal(off.configured, false);
  missing.pilot.dispose();
  pilot.dispose();
});

test('执行器报错时停止，不重试', async () => {
  const provider = scriptedProvider(['click 1 1']);
  const runtime = fakeRuntime({ rejectOn: (payload) => payload.op === 'click' });
  const { pilot } = harness({ provider, runtime });
  const out = await pilot.handle({ op: 'run', instruction: '点' });
  assert.equal(out.ok, false);
  assert.match(out.error, /动作执行失败|拒绝/);
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 1);
  pilot.dispose();
});

test('参数校验与释放', async () => {
  assert.throws(() => createPilot({}), TypeError);
  assert.throws(() => createPilot({ dir: 'rel', confirm: () => true }), TypeError);
  assert.throws(() => createPilot({ dir: DIR, confirm: () => true, maxSteps: 0 }), TypeError);

  const { pilot } = harness({ provider: scriptedProvider(['done']) });
  pilot.dispose();
  const after = await pilot.handle({ op: 'status' });
  assert.equal(after.ok, false);
});

test('envProvider 缺任一变量即视为未配置', () => {
  assert.equal(envProvider({}), null);
  assert.equal(envProvider({ NERAL_PILOT_BASE_URL: 'http://x' }), null);
  assert.equal(envProvider({ NERAL_PILOT_BASE_URL: 'http://x', NERAL_PILOT_API_KEY: 'k' }), null);
  const openai = envProvider({ NERAL_PILOT_BASE_URL: 'http://x', NERAL_PILOT_API_KEY: 'k', NERAL_PILOT_MODEL: 'gpt' });
  assert.equal(openai.name, 'openai');
  const anthropic = envProvider({ NERAL_PILOT_BASE_URL: 'http://x', NERAL_PILOT_API_KEY: 'k', NERAL_PILOT_MODEL: 'claude-3' });
  assert.equal(anthropic.name, 'anthropic');
});

// ---- 事件对象 ----

test('emit 同时收到状态字符串与事件对象', async () => {
  const runtime = fakeRuntime();
  const seen = [];
  const pilot = createPilot({
    dir: DIR,
    confirm: async () => true,
    emit: (payload) => seen.push(payload),
    provider: scriptedProvider(['click 10 20', 'done "好了"']),
    invoke: runtime.invoke,
  });

  const out = await pilot.handle({ op: 'run', instruction: '点一下' });
  assert.equal(out.ok, true);

  const strings = seen.filter((item) => typeof item === 'string');
  const events = seen.filter((item) => item && typeof item === 'object');

  // 状态字符串照旧。
  assert.ok(strings.includes('listen'));
  assert.ok(strings.includes('think'));
  assert.ok(strings.includes('done'));

  // 事件对象带 type 与 step，阶段覆盖一轮完整循环。
  for (const item of events) {
    assert.equal(item.type, 'pilot');
    assert.equal(typeof item.step, 'number');
  }
  const phases = events.map((item) => item.phase);
  for (const phase of ['start', 'screenshot', 'thinking', 'action', 'result', 'done']) {
    assert.ok(phases.includes(phase), '缺少阶段 ' + phase);
  }

  const action = events.find((item) => item.phase === 'action');
  assert.equal(action.action, 'click');
  assert.match(action.detail, /点击/);
  // 坐标用换算后的屏幕像素。
  assert.match(action.detail, /20, 40/);
  pilot.dispose();
});

test('执行失败发 error 事件，stop 发 stopped 事件', async () => {
  const runtime = fakeRuntime({ rejectOn: (payload) => payload.op === 'click' });
  const seen = [];
  const pilot = createPilot({
    dir: DIR,
    confirm: async () => true,
    emit: (payload) => seen.push(payload),
    provider: scriptedProvider(['click 1 1']),
    invoke: runtime.invoke,
  });
  const out = await pilot.handle({ op: 'run', instruction: '点' });
  assert.equal(out.ok, false);
  const phases = seen.filter((i) => i && typeof i === 'object').map((i) => i.phase);
  assert.ok(phases.includes('error'));
  pilot.dispose();

  // stop：先让模型挂起，再中断。
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen2 = [];
  const slow = {
    name: 'slow',
    complete: async () => { await gate; return 'click 1 1'; },
  };
  const pilot2 = createPilot({
    dir: DIR,
    confirm: async () => true,
    emit: (payload) => seen2.push(payload),
    provider: slow,
    invoke: fakeRuntime().invoke,
  });
  const running = pilot2.handle({ op: 'run', instruction: '慢慢来' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await pilot2.handle({ op: 'stop' });
  release();
  await running;
  const phases2 = seen2.filter((i) => i && typeof i === 'object').map((i) => i.phase);
  assert.ok(phases2.includes('stopped'));
  pilot2.dispose();
});

test('describe 按动作给出可读文案', () => {
  const { describe } = require('./pilot.cjs');
  assert.match(describe({ type: 'click', button: 'left', count: 1 }, { x: 10, y: 20 }), /左键点击（10, 20）/);
  assert.match(describe({ type: 'click', button: 'right', count: 2 }, { x: 1, y: 2 }), /右键点击（1, 2） 2 次/);
  assert.match(describe({ type: 'type', text: '你好' }, {}), /输入 2 个字符/);
  assert.match(describe({ type: 'key', keys: ['control', 't'] }, {}), /control\+t/);
  // 不回显输入内容。
  assert.ok(!describe({ type: 'type', text: '机密' }, {}).includes('机密'));
});
