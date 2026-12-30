'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createDesktop, looksSensitive, TICKET_MS, MAX_STEPS } = require('./desktop.cjs');

// 自建临时应用：不触碰任何真实窗口，执行器完全由测试内的假实现代替。
const DIR = path.join(__dirname, 'native');

const TARGETS = [{ id: 'win-1', title: '自制测试应用', app: 'fixture.exe' }];

const CONTROLS = [
  { key: 'k-name', name: '姓名', role: 'textfield', actions: ['setValue'] },
  { key: 'k-agree', name: '同意条款', role: 'checkbox', actions: ['toggle'], checked: false },
  { key: 'k-save', name: '保存', role: 'button', actions: ['invoke'] },
  { key: 'k-list', name: '文件列表', role: 'list', actions: ['scrollUp', 'scrollDown'] },
];

// 假执行器：记录每次调用，按 payload 返回预设结果。
function fakeRuntime(options = {}) {
  const calls = [];
  const state = { targets: TARGETS.map((item) => ({ ...item })), controls: CONTROLS.map((item) => ({ ...item })) };
  const invoke = async (payload) => {
    calls.push(payload);
    if (options.throwOn && options.throwOn(payload)) throw new Error('boom');
    if (payload.op === 'list') return { ok: true, targets: state.targets };
    if (payload.op === 'inspect') {
      if (!state.targets.some((item) => item.id === payload.id)) return { ok: false, error: 'no target' };
      return { ok: true, controls: state.controls };
    }
    if (payload.op === 'apply') {
      if (options.apply) return options.apply(payload, state);
      return { ok: true, verified: true, detail: 'ok' };
    }
    return { ok: false, error: 'unknown op' };
  };
  return { invoke, calls, state };
}

function harness(options = {}) {
  const runtime = options.runtime || fakeRuntime();
  const emitted = [];
  const confirmed = [];
  const desktop = createDesktop({
    dir: DIR,
    confirm: async (info) => {
      confirmed.push(info);
      return options.approve == null ? true : options.approve;
    },
    active: () => (options.active == null ? true : options.active),
    emit: (name) => emitted.push(name),
    invoke: runtime.invoke,
    now: options.now,
  });
  return { desktop, runtime, emitted, confirmed };
}

test('参数校验：dir 必须绝对路径，confirm 与 active 必填', () => {
  assert.throws(() => createDesktop({}), TypeError);
  assert.throws(() => createDesktop({ dir: 'relative', confirm: () => true, active: () => true }), TypeError);
  assert.throws(() => createDesktop({ dir: DIR, active: () => true }), TypeError);
  assert.throws(() => createDesktop({ dir: DIR, confirm: () => true }), TypeError);
});

test('list 返回目标列表并经过 listen 状态', async () => {
  const { desktop, emitted } = harness();
  const out = await desktop.handle({ op: 'list' });
  assert.equal(out.ok, true);
  assert.equal(out.targets.length, 1);
  assert.equal(out.targets[0].id, 'win-1');
  assert.deepEqual(emitted, ['listen', 'idle']);
  desktop.dispose();
});

test('inspect 返回控件并要求 id', async () => {
  const { desktop } = harness();
  const out = await desktop.handle({ op: 'inspect', id: 'win-1' });
  assert.equal(out.ok, true);
  assert.equal(out.controls.length, 4);
  assert.deepEqual(out.controls[0].actions, ['setValue']);

  const bad = await desktop.handle({ op: 'inspect' });
  assert.equal(bad.ok, false);
  desktop.dispose();
});

test('preview 自然中文产出一次性令牌、摘要与步骤', async () => {
  const { desktop, emitted } = harness();
  const out = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '在姓名输入张三，然后点击保存' });
  assert.equal(out.ok, true);
  assert.equal(typeof out.ticket, 'string');
  assert.ok(out.ticket.length >= 8);
  assert.equal(out.steps.length, 2);
  assert.deepEqual(out.steps[0], { action: 'setValue', key: 'k-name', name: '姓名', text: '张三' });
  assert.deepEqual(out.steps[1], { action: 'invoke', key: 'k-save', name: '保存' });
  assert.match(out.summary, /姓名/);
  assert.ok(emitted.includes('think'));
  assert.ok(emitted.includes('wait'));
  desktop.dispose();
});

