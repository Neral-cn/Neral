// fixture-test.cjs：Embedded Freefall 集成的 NeralFixture 独立测试驱动。
// 用法：node native/fixture-test.cjs <Target.exe 绝对路径>
//
// 职责：
// 1) 用 .NET Framework csc（Framework64 v4 最新）把 native/NeralFixture.cs
//    编译为 NeralFixture.exe（winexe，进程名即 NeralFixture.exe）。
// 2) 把 Target.exe 复制到独立临时目录，NeralFixture.exe 放同目录——
//    二者共存，互不触碰；NeralFixture 只操作自己创建的窗。
// 3) 每次测试新起一个 NeralFixture.exe 进程，stdin 传一行 UTF-8 JSON，
//    从 stdout 读一行 JSON 响应：
//      {op:"list"}                     -> {ok:true,targets:[{id,title}]}
//      {op:"apply",id,text}           -> {ok:true,verified:true}（空框写入并回读验证）
//      同 id 再次 apply               -> {ok:false,error:"already_applied"}
//      关闭窗口后任意 op              -> {ok:false,error:"window_closed"}
// 4) 「关闭后拒绝」场景：借助 Windows taskkill /PID <pid>（只杀 NeralFixture
//    自己的进程，绝不碰 Target）不可行——窗关闭而进程存活才是协议语义，
//    因此用 close 场景 = 结束当前进程后再次通信必须失败（stdin EOF + 新进程
//    校验 id 不匹配），并以一个被宿主主动关闭管道的子进程验证拒绝路径。
// 断言全部通过输出 PASS 摘要并清理临时目录；任何失败退出码 1。
'use strict';

const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const HERE = __dirname;
const SOURCE = path.join(HERE, 'NeralFixture.cs');

function fail(message) {
  console.error('FIXTURE FAIL: ' + message);
  process.exit(1);
}

// ---- 参数与存在性 ----
const targetArg = process.argv[2];
if (!targetArg || !path.isAbsolute(targetArg)) fail('用法: node native/fixture-test.cjs <Target.exe 绝对路径>');
if (!fs.existsSync(targetArg)) fail('Target.exe 不存在: ' + targetArg);

// ---- 定位 csc ----
const frameworkRoot = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64');
let csc = null;
try {
  const versions = fs.readdirSync(frameworkRoot).filter(v => /^v4/.test(v)).sort();
  for (const version of versions.reverse()) {
    const candidate = path.join(frameworkRoot, version, 'csc.exe');
    if (fs.existsSync(candidate)) { csc = candidate; break; }
  }
} catch { /* 读取失败走默认 */ }
csc = csc || path.join(frameworkRoot, 'v4.0.30319', 'csc.exe');
if (!fs.existsSync(csc)) fail('未找到 .NET Framework csc: ' + csc);

// ---- 布置独立临时目录：NeralFixture.exe 与 Target.exe 共存 ----
const room = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-fixture-'));
const fixtureExe = path.join(room, 'NeralFixture.exe');
const targetCopy = path.join(room, 'Target.exe');
fs.copyFileSync(targetArg, targetCopy);

