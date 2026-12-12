import http from 'node:http';
import { RunError } from '../domain/run.mjs';
import { maxWireBytes, readSandboxMessage } from '../sandbox/protocol.mjs';

export function createLocalPluginClient(socketPath, { authToken } = {}) {
  function request(payload, signal) {
    const timeout = AbortSignal.timeout(55_000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    stop.throwIfAborted();
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    if (body && Buffer.byteLength(body) > maxWireBytes) throw new RunError('plugin_input_limit', 422);
    return new Promise((resolve, reject) => {
      const fail = () => reject(signal?.aborted ? signal.reason : new RunError('plugin_unavailable', 503));
      const req = http.request({ socketPath, path: body ? '/invoke' : '/healthz',
        method: body ? 'POST' : 'GET', signal: stop,
        headers: {
          ...(authToken && { Authorization: 'Bearer ' + authToken }),
          ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        },
      }, async res => {
        try {
          const result = await readSandboxMessage(res);
          if (res.statusCode === 200) resolve(result);
          else if ([401, 403, 422].includes(res.statusCode) && typeof result.code === 'string' && /^plugin_[a-z_]+$/.test(result.code)) {
            reject(new RunError(result.code, res.statusCode));
          } else fail();
        } catch {
          fail();
        }
      });
      req.on('error', fail);
      req.end(body);
    });
  }
  return {
    ready: async () => (await request()).ok === true,
    call(payload, signal) { return request(payload, signal); },
  };
}
