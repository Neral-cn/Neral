'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  createPilot,
  createProvider,
  envProvider,
  toRequest,
  pilotKeys,
  wheelDelta,
  endpointOf,
  configFingerprint,
  consentSummary,
  NOT_CONFIGURED,
} = require('./pilot.cjs');

const DIR = path.join(__dirname, 'native');

// 假执行器：记录每次请求，capture 返回固定截图（屏幕 2560x1440，截图缩到 1280x720）。
function fakeRuntime(options = {}) {
  const calls = [];
  const shot = options.shot || {
    ok: true,
    width: 1280,
    height: 720,
    mime: 'image/jpeg',
    data: 'AAAA',
    screen: { x: 0, y: 0, width: 2560, height: 1440 },
  };
  const invoke = async (payload) => {
    calls.push(payload);
    if (payload.op === 'capture') {
      return typeof options.shotFor === 'function' ? options.shotFor(calls.length) : shot;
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
      confirmed.push({ ...info, callsSoFar: runtime.calls.length });
      return options.approve == null ? true : options.approve;
    },
    emit: (value) => emitted.push(value),
    provider: options.provider,
    maxSteps: options.maxSteps,
    invoke: runtime.invoke,
  });
  return { pilot, runtime, emitted, confirmed };
}

const states = (emitted) => emitted.filter((value) => typeof value === 'string');
const events = (emitted) => emitted.filter((value) => value && typeof value === 'object');
const phases = (emitted) => events(emitted).map((event) => event.phase);

// ---- 动作 → 执行器请求 ----

test('坐标是图像像素，原样交给执行器，不做缩放', () => {
  assert.deepEqual(toRequest({ action: 'click', x: 10, y: 20 }), { op: 'click', x: 10, y: 20, button: 'left', count: 1 });
  assert.deepEqual(toRequest({ action: 'double_click', x: 5, y: 6 }), { op: 'click', x: 5, y: 6, button: 'left', count: 2 });
  assert.deepEqual(toRequest({ action: 'right_click', x: 5, y: 6 }), { op: 'click', x: 5, y: 6, button: 'right', count: 1 });
  assert.deepEqual(toRequest({ action: 'drag', x1: 1, y1: 2, x2: 3, y2: 4 }), { op: 'drag', x: 1, y: 2, toX: 3, toY: 4 });
  assert.deepEqual(toRequest({ action: 'type', text: 'hi' }), { op: 'type', text: 'hi' });
  assert.equal(toRequest({ action: 'wait', ms: 5 }), null);
});

test('按键名映射为执行器认识的名字并拼成字符串', () => {
  assert.equal(pilotKeys(['control', 'shift', 't']), 'ctrl+shift+t');
  assert.equal(pilotKeys(['cmd', 'l']), 'win+l');
  assert.equal(pilotKeys(['option']), 'alt');
  assert.equal(pilotKeys(['forwarddelete']), 'delete');
  assert.deepEqual(toRequest({ action: 'key', keys: ['cmd', 'l'] }), { op: 'key', keys: 'win+l' });
});

test('scroll 的像素换算成滚轮格：向下为负', () => {
  assert.equal(wheelDelta({ dx: 0, dy: 250 }), -240);
  assert.equal(wheelDelta({ dx: 0, dy: -50 }), 120);
  assert.equal(wheelDelta({ dx: 0, dy: 0 }), 0);
});

// ---- 主循环 ----

