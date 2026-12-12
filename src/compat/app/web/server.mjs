// 静态站点服务：node server.mjs（先执行 npm run build）。
// 三种运行模式（优先级从高到低）：
// 1. NERAL_HOST_URL：本机项目主机模式，/api/v1 由同源适配层 adapter.mjs 翻译到正式后端 /api。
// 2. API_UPSTREAM：把 /api 转发到真实服务（旧的上游代理模式）。
// 3. 默认：同端口挂载内存模拟服务。
import { createNetworkChecker } from './network-checker.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createAdapter, localWebRequest, problem, send, WebProblem } from './adapter.mjs';
import { createBridge } from './bridge.mjs';
import { createPrivateHosts } from './private-hosts.mjs';
import { createDesktopHost } from './desktop-local-host.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
const port = Number(process.env.PORT || 4174);
const host = process.env.HOST || '127.0.0.1';
const upstream = process.env.API_UPSTREAM;
const hostUrl = process.env.NERAL_HOST_URL;
const backendRoot = process.env.NERAL_BACKEND_ROOT;
const hostData = process.env.NERAL_HOST_DATA;
const desktopHost = process.env.NERAL_DESKTOP_HOST === '1'
  ? createDesktopHost(hostData, backendRoot, process.env.NERAL_WEB_DEVICES || undefined) : null;
const networkChecker = desktopHost ? createNetworkChecker(backendRoot) : null;
const hostMode = Boolean(desktopHost || hostUrl);
const harness = process.env.HARNESS_UPSTREAM;
if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('缺少构建产物，请先执行 npm run build');
  process.exit(1);
}
if (hostMode && upstream) console.error('[web] 宿主模式会忽略上游代理');
const production = Boolean(upstream || hostMode);
const runRoute = !hostMode && upstream && harness ? (await import('./upstream.mjs')).runRoute : null;

// 宿主模式下成员的私网状态由 adapter 自己管理；旧模式仍从 NERAL_BRIDGE_CONFIG 读取。
// 模拟服务的能力握手需要知道桥接是否启用，因此用延迟求值。
let api = null;
let adapter = null;
let bridge = null;
let privateHosts = null;
let localPending;
let localFailed = false;
if (!hostMode && !upstream) {
  const { createMockApi } = await import('./mock/api.mjs');
  api = createMockApi({ baseUrl: `http://${host}:${port}`, bridgeAvailable: () => Boolean(bridge) });
}

async function initializeAdapter(origin) {
  const next = createAdapter({
    hostUrl: origin, setup: process.env.NERAL_HOST_SETUP || undefined,
    dataDir: hostData, backendRoot, bridgeConfig: process.env.NERAL_BRIDGE_CONFIG,
    deviceDirectory: process.env.NERAL_WEB_DEVICES, bridgeAvailable: () => Boolean(bridge),
  });
  await next.ready();
  bridge = createBridge({ adapter: next, backendRoot });
  adapter = next;
}

function startLocal() {
  if (adapter) return Promise.resolve();
  localPending ??= desktopHost.start().then(({ origin }) => initializeAdapter(origin)).catch((cause) => {
    localPending = undefined;
    localFailed = true;
    console.error('[web] 本机项目主机启动失败：' + cause.message);
    throw new WebProblem(503, 'HOST_UNAVAILABLE', '本机项目主机启动失败，请重试。');
  });
  return localPending;
}

if (desktopHost) {
  const deviceDirectory = process.env.NERAL_WEB_DEVICES || path.join(hostData, 'web-devices');
  privateHosts = createPrivateHosts(path.join(deviceDirectory, 'private-hosts'), backendRoot);
}

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.otf': 'font/otf', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
};

async function proxy(req, res) {
  const requestUrl = new URL(req.url, 'http://localhost');
  const target = new URL(requestUrl.pathname + requestUrl.search, runRoute?.test(requestUrl.pathname) ? harness : upstream);
  const headers = { ...req.headers, host: target.host, 'accept-encoding': 'identity' };
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const response = await fetch(target, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req), duplex: 'half', redirect: 'manual', signal: controller.signal });
  const responseHeaders = Object.fromEntries(response.headers.entries());
  if (responseHeaders['content-encoding']) {
    delete responseHeaders['content-encoding'];
    delete responseHeaders['content-length'];
  }
  delete responseHeaders['transfer-encoding'];
  res.writeHead(response.status, responseHeaders);
  if (response.body) await pipeline(Readable.fromWeb(response.body), res);
  else res.end();
}

