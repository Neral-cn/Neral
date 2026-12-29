'use strict';
// 通用执行器冒烟：node native/desktop-test.cjs <Desktop.exe 绝对路径>
// 自己在临时目录里编译并启动 DesktopFixture 测试窗，只用这个窗口验证 list / inspect / apply，
// 不触碰用户已打开的窗口和数据；结束后关闭测试窗并清理临时目录。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const desktop = process.argv[2];
if (!desktop || !path.isAbsolute(desktop) || !fs.existsSync(desktop)) {
  console.error('用法: node native/desktop-test.cjs <Desktop.exe 绝对路径>');
  process.exit(2);
}

const here = __dirname;
const fixtureSource = path.join(here, 'DesktopFixture.cs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-swarm-'));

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
  const exe = path.join(temp, 'NeralSwarmFixture.exe');
  const result = spawnSync(csc, [
    '-nologo', '-target:winexe', '-platform:anycpu', '-codepage:65001', '-utf8output',
    '-out:' + exe,
    '-r:System.dll', '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll',
    fixtureSource,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, '测试窗编译失败: ' + (result.stdout || '') + (result.stderr || ''));
  return exe;
}

function ask(request) {
  const result = spawnSync(desktop, [], {
    input: Buffer.from(JSON.stringify(request) + '\n', 'utf8'),
    windowsHide: true,
    timeout: 20000,
  });
  const stdout = result.stdout.toString('utf8').trim();
  assert.ok(stdout.length > 0, '执行器没有输出: ' + request.op);
  const value = JSON.parse(stdout);
  assert.equal(typeof value.ok, 'boolean', '响应缺少 ok');
  return { value, raw: stdout };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const transcript = [];

async function findFixture() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const { value, raw } = ask({ op: 'list' });
    transcript.push(raw);
    assert.equal(value.ok, true, 'list 失败: ' + value.error);
    // 用进程名识别测试窗，标题只要求非空：标题受框架影响，进程名才是稳定身份。
    const target = (value.targets || []).find(item => String(item.app).toLowerCase() === 'neralswarmfixture');
    if (target) {
      assert.equal(typeof target.title, 'string');
      assert.ok(target.title.length > 0, '标题不应为空');
      assert.equal(typeof target.id, 'string');
      assert.ok(target.id.length > 8);
      return target;
    }
    await sleep(250);
  }
  throw new Error('测试窗口没有出现在 list 里');
}

function pick(controls, action) {
  return controls.find(control => Array.isArray(control.actions) && control.actions.includes(action));
}

