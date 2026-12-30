'use strict';
// Swarm 端到端流程测试：中文复合指令 → preview → 授权（仅自己进程的测试窗）→ apply 真实回读，
// 以及拒绝与停止路径。全部使用测试自建的 WinForms 测试窗，不触碰任何既有窗口。
//
// 只读依赖已合并到主干的 desktop.cjs / planner.cjs 与 native/Desktop.exe、native/DesktopFixture.cs：
//   默认取本文件所在目录，可用 NERAL_FLOW_ROOT 指向 agents 目录（例如主干检出）。
//
// 运行：node --test desktop-flow.test.cjs
//       NERAL_FLOW_ROOT=<agents 绝对路径> node --test desktop-flow.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(process.env.NERAL_FLOW_ROOT || __dirname);
const NATIVE = path.join(ROOT, 'native');
const BINARY = path.join(NATIVE, 'Desktop.exe');
const FIXTURE_SOURCE = path.join(NATIVE, 'DesktopFixture.cs');
const FIXTURE_EXE_NAME = 'NeralFlowFixture.exe';
const FIXTURE_TITLE = 'Neral Swarm Fixture';

function cscPath() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  for (const flavour of ['Framework64', 'Framework']) {
    const candidate = path.join(windir, 'Microsoft.NET', flavour, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function buildFixture() {
  const csc = cscPath();
  assert.ok(csc, '找不到系统 csc.exe');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-flow-'));
  const exe = path.join(dir, FIXTURE_EXE_NAME);
  const built = spawnSync(csc, [
    '-nologo', '-target:winexe', '-platform:anycpu', '-codepage:65001', '-utf8output',
    '-out:' + exe,
    '-r:System.dll', '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll',
    FIXTURE_SOURCE,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(built.status, 0, '测试窗编译失败: ' + (built.stdout || '') + (built.stderr || ''));
  return { dir, exe };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 直接调用二进制，验证 desktop.cjs 不转发的可选参数（如 expectedChecked）。
function binary(request) {
  const result = spawnSync(BINARY, [], {
    input: Buffer.from(JSON.stringify(request) + '\n', 'utf8'),
    windowsHide: true,
    timeout: 20000,
  });
  const text = result.stdout.toString('utf8').trim();
  assert.ok(text, 'Desktop.exe 没有输出');
  return JSON.parse(text);
}

const missing = [
  [fs.existsSync(BINARY), 'native/Desktop.exe'],
  [fs.existsSync(path.join(ROOT, 'desktop.cjs')), 'desktop.cjs'],
  [fs.existsSync(path.join(ROOT, 'planner.cjs')), 'planner.cjs'],
  [fs.existsSync(FIXTURE_SOURCE), 'native/DesktopFixture.cs'],
  [Boolean(cscPath()), '系统 csc.exe'],
].filter(([ok]) => !ok).map(([, name]) => name);

test('planner 能把中文复合指令拆成多步（只读调用）', () => {
  const { createPlanner } = require(path.join(ROOT, 'planner.cjs'));
  const controls = [
    { key: 'k-run', name: '运行自检', role: 'ControlType.Button', actions: ['invoke'] },
    { key: 'k-agree', name: '启用开关', role: 'ControlType.CheckBox', actions: ['toggle'], checked: false },
  ];
  // 主干 planner 现在要求有方向的「勾选」能读到 checked；无方向的翻转用「切换勾选」。
  const planned = createPlanner().plan({ text: '点击运行自检，然后切换勾选启用开关', controls, target: 'win-1' });
  assert.equal(planned.ok, true, planned.error);
  assert.equal(planned.steps.length, 2);
  assert.deepEqual(planned.steps.map(step => step.action), ['invoke', 'toggle']);
  assert.match(planned.summary, /运行自检/);
  assert.match(planned.summary, /启用开关/);
});

test('端到端：中文复合指令 → preview → 仅自己的测试窗授权 → apply 回读；含拒绝与停止', {
  skip: missing.length ? '缺少依赖: ' + missing.join(', ') : false,
  timeout: 180_000,
}, async () => {
  const { createDesktop } = require(path.join(ROOT, 'desktop.cjs'));
  const fixture = buildFixture();
  const child = spawn(fixture.exe, [], { cwd: fixture.dir, windowsHide: false, stdio: 'ignore' });
  let desktop = null;

  // 授权开关：只有测试显式设为 true 且目标标题属于本测试窗时才批准。
  let active = true;
  let approved = false;
  const states = [];
  const approvals = [];
  const denied = [];

  const confirm = ({ summary, title }) => {
    approvals.push({ summary, title });
    if (title !== FIXTURE_TITLE) { denied.push(title); return false; }
    if (child.exitCode !== null) { denied.push('fixture-exited'); return false; }
    return approved;
  };

  try {
    desktop = createDesktop({
      dir: NATIVE,
      active: () => active,
      confirm,
      emit: name => states.push(name),
    });

    // 1. 找到自建测试窗
    let target = null;
    for (let attempt = 0; attempt < 40 && !target; attempt += 1) {
      await sleep(250);
      const listed = await desktop.handle({ op: 'list' });
      assert.equal(listed.ok, true, listed.error);
      target = listed.targets.find(item => String(item.app).toLowerCase() === path.parse(FIXTURE_EXE_NAME).name.toLowerCase());
    }
    assert.ok(target, '自建测试窗没有出现在 list 里');
    assert.equal(target.title, FIXTURE_TITLE);

    const inspected = await desktop.handle({ op: 'inspect', id: target.id });
    assert.equal(inspected.ok, true, inspected.error);
    const controls = inspected.controls;
    // 滚动条上的按钮同名重复，planner 会判歧义：优先取测试窗里名字唯一、语义明确的控件。
    const countByName = name => controls.filter(control => control.name === name).length;
    const unique = control => Boolean(control.name) && countByName(control.name) === 1;
    const pick = (action, preferred) => controls.find(control => (control.actions || []).includes(action) && control.name === preferred)
      || controls.find(control => (control.actions || []).includes(action) && unique(control))
      || null;
    const invoke = pick('invoke', '运行自检');
    const toggle = pick('toggle', '启用开关');
    const setValue = controls.find(control => (control.actions || []).includes('setValue')) || null;
    assert.ok(invoke && toggle, '测试窗应提供可点击与可勾选的控件');

    // 2. 离开工作台时拒绝执行
    active = false;
    const inactive = await desktop.handle({ op: 'preview', id: target.id, instruction: '点击' + invoke.name });
    assert.equal(inactive.ok, false);
    assert.match(inactive.error, /回到工作台|工作台/);
    active = true;

    // 3. 中文复合指令 → preview（两步；都选可回读的动作，保证授权后确实能执行）
    assert.equal(typeof toggle.checked, 'boolean', 'inspect 应带上 toggle 的 checked');
    assert.equal(toggle.checked, false, '测试窗开关初始应为未勾选');

    // 复合指令用无方向的「切换勾选…然后切换勾选…」（主干 planner 的无方向 toggle）。
    let instruction = toggle.name ? `切换勾选${toggle.name}，然后切换勾选${toggle.name}` : null;
    const fallback = toggle.name ? `切换选中${toggle.name}，然后切换选中${toggle.name}` : null;
    if (instruction) {
      const probe = await desktop.handle({ op: 'preview', id: target.id, instruction });
      if (!probe.ok && fallback) {
        console.log('[flow] 「切换勾选」不可用，改用「切换选中」：' + probe.error);
        instruction = fallback;
      }
    }
    if (instruction) {
      const preview = await desktop.handle({ op: 'preview', id: target.id, instruction });
      assert.equal(preview.ok, true, preview.error);
      assert.equal(preview.steps.length, 2, '应拆成两步');
      assert.deepEqual(preview.steps.map(step => step.action), ['toggle', 'toggle']);
      assert.equal(typeof preview.ticket, 'string');
      assert.match(preview.summary, new RegExp(toggle.name));

      // 4. 授权被拒 → 不执行
      approved = false;
      const cancelled = await desktop.handle({ op: 'apply', ticket: preview.ticket });
      assert.equal(cancelled.ok, false);
      assert.match(cancelled.error, /取消/);
      assert.equal(denied.length, 0, '拒绝授权时标题仍应是自己的测试窗');

      // 5. 再次预览并批准 → 真实执行 + 回读
      const again = await desktop.handle({ op: 'preview', id: target.id, instruction });
      assert.equal(again.ok, true, again.error);
      approved = true;
      const applied = await desktop.handle({ op: 'apply', ticket: again.ticket });
      assert.equal(applied.ok, true, applied.error);
      assert.equal(applied.verified, true);
      assert.match(applied.detail, /已完成 2 步/);

      // 6. 令牌一次性
      const replay = await desktop.handle({ op: 'apply', ticket: again.ticket });
      assert.equal(replay.ok, false);
      assert.match(replay.error, /先预览/);
    } else {
      console.log('[flow] 测试窗控件没有名称，跳过中文复合指令用例');
    }

    // 7. 真实写入 + 回读（手选控件，内容只在本机比较，不落日志）
    if (setValue) {
      const text = '集成测试-' + Date.now();
      const preview = await desktop.handle({ op: 'preview', id: target.id, key: setValue.key, action: 'setValue', text });
      assert.equal(preview.ok, true, preview.error);
      approved = true;
      const written = await desktop.handle({ op: 'apply', ticket: preview.ticket });
      assert.equal(written.ok, true, written.error);
      assert.equal(written.verified, true, 'setValue 必须回读一致');

      // 第二次写入不同内容，仍然回读通过：说明确实写进了控件，而不是静态返回。
      const second = await desktop.handle({ op: 'preview', id: target.id, key: setValue.key, action: 'setValue', text: text + '-2' });
      assert.equal(second.ok, true, second.error);
      const rewritten = await desktop.handle({ op: 'apply', ticket: second.ticket });
      assert.equal(rewritten.ok, true, rewritten.error);
      assert.equal(rewritten.verified, true);
    } else {
      console.log('[flow] 测试窗没有可写控件，跳过 setValue 用例');
    }

    // 7.5 expectedChecked：状态不符时拒绝切换（直接验证二进制契约）
    const stateBefore = binary({ op: 'inspect', id: target.id }).controls.find(control => control.key === toggle.key);
    assert.equal(typeof stateBefore.checked, 'boolean');
    const matched = binary({ op: 'apply', id: target.id, key: toggle.key, action: 'toggle', expectedChecked: stateBefore.checked });
    assert.equal(matched.ok, true, matched.error);
    const stale = binary({ op: 'apply', id: target.id, key: toggle.key, action: 'toggle', expectedChecked: stateBefore.checked });
    assert.equal(stale.ok, false, '状态与预期不符时必须拒绝切换');
    assert.match(stale.error, /不符/);
    const restored = binary({ op: 'apply', id: target.id, key: toggle.key, action: 'toggle', expectedChecked: !stateBefore.checked });
    assert.equal(restored.ok, true, restored.error);
    assert.equal(restored.verified, true);

    // 8. 敏感内容拒绝
    if (setValue) {
      const secret = await desktop.handle({ op: 'preview', id: target.id, key: setValue.key, action: 'setValue', text: '我的密码 abc123' });
      assert.equal(secret.ok, false);
      assert.match(secret.error, /密码|凭证|拒绝/);
    }

    // 8.5 已知限制：点击类指令
    // Desktop.exe 的 invoke 没有回读依据，返回 verified:false；desktop.cjs 要求每步 verified，
    // 因此任何包含「点击」的复合指令会被这一层拒绝，而不是静默成功。此处的断言固定当前行为，
    // 已作为缺陷报给队长。
    if (invoke && invoke.name) {
      const clickPreview = await desktop.handle({ op: 'preview', id: target.id, instruction: '点击' + invoke.name });
      if (clickPreview.ok) {
        approved = true;
        const clickApply = await desktop.handle({ op: 'apply', ticket: clickPreview.ticket });
        assert.equal(clickApply.ok, false, '点击类动作没有回读依据，应被拒绝而不是假报成功');
        assert.match(clickApply.error, /未核实|回读|核实/);
        console.log('[flow] 已知限制：' + clickApply.error);
      } else {
        console.log('[flow] 点击类预览被拒：' + clickPreview.error);
      }
    }

    // 9. 停止：清空待执行授权，之后的 apply 一律拒绝
    if (instruction) {
      const pending = await desktop.handle({ op: 'preview', id: target.id, instruction });
      assert.equal(pending.ok, true, pending.error);
      const stopped = await desktop.handle({ op: 'stop' });
      assert.equal(stopped.ok, true);
      const afterStop = await desktop.handle({ op: 'apply', ticket: pending.ticket });
      assert.equal(afterStop.ok, false);
      assert.match(afterStop.error, /先预览|停止|取消/);
      assert.equal(states.includes('idle'), true, 'stop 应回到 idle');
    }

    // 10. 授权回调只会看到自己的窗口
    assert.equal(denied.length, 0, '不应出现其它窗口的授权请求: ' + denied.join(','));
    assert.ok(approvals.length > 0);
  } finally {
    try { desktop?.dispose(); } catch { /* 已停止 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

// ---- P1.3：20 次真实回读 + 目标变更 / 停止负例 ----

test('20 次自建窗口真实回读，以及目标变更与停止负例', {
  skip: missing.length ? '缺少依赖: ' + missing.join(', ') : false,
  timeout: 300_000,
}, async () => {
  const { createDesktop } = require(path.join(ROOT, 'desktop.cjs'));
  const fixture = buildFixture();
  const child = spawn(fixture.exe, [], { cwd: fixture.dir, windowsHide: false, stdio: 'ignore' });
  const emitted = [];
  let desktop = null;

  try {
    desktop = createDesktop({
      dir: NATIVE,
      active: () => true,
      confirm: async () => true,
      emit: (name) => emitted.push(name),
    });

    let target = null;
    for (let attempt = 0; attempt < 60 && !target; attempt += 1) {
      await sleep(250);
      const listed = await desktop.handle({ op: 'list' });
      assert.equal(listed.ok, true, listed.error);
      target = listed.targets.find((item) => String(item.app).toLowerCase() === 'neralflowfixture');
    }
    assert.ok(target, '自建测试窗没有出现在 list 里');

    const inspected = await desktop.handle({ op: 'inspect', id: target.id });
    assert.equal(inspected.ok, true, inspected.error);
    const writable = inspected.controls.find((control) => (control.actions || []).includes('setValue'));
    assert.ok(writable, '测试窗没有可写控件');

    // 20 次真实写入：每次都由 Desktop.exe 用 WM_GETTEXT 回读比对，verified 必须为 true。
    let verifiedCount = 0;
    for (let index = 1; index <= 20; index += 1) {
      const text = `第 ${index} 次：甲，乙；丙。丁！`;
      const preview = await desktop.handle({
        op: 'preview', id: target.id, key: writable.key, action: 'setValue', text,
      });
      assert.equal(preview.ok, true, `第 ${index} 次预览失败: ${preview.error}`);
      const applied = await desktop.handle({ op: 'apply', ticket: preview.ticket });
      assert.equal(applied.ok, true, `第 ${index} 次执行失败: ${applied.error}`);
      assert.equal(applied.verified, true, `第 ${index} 次未通过回读`);
      assert.match(applied.detail, new RegExp(`第 ${index} 次`), '摘要里应保留标点原文');
      verifiedCount += 1;
    }
    assert.equal(verifiedCount, 20);
    assert.equal(emitted.filter((name) => name === 'done').length, 20, '每次成功都应进入 done');

    // 负例一：停止优先——预览后立刻 stop，授权作废，不再写入
    const pending = await desktop.handle({ op: 'preview', id: target.id, key: writable.key, action: 'setValue', text: '停止前不该写入' });
    assert.equal(pending.ok, true, pending.error);
    const stopped = await desktop.handle({ op: 'stop' });
    assert.equal(stopped.ok, true);
    assert.equal(emitted.at(-1), 'idle');
    const afterStop = await desktop.handle({ op: 'apply', ticket: pending.ticket });
    assert.equal(afterStop.ok, false);
    assert.match(afterStop.error, /先预览|停止|取消/);

    // 负例二：目标在预览后消失——apply 必须识别目标变更并 blocked，不写入
    const stale = await desktop.handle({ op: 'preview', id: target.id, key: writable.key, action: 'setValue', text: '目标已消失' });
    assert.equal(stale.ok, true, stale.error);
    child.kill();
    await sleep(600);
    const applied = await desktop.handle({ op: 'apply', ticket: stale.ticket });
    assert.equal(applied.ok, false);
    assert.match(applied.error, /目标|窗口|控件/);
    assert.equal(emitted.at(-1), 'blocked');
  } finally {
    try { desktop?.dispose(); } catch { /* 已停止 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