test('一轮：截图 → 模型 → 点击 → 再截图 → done', async () => {
  const provider = scriptedProvider(['click 10 20', 'done "完成"']);
  const { pilot, runtime, emitted } = harness({ provider });

  const out = await pilot.handle({ op: 'run', instruction: '点一下那个按钮' });
  assert.equal(out.ok, true);
  assert.equal(out.done, true);
  assert.equal(out.summary, '完成');

  assert.deepEqual(runtime.calls.map((c) => c.op), ['capture', 'click', 'capture']);
  assert.deepEqual(
    { x: runtime.calls[1].x, y: runtime.calls[1].y, button: runtime.calls[1].button, count: runtime.calls[1].count },
    { x: 10, y: 20, button: 'left', count: 1 },
  );
  const names = states(emitted);
  assert.ok(names.includes('listen') && names.includes('think') && names.includes('done'));
  for (const phase of ['start', 'screenshot', 'thinking', 'action', 'result', 'done']) {
    assert.ok(phases(emitted).includes(phase), phase);
  }
  assert.match(provider.seen[0].system, /1280×720/);
  assert.equal(provider.seen[0].image.mime, 'image/jpeg');
  pilot.dispose();
});

test('多个动作按顺序执行，double_click 变成 count=2', async () => {
  const provider = scriptedProvider(['move 1 2\ndouble_click 5 6\ntype "hi"', 'done']);
  const { pilot, runtime } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, true);
  assert.deepEqual(runtime.calls.map((c) => c.op).filter((op) => op !== 'capture'), ['move', 'click', 'type']);
  assert.equal(runtime.calls.find((c) => c.op === 'click').count, 2);
  pilot.dispose();
});

test('截图与上一步相同、动作连续重复时，提示模型换个做法', async () => {
  const provider = scriptedProvider(['click 10 20', 'click 10 20', 'click 10 20', 'done']);
  const { pilot } = harness({ provider, maxSteps: 6 });
  const out = await pilot.handle({ op: 'run', instruction: '点按钮' });
  assert.equal(out.ok, true);

  assert.doesNotMatch(provider.seen[0].prompt, /完全相同/);
  assert.match(provider.seen[1].prompt, /完全相同/, '第二张截图没变化应提示');
  assert.doesNotMatch(provider.seen[1].prompt, /你已经连续/, '只重复了一次还算正常');
  assert.match(provider.seen[3].prompt, /你已经连续 2 次/, '重复到第三次后应明确提示');
  pilot.dispose();
});

test('动作有变化时不提示“连续重复”', async () => {
  const provider = scriptedProvider(['click 10 20', 'click 90 20', 'done']);
  const { pilot } = harness({ provider, maxSteps: 5 });
  const out = await pilot.handle({ op: 'run', instruction: '换位置点' });
  assert.equal(out.ok, true);
  for (const seen of provider.seen) assert.doesNotMatch(seen.prompt, /你已经连续/);
  pilot.dispose();
});

test('坐标个位数抖动不算新动作', async () => {
  const provider = scriptedProvider(['click 10 20', 'click 12 23', 'click 13 24', 'done']);
  const { pilot } = harness({ provider, maxSteps: 5 });
  const out = await pilot.handle({ op: 'run', instruction: '点按钮' });
  assert.equal(out.ok, true);
  assert.match(provider.seen[3].prompt, /你已经连续 2 次/, '10 像素内视为同一动作');
  pilot.dispose();
});

test('坐标越出截图范围时拒绝，不执行', async () => {
  const provider = scriptedProvider(['click 5000 5000']);
  const { pilot, runtime } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '点外面' });
  assert.equal(out.ok, false);
  assert.match(out.error, /无法解析/);
  assert.equal(runtime.calls.filter((c) => c.op === 'click').length, 0);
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
  assert.ok(states(emitted).includes('blocked'));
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

test('模型要求 stop 时如实停止并给出原因', async () => {
  const provider = scriptedProvider(['stop "看不清目标"']);
  const { pilot, runtime } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, false);
  assert.match(out.error, /模型已停止：看不清目标/);
  assert.equal(runtime.calls.filter((c) => c.op !== 'capture').length, 0);
  pilot.dispose();
});

test('模型没有给出动作时报错停止', async () => {
  const provider = scriptedProvider(['']);
  const { pilot } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, false);
  assert.match(out.error, /没有给出动作/);
  pilot.dispose();
});

