import { Client, ReadBuffer, StreamableHTTPClientTransport, serializeMessage } from '@modelcontextprotocol/client';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { RunError } from '../domain/run.mjs';
import { stopProcessTree as stopPluginProcess } from '../sandbox/process-tree.mjs';
import { isInternalEndpointUrl, resolveCredentialRef } from '../security/policy.mjs';

export const pluginTimeoutMs = 12_000;
const maxReply = 1024 * 1024;
const maxReplyMessages = 256;
const secretEnv = new Set([
  'HARNESS_PLUGIN_HOST_TOKEN', 'HARNESS_CODING_HOST_TOKEN', 'HARNESS_SANDBOX_TOKEN',
  'HARNESS_SERVICE_TOKEN', 'HARNESS_CHECKPOINT_KEY',
]);
const unavailable = () => new RunError('plugin_unavailable', 503);

export { stopPluginProcess };

export function launchPluginProcess(command, args, cwd, env, stdio) {
  const childEnv = Object.fromEntries(Object.entries(env ?? {}).filter(([key]) =>
    !secretEnv.has(key.toUpperCase().replace(/_FILE$/, ''))));
  const child = spawn(command, args, {
    cwd, env: childEnv, stdio, shell: false, windowsHide: true, detached: process.platform !== 'win32',
  });
  child.once('exit', () => stopPluginProcess(child, { exited: true }));
  return child;
}

// The SDK owns MCP framing and negotiation. This transport owns the process group lifecycle.
export class IsolatedStdioTransport {
  constructor({ command, args, cwd, env }) {
    this.options = { command, args, cwd, env };
    this.buffer = new ReadBuffer({ maxBufferSize: maxReply });
  }

  async start() {
    const { command, args, cwd, env } = this.options;
    const child = launchPluginProcess(command, args, cwd, env, ['pipe', 'pipe', 'ignore']);
    this.child = child;
    this.exited = once(child, 'close').catch(() => {});
    child.on('error', () => this.onerror?.(unavailable()));
    child.once('close', () => this.onclose?.());
    child.stdin.on('error', () => this.onerror?.(unavailable()));
    let bytes = 0;
    let messages = 0;
    let exceeded = false;
    child.stdout.on('data', chunk => {
      if (exceeded) return;
      try {
        bytes += chunk.length;
        if (bytes > maxReply) throw unavailable();
        this.buffer.append(chunk);
        let message;
        while ((message = this.buffer.readMessage()) != null) {
          if (++messages > maxReplyMessages) throw unavailable();
          this.onmessage?.(message);
        }
      } catch {
        exceeded = true;
        this.buffer.clear();
        stopPluginProcess(child);
        this.onerror?.(unavailable());
      }
    });
    await once(child, 'spawn');
  }

  send(message) {
    if (!this.child?.stdin.writable) throw unavailable();
    return new Promise((resolve, reject) => this.child.stdin.write(serializeMessage(message),
      error => error ? reject(unavailable()) : resolve()));
  }

  async close() {
    if (!this.child) return;
    stopPluginProcess(this.child);
    await this.exited;
    this.child = null;
  }
}

export async function connectMcp(transport, signal) {
  const client = new Client({ name: 'neral-harness', version: '1.0.0' }, {
    versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2000 } }, listMaxPages: 8,
  });
  try {
    await client.connect(transport, { signal, timeout: pluginTimeoutMs });
    return client;
  } catch (error) {
    await client.close().catch(() => {});
    if (signal?.aborted) throw signal.reason;
    throw unavailable();
  }
}

export function approvedMcpEndpoint(entry, allowedInternalHosts) {
  let endpoint;
  try { endpoint = new URL(entry.url); }
  catch { throw new RunError('invalid_plugin_endpoint', 422); }
  if (endpoint.username || endpoint.password || endpoint.hash || endpoint.search ||
      (entry.zone === 'internal' ? !isInternalEndpointUrl(entry.url, allowedInternalHosts) : endpoint.protocol !== 'https:')) {
    throw new RunError('invalid_plugin_endpoint', 422);
  }
  return endpoint;
}

export async function openHttpMcp(entry, endpoint, signal, fetchImpl = globalThis.fetch) {
  const credential = entry.credentialRef ? resolveCredentialRef(entry.credentialRef) : null;
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: credential ? { headers: { Authorization: 'Bearer ' + credential } } : {},
    fetch: async (url, options = {}) => {
      if (new URL(url).href !== endpoint.href) throw unavailable();
      const timeLimit = AbortSignal.timeout(pluginTimeoutMs);
      const requestSignal = options.signal ? AbortSignal.any([options.signal, timeLimit]) : timeLimit;
      const response = await fetchImpl(url, { ...options, signal: requestSignal, redirect: 'error' });
      if (!response.body) return response;
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > maxReply) controller.error(unavailable());
          else controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  });
  const client = await connectMcp(transport, signal);
  return {
    client,
    async close() {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    },
  };
}
