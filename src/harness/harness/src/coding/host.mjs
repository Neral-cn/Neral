import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { RunError } from '../domain/run.mjs';
import { ipcTokenVerifier, maxWireBytes, readSandboxMessage } from '../sandbox/protocol.mjs';
import { codingEnvironment, runCodingProcess } from './process.mjs';
import { openRepositoryWorkspace } from './workspace.mjs';

export async function createCodingHost(config, { workspaceRoot = os.tmpdir(), idleMs = 120_000, authToken } = {}) {
  const validToken = ipcTokenVerifier(authToken);
  const root = await realpath(workspaceRoot);
  const source = await realpath(config.source);
  const base = await runCodingProcess(config.git,
    ['-c', 'safe.directory=' + source, '-C', source, 'rev-parse', '--verify', config.base_commit + '^{commit}'],
    { cwd: root, env: codingEnvironment(root), signal: AbortSignal.timeout(5000), maxBytes: 8192 });
  if (base.exit_code !== 0 || base.stdout.trim() !== config.base_commit) throw new RunError('coding_base_not_found', 422);
  const settings = { ...config, source };
  const binding = { repository_id: config.repository_id, project_id: config.project_id, base_commit: config.base_commit };
  let session;
  let pending;
  let disposing;
  let idle;

  async function discard() {
    clearTimeout(idle);
    const previous = session;
    if (!previous) return disposing;
    session = undefined;
    disposing = previous.workspace.close();
    try { await disposing; }
    finally { disposing = undefined; }
  }

  function refreshIdle() {
    clearTimeout(idle);
    if (session) idle = setTimeout(() => { void discard().catch(() => {}); }, idleMs).unref();
  }

  async function invoke(request, signal) {
    if (request.kind === 'close') {
      if (session && session.id === request.session) {
        const current = session;
        pending?.abort.abort(new RunError('coding_session_closed', 409));
        await pending?.promise.catch(() => {});
        if (session === current) await discard();
      }
      return { ok: true };
    }
    if (pending || disposing) throw new RunError('coding_host_busy', 503);
    clearTimeout(idle);
    const abort = new AbortController();
    const stop = AbortSignal.any([signal, abort.signal]);
    const promise = Promise.resolve().then(async () => {
      stop.throwIfAborted();
      if (request.kind === 'open') {
        if (Object.entries(binding).some(([key, value]) => request.binding?.[key] !== value)) {
          throw new RunError('coding_repository_denied', 403);
        }
        if (session) throw new RunError('coding_host_busy', 503);
        const workspace = await openRepositoryWorkspace(root, settings, request.checkpoint, stop);
        try {
          const guidance = await workspace.guidance();
          stop.throwIfAborted();
          session = { id: randomUUID(), workspace };
          return { session: session.id, checks: workspace.checks, guidance };
        } catch (error) {
          await workspace.close();
          throw error;
        }
      }
      if (!session || session.id !== request.session) throw new RunError('coding_session_unavailable', 503);
      if (request.kind === 'snapshot') return session.workspace.snapshot(stop);
      if (request.kind === 'tool' && request.args && typeof request.args === 'object' && !Array.isArray(request.args)) {
        return session.workspace.execute(request.name, request.args, stop);
      }
      throw new RunError('coding_arguments_invalid', 422);
    });
    pending = { abort, promise };
    try { return await promise; }
    finally {
      pending = undefined;
      refreshIdle();
    }
  }

  const server = http.createServer({ requestTimeout: 50_000, headersTimeout: 5000 }, async (req, res) => {
    const send = (status, value) => {
      if (res.destroyed) return;
      const body = JSON.stringify(value);
      if (Buffer.byteLength(body) > maxWireBytes) throw new RunError('coding_output_limit', 422);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
    };
    const health = req.method === 'GET' && req.url === '/healthz';
    if (!health && (req.method !== 'POST' || req.url !== '/workspace')) return send(404, { code: 'coding_endpoint_not_found' });
    if (!validToken(/^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1])) {
      req.resume();
      return send(401, { code: 'coding_unauthorized' });
    }
    if (health) return send(200, { ok: true, binding });
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    try {
      const request = await readSandboxMessage(req.iterator({ destroyOnReturn: false }));
      if (!request || typeof request.kind !== 'string') throw new RunError('coding_arguments_invalid', 422);
      const stop = AbortSignal.any([closed.signal, AbortSignal.timeout(43_000)]);
      send(200, await invoke(request, stop));
    } catch (error) {
      req.resume();
      const known = error instanceof RunError && typeof error.status === 'number';
      send(known ? error.status : 503, { code: known ? error.code : 'coding_host_unavailable' });
    }
  });
  server.once('close', () => {
    pending?.abort.abort();
    void Promise.resolve(pending?.promise).catch(() => {}).then(discard).catch(() => {});
  });
  return server;
}