test('preview 手选只要一步且校验控件动作', async () => {
  const { desktop } = harness();
  const ok = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-agree', action: 'toggle' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.steps, [{ action: 'toggle', key: 'k-agree', name: '同意条款' }]);

  const badAction = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'invoke' });
  assert.equal(badAction.ok, false);

  const badKey = await desktop.handle({ op: 'preview', id: 'win-1', key: 'nope', action: 'invoke' });
  assert.equal(badKey.ok, false);
  desktop.dispose();
});

test('preview 拒绝疑似凭证或危险内容', async () => {
  const { desktop } = harness();
  const secret = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '我的密码是 abc123' });
  assert.equal(secret.ok, false);
  assert.match(secret.error, /凭证|密码|危险/);

  const danger = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: 'format c:' });
  assert.equal(danger.ok, false);
  desktop.dispose();
});

test('preview 遇到歧义把候选交回，供手选', async () => {
  const runtime = fakeRuntime();
  runtime.state.controls = [
    { key: 'x1', name: '打开', role: 'button', actions: ['invoke'] },
    { key: 'x2', name: '打开', role: 'button', actions: ['invoke'] },
  ];
  const { desktop } = harness({ runtime });
  const out = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击打开' });
  assert.equal(out.ok, false);
  assert.equal(out.ambiguous.length, 2);
  desktop.dispose();
});

test('preview 目标已消失时拒绝', async () => {
  const runtime = fakeRuntime();
  runtime.state.targets = [];
  const { desktop } = harness({ runtime });
  const out = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  assert.equal(out.ok, false);
  desktop.dispose();
});

test('apply 必须先有预览', async () => {
  const { desktop } = harness();
  const out = await desktop.handle({ op: 'apply', ticket: 'made-up' });
  assert.equal(out.ok, false);
  assert.match(out.error, /预览/);
  desktop.dispose();
});

test('apply 走系统确认，拒绝时不动执行器', async () => {
  const { desktop, runtime, confirmed } = harness({ approve: false });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  assert.equal(preview.ok, true);
  const before = runtime.calls.filter((c) => c.op === 'apply').length;

  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /取消/);
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].title, '自制测试应用');
  assert.match(confirmed[0].summary, /保存/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, before);
  desktop.dispose();
});

test('apply 成功时按顺序执行并逐步核实', async () => {
  const { desktop, runtime } = harness();
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '在姓名输入张三，然后点击保存' });
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, true);
  assert.equal(out.verified, true);
  assert.match(out.detail, /2 步/);

  const applies = runtime.calls.filter((c) => c.op === 'apply');
  assert.equal(applies.length, 2);
  assert.equal(applies[0].action, 'setValue');
  assert.equal(applies[0].text, '张三');
  assert.equal(applies[1].action, 'invoke');
  assert.equal(applies[1].key, 'k-save');
  desktop.dispose();
});

test('令牌一次性：同一 ticket 第二次被拒', async () => {
  const { desktop } = harness();
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  const first = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(first.ok, true);
  const second = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(second.ok, false);
  assert.match(second.error, /预览/);
  desktop.dispose();
});

test('令牌限时：超过有效期被拒', async () => {
  let clock = 1_000;
  const { desktop } = harness({ now: () => clock });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  clock += TICKET_MS + 1;
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /过期/);
  desktop.dispose();
});

test('某一步未核实即停止，不再往下执行', async () => {
  const runtime = fakeRuntime({
    apply: (payload) => (payload.key === 'k-name'
      ? { ok: true, verified: false, detail: '写入未核实' }
      : { ok: true, verified: true, detail: 'ok' }),
  });
  const { desktop, emitted } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '在姓名输入张三，然后点击保存' });
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /未核实/);
  const applies = runtime.calls.filter((c) => c.op === 'apply');
  assert.equal(applies.length, 1, '第一步失败后不得继续');
  assert.ok(emitted.includes('blocked'));
  desktop.dispose();
});

