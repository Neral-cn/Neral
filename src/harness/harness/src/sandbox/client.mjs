import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { RunError } from '../domain/run.mjs';
import { maxWireBytes, readSandboxMessage } from './protocol.mjs';

const entry = fileURLToPath(new URL('./tool-process.mjs', import.meta.url));
const protocol = fileURLToPath(new URL('./protocol.mjs', import.meta.url));
const timeLimit = 8000;
const operations = new Set(['health', 'read_input', 'write_draft', 'ask_user', 'finish']);
export const sandboxUnavailable = () => new RunError('tool_sandbox_unavailable', 503);

export function toolProcessArgs(program = entry) {
  return ['--permission', '--max-old-space-size=48', '--v8-pool-size=1', '--allow-fs-read=' + program,
    '--allow-fs-read=' + protocol, program];
}

function encode(name, input, authToken) {
  if (!operations.has(name)) throw new RunError('tool_sandbox_denied', 403);
  const payload = JSON.stringify({ name, input, auth_token: authToken || undefined });
  if (Buffer.byteLength(payload) > maxWireBytes) throw new RunError('tool_sandbox_limit', 422);
  return payload;
}

export function runLocalTool(name, input, { signal } = {}) {
  const payload = encode(name, input);
  const deadline = AbortSignal.timeout(timeLimit);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  return new Promise((resolve, reject) => {
    const env = process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const child = spawn(process.execPath, toolProcessArgs(), {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env,
    });
    const abort = () => child.kill('SIGKILL');
    stop.addEventListener('abort', abort, { once: true });
    const result = readSandboxMessage(child.stdout).then(value => ({ value }), () => {
      abort();
      return {};
    });
    child.stdin.on('error', () => { /* Termination is handled by the close event. */ });
    child.on('error', () => { /* close follows a failed spawn. */ });
    child.once('close', async code => {
      stop.removeEventListener('abort', abort);
      const { value } = await result;
      if (signal?.aborted) reject(signal.reason);
      else if (stop.aborted || code !== 0 || !value || typeof value !== 'object') reject(sandboxUnavailable());
      else resolve(value);
    });
    child.stdin.end(payload);
  });
}

export function createSocketToolSandbox(socketPath, { authToken } = {}) {
  function request(path, payload, signal) {
    const timeout = AbortSignal.timeout(timeLimit);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    stop.throwIfAborted();
    return new Promise((resolve, reject) => {
      const fail = () => reject(signal?.aborted ? signal.reason : sandboxUnavailable());
      const req = http.request({
        socketPath, path, method: payload === undefined ? 'GET' : 'POST', signal: stop,
        headers: payload === undefined ? {} : {
          'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        },
      }, async res => {
        if (res.statusCode !== 200) {
          res.resume();
          if (res.statusCode === 401) reject(new RunError('unauthorized', 401));
          else fail();
          return;
        }
        try {
          resolve(await readSandboxMessage(res));
        } catch {
          fail();
        }
      });
      req.on('error', fail);
      req.end(payload);
    });
  }
  return {
    async ready() { return (await request('/healthz')).ok === true; },
    run(name, input, { signal } = {}) { return request('/tool', encode(name, input, authToken), signal); },
  };
}
