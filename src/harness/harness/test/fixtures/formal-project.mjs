import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { fixturePort, own } from '../fixtures.mjs';
import { hash } from '../../src/domain/run.mjs';

export async function serve(dir, handler) {
  const server = http.createServer(async (req, res) => {
    const buffers = [];
    for await (const bytes of req) buffers.push(bytes);
    const raw = Buffer.concat(buffers);
    const send = (status, value) => {
      const binary = Buffer.isBuffer(value);
      if (value !== undefined) res.setHeader('content-type', binary ? 'application/octet-stream' : 'application/json');
      res.writeHead(status);
      res.end(value === undefined || binary ? value : JSON.stringify(value));
    };
    try {
      await handler(req, new URL(req.url, 'http://localhost'), raw, send);
    } catch (error) {
      send(error.status ?? 500, { code: error.code, message: error.message });
    }
  }).listen(0, '127.0.0.1');
  own(dir, () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

export async function formalProject(dir, serviceToken) {
  const { port, state } = fixturePort(dir);
  const snapshots = new Map();
  const uploads = new Map();
  const requests = [];
  const baseUrl = await serve(dir, async (req, url, raw, send) => {
    const { method } = req;
    const path = url.pathname;
    requests.push({ method, path });
    if (req.headers.authorization !== 'Bearer ' + serviceToken) return send(401, {});
    if (path === '/api/v1/harness-capabilities') return send(200, { runtime_control: 1 });
    const prefix = '/api/v1/projects/bookstore/';
    if (!path.startsWith(prefix)) return send(404, {});
    const segments = path.slice(prefix.length).split('/');
    if (method === 'GET' && segments.join('/') === 'tasks') {
      assert.equal(url.searchParams.get('state'), 'ready');
      const page = await port.listReady('bookstore', { limit: 100 });
      const items = page.items.map(input => {
        snapshots.set(input.dispatch_key + ':' + input.task_id, input);
        return {
          id: input.task_id, project_id: input.project_id, state: input.state, title: input.title,
          owner_id: input.owner_id, agent_id: input.agent_id, executor: input.executor,
          task_rev: input.task_rev, acceptance: input.acceptance, depends_on: ['t1'], points: 3,
          input_version_ids: input.input_manifest.map(item => item.version_id),
          dispatch_key: input.dispatch_key,
        };
      });
      return send(200, { items, next_cursor: page.nextCursor });
    }
    const info = JSON.parse(Buffer.from(req.headers['x-harness-context'] ?? '', 'base64url').toString());
    const [, resource, action, operation, key] = segments;
    if (segments[0] === 'tasks' && resource !== info.task_id) return send(409, { code: 'STALE_REV' });
    const input = snapshots.get(info.dispatch_key + ':' + info.task_id);
    if (!input || input.owner_id !== info.owner_id || input.agent_id !== info.agent_id || input.task_rev !== info.task_rev) {
      return send(409, { code: 'STALE_REV' });
    }
    const ctx = {
      input, runId: info.run_id, workerFence: info.worker_fence, signature: info.signature,
      operationKey: req.headers['idempotency-key'] ?? key, lease: { lease_id: info.lease_id, fence: info.lease_fence },
    };
    const body = () => raw.length ? JSON.parse(raw) : {};
    if (segments[0] === 'tasks') {
      if (action === 'harness-control') {
        if (operation === 'assignment') await port.inspect(ctx);
        if (operation === 'lease') await port.validate(ctx);
        if (operation === 'receipts') return send(200, await port.lookupReceipt(ctx, url.searchParams.get('operation')));
        if (operation === 'revoke') return send(200, await port.revoke(ctx));
        return send(200, {});
      }
      if (action === 'claims') {
        assert.deepEqual(body(), { task_rev: input.task_rev });
        const { lease_id, task_rev, fence, expires_at } = await port.claim(ctx);
        return send(201, { task_id: resource, lease_id, task_rev, fence, expires_at });
      }
      if (action === 'heartbeat' || action === 'submissions') {
        const { task_rev, lease_id, fence, ...rest } = body();
        assert.deepEqual({ task_rev, lease_id, fence }, { task_rev: input.task_rev, ...ctx.lease });
        if (action === 'heartbeat') {
          assert.deepEqual(rest, {});
          return send(200, await port.heartbeat(ctx));
        }
        assert.deepEqual(Object.keys(rest).sort(), ['file_version_ids', 'summary']);
        const result = await port.submit(ctx, rest);
        return send(201, { id: result.submission_id, task_id: resource, task_rev, state: 'in_review' });
      }
    }
    if (segments[0] === 'file-versions' && action === 'content') {
      return send(200, await port.readVersion(ctx, resource));
    }
    if (segments[0] === 'uploads') {
      if (!resource) {
        const { name, category, size_bytes, sha256, ...extra } = body();
        assert.deepEqual(extra, {});
        assert.equal(category, 'report');
        const result = await port.beginUpload(ctx, { name, size: size_bytes, sha256 });
        uploads.set(result.upload_id, sha256);
        return send(201, { ...result, expires_at: new Date(Date.now() + 30000).toISOString() });
      }
      if (action === 'content') {
        assert.equal(req.headers['content-type'], 'application/octet-stream');
        await port.putArtifact(ctx, { upload_id: resource, bytes: raw.toString('base64'), sha256: hash(raw) });
        return send(204);
      }
      if (action === 'commit') {
        assert.equal(raw.length, 0);
        return send(201, await port.confirmVersion(ctx, { upload_id: resource, sha256: uploads.get(resource) }));
      }
    }
    return send(404, {});
  });
  return { baseUrl, state, requests };
}