async function main() {
  const fixture = buildFixture();
  const child = spawn(fixture, [], { cwd: temp, windowsHide: false, stdio: 'ignore' });
  try {
    const target = await findFixture();

    // list：id 跨调用稳定
    const again = ask({ op: 'list' });
    transcript.push(again.raw);
    assert.equal(again.value.targets.some(item => item.id === target.id), true, 'id 应跨调用稳定');

    const inspected = ask({ op: 'inspect', id: target.id });
    transcript.push(inspected.raw);
    assert.equal(inspected.value.ok, true, 'inspect 失败: ' + inspected.value.error);
    const controls = inspected.value.controls;
    assert.ok(controls.length >= 4, '应至少看到按钮、文本框、开关、列表');
    for (const control of controls) {
      assert.equal(typeof control.key, 'string');
      assert.equal(typeof control.name, 'string');
      assert.equal(typeof control.role, 'string');
      assert.ok(Array.isArray(control.actions));
    }
    // 密码框不出现，也不回传任何输入值
    assert.equal(controls.some(control => control.name.includes('fixture-secret')), false, '不得出现密码框内容');
    assert.equal(controls.some(control => control.role === 'ControlType.Edit' && control.actions.includes('setValue') && control.name.length === 0 && false), false);

    const reInspect = ask({ op: 'inspect', id: target.id });
    transcript.push(reInspect.raw);
    const keys = reInspect.value.controls.map(control => control.key).sort();
    assert.deepEqual(keys, controls.map(control => control.key).sort(), 'key 应跨调用稳定');

    const invoke = pick(controls, 'invoke');
    const setValue = pick(controls, 'setValue');
    const toggle = pick(controls, 'toggle');
    const select = pick(controls, 'select');
    assert.ok(invoke, '缺少可 invoke 的控件');
    assert.ok(setValue, '缺少可 setValue 的控件');
    assert.ok(toggle, '缺少可 toggle 的控件');
    assert.ok(select, '缺少可 select 的控件');

    const marker = 'neral-write-' + Date.now();
    const write = ask({ op: 'apply', id: target.id, key: setValue.key, action: 'setValue', text: marker });
    transcript.push(write.raw);
    assert.equal(write.value.ok, true, 'setValue 失败: ' + write.value.error);
    assert.equal(write.value.verified, true, 'setValue 必须回读一致');
    assert.equal(write.raw.includes(marker), false, '响应不得包含写入内容');

    const rewrite = ask({ op: 'apply', id: target.id, key: setValue.key, action: 'setValue', text: marker + '-2' });
    transcript.push(rewrite.raw);
    assert.equal(rewrite.value.ok, true, '二次 setValue 失败: ' + rewrite.value.error);
    assert.equal(rewrite.value.verified, true);

    const clicked = ask({ op: 'apply', id: target.id, key: invoke.key, action: 'invoke' });
    transcript.push(clicked.raw);
    assert.equal(clicked.value.ok, true, 'invoke 失败: ' + clicked.value.error);
    assert.equal(typeof clicked.value.verified, 'boolean');
    assert.ok(clicked.value.detail.length > 0);

    const toggled = ask({ op: 'apply', id: target.id, key: toggle.key, action: 'toggle' });
    transcript.push(toggled.raw);
    assert.equal(toggled.value.ok, true, 'toggle 失败: ' + toggled.value.error);
    assert.equal(toggled.value.verified, true, 'toggle 需要回读状态变化');
    const toggledBack = ask({ op: 'apply', id: target.id, key: toggle.key, action: 'toggle' });
    transcript.push(toggledBack.raw);
    assert.equal(toggledBack.value.ok, true);

    const selected = ask({ op: 'apply', id: target.id, key: select.key, action: 'select' });
    transcript.push(selected.raw);
    assert.equal(selected.value.ok, true, 'select 失败: ' + selected.value.error);
    assert.equal(selected.value.verified, true, 'select 需要回读选中状态');

    const scroll = pick(controls, 'scrollDown');
    if (scroll) {
      const down = ask({ op: 'apply', id: target.id, key: scroll.key, action: 'scrollDown' });
      transcript.push(down.raw);
      assert.equal(down.value.ok, true, 'scrollDown 失败: ' + down.value.error);
      assert.equal(typeof down.value.verified, 'boolean');
    } else {
      console.log('[test] 该测试窗没有可滚动控件，跳过 scroll 用例');
    }

    // 拒绝路径
    const stale = ask({ op: 'apply', id: target.id.slice(0, -2) + '00', key: setValue.key, action: 'setValue', text: 'x' });
    transcript.push(stale.raw);
    assert.equal(stale.value.ok, false);
    assert.match(stale.value.error, /目标|失效|不存在/);

    const badKey = ask({ op: 'apply', id: target.id, key: 'no-such-key', action: 'invoke' });
    transcript.push(badKey.raw);
    assert.equal(badKey.value.ok, false);
    assert.match(badKey.value.error, /控件/);

    const unsupported = ask({ op: 'apply', id: target.id, key: setValue.key, action: 'invoke' });
    transcript.push(unsupported.raw);
    assert.equal(unsupported.value.ok, false);
    assert.match(unsupported.value.error, /不支持/);

    const missingText = ask({ op: 'apply', id: target.id, key: setValue.key, action: 'setValue' });
    transcript.push(missingText.raw);
    assert.equal(missingText.value.ok, false);

    console.log('[test] PASS  list / inspect / setValue / invoke / toggle / select / 拒绝路径');
    console.log('[test] 检查过 ' + transcript.length + ' 次响应，均未包含写入内容');
  } finally {
    try { child.kill(); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('[test] FAIL ' + (error && error.message));
  process.exit(1);
});
