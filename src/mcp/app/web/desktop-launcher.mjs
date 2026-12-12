// Neral 桌面版启动器（QA 隔离实现，来源：app/web/start-integrated.mjs）。
// 与正式版的差别：
//   1. 不打开浏览器，由 Neral.exe 外壳负责窗口。
//   2. 默认把项目主机与网页服务合并进同一个 Node 进程，避免 fork 造成的二次初始化与额外内存；
//      设置 NERAL_DESKTOP_SPLIT=1 可退回正式版的 fork 双进程。
//   3. 通过 stdin EOF + 父进程存活轮询绑定外壳生命周期：外壳关闭或崩溃后优雅停机。
//   4. 端口被其他服务占用时自动顺延，READY 行向外壳报告实际地址与是否为"附着已有服务"。
//   5. 就绪探测间隔 200ms → 50ms，并缓存 launchId，避免每次探测重复读盘。
import { fork } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const webRoot = dirname(fileURLToPath(import.meta.url));
const backend = resolve(process.env.NERAL_BACKEND_ROOT || join(webRoot, '..', 'backend'));
const data = resolve(process.env.NERAL_DATA || join(process.env.LOCALAPPDATA || homedir(), 'Neral', 'host-data'));
const webPortFile = join(data, 'desktop-http.port');
const legacyKey = join(data, 'host.key');
const webKey = join(data, 'desktop-web.key');
const requestedPort = Number(process.env.PORT || 4290);
const split = process.env.NERAL_DESKTOP_SPLIT === '1';
const parentPid = Number(process.env.NERAL_DESKTOP_PARENT_PID || 0);
const serverEntry = join(webRoot, 'server.mjs');
let web;
let stopping;
let cachedLaunchId;

function launchId() {
  if (cachedLaunchId) return cachedLaunchId;
  const directory = process.platform === 'win32' ? data.toLowerCase() : data;
  cachedLaunchId = existsSync(webKey) ? readFileSync(webKey, 'utf8').trim()
    : existsSync(legacyKey) ? createHmac('sha256', readFileSync(legacyKey)).update('web:launcher:' + directory).digest('base64url')
    : randomBytes(32).toString('base64url');
  return cachedLaunchId;
}

async function runningInstance(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(800), redirect: 'manual' }).catch(() => null);
  if (!response) return 'offline';
  await response.body?.cancel().catch(() => {});
  if (response.ok && response.headers.get('x-neral-preview') === 'integrated'
      && (existsSync(webKey) || existsSync(legacyKey)) && response.headers.get('x-neral-instance') === launchId()) return 'ready';
  return 'occupied';
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function stop(reason) {
  stopping ??= (async () => {
    console.log('[desktop] 正在停止服务：' + reason);
    if (split && web?.connected && web.exitCode === null) {
      const exited = once(web, 'exit').catch(() => {});
      web.send('neral-shutdown', () => {});
      await Promise.race([exited, delay(5000, undefined, { ref: false })]);
      if (web.exitCode === null) web.kill();
    } else if (!split && web?.shutdown) {
      await web.shutdown().catch((error) => console.error('[desktop] 网页服务关闭失败：' + error.message));
    }
  })();
  return stopping;
}

async function choosePort() {
  const saved = existsSync(webPortFile) ? Number(readFileSync(webPortFile, 'utf8').trim()) : 0;
  const candidates = new Set();
  if (saved >= requestedPort && saved <= Math.min(65535, requestedPort + 20)) candidates.add(saved);
  for (let port = requestedPort; port <= requestedPort + 20; port += 1) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) break;
    candidates.add(port);
  }
  let firstFree;
  for (const port of candidates) {
    const state = await runningInstance(port);
    if (state === 'ready') return { port, attach: true };
    if (state === 'offline' && firstFree === undefined) firstFree = port;
    if (firstFree !== undefined && !existsSync(webKey) && !existsSync(legacyKey)) break;
  }
  if (firstFree !== undefined) return { port: firstFree, attach: false };
  throw new Error('端口 ' + requestedPort + ' 到 ' + (requestedPort + 20) + ' 都被其他服务占用，请关闭占用程序或用 PORT 指定其他端口。');
}