test('执行中途目标被替换时停止', async () => {
  const runtime = fakeRuntime({
    apply: (payload, state) => {
      // 第一次写入后目标消失，下一步复核应拦住。
      state.targets = [];
      return { ok: true, verified: true, detail: 'ok' };
    },
  });
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '在姓名输入张三，然后点击保存' });
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /目标已变化/);
  desktop.dispose();
});

test('窗口不在前台时拒绝预览与执行', async () => {
  const { desktop, runtime } = harness({ active: false });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  assert.equal(preview.ok, false);
  assert.match(preview.error, /工作台/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0);
  desktop.dispose();
});

test('stop 作废令牌并回到 idle', async () => {
  const { desktop, emitted } = harness();
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  const stopped = await desktop.handle({ op: 'stop' });
  assert.equal(stopped.ok, true);
  assert.ok(emitted.includes('idle'));

  const after = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(after.ok, false);
  desktop.dispose();
});

test('执行器抛错时不自动重试，只报一次失败', async () => {
  const runtime = fakeRuntime({ throwOn: (payload) => payload.op === 'list' });
  const { desktop } = harness({ runtime });
  const out = await desktop.handle({ op: 'list' });
  assert.equal(out.ok, false);
  assert.equal(runtime.calls.filter((c) => c.op === 'list').length, 1, '不得自动重试');
  desktop.dispose();
});

test('未知操作被拒绝', async () => {
  const { desktop } = harness();
  const out = await desktop.handle({ op: 'reboot' });
  assert.equal(out.ok, false);
  assert.match(out.error, /未知/);
  desktop.dispose();
});

test('dispose 之后不再执行并回到 idle', async () => {
  const { desktop, emitted } = harness();
  desktop.dispose();
  assert.ok(emitted.includes('idle'));
  const out = await desktop.handle({ op: 'apply', ticket: 'x' });
  assert.equal(out.ok, false);
});

test('敏感词检测覆盖凭证与危险指令，但不误伤普通文本', () => {
  assert.equal(looksSensitive('我的密码是 123'), true);
  assert.equal(looksSensitive('api_key = abc'), true);
  assert.equal(looksSensitive('rm -rf /'), true);
  assert.equal(looksSensitive('张三'), false);
  assert.equal(looksSensitive('第一行：说明，含标点'), false);
});

test('手选输入超长与空内容被拒', async () => {
  const { desktop } = harness();
  const empty = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '  ' });
  assert.equal(empty.ok, false);

  const long = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '啊'.repeat(2001) });
  assert.equal(long.ok, false);
  desktop.dispose();
});

test('步数上限与常量一致', () => {
  assert.equal(MAX_STEPS, 8);
  assert.equal(TICKET_MS, 60_000);
});

// ---- 补充验收：每一步都要复核目标与控件身份 ----

test('目标 app 变化时拒绝执行', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  assert.equal(preview.ok, true);
  // 同一 id、同一标题，但换成了另一个程序。
  runtime.state.targets = [{ id: 'win-1', title: '自制测试应用', app: 'other.exe' }];
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /目标已变化/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0);
  desktop.dispose();
});

test('目标标题变化时拒绝执行', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  runtime.state.targets = [{ id: 'win-1', title: '另一个窗口', app: 'fixture.exe' }];
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /目标已变化/);
  desktop.dispose();
});

test('控件名字变化时拒绝执行', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-save', action: 'invoke' });
  runtime.state.controls = runtime.state.controls.map((item) =>
    item.key === 'k-save' ? { ...item, name: '删除' } : item);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /控件已变化/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0);
  desktop.dispose();
});

