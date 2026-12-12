import { chmod, lstat, unlink } from 'node:fs/promises';
import http from 'node:http';
import { createConnection } from 'node:net';
import { runLocalTool } from './client.mjs';
import { ipcTokenVerifier, readSandboxMessage } from './protocol.mjs';

export function createToolSandboxServer({ maxActive = 4, authToken } = {}) {
  const validToken = ipcTokenVerifier(authToken);
  let active = 0;
  return http.createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (req, res) => {
    const send = (status, body) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/healthz') return send(200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/tool') return send(404, { ok: false });
    let request;
    const readTimeout = setTimeout(() => req.destroy(), 5000).unref();
    try {
      request = await readSandboxMessage(req.iterator({ destroyOnReturn: false }));
    } catch {
      res.shouldKeepAlive = false;
      req.resume();
      return send(422, { ok: false });
    } finally {
      clearTimeout(readTimeout);
    }
    if (!validToken(request?.auth_token)) return send(401, { ok: false, code: 'unauthorized' });
    const { name, input } = request ?? {};
    if (name === 'health') return send(403, { ok: false });
    if (typeof name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) {
      return send(422, { ok: false });
    }
    if (res.destroyed) return;
    if (active >= maxActive) return send(503, { ok: false });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    active++;
    try {
      send(200, await runLocalTool(name, input, { signal: controller.signal }));
    } catch (error) {
      send([403, 422].includes(error.status) ? error.status : 503, { ok: false });
    } finally {
      active--;
    }
  });
}

export async function listenToolSandbox(server, socketPath) {
  const result = await runLocalTool('health', {});
  if (!result.restricted) throw new Error('Tool process permissions unavailable');
  return listenPrivateSocket(server, socketPath);
}

export async function listenPrivateSocket(server, socketPath) {
  if (process.platform !== 'win32') {
    const previous = await lstat(socketPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous) {
      if (!previous.isSocket()) throw new Error('Sandbox socket path is occupied');
      await new Promise((resolve, reject) => {
        const probe = createConnection(socketPath);
        probe.setTimeout(1000, () => probe.destroy(new Error('Sandbox socket state unknown')));
        probe.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
        probe.once('connect', () => {
          probe.destroy();
          reject(new Error('Sandbox socket is already serving'));
        });
      });
      await unlink(socketPath);
    }
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') {
    try {
      await chmod(socketPath, 0o600);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  return server;
}
