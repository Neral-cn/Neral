import http from 'node:http';
import { RunError } from '../domain/run.mjs';
import { maxWireBytes, readSandboxMessage } from '../sandbox/protocol.mjs';

export function createCodingClient(socketPath, { authToken } = {}) {
  const request = (data, signal) => {
    const timeout = AbortSignal.timeout(48_000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    stop.throwIfAborted();
    const body = data === undefined ? undefined : JSON.stringify(data);
    if (body && Buffer.byteLength(body) > maxWireBytes) throw new RunError('coding_input_limit', 422);
    return new Promise((resolve, reject) => {
      const fail = () => reject(signal?.aborted ? signal.reason : new RunError('coding_host_unavailable', 503));
      const req = http.request({
        socketPath, method: body ? 'POST' : 'GET', path: body ? '/workspace' : '/healthz', signal: stop,
        headers: {
          ...(authToken && { Authorization: 'Bearer ' + authToken }),
          ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        },
      }, async res => {
        try {
          const value = await readSandboxMessage(res);
          if (res.statusCode === 200) resolve(value);
          else if (typeof value.code === 'string' && /^coding_[a-z_]+$/.test(value.code)) {
            reject(new RunError(value.code, res.statusCode));
          } else fail();
        } catch { fail(); }
      });
      req.on('error', fail);
      req.end(body);
    });
  };
  return {
    health: () => request(),
    async open(binding, checkpoint, signal) {
      const { session, checks, guidance } = await request({ kind: 'open', binding, checkpoint }, signal);
      return {
        checks, guidance,
        call: (name, args, stop) => request({ kind: 'tool', session, name, args }, stop),
        snapshot: stop => request({ kind: 'snapshot', session }, stop),
        close: () => request({ kind: 'close', session }, AbortSignal.timeout(2500)).catch(() => {}),
      };
    },
  };
}