test('控件角色变化时拒绝执行', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-save', action: 'invoke' });
  runtime.state.controls = runtime.state.controls.map((item) =>
    item.key === 'k-save' ? { ...item, role: 'menuitem' } : item);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /控件已变化/);
  desktop.dispose();
});

test('控件不再支持该动作时拒绝执行', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-save', action: 'invoke' });
  runtime.state.controls = runtime.state.controls.map((item) =>
    item.key === 'k-save' ? { ...item, actions: ['toggle'] } : item);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /控件已变化/);
  desktop.dispose();
});

test('控件被移除时拒绝执行', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-save', action: 'invoke' });
  runtime.state.controls = runtime.state.controls.filter((item) => item.key !== 'k-save');
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /控件已变化/);
  desktop.dispose();
});

test('多步执行中后一步控件变化则整批停止，不宣称成功', async () => {
  const runtime = fakeRuntime({
    apply: (payload, state) => {
      // 第一步写入后，保存按钮改名。
      state.controls = state.controls.map((item) =>
        item.key === 'k-save' ? { ...item, name: '保存并关闭' } : item);
      return { ok: true, verified: true, detail: 'ok' };
    },
  });
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '在姓名输入张三，然后点击保存' });
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false, '不得宣称成功');
  assert.equal(out.verified, undefined);
  assert.match(out.error, /控件已变化/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 1, '第二步不得执行');
  desktop.dispose();
});

test('中文多步在补充口径下仍按序执行', async () => {
  const { desktop, runtime } = harness();
  const preview = await desktop.handle({
    op: 'preview',
    id: 'win-1',
    instruction: '在姓名输入王小明，然后勾选同意条款，接着向下滚动，最后点击保存',
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.steps.length, 4);
  assert.deepEqual(preview.steps.map((s) => s.action), ['setValue', 'toggle', 'scrollDown', 'invoke']);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, true);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 4);
  desktop.dispose();
});

// ---- 并发闸门与 stop 缝隙 ----

test('并发写入被拒绝，同一时刻只允许一个执行流程', async () => {
  const runtime = fakeRuntime();
  const gate = {};
  gate.promise = new Promise((resolve) => { gate.release = resolve; });
  const desktop = createDesktop({
    dir: DIR,
    // 系统确认挂起，留出第二个 apply 进入的窗口。
    confirm: async () => { await gate.promise; return true; },
    active: () => true,
    emit: () => {},
    invoke: runtime.invoke,
  });

  const first = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  const running = desktop.handle({ op: 'apply', ticket: first.ticket });
  await new Promise((resolve) => setTimeout(resolve, 10)); // 让第一个进入 confirm

  const second = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  assert.equal(second.ok, true);
  const blocked = await desktop.handle({ op: 'apply', ticket: second.ticket });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /已有执行/);

  gate.release();
  const done = await running;
  assert.equal(done.ok, true);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 1);
  desktop.dispose();
});

test('inspect 之后被 stop，不得发生任何写入', async () => {
  const runtime = fakeRuntime();
  let desktop;
  let inspectCount = 0;
  let stopped = false;
  // preview 先 inspect 一次；apply 里 verifyControl 的 inspect 是第二次。
  const invoke = async (payload) => {
    if (payload.op === 'inspect') {
      inspectCount += 1;
      if (inspectCount === 2 && !stopped) {
        stopped = true;
        await desktop.handle({ op: 'stop' });
      }
    }
    return runtime.invoke(payload);
  };
  desktop = createDesktop({
    dir: DIR,
    confirm: async () => true,
    active: () => true,
    emit: () => {},
    invoke,
  });

  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /已停止/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0, 'stop 后不得写入');
  desktop.dispose();
});

test('系统确认返回前被 stop，不得发生任何写入', async () => {
  const runtime = fakeRuntime();
  let desktop;
  desktop = createDesktop({
    dir: DIR,
    confirm: async () => {
      await desktop.handle({ op: 'stop' });
      return true; // 即使确认放行，stop 也必须赢
    },
    active: () => true,
    emit: () => {},
    invoke: runtime.invoke,
  });

  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /失效|停止/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0);
  desktop.dispose();
});