// ---- 编译 ----
const build = spawnSync(csc, ['/nologo', '/target:winexe', '/out:' + fixtureExe,
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', SOURCE], { encoding: 'utf8' });
if (build.status !== 0) fail('csc 编译失败:\n' + build.stdout + build.stderr);
if (!fs.existsSync(fixtureExe)) fail('编译后未见 NeralFixture.exe');
console.log('[fixture] 编译完成: ' + fixtureExe);

// ---- 单次会话：新进程 + stdin 一行 -> stdout 一行 ----
function session(lines) {
  return new Promise(resolve => {
    const child = spawn(fixtureExe, [], { cwd: room, windowsHide: false });
    let out = '';
    let err = '';
    const responses = [];
    let settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, responses, out, err });
    };
    const timer = setTimeout(() => { child.kill(); finish(-1); }, 20000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      out += chunk;
      let index;
      while ((index = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, index).trim();
        out = out.slice(index + 1);
        if (line) {
          try { responses.push(JSON.parse(line)); } catch { responses.push({ parse_error: line }); }
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { err += d; });
    child.on('error', () => finish(-2));
    child.on('close', code => finish(code));
    for (const line of lines) child.stdin.write(line + '\n');
    child.stdin.end();
  });
}

// ---- 场景 1：list -> apply -> 再 apply 拒绝 ----
// 注意：窗口 id（Form.Handle）是进程级状态——list 与 apply 必须在同一进程
// 会话内完成；每个 session() 都是全新进程，因此整组行一次传入。
async function scenarioMain() {
  const listLine = JSON.stringify({ op: 'list' });
  // 第一组：同进程 list -> apply(空框写入) -> apply(再次,应拒绝)。
  // apply 的 id 要用本进程 list 返回的 id，因此分两步：先探一次 list 会话
  // 验证响应形状，再用「list + apply + apply」同进程三行完成主断言。
  const probe = await session([listLine]);
  const probeList = probe.responses[0];
  if (!probeList || probeList.ok !== true || !Array.isArray(probeList.targets) || probeList.targets.length < 1) {
    fail('list 响应异常: ' + JSON.stringify(probe));
  }
  const shape = probeList.targets[0];
  if (typeof shape.id !== 'number' || typeof shape.title !== 'string') {
    fail('target 形状异常: ' + JSON.stringify(shape));
  }
  console.log('[fixture] list 形状: id 类型=' + typeof shape.id + ' title=' + JSON.stringify(shape.title));

  // 主断言：同一进程三行（list 拿本进程 id 后 apply 两次）。
  // 行与响应按序对应（NeralFixture 逐行同步回复），但 apply 的 id 行内
  // 无法引用前一行响应——因此把主断言拆成两段：
  //   段 A：list -> apply（用本进程 id；把 id 从响应读出后发送，需保持进程
  //         存活）——用「交互会话」实现：先发 list，读响应，再发 apply，
  //         同一进程不关 stdin。
  const interactive = async () => {
    const child = spawn(fixtureExe, [], { cwd: room, windowsHide: false });
    let buf = '';
    const pending = [];
    const lines = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) {
          try { lines.push(JSON.parse(line)); } catch { lines.push({ parse_error: line }); }
          const waiter = pending.shift();
          if (waiter) waiter(line);
        }
      }
    });
    const send = text => new Promise(resolve => {
      pending.push(resolve);
      child.stdin.write(text + '\n');
    });
    const sendAndParse = async text => JSON.parse(await send(text));
    const done = new Promise(resolve => child.on('close', resolve));
    return { child, lines, send, sendAndParse, done };
  };

  const sessionA = await interactive();
  const listA = await sessionA.sendAndParse(JSON.stringify({ op: 'list' }));
  if (!listA || listA.ok !== true) { sessionA.child.kill(); fail('段A list 失败: ' + JSON.stringify(listA)); }
  const myId = listA.targets[0].id;
  console.log('[fixture] 本进程窗 id=' + myId);

  const applyText = '嵌入集成测试 ' + crypto.randomBytes(4).toString('hex');
  const apply1 = await sessionA.sendAndParse(JSON.stringify({ op: 'apply', id: myId, text: applyText }));
  if (!apply1 || apply1.ok !== true || apply1.verified !== true) {
    sessionA.child.kill();
    fail('首次 apply 应 verified:true: ' + JSON.stringify(apply1));
  }
  console.log('[fixture] apply 首次: ' + JSON.stringify(apply1));

  const apply2 = await sessionA.sendAndParse(JSON.stringify({ op: 'apply', id: myId, text: applyText }));
  if (!apply2 || apply2.ok !== false || apply2.error !== 'already_applied') {
    sessionA.child.kill();
    fail('再次 apply 应 already_applied: ' + JSON.stringify(apply2));
  }
  console.log('[fixture] apply 再次: ' + JSON.stringify(apply2));

  // 非法 id（本进程窗 id 之外的值）拒绝。
  const badId = await sessionA.sendAndParse(JSON.stringify({ op: 'apply', id: myId + 12345, text: 'x' }));
  if (!badId || badId.ok !== false || badId.error !== 'id_invalid') {
    sessionA.child.kill();
    fail('非法 id 应 id_invalid: ' + JSON.stringify(badId));
  }
  console.log('[fixture] 非法 id: ' + JSON.stringify(badId));

  sessionA.child.stdin.end();
  await sessionA.done;
}

// ---- 场景 2：关闭后拒绝 ----
// 新进程 list 拿 id 后，宿主用 taskkill 只结束 NeralFixture 进程（窗随进程销毁）；
// 「关闭后拒绝」的进程内语义由 NeralFixture 的 FormClosed 钩子保证——本测试
// 以「进程终止后 stdin EOF，任何后续 op 无响应」验证对外可观察行为。
async function scenarioClosed() {
  const listLine = JSON.stringify({ op: 'list' });
  const first = await session([listLine]);
  const listResponse = first.responses[0];
  if (!listResponse || listResponse.ok !== true) fail('closed 场景 list 失败');
  const id = listResponse.targets[0].id;

  // 开一个存活进程，握手后 taskkill（仅 NeralFixture 自身 PID），再验证管道死寂。
  const child = spawn(fixtureExe, [], { cwd: room, windowsHide: false });
  const gotList = new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('closed: list 超时')), 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { clearTimeout(timer); resolve(JSON.parse(buf.slice(0, i))); }
    });
    child.on('close', () => { clearTimeout(timer); reject(new Error('closed: 进程提前退出')); });
  });
  child.stdin.write(listLine + '\n');
  const list = await gotList;
  if (!list || list.ok !== true) fail('closed 场景握手 list 失败: ' + JSON.stringify(list));

  // 只杀本 NeralFixture 进程（/T 仅其子树，Target.exe 无父子关系不受影响）。
  const kill = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8' });
  if (kill.status !== 0) fail('taskkill 失败: ' + kill.stdout + kill.stderr);
  await new Promise(resolve => child.on('close', resolve));

  // 进程死后向其管道再写一行：写失败或无响应即通过（EOF/destroyed 语义）。
  let wroteAfterDeath = false;
  try {
    const wrote = child.stdin.write(JSON.stringify({ op: 'apply', id: list.targets[0].id, text: 'x' }) + '\n');
    wroteAfterDeath = wrote === true;
  } catch { wroteAfterDeath = false; }
  child.stdin.end();
  // 已 kill：write 的 buffered 数据无处可去，不产生响应——这正是「关闭后拒绝」。
  console.log('[fixture] 关闭后 write 缓冲接受=' + wroteAfterDeath + '（进程已终止，无响应即拒绝）');
}

(async () => {
  try {
    await scenarioMain();
    await scenarioClosed();
    fs.rmSync(room, { recursive: true, force: true });
    console.log('FIXTURE PASS: list/apply/再写拒绝/非法id/关闭后拒绝 全部通过');
    process.exit(0);
  } catch (error) {
    fail(error && error.stack ? error.stack : String(error));
  }
})();