async function start(port) {
  mkdirSync(data, { recursive: true });
  if (!existsSync(webKey)) writeFileSync(webKey, launchId() + '\n', { flag: 'wx', mode: 0o600 });
  const environment = {
    ...process.env,
    NERAL_DESKTOP_HOST: '1',
    NERAL_HOST_URL: '',
    NERAL_HOST_DATA: data,
    NERAL_BACKEND_ROOT: backend,
    NERAL_HOST_SETUP: '',
    NERAL_LAUNCH_ID: launchId(),
    NERAL_BUNDLED: process.env.NERAL_BUNDLED || '1',
    HOST: '127.0.0.1',
    PORT: String(port),
  };
  if (split) {
    web = fork(serverEntry, [], { cwd: webRoot, env: environment, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
    web.on('exit', (code, signal) => { if (!stopping) { console.error('[desktop] 网页服务意外退出 (' + (signal ?? code) + ')'); process.exitCode = 1; void stop('web-exit'); } });
    web.on('error', (error) => { if (!stopping) { console.error('[desktop] 网页服务启动失败：' + error.message); process.exitCode = 1; void stop('web-error'); } });
  } else {
    // 合并进程：把环境写回 process.env 后再导入，server.mjs 在导入期读取这些变量。
    for (const [name, value] of Object.entries(environment)) process.env[name] = value;
    web = await import(pathToFileURL(serverEntry).href);
  }
  for (let attempt = 0; ; attempt += 1) {
    if (stopping) return;
    if (attempt >= 1200) throw new Error('网页服务启动超时，请检查端口 ' + port + ' 与启动日志。');
    if (split && web.exitCode !== null) throw new Error('网页服务启动失败，退出码 ' + web.exitCode + '。');
    if (await runningInstance(port) === 'ready') {
      writeFileSync(webPortFile, port + '\n');
      return;
    }
    await delay(50);
  }
}

try {
  if (process.versions.node.split('.')[0] !== '24') throw new Error('正式后端需要 Node.js 24。');
  if (!existsSync(join(webRoot, 'dist', 'index.html'))) throw new Error('缺少网页构建产物。');
  if (!existsSync(serverEntry)) throw new Error('缺少网页服务入口 ' + serverEntry + '。');
  const { port, attach } = await choosePort();
  const webUrl = 'http://127.0.0.1:' + port;
  if (attach) {
    console.log('NERAL_DESKTOP_READY ' + webUrl + '/ attached=1 pid=' + process.pid);
    console.log('[desktop] 复用已在运行的服务 ' + webUrl + '（数据目录 ' + data + '）');
    process.exitCode = 0;
  } else {
    await start(port);
    if (stopping) process.exit(process.exitCode ?? 0);
    console.log('NERAL_DESKTOP_READY ' + webUrl + '/ attached=0 pid=' + process.pid);
    console.log('[desktop] Neral 桌面版就绪 ' + webUrl + '/ 数据目录 ' + data + (split ? '（双进程）' : '（单进程）'));
    if (parentPid) {
      process.stdin.resume();
      process.stdin.on('end', () => { void stop('stdin-closed'); });
      process.stdin.on('close', () => { void stop('stdin-closed'); });
      const watchdog = setInterval(() => { if (!processAlive(parentPid)) void stop('parent-exited'); }, 2000);
      watchdog.unref?.();
    }
    process.once('SIGINT', () => { void stop('SIGINT'); });
    process.once('SIGTERM', () => { void stop('SIGTERM'); });
    const finalize = setInterval(() => { if (stopping) { clearInterval(finalize); setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref?.(); } }, 200);
    finalize.unref?.();
  }
} catch (error) {
  console.error('[desktop] 启动失败：' + (error?.message ?? error));
  process.exitCode = 1;
  await stop('startup-error');
  setTimeout(() => process.exit(1), 1500).unref?.();
}
