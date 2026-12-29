'use strict';
// Chromium/Electron 跨应用验证：用自建、完全离线、无用户数据的临时 Electron 表单，
// 通过真实 Neral Desktop.exe 的 UIA 通道 list → inspect → 写入文本框 → 独立 DOM 回读 →
// 点击按钮 → DOM 核实；密码框必须不出现在 inspect 里。
//
// 运行：node native/chromium-test.cjs
//   NERAL_CHROMIUM_ELECTRON 覆盖 electron/cli.js；NERAL_CHROMIUM_KEEP=1 保留临时目录。
// 只操作本脚本新建的隔离窗口，结束即关闭并清理；整体限时 120 秒。
// 宿主与页面用临时目录里的文件通信（cmd.json / resp-<id>.json / ready.json），不依赖 stdio。

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const TIME_LIMIT_MS = 120000;
const AGENTS = 'D:/ai项目/冰岩/Neral-public/src/harness/harness/web/desktop-collab/agents';
const DESKTOP = path.join(AGENTS, 'native', 'Desktop.exe');
const ELECTRON = process.env.NERAL_CHROMIUM_ELECTRON
  || 'D:/ai项目/冰岩/Neral-public/src/harness/harness/web/desktop/node_modules/electron/cli.js';
const TITLE = 'Neral Chromium Fixture';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-chromium-'));
const started = Date.now();
let lastStderr = '';
let sequence = 0;
const log = (...parts) => console.log('[chromium]', ...parts);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function remaining() {
  const left = TIME_LIMIT_MS - (Date.now() - started);
  if (left <= 0) throw new Error('超过 120 秒限时');
  return left;
}

const PAGE = [
  '<!doctype html>',
  '<html lang="zh-CN"><head><meta charset="utf-8"><title>' + TITLE + '</title>',
  '<style>body{font:14px/1.6 sans-serif;margin:16px}input,button{display:block;margin:8px 0;width:280px}</style>',
  '</head><body>',
  '  <label>名称<input id="name" type="text"></label>',
  '  <label>口令<input id="secret" type="password"></label>',
  '  <button id="go" type="button">运行自检</button>',
  '  <div id="status">等待操作</div>',
  '  <script>document.getElementById("go").addEventListener("click", function () {',
  '    document.getElementById("status").textContent = "已点击";',
  '  });</script>',
  '</body></html>',
].join('\n');

const MAIN = [
  "'use strict';",
  "const { app, BrowserWindow } = require('electron');",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  '',
  'const dir = __dirname;',
  'function write(name, value) {',
  '  const target = path.join(dir, name);',
  "  fs.writeFileSync(target + '.tmp', JSON.stringify(value), 'utf8');",
  "  fs.renameSync(target + '.tmp', target);",
  '}',
  '',
  "app.setPath('userData', path.join(dir, 'user-data'));",
  'app.disableHardwareAcceleration();',
  "app.commandLine.appendSwitch('force-renderer-accessibility');",
  "app.on('window-all-closed', () => app.exit(0));",
  '',
  'app.whenReady().then(async () => {',
  '  try { app.setAccessibilitySupportEnabled(true); } catch (error) { /* 保持默认 */ }',
  '  const win = new BrowserWindow({',
  '    width: 520, height: 420, title: ' + JSON.stringify(TITLE) + ', show: false,',
  '    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },',
  '  });',
  "  await win.loadFile(path.join(dir, 'index.html'));",
  '  // 置前并取得焦点：窗口不在前台时 Chromium 可能把元素标成 offscreen。',
  '  win.show();',
  '  win.focus();',
  '  win.moveTop();',
  '  win.webContents.focus();',
  '  try { win.setAlwaysOnTop(true); setTimeout(() => { try { win.setAlwaysOnTop(false); } catch (error) { /* 已关闭 */ } }, 1500); } catch (error) { /* 忽略 */ }',
  "  write('ready.json', { ready: true });",
  '',
  "  let last = '';",
  '  setInterval(async () => {',
  "    const file = path.join(dir, 'cmd.json');",
  '    if (!fs.existsSync(file)) return;',
  '    let request;',
  "    try { request = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }",
  '    if (!request || !request.id || request.id === last) return;',
  '    last = request.id;',
  '    let reply;',
  '    try {',
  "      if (request.op === 'close') { app.exit(0); return; }",
  '      reply = { ok: true, value: await win.webContents.executeJavaScript(String(request.code), true) };',
  '    } catch (error) {',
  '      reply = { ok: false, error: String((error && error.message) || error) };',
  '    }',
  "    write('resp-' + request.id + '.json', reply);",
  '  }, 40);',
  '}).catch((error) => {',
  "  fs.writeFileSync(path.join(dir, 'fatal.json'), String((error && error.message) || error), 'utf8');",
  '  app.exit(1);',
  '});',
].join('\n');