const server = http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const privateParts = privateHosts && /^\/private\/([a-f0-9-]{36})(\/.*)$/.exec(url.pathname);
    if (privateParts) url.pathname = privateParts[2];
    if (url.pathname.startsWith('/api/')) {
      try {
        if (hostMode && !localWebRequest(req)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ code: 'LOCAL_HOST_REQUIRED', message: '项目服务只接受本机连接。', request_id: 'web' }));
        } else if (desktopHost && !privateParts && url.pathname === '/api/v1/host/harness-window') {
          await (await import('./harness-window.mjs')).launchHarness(req, res);
        } else if (networkChecker && !privateParts && url.pathname === '/api/v1/host/network-check') {
          await networkChecker.handle(req, res);
        } else if (privateParts) {
          const record = await privateHosts.read(privateParts[1]);
          if (!record) {
            problem(res, new WebProblem(404, 'PRIVATE_HOST_NOT_FOUND'));
            return;
          }
          const remote = await privateHosts.open(privateParts[1], record);
          if (!await remote.bridge.handle(req, res, url) && !await remote.adapter.handle(req, res, url)) {
            problem(res, new WebProblem(404, 'NOT_FOUND'));
          }
        } else if (privateHosts && url.pathname === '/api/v1/host/private-connections') {
          await privateHosts.handleSettings(req, res);
        } else if (desktopHost && req.method === 'POST' && url.pathname === '/api/v1/host/start') {
          await startLocal();
          send(res, 200, { ready: true });
        } else if (desktopHost && !adapter && req.method === 'GET' && url.pathname === '/api/v1/host/status') {
          send(res, 200, { mode: 'host', service: 'local', ready: false, host_url: '', host_id: null,
            host_token: '', bridge: false, member_roles: true, project_deletion: true, local_start_available: true,
            transport: { state: localPending ? 'starting' : localFailed ? 'failed' : 'offline' } });
        } else if (desktopHost && !adapter && !localPending && req.method === 'GET' &&
                   ['/api/v1/host/projects', '/api/v1/host/projects/deletable', '/api/v1/host/mcp-bindings'].includes(url.pathname)) {
          send(res, 200, { items: [] });
        } else if (hostMode) {
          if (desktopHost && !adapter && (localPending || /^\/api\/v1\/(?:invites\/|projects(?:\/|$)|me(?:\/|$)|host\/sessions$)/.test(url.pathname))) await startLocal();
          if (!await bridge?.handle(req, res, url) && !await adapter?.handle(req, res, url)) {
            problem(res, new WebProblem(404, 'NOT_FOUND'));
          }
        } else if (upstream) await proxy(req, res);
        else if (!(await api.handle(req, res))) {
          res.writeHead(404).end();
        }
      } catch (error) {
        if (res.destroyed) return;
        if (!res.headersSent && error instanceof WebProblem) { problem(res, error); return; }
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ code: 'UPSTREAM_UNAVAILABLE', message: '上游服务不可用', request_id: 'proxy' }));
        else res.end();
        console.error('[web]', error.message);
      }
      return;
    }
    if (privateParts && (url.pathname !== '/' || !localWebRequest(req) || !await privateHosts.read(privateParts[1]))) {
      res.writeHead(404).end();
      return;
    }
    let file;
    try {
      file = path.resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const headers = { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': file.startsWith(path.join(dist, 'assets') + path.sep) ? 'public, max-age=31536000, immutable' : 'no-cache' };
    if (url.pathname === '/') {
      headers['X-Neral-Preview'] = hostMode ? 'integrated' : 'web-demo';
      if (hostMode && process.env.NERAL_LAUNCH_ID) headers['X-Neral-Instance'] = process.env.NERAL_LAUNCH_ID;
    }
    res.writeHead(200, headers);
    if (path.basename(file) === 'index.html' && production) {
      const runtime = (networkChecker ? '<meta name="neral-network-check" content="1">' : '') +
        (hostMode ? '<meta name="neral-runtime" content="integrated">' : '') +
        (privateParts ? '<meta name="neral-api-base" content="/private/' + privateParts[1] + '/api/v1">' : '');
      const distribution = hostMode && process.env.NERAL_BUNDLED === '1'
        ? '<meta name="neral-distribution" content="windows-portable">' : '';
      res.end(fs.readFileSync(file, 'utf8').replace('<head>', '<head><meta name="neral-mode" content="production">' + runtime + distribution));
      return;
    }
    fs.createReadStream(file).pipe(res);
  });

// 正常停机：先停止接收连接，再清理适配层做种会话、桥接任务与模拟服务。
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  const stopped = new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  server.closeAllConnections?.();
  try {
    await networkChecker?.close();
    await stopped;
    await localPending?.catch(() => {});
    await Promise.all([api?.close(), bridge?.close(), adapter?.close(), privateHosts?.close()]);
  } catch (error) {
    console.error('[web] 关闭服务失败：' + error.message);
    process.exitCode = 1;
  } finally {
    await desktopHost?.close().catch(() => {});
  }
};
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void shutdown(); });
if (process.connected) {
  process.once('disconnect', () => { void shutdown(); });
  process.on('message', (message) => {
    if (message !== 'neral-shutdown') return;
    void shutdown().finally(() => process.connected && process.disconnect());
  });
}

// 宿主模式必须在开始监听前确认后端可达、负责人 setup 有效；失败直接退出，避免假装可用。
if (desktopHost) {
  try {
    if (desktopHost.hasWork()) void startLocal().catch(() => {});
  } catch (error) {
    localFailed = true;
    console.error('[web] 无法读取本机项目：' + error.message);
  }
} else if (hostUrl) {
  try {
    await initializeAdapter(hostUrl);
    privateHosts = createPrivateHosts(path.join(adapter.deviceDirectory, 'private-hosts'), backendRoot);
    console.log(`[web] 宿主就绪，成员设备目录 ${adapter.deviceDirectory}`);
  } catch (error) {
    console.error('[web] 宿主模式启动失败：' + (error?.message ?? error));
    process.exit(1);
  }
} else if (process.env.NERAL_BRIDGE_CONFIG) {
  try {
    bridge = createBridge({ configPath: process.env.NERAL_BRIDGE_CONFIG, api, upstream });
  } catch (error) {
    console.error('[web] 私网桥接配置无效：' + error.message);
  }
}

if (!closing) server.listen(port, host, () => {
  const mode = desktopHost ? '桌面模式' : hostUrl ? `宿主模式 → ${hostUrl}` : upstream ? `API → ${upstream}` : '内存模拟服务';
  console.log(`Neral web: http://${host}:${port}  (${mode})`);
});
