import { readJson, send } from './adapter.mjs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

// The loopback server owns the probe. No project host, member credentials or proxy.
export function createNetworkChecker(backendRoot) {
  let active;
  const errors = new Set(['INVALID_CODE','RELAY_UNAVAILABLE','TIMEOUT','CHECKSUM_MISMATCH','CANCELLED','CONNECTION_FAILED']);
  async function handle(req, res) {
    if (req.method !== 'POST') return send(res, 405, {code:'METHOD_NOT_ALLOWED'});
    if (req.headers['x-neral-probe'] !== '1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      return send(res, 403, {code:'LOCAL_HOST_REQUIRED'});
    }
    const { mode, code, id } = await readJson(req, 12 * 1024) || {};
    if (mode === 'cancel') {
      if (typeof id !== 'string' || !id) return send(res, 422, {code:'INVALID_REQUEST'});
      if (active?.id === id) {
        active.stop();
        await active.done;
      }
      return send(res, 200, {ok:true});
    }
    if (!['self', 'host', 'join'].includes(mode) ||
        (mode === 'join' && (typeof code !== 'string' || !code.trim() || code.length > 8192))) {
      return send(res, 422, {code:'INVALID_CODE'});
    }
    if (active?.signal.aborted) await active.done;
    if (active) return send(res, 409, {code:'BUSY'});
    if (res.destroyed) return;
    const controller = new AbortController();
    const stop = () => controller.abort();
    res.once('close', stop);
    res.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8', 'Cache-Control':'no-store'});
    const emit = event => {
      if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
    };
    const expires = Date.now() + 180000;
    emit({phase:'connecting', expires});
    const run = async () => {
      try {
        const { runNetworkCheck } = await import(pathToFileURL(join(backendRoot,'src/net/network-check.mjs')).href);
        const result = await runNetworkCheck({mode, code: mode === 'join' ? code.trim() : undefined,
          signal: controller.signal, onUpdate: update => emit({...update, expires})});
        emit({phase:'done', result});
      } catch (e) {
        emit({phase:'failed', error: errors.has(e.code) ? e.code : 'CONNECTION_FAILED'});
      } finally {
        res.off('close', stop);
        active = null;
        if (!res.destroyed) res.end();
      }
    };
    active = { id, signal:controller.signal, stop, done: run() };
    await active.done;
  }
  return {handle, close() { active?.stop(); return active?.done; }};
}
