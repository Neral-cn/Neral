import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createMockApi } from './mock/api.mjs';
import { createDesktopWorkspaceProxy } from './desktop-workspace.mjs';
import { conversationRoute, runRoute } from './upstream.mjs';

const hopByHop = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function excludedHeaders(connection) {
  const nominated = (connection ?? '').split(',').map((name) => name.trim().toLowerCase());
  return new Set([...hopByHop, ...nominated]);
}

export function upstreamConfig() {
  const upstream = process.env.API_UPSTREAM?.trim();
  const harness = process.env.HARNESS_UPSTREAM?.trim();
  if (harness && !upstream) {
    throw new Error('HARNESS_UPSTREAM requires API_UPSTREAM to be configured and non-empty.');
  }
  return { upstream, harness };
}

export function createApiProxy(upstream, harness) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const target = new URL(harness && (runRoute.test(url.pathname) || conversationRoute.test(url.pathname)) ? harness : upstream);
    target.pathname = url.pathname;
    target.search = url.search;
    const excludedRequest = excludedHeaders(req.headers.connection);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (excludedRequest.has(name) || value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
    }
    headers.set('host', target.host);
    headers.set('accept-encoding', 'identity');

    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const upstreamRes = await fetch(target, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req),
        duplex: 'half',
        redirect: 'manual',
        signal: controller.signal,
      });
      const excludedResponse = excludedHeaders(upstreamRes.headers.get('connection'));
      const responseHeaders = Object.fromEntries(
        [...upstreamRes.headers].filter(([name]) => name !== 'set-cookie' && !excludedResponse.has(name)),
      );
      // Fetch decodes the body, so its framing no longer matches the upstream encoding.
      if (upstreamRes.body && upstreamRes.headers.has('content-encoding')) {
        delete responseHeaders['content-encoding'];
        delete responseHeaders['content-length'];
      }
      const cookies = upstreamRes.headers.getSetCookie();
      if (cookies.length && !excludedResponse.has('set-cookie')) res.setHeader('Set-Cookie', cookies);
      res.writeHead(upstreamRes.status, responseHeaders);
      if (upstreamRes.body) await pipeline(Readable.fromWeb(upstreamRes.body), res);
      else res.end();
    } catch (error) {
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({
          code: 'UPSTREAM_UNAVAILABLE', message: '上游服务不可用', request_id: 'proxy',
        }));
      } else res.end();
      console.error('[web]', error.message);
    }
  };
}

const staticHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'",
};
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.otf': 'font/otf', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
};

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function start() {
  const { upstream, harness } = upstreamConfig();
  const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
  if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('缺少构建产物，请先执行 npm run build');
  const distRoot = fs.realpathSync(dist);
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST || '127.0.0.1';
  const desktop = process.env.NERAL_DESKTOP === '1';
  let handleApi = upstream ? createApiProxy(upstream, harness) : null;
  if (upstream && desktop) handleApi = createDesktopWorkspaceProxy(upstream, handleApi);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      if ((await handleApi(req, res)) === false) res.writeHead(404).end();
      return;
    }

    let requested;
    try {
      requested = path.resolve(distRoot, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    } catch {
      res.writeHead(400, staticHeaders).end();
      return;
    }
    let file;
    try {
      if (inside(distRoot, requested)) {
        const real = fs.realpathSync(requested);
        if (inside(distRoot, real) && fs.statSync(real).isFile()) file = real;
      }
    } catch {
      // Treat missing, inaccessible and dangling paths as absent.
    }
    if (!file) {
      res.writeHead(404, { ...staticHeaders, 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }

    res.writeHead(200, {
      ...staticHeaders,
      'Content-Type': types[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': inside(path.join(distRoot, 'assets'), file) ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    if (requested === path.join(distRoot, 'index.html') && (upstream || desktop)) {
      const flags = (upstream ? '<meta name="neral-mode" content="production">' : '') +
        (desktop ? '<meta name="neral-desktop">' : '') +
        (harness ? '<meta name="neral-conversations">' : '');
      res.end(fs.readFileSync(file, 'utf8').replace('<head>', '<head>' + flags));
      return;
    }
    await pipeline(fs.createReadStream(file), res).catch((error) => {
      if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('[web]', error.message);
    });
  });
  server.listen(port, host, () => {
    const boundPort = server.address().port;
    if (!handleApi) handleApi = createMockApi({ baseUrl: ['http://', host, ':', boundPort].join(''), persistSessions: true }).handle;
    console.log('Neral web: http://' + host + ':' + boundPort + (upstream ? '  (API → ' + upstream + ')' : '  (内存模拟服务)'));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    start();
  } catch (error) {
    console.error('[web]', error.message);
    process.exitCode = 1;
  }
}