test('未配置模型 API 时明确失败，不伪造结果', async () => {
  const { pilot } = harness({ provider: null });
  const out = await pilot.handle({ op: 'run', instruction: '做事' });
  assert.equal(out.ok, false);
  assert.equal(out.error, NOT_CONFIGURED);
  pilot.dispose();
});

test('确认在执行器启动之前：拒绝则不截图、不执行', async () => {
  const provider = scriptedProvider(['click 1 1']);
  const { pilot, runtime, confirmed } = harness({ provider, approve: false });
  const out = await pilot.handle({ op: 'run', instruction: '点按钮' });
  assert.equal(out.ok, false);
  assert.match(out.error, /取消/);
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].callsSoFar, 0, '确认时执行器还没有被调用过');
  assert.equal(runtime.calls.length, 0);
  assert.equal(provider.seen.length, 0);
  pilot.dispose();
});

test('确认只在任务开始时问一次，后续步骤不再打扰', async () => {
  const provider = scriptedProvider(['click 1 1', 'click 2 2', 'done']);
  const { pilot, confirmed } = harness({ provider });
  const out = await pilot.handle({ op: 'run', instruction: '点两下' });
  assert.equal(out.ok, true);
  assert.equal(confirmed.length, 1);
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
      if (calls === 1) await gate;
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
  assert.ok(states(emitted).includes('idle'));
  assert.ok(phases(emitted).includes('stopped'));
  pilot.dispose();
});