function desktop(request) {
  const result = spawnSync(DESKTOP, [], {
    input: Buffer.from(JSON.stringify(request) + '\n', 'utf8'),
    windowsHide: true,
    timeout: 20000,
  });
  const text = result.stdout.toString('utf8').trim();
  assert.ok(text, 'Desktop.exe 没有输出: ' + JSON.stringify(request));
  return JSON.parse(text);
}

async function evaluate(code) {
  const id = 'c' + (sequence += 1);
  fs.writeFileSync(path.join(temp, 'cmd.json'), JSON.stringify({ id, code }), 'utf8');
  const target = path.join(temp, 'resp-' + id + '.json');
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (fs.existsSync(target)) {
      const reply = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.equal(reply.ok, true, '页面求值失败: ' + reply.error);
      return reply.value;
    }
    await sleep(25);
  }
  throw new Error('Electron 页面没有响应（' + id + '）');
}

async function main() {
  assert.ok(fs.existsSync(DESKTOP), '找不到 Desktop.exe: ' + DESKTOP);
  assert.ok(fs.existsSync(ELECTRON), '找不到 electron/cli.js: ' + ELECTRON);

  fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ name: 'neral-chromium-fixture', private: true, type: 'commonjs', main: 'main.cjs' }), 'utf8');
  fs.writeFileSync(path.join(temp, 'index.html'), PAGE, 'utf8');
  fs.writeFileSync(path.join(temp, 'main.cjs'), MAIN, 'utf8');

  const child = spawn(process.execPath, [ELECTRON, path.join(temp, 'main.cjs')], {
    cwd: temp,
    windowsHide: false,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NERAL_CHROMIUM_FIXTURE: '1' },
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    lastStderr += chunk;
    if (lastStderr.length > 8000) lastStderr = lastStderr.slice(-8000);
  });

  try {
    const readyFile = path.join(temp, 'ready.json');
    const fatalFile = path.join(temp, 'fatal.json');
    const deadline = Date.now() + Math.min(45000, remaining());
    while (!fs.existsSync(readyFile)) {
      if (fs.existsSync(fatalFile)) throw new Error('Electron 启动失败: ' + fs.readFileSync(fatalFile, 'utf8'));
      if (Date.now() > deadline) throw new Error('Electron 启动超时');
      if (child.exitCode !== null) throw new Error('Electron 已退出: ' + lastStderr.trim().split(/\r?\n/).slice(0, 3).join(' | '));
      await sleep(100);
    }
    remaining();
    log('Electron 已启动，标题 =', TITLE);
    assert.equal(await evaluate('document.title'), TITLE);

    let target = null;
    for (let attempt = 0; attempt < 40 && !target; attempt += 1) {
      await sleep(250);
      remaining();
      const listed = desktop({ op: 'list' });
      assert.equal(listed.ok, true, listed.error);
      target = listed.targets.find(item => item.title === TITLE && /electron/i.test(item.app));
    }
    assert.ok(target, 'UIA list 未列出自建 Chromium 测试窗：Chromium 未暴露无障碍树或该框架不受支持');
    log('list 命中:', JSON.stringify({ app: target.app, title: target.title }));

    // Chromium 的无障碍树惰性开启，首次 inspect 可能为空，重试几轮。
    let inspected = null;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const result = desktop({ op: 'inspect', id: target.id });
      assert.equal(result.ok, true, result.error);
      if (Array.isArray(result.controls) && result.controls.length > 0) { inspected = result; break; }
      await sleep(400);
      remaining();
    }
    assert.ok(inspected, 'Chromium 未暴露无障碍树：inspect 始终为空，按不受支持如实上报');

    const controls = inspected.controls;
    const writable = controls.filter(control => (control.actions || []).includes('setValue'));
    const invokable = controls.filter(control => (control.actions || []).includes('invoke'));
    if (writable.length === 0) log('inspect 明细:', JSON.stringify(controls.slice(0, 14)));
    assert.ok(writable.length >= 1, 'Chromium 窗口里没有可写文本框');
    assert.ok(invokable.length >= 1, 'Chromium 窗口里没有可点击控件');
    log('inspect 控件数 =', controls.length, '可写 =', writable.length, '可点 =', invokable.length);

    const secret = 'neral-secret-' + Date.now();
    await evaluate('document.querySelector("#secret").value = ' + JSON.stringify(secret));
    const afterSecret = desktop({ op: 'inspect', id: target.id });
    assert.equal(afterSecret.ok, true, afterSecret.error);
    const writableAfter = afterSecret.controls.filter(control => (control.actions || []).includes('setValue'));
    assert.equal(writableAfter.length, writable.length, '密码框不应让可写控件数量变化');
    assert.equal(JSON.stringify(afterSecret.controls).includes(secret), false, 'inspect 不得回传密码框内容');
    log('密码框未暴露：可写控件仍为', writableAfter.length);

    const text = 'UIA 写入 ' + Date.now();
    const written = desktop({ op: 'apply', id: target.id, key: writable[0].key, action: 'setValue', text });
    assert.equal(written.ok, true, written.error);
    assert.equal(written.verified, true, 'setValue 需要回读一致');
    const domValue = await evaluate('document.querySelector("#name").value');
    assert.equal(domValue, text, 'DOM 回读与写入不一致');
    log('setValue 与 DOM 回读一致');

    const statusBefore = await evaluate('document.querySelector("#status").textContent');
    const clicked = desktop({ op: 'apply', id: target.id, key: invokable[0].key, action: 'invoke' });
    assert.equal(clicked.ok, true, clicked.error);
    const statusAfter = await evaluate('document.querySelector("#status").textContent');
    assert.notEqual(statusAfter, statusBefore, '点击后 DOM 状态未变化');
    assert.match(statusAfter, /已点击/);
    log('invoke 后 DOM 状态 =', statusAfter, '（Desktop.exe 自报 verified =', clicked.verified, '）');
    if (clicked.verified !== true) {
      log('如实说明：Desktop.exe 对 invoke 不提供回读，ok=true 但 verified=false；本次以 DOM 为准。');
    }

    log('PASS  Chromium/Electron：list / inspect / setValue→DOM 回读 / invoke→DOM 核实 / 密码框不可见');
    return true;
  } finally {
    try { fs.writeFileSync(path.join(temp, 'cmd.json'), JSON.stringify({ id: 'close', op: 'close' }), 'utf8'); } catch { /* 忽略 */ }
    await sleep(250);
    try { child.kill(); } catch { /* 已退出 */ }
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    }
    if (!process.env.NERAL_CHROMIUM_KEEP) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error('[chromium] FAIL ' + ((error && error.message) || String(error)));
  if (lastStderr.trim()) console.error('[chromium] Electron stderr:\n' + lastStderr.trim().split(/\r?\n/).slice(0, 6).join('\n'));
  console.error('[chromium] temp = ' + temp + (process.env.NERAL_CHROMIUM_KEEP ? '（保留）' : ''));
  if (!process.env.NERAL_CHROMIUM_KEEP) {
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  process.exit(1);
});
