'use strict';
// 智能操作端到端：真实 Pilot.exe + 自建临时 WinForms 窗口 + 假模型（不联网）。
//   node agents/pilot-e2e.cjs
// 断言：模型给出截图像素坐标 → 执行器真的点中按钮、真的输入文本；
//       Esc 两次后循环被中断且不再动作；确认拒绝时不启动执行器。
// 限时 150 秒，结束清理临时目录；只操作自建测试窗，但会移动真实鼠标指针。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const { createPilot, openPilot } = require('./pilot.cjs');

const here = __dirname;
// 可传入运行时目录（打包后是 app.asar.unpacked/agents/embedded-runtime）来测包内的 Pilot.exe。
const NATIVE = process.argv[2] ? path.resolve(process.argv[2]) : path.join(here, 'native');
const PILOT = path.join(NATIVE, 'Pilot.exe');
// 测试窗源码只在源码树里；运行时目录（包内）只有 exe。
const FIXTURE_SOURCE = path.join(here, 'native', 'PilotFixture.cs');
const TIME_LIMIT_MS = 150_000;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-pilot-e2e-'));
const started = Date.now();
const log = (...parts) => console.log('[pilot-e2e]', ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function remaining() {
  const left = TIME_LIMIT_MS - (Date.now() - started);
  if (left <= 0) throw new Error('超过 150 秒限时');
  return left;
}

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
  const exe = path.join(temp, 'PilotFixture.exe');
  const built = spawnSync(csc, [
    '-nologo', '-target:winexe', '-platform:anycpu', '-codepage:65001', '-utf8output',
    '-out:' + exe,
    '-r:System.dll', '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll',
    FIXTURE_SOURCE,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(built.status, 0, '测试窗编译失败: ' + (built.stdout || '') + (built.stderr || ''));
  return exe;
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function waitFor(check, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    remaining();
    const value = check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('等待超时: ' + label);
}

function focusFixture() {
  spawnSync('powershell', ['-NoProfile', '-Command', "(New-Object -ComObject WScript.Shell).AppActivate('Neral Pilot Fixture')"], { windowsHide: true, timeout: 8000 });
}

async function main() {
  if (!fs.existsSync(PILOT)) {
    const built = spawnSync(process.execPath, [path.join(NATIVE, 'build-pilot.cjs')], { encoding: 'utf8', windowsHide: true });
    assert.equal(built.status, 0, 'Pilot.exe 构建失败: ' + (built.stdout || '') + (built.stderr || ''));
  }
  assert.ok(fs.existsSync(PILOT), '找不到 Pilot.exe');

  const fixtureExe = buildFixture();
  const stateFile = path.join(temp, 'state.json');
  const fixture = spawn(fixtureExe, [stateFile], { windowsHide: false, stdio: 'ignore' });
  let screen = null;

  try {
    const state = await waitFor(() => {
      const value = readState(stateFile);
      return value && value.button && value.input ? value : null;
    }, '测试窗状态文件');
    await sleep(800);
    focusFixture();

    // 预截一次拿到屏幕尺寸（独立进程，测完即关）。
    const probe = openPilot(NATIVE);
    const shot = await probe.send({ op: 'capture', maxEdge: 1280 });
    probe.close();
    assert.equal(shot.ok, true, shot.error);
    screen = shot.screen;
    log('屏幕', JSON.stringify(screen), '截图', shot.width + 'x' + shot.height);

    // 假模型：从系统提示词读截图尺寸，把屏幕坐标换算成截图像素后输出动作行。
    function provider(script) {
      const seen = [];
      let index = 0;
      return {
        seen,
        name: 'fake',
        complete: async (args) => {
          seen.push(args);
          const size = /截图尺寸：(\d+)×(\d+)/.exec(args.system);
          assert.ok(size, '系统提示词缺少截图尺寸');
          const width = Number(size[1]);
          const height = Number(size[2]);
          const point = (rect) => ({
            x: Math.round((rect.x + rect.width / 2 - screen.x) * (width / screen.width)),
            y: Math.round((rect.y + rect.height / 2 - screen.y) * (height / screen.height)),
          });
          const step = script[Math.min(index, script.length - 1)];
          index += 1;
          return step({ point, state: readState(stateFile), seen });
        },
      };
    }
    const make = (model, approve = true) => {
      const emitted = [];
      const pilot = createPilot({
        dir: NATIVE,
        confirm: async () => approve,
        emit: (value) => emitted.push(value),
        provider: model,
      });
      return { pilot, emitted };
    };

    // 1. 点击：模型给坐标，执行器真的点中。
    {
      const model = provider([
        ({ point, state: now }) => { const p = point(now.button); return `click ${p.x} ${p.y}`; },
        () => 'done "已点击"',
      ]);
      const { pilot, emitted } = make(model);
      const out = await pilot.handle({ op: 'run', instruction: '点一下按钮' });
      assert.equal(out.ok, true, out.error);
      assert.equal(out.done, true);
      const current = await waitFor(() => {
        const value = readState(stateFile);
        return value && value.clicks >= 1 ? value : null;
      }, '按钮点击计数');
      assert.equal(current.clicks, 1);
      const image = model.seen[0].image;
      assert.ok(image.data.length > 1000 && image.data.startsWith('/9j/'), '模型收到的不是 JPEG 截图');
      assert.ok(emitted.some((e) => e && e.type === 'pilot' && e.phase === 'action'));
      pilot.dispose();
      log('点击命中：clicks =', current.clicks);
    }

    // 2. 输入：先点输入框，再输入文本。
    {
      const text = 'Neral 测试 42';
      const model = provider([
        ({ point, state: now }) => { const p = point(now.input); return `click ${p.x} ${p.y}`; },
        () => `type "${text}"`,
        () => 'done "已输入"',
      ]);
      const { pilot } = make(model);
      const out = await pilot.handle({ op: 'run', instruction: '在输入框写一句话' });
      assert.equal(out.ok, true, out.error);
      const current = await waitFor(() => {
        const value = readState(stateFile);
        return value && value.text === text ? value : null;
      }, '文本框内容');
      assert.equal(current.text, text);
      assert.equal(current.clicks, 1, '输入不应多点一次按钮');
      pilot.dispose();
      log('输入生效：', current.text);
    }

    // 3. Esc 两次：执行器停止，循环被中断，之后不再动作。
    {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const before = readState(stateFile).clicks;
      const model = provider([
        async ({ point, state: now }) => { await gate; const p = point(now.button); return `click ${p.x} ${p.y}`; },
        () => 'done "不该到这里"',
      ]);
      const { pilot } = make(model);
      const running = pilot.handle({ op: 'run', instruction: '再点一下' });
      await sleep(600);
      const esc = spawnSync(fixtureExe, ['--esc'], { windowsHide: true, timeout: 8000 });
      assert.equal(esc.status, 0, '模拟 Esc 失败');
      await sleep(600);
      release();
      const out = await running;
      assert.equal(out.ok, false);
      assert.match(out.error, /已停止/);
      await sleep(400);
      assert.equal(readState(stateFile).clicks, before, '停止后不得再点击');
      pilot.dispose();
      log('Esc 两次后中断：', out.error);
    }

    // 4. 确认拒绝：不启动执行器，模型也不会被调用。
    {
      const model = provider([() => 'click 1 1']);
      const { pilot } = make(model, false);
      const out = await pilot.handle({ op: 'run', instruction: '点一下' });
      assert.equal(out.ok, false);
      assert.match(out.error, /取消/);
      assert.equal(model.seen.length, 0);
      pilot.dispose();
      log('确认拒绝：未启动执行器');
    }

    // 5. 模型主动 stop：如实报告原因。
    {
      const model = provider([() => 'stop "看不清目标"']);
      const { pilot } = make(model);
      const out = await pilot.handle({ op: 'run', instruction: '点一下' });
      assert.equal(out.ok, false);
      assert.match(out.error, /模型已停止：看不清目标/);
      pilot.dispose();
      log('模型 stop：', out.error);
    }

    log('PASS  点击 / 输入 / Esc×2 中断 / 确认拒绝 / 模型 stop');
  } finally {
    try { fixture.kill(); } catch { /* 已退出 */ }
    await sleep(300);
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 清理失败不影响结论 */ }
  }
}

const guard = setTimeout(() => {
  console.error('[pilot-e2e] FAIL 超过 150 秒限时');
  process.exit(1);
}, TIME_LIMIT_MS + 5000);
guard.unref();

main().then(() => process.exit(0), (error) => {
  console.error('[pilot-e2e] FAIL', error && error.stack ? error.stack : error);
  process.exit(1);
});