test('流程退出后写入闸门释放，可重新开始', async () => {
  const runtime = fakeRuntime();
  let desktop;
  let firstCall = true;
  desktop = createDesktop({
    dir: DIR,
    confirm: async () => {
      if (firstCall) {
        firstCall = false;
        await desktop.handle({ op: 'stop' });
      }
      return true;
    },
    active: () => true,
    emit: () => {},
    invoke: runtime.invoke,
  });

  const a = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  const blockedRun = await desktop.handle({ op: 'apply', ticket: a.ticket });
  assert.equal(blockedRun.ok, false);

  // 闸门应随上一次流程退出而释放。
  const b = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '点击保存' });
  assert.equal(b.ok, true);
  const out = await desktop.handle({ op: 'apply', ticket: b.ticket });
  assert.equal(out.ok, true);
  desktop.dispose();
});

// ---- 勾选方向：切换 / 勾选 / 取消勾选 ----

test('自然中文「勾选」带 expectedChecked 交给执行器', async () => {
  const { desktop, runtime } = harness();
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '勾选同意条款' });
  assert.equal(preview.ok, true);
  assert.equal(preview.steps[0].action, 'toggle');
  assert.match(preview.summary, /勾选「同意条款」/);

  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, true);
  const applied = runtime.calls.filter((c) => c.op === 'apply');
  assert.equal(applied.length, 1);
  // 执行器按前置状态校验：未勾选时勾选，前置值是 false。
  assert.equal(applied[0].expectedChecked, false, '勾选必须带上方向，不能盲翻');
  desktop.dispose();
});

test('「取消勾选」在已勾选时带 expectedChecked=false', async () => {
  const runtime = fakeRuntime();
  runtime.state.controls = runtime.state.controls.map((item) =>
    item.key === 'k-agree' ? { ...item, checked: true } : item);
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '取消勾选同意条款' });
  assert.equal(preview.ok, true);
  assert.match(preview.summary, /取消勾选/);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, true);
  // 已勾选时取消勾选，前置值是 true。
  // 已勾选时取消勾选：执行器按前置状态校验，前置值是 true。
  assert.equal(runtime.calls.filter((c) => c.op === 'apply')[0].expectedChecked, true);
  desktop.dispose();
});

test('目标已满足时跳过，不执行任何写入、不反向操作', async () => {
  const runtime = fakeRuntime();
  runtime.state.controls = runtime.state.controls.map((item) =>
    item.key === 'k-agree' ? { ...item, checked: true } : item);
  const { desktop } = harness({ runtime });
  // 已经勾上了，再说「勾选」应跳过。
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '勾选同意条款' });
  assert.equal(preview.ok, true);
  assert.match(preview.summary, /跳过/);

  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, true);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0, '不得翻转');
  assert.match(out.detail, /跳过/);
  desktop.dispose();
});

test('预览后勾选态被改到目标值，执行前复核拒绝', async () => {
  const runtime = fakeRuntime();
  const { desktop } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '勾选同意条款' });
  assert.equal(preview.ok, true);
  // 预览时是未勾选；执行前被人勾上了，不能再翻一次变成取消。
  runtime.state.controls = runtime.state.controls.map((item) =>
    item.key === 'k-agree' ? { ...item, checked: true } : item);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /控件已变化/);
  assert.equal(runtime.calls.filter((c) => c.op === 'apply').length, 0);
  desktop.dispose();
});

test('读不到 checked 时拒绝带方向的勾选，切换仍可用', async () => {
  const runtime = fakeRuntime();
  runtime.state.controls = runtime.state.controls.map(({ checked, ...rest }) => rest);
  const { desktop } = harness({ runtime });

  const on = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '勾选同意条款' });
  assert.equal(on.ok, false);
  assert.match(on.error, /切换/);

  const flip = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '切换勾选同意条款' });
  assert.equal(flip.ok, true);
  const out = await desktop.handle({ op: 'apply', ticket: flip.ticket });
  assert.equal(out.ok, true);
  // 切换不带方向，执行器按翻转处理。
  assert.equal(runtime.calls.filter((c) => c.op === 'apply')[0].expectedChecked, undefined);
  desktop.dispose();
});

