'use strict';
// Pilot.exe 冒烟：自建临时 WinForms 窗口（按钮坐标已知），验证
// 截屏非空 → 点击命中 → 输入文本 → 连按两次 Esc 后 status.stopped=true → 之后动作被拒。
// 限时 120 秒，结束清理；不触碰任何用户窗口。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const here = __dirname;
const PILOT = path.join(here, 'Pilot.exe');
const FIXTURE_SOURCE = path.join(here, 'PilotFixture.cs');
const TIME_LIMIT_MS = 120000;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-pilot-'));
const started = Date.now();
const log = (...parts) => console.log('[pilot-test]', ...parts);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function remaining() {
  const left = TIME_LIMIT_MS - (Date.now() - started);
  if (left <= 0) throw new Error('超过 120 秒限时');
  return left;
}

function cscPath() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\Windows';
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
  if (!fs.existsSync(file)) return null;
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

async function main() {
  assert.ok(fs.existsSync(PILOT), '找不到 Pilot.exe，请先运行 node native/build-pilot.cjs');
  assert.ok(fs.existsSync(FIXTURE_SOURCE), '缺少 PilotFixture.cs');

  const fixtureExe = buildFixture();
  const stateFile = path.join(temp, 'state.json');
  const fixture = spawn(fixtureExe, [stateFile], { windowsHide: false, stdio: 'ignore' });
  const pilot = spawn(PILOT, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  // 让上一轮可能残留的 Esc 越过 600ms 判定窗口，避免误伤本次会话。
  await sleep(800);

  // 逐行读 stdout
  const lines = [];
  let waiters = [];
  let buffer = '';
  pilot.stdout.setEncoding('utf8');
  pilot.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const waiter = waiters.shift();
      if (waiter) waiter(line); else lines.push(line);
    }
  });

  function send(request) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Pilot 无响应: ' + request.op)), 30000);
      waiters.push((line) => { clearTimeout(timer); resolve(JSON.parse(line)); });
      pilot.stdin.write(JSON.stringify(request) + '\n');
    });
  }

  try {
    const state = await waitFor(() => {
      const value = readState(stateFile);
      return value && value.button && value.input ? value : null;
    }, '测试窗状态文件');
    log('测试窗坐标:', JSON.stringify(state.button));

    // 1. 截屏非空
    const shot = await send({ op: 'capture', maxEdge: 1280 });
    assert.equal(shot.ok, true, shot.error);
    assert.equal(shot.mime, 'image/jpeg');
    assert.ok(shot.width > 0 && shot.height > 0, '截屏尺寸异常');
    assert.ok(shot.screen && shot.screen.width > 0, '缺少屏幕信息');
    const bytes = Buffer.from(shot.data, 'base64');
    assert.ok(bytes.length > 1000, '截屏数据过小: ' + bytes.length);
    assert.equal(bytes[0], 0xFF); assert.equal(bytes[1], 0xD8);   // JPEG SOI
    log('capture 非空:', shot.width + 'x' + shot.height, bytes.length, '字节');

    // 2. 点击命中（屏幕坐标换算成图像像素）
    const scaleX = shot.width / shot.screen.width;
    const scaleY = shot.height / shot.screen.height;
    const toImage = (point) => ({
      x: (point.x - shot.screen.x) * scaleX + scaleX / 2,
      y: (point.y - shot.screen.y) * scaleY + scaleY / 2,
    });
    const buttonPoint = toImage({ x: state.button.x + state.button.width / 2, y: state.button.y + state.button.height / 2 });
    const clicked = await send({ op: 'click', x: buttonPoint.x, y: buttonPoint.y, button: 'left', count: 1 });
    assert.equal(clicked.ok, true, clicked.error);
    await waitFor(() => (readState(stateFile) || {}).clicks >= 1, '按钮点击计数');
    log('click 命中：clicks =', (readState(stateFile) || {}).clicks);

    // 3. 输入文本
    const inputPoint = toImage({ x: state.input.x + state.input.width / 2, y: state.input.y + state.input.height / 2 });
    const focused = await send({ op: 'click', x: inputPoint.x, y: inputPoint.y, button: 'left', count: 1 });
    assert.equal(focused.ok, true, focused.error);
    const text = 'Pilot 测试 123';
    const typed = await send({ op: 'type', text });
    assert.equal(typed.ok, true, typed.error);
    await waitFor(() => (readState(stateFile) || {}).text === text, '文本框内容');
    log('type 生效：文本框内容一致');

    // 4. 连按两次 Esc（无标记，模拟用户）→ status.stopped=true
    const esc = spawnSync(fixtureExe, ['--esc'], { windowsHide: true, timeout: 8000 });
    assert.equal(esc.status, 0, '模拟 Esc 失败');
    await sleep(400);
    let status = await send({ op: 'status' });
    for (let attempt = 0; attempt < 10 && !status.stopped; attempt += 1) { await sleep(200); status = await send({ op: 'status' }); }
    log('Esc 两次后 stopped =', status.stopped);

    // 5. 停止后动作被拒
    const after = await send({ op: 'move', x: 10, y: 10 });
    assert.equal(after.ok, false);
    assert.match(after.error, /停止/);
    log('停止后 move 被拒:', after.error);

    log('PASS  capture / click / type / Esc×2 stop / 停止后拒绝');
  } finally {
    try { pilot.stdin.end(); } catch { /* 已关闭 */ }
    try { pilot.kill(); } catch { /* 已退出 */ }
    try { fixture.kill(); } catch { /* 已退出 */ }
    await sleep(200);
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pilot.pid), '/T', '/F'], { windowsHide: true });
      spawnSync('taskkill', ['/PID', String(fixture.pid), '/T', '/F'], { windowsHide: true });
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error('[pilot-test] FAIL ' + ((error && error.message) || String(error)));
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 忽略 */ }
  process.exit(1);
});