test('status 反映运行状态与配置', async () => {
  const provider = scriptedProvider(['done']);
  const { pilot } = harness({ provider });
  const idle = await pilot.handle({ op: 'status' });
  assert.equal(idle.ok, true);
  assert.equal(idle.state, 'idle');
  assert.equal(idle.configured, true);
  assert.equal(idle.step, 0);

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

test('config 可以是函数：每次查询都重新读取，配置变化立即生效', async () => {
  const saved = { ...process.env };
  delete process.env.NERAL_PILOT_BASE_URL;
  delete process.env.NERAL_PILOT_API_KEY;
  delete process.env.NERAL_PILOT_MODEL;
  try {
    let current = { baseUrl: 'http://x/v1', apiKey: 'k', model: 'm' };
    const pilot = createPilot({ dir: DIR, confirm: async () => true, config: () => current });
    const before = await pilot.handle({ op: 'status' });
    assert.equal(before.configured, true);
    current = null;
    const after = await pilot.handle({ op: 'status' });
    assert.equal(after.configured, false, '主界面删除配置后应变为未配置');
    current = { baseUrl: 'http://y/v1', model: 'm' };
    const partial = await pilot.handle({ op: 'status' });
    assert.equal(partial.configured, false, '缺密钥时未配置');
    pilot.dispose();
  } finally {
    for (const key of ['NERAL_PILOT_BASE_URL', 'NERAL_PILOT_API_KEY', 'NERAL_PILOT_MODEL']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});

test('授权文案以用户指令开头，完整保留任务内容', async () => {
  const runtime = fakeRuntime();
  const provider = endpointProvider(['done']);
  let seen = null;
  const instruction = '把浏览器里那个表格的第二列复制到记事本里，然后保存';
  const pilot = createPilot({
    dir: DIR,
    confirm: async (info) => { seen = info; return false; },
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });
  const out = await pilot.handle({ op: 'run', instruction });
  assert.equal(out.ok, false);

  // 第一行必须是「将在本机执行：」+ 指令原文，否则用户看不到要授权的是什么。
  assert.equal(seen.summary.startsWith('将在本机执行：' + instruction), true, '摘要必须以指令开头');
  assert.ok(seen.summary.includes(instruction), '必须保留完整指令');
  // 指令之后仍要有接收端与范围说明。
  assert.match(seen.summary, /接收端：https:\/\/api\.example\.com:443/);
  assert.match(seen.summary, /全屏/);
  assert.match(seen.summary, /授权整次任务/);
  assert.equal(seen.title, '授权整次任务？', '标题要与实际按钮一致');
  pilot.dispose();
});

test('摘要里不再出现含糊的「允许」按钮说法', async () => {
  const runtime = fakeRuntime();
  const provider = endpointProvider(['done']);
  let summary = '';
  const pilot = createPilot({
    dir: DIR,
    confirm: async (info) => { summary = info.summary; return false; },
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });
  await pilot.handle({ op: 'run', instruction: '做事' });
  assert.ok(!/点「允许」/.test(summary), '不应再说「允许」');
  assert.match(summary, /点「授权整次任务」之后才会截第一张图/);
  pilot.dispose();
});

// ---- P1.3：先授权，后截图 ----

// 带脱敏端点的假 provider：证明文案里能显示接收端，且模型调用可计数。
function endpointProvider(replies, options = {}) {
  const base = scriptedProvider(replies);
  return {
    ...base,
    model: options.model || 'gpt-test',
    endpoint: options.endpoint || { protocol: 'https', host: 'api.example.com', port: '443' },
  };
}

test('拒绝授权时零截图、零模型调用', async () => {
  const runtime = fakeRuntime();
  const provider = endpointProvider(['click 1 1']);
  const pilot = createPilot({
    dir: DIR,
    confirm: async () => false,
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });
  const out = await pilot.handle({ op: 'run', instruction: '点一下' });
  assert.equal(out.ok, false);
  assert.match(out.error, /取消/);
  assert.equal(runtime.calls.length, 0, '拒绝后不得截图');
  assert.equal(provider.seen.length, 0, '拒绝后不得调用模型');
  pilot.dispose();
});

test('授权发生在截图之前', async () => {
  const runtime = fakeRuntime();
  const provider = endpointProvider(['done']);
  const snapshots = [];
  const pilot = createPilot({
    dir: DIR,
    confirm: async () => { snapshots.push(runtime.calls.length); return true; },
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });
  const out = await pilot.handle({ op: 'run', instruction: '看看' });
  assert.equal(out.ok, true);
  assert.deepEqual(snapshots, [0], '确认时执行器一次都没被调用');
  pilot.dispose();
});

test('授权文案写清接收端、全屏、敏感内容与中断方式', async () => {
  const runtime = fakeRuntime();
  const provider = endpointProvider(['done']);
  let summary = '';
  const pilot = createPilot({
    dir: DIR,
    confirm: async (info) => { summary = info.summary; return false; },
    emit: () => {},
    provider,
    maxSteps: 5,
    invoke: runtime.invoke,
  });
  await pilot.handle({ op: 'run', instruction: '做事' });

  assert.match(summary, /https:\/\/api\.example\.com:443/, '要显示协议、主机、端口');
  assert.match(summary, /gpt-test/, '要显示模型名');
  assert.match(summary, /全屏/);
  assert.match(summary, /其他窗口/);
  assert.match(summary, /敏感/);
  assert.match(summary, /最多 5 步/);
  assert.match(summary, /停止/);
  pilot.dispose();
});

test('文案不泄露路径与密钥', () => {
  const provider = createProvider({
    baseUrl: 'https://api.vendor.com/v1?token=abc',
    apiKey: 'sk-secret-123',
    model: 'vendor-large',
  });
  const endpoint = endpointOf(provider);
  assert.equal(endpoint.host, 'api.vendor.com');
  assert.equal(endpoint.port, '443');
  assert.equal(endpoint.protocol, 'https');

  const summary = consentSummary(endpoint, 12);
  assert.ok(!summary.includes('sk-secret-123'), '不得出现密钥');
  assert.ok(!summary.includes('token='), '不得出现查询串');
  assert.ok(!summary.includes('/v1'), '不得出现路径');
  assert.match(summary, /api\.vendor\.com/);
  assert.match(summary, /vendor-large/);
});

test('配置指纹随端点或模型变化', () => {
  const a = { protocol: 'https', host: 'a.com', port: '443', model: 'm1', name: 'openai' };
  const b = { ...a, host: 'b.com' };
  const c = { ...a, model: 'm2' };
  assert.equal(configFingerprint(a), configFingerprint({ ...a }));
  assert.notEqual(configFingerprint(a), configFingerprint(b));
  assert.notEqual(configFingerprint(a), configFingerprint(c));
  assert.equal(configFingerprint(null), '');
});

test('运行中模型被换掉时停止，且不再按新配置发送截图', async () => {
  const runtime = fakeRuntime();
  let calls = 0;
  const provider = {
    name: 'fake',
    model: 'm1',
    endpoint: { protocol: 'https', host: 'api.example.com', port: '443' },
    seen: 0,
    complete: async () => {
      calls += 1;
      provider.seen += 1;
      // 第一轮之后，配置被换成另一个模型（模拟中途偷换）。
      provider.model = 'm2';
      return 'click 1 1';
    },
  };
  const pilot = createPilot({
    dir: DIR,
    confirm: async () => true,
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });
  const out = await pilot.handle({ op: 'run', instruction: '一直点' });
  assert.equal(out.ok, false);
  assert.match(out.error, /配置/);
  assert.equal(calls, 1, '换配置后不得再调用模型');
  assert.equal(provider.seen, 1);
  pilot.dispose();
});

test('确认期间被 stop 时零截图、零模型调用', async () => {
  const runtime = fakeRuntime();
  const provider = endpointProvider(['click 1 1']);
  let pilot;
  pilot = createPilot({
    dir: DIR,
    confirm: async () => {
      await pilot.handle({ op: 'stop' });
      return true; // 即使放行，stop 也必须赢
    },
    emit: () => {},
    provider,
    invoke: runtime.invoke,
  });
  const out = await pilot.handle({ op: 'run', instruction: '点一下' });
  assert.equal(out.ok, false);
  assert.match(out.error, /停止|取消/);
  assert.equal(runtime.calls.length, 0, 'stop 后不得截图');
  assert.equal(provider.seen.length, 0, 'stop 后不得调用模型');
  pilot.dispose();
});

test('config 函数抛错时按未配置处理，不伪造供应商', async () => {
  const saved = { ...process.env };
  delete process.env.NERAL_PILOT_BASE_URL;
  delete process.env.NERAL_PILOT_API_KEY;
  delete process.env.NERAL_PILOT_MODEL;
  try {
    const pilot = createPilot({ dir: DIR, confirm: async () => true, config: () => { throw new Error('db 坏了'); } });
    const status = await pilot.handle({ op: 'status' });
    assert.equal(status.configured, false);
    pilot.dispose();
  } finally {
    for (const key of ['NERAL_PILOT_BASE_URL', 'NERAL_PILOT_API_KEY', 'NERAL_PILOT_MODEL']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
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

test('createProvider 缺任一项即未配置；config 优先于环境变量', async () => {
  assert.equal(createProvider({}), null);
  assert.equal(createProvider({ baseUrl: 'http://x', apiKey: 'k' }), null);
  const fromConfig = createProvider({ baseUrl: 'http://x/v1/', apiKey: 'k', model: 'gpt' });
  assert.equal(fromConfig.name, 'openai');

  // config 没有 key 时回退到环境变量。
  const saved = { ...process.env };
  process.env.NERAL_PILOT_BASE_URL = 'http://env';
  process.env.NERAL_PILOT_API_KEY = 'env-key';
  process.env.NERAL_PILOT_MODEL = 'claude-env';
  try {
    const { pilot } = harness({ provider: undefined });
    const status = await pilot.handle({ op: 'status' });
    assert.equal(status.configured, true, '应回退到环境变量');
    pilot.dispose();
    const fallback = createPilot({ dir: DIR, confirm: () => true, provider: undefined, config: { baseUrl: 'http://x' } });
    assert.equal((await fallback.handle({ op: 'status' })).configured, false, 'config 不完整且无环境变量时未配置');
    fallback.dispose();
  } finally {
    for (const key of ['NERAL_PILOT_BASE_URL', 'NERAL_PILOT_API_KEY', 'NERAL_PILOT_MODEL']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});