test('手选也可以带方向，语义与自然中文一致', async () => {
  const { desktop, runtime } = harness();
  const preview = await desktop.handle({
    op: 'preview', id: 'win-1', key: 'k-agree', action: 'toggle', expectedChecked: true,
  });
  assert.equal(preview.ok, true);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, true);
  // 未勾选时勾选：前置值是 false。
  assert.equal(runtime.calls.filter((c) => c.op === 'apply')[0].expectedChecked, false);
  desktop.dispose();
});

// ---- P1.3：状态机（取消 idle / 失败 blocked / 未核实不得 done / 停止优先） ----

test('取消授权：回到 idle，且不写入任何一步', async () => {
  const { desktop, runtime, emitted } = harness({ approve: false });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '张三' });
  assert.equal(preview.ok, true);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /取消/);
  assert.equal(emitted.at(-1), 'idle');
  assert.equal(runtime.calls.filter((call) => call.op === 'apply').length, 0);
  desktop.dispose();
});

test('未核实的结果不得 done：verified=false 时 blocked 并停止后续步骤', async () => {
  const runtime = fakeRuntime({ apply: () => ({ ok: true, verified: false, detail: '写入后回读不一致' }) });
  const { desktop, emitted } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', instruction: '在姓名输入张三，然后点击保存' });
  assert.equal(preview.ok, true, preview.error);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /回读|核实/);
  assert.equal(emitted.at(-1), 'blocked');
  assert.equal(emitted.includes('done'), false);
  assert.equal(runtime.calls.filter((call) => call.op === 'apply').length, 1, '第一步未核实就不再执行第二步');
  desktop.dispose();
});

test('目标在执行前变更：blocked 且一步都不执行', async () => {
  const runtime = fakeRuntime();
  const { desktop, emitted } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '张三' });
  assert.equal(preview.ok, true);
  runtime.state.targets[0].title = '同名窗口换了';
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.match(out.error, /目标已变化/);
  assert.equal(emitted.at(-1), 'blocked');
  assert.equal(runtime.calls.filter((call) => call.op === 'apply').length, 0);
  desktop.dispose();
});

test('停止优先：执行中 stop 后不再写入，状态回到 idle', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered = false;
  const runtime = fakeRuntime({
    apply: async () => { entered = true; await gate; return { ok: true, verified: true, detail: 'ok' }; },
  });
  const { desktop, emitted } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '张三' });
  assert.equal(preview.ok, true);

  const applying = desktop.handle({ op: 'apply', ticket: preview.ticket });
  while (!entered) await new Promise((resolve) => setTimeout(resolve, 5));
  const stopped = await desktop.handle({ op: 'stop' });
  assert.equal(stopped.ok, true);
  release();
  const out = await applying;
  assert.equal(out.ok, false);
  assert.match(out.error, /停止|取消/);
  assert.equal(emitted.includes('done'), false);
  assert.equal(emitted.at(-1), 'idle');
  desktop.dispose();
});

test('执行器报 UIA 暂不可用：作为失败上报并 blocked', async () => {
  const runtime = fakeRuntime({
    apply: () => ({ ok: false, error: 'UI Automation 暂时不可用（目标忙或无响应），请重试' }),
  });
  const { desktop, emitted } = harness({ runtime });
  const preview = await desktop.handle({ op: 'preview', id: 'win-1', key: 'k-name', action: 'setValue', text: '张三' });
  assert.equal(preview.ok, true);
  const out = await desktop.handle({ op: 'apply', ticket: preview.ticket });
  assert.equal(out.ok, false);
  assert.equal(emitted.at(-1), 'blocked');
  desktop.dispose();
});
