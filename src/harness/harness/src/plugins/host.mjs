import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { RunError } from '../domain/run.mjs';
import { ipcTokenVerifier, maxWireBytes, readSandboxMessage } from '../sandbox/protocol.mjs';
import { pluginTimeoutMs, IsolatedStdioTransport, connectMcp, launchPluginProcess, stopPluginProcess } from './mcp.mjs';

const maxResultBytes = 64 * 1024;
const maxStageBytes = 2 * 1024 * 1024;
const filename = /^[\p{L}\p{N}_.-][\p{L}\p{N}_. -]{0,95}$/u;

function allowStage(files) {
  if (files === undefined) return [];
  if (!Array.isArray(files) || files.length > 32) throw new RunError('plugin_input_limit', 422);
  let size = 0;
  const names = new Set();
  return files.map(file => {
    if (typeof file?.name !== 'string' || typeof file.bytes !== 'string' || !filename.test(file.name) ||
        file.name.includes('..') || file.name === '.' || /[. ]$/.test(file.name) ||
        /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(file.name) || names.has(file.name.toLowerCase())) {
      throw new RunError('plugin_workspace_path_denied', 403);
    }
    names.add(file.name.toLowerCase());
    const bytes = Buffer.from(file.bytes, 'base64');
    size += bytes.length;
    if (size > maxStageBytes) throw new RunError('plugin_input_limit', 422);
    return { name: file.name, bytes };
  });
}

async function runCommand({ command, args, cwd, env }, signal) {
  signal.throwIfAborted();
  const child = launchPluginProcess(command, args, cwd, env, ['ignore', 'pipe', 'pipe']);
  const abort = () => stopPluginProcess(child);
  signal.addEventListener('abort', abort, { once: true });
  const stdout = [];
  const stderr = [];
  let size = 0;
  let outputLimited = false;
  const collect = store => chunk => {
    size += chunk.byteLength;
    if (size > maxResultBytes) {
      outputLimited = true;
      abort();
    } else store.push(chunk);
  };
  child.stdout.on('data', collect(stdout));
  child.stderr.on('data', collect(stderr));
  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal.throwIfAborted();
    if (outputLimited) throw new RunError('plugin_result_limit', 422);
    return { exit_code: exitCode, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
  } finally {
    signal.removeEventListener('abort', abort);
    abort();
  }
}

async function invoke(config, request, root, signal) {
  const command = request.kind === 'command' && config.commands.get(request.id);
  const entry = command || config.mcp.get(request.id);
  if (!entry || (!command && request.kind !== 'list' && request.kind !== 'call') ||
      request.kind === 'call' && !entry.tools.has(request.name)) throw new RunError('plugin_tool_denied', 403);
  if (entry.projects && !entry.projects.includes(request.project_id) ||
      entry.agents && !entry.agents.includes(request.agent_id)) throw new RunError('plugin_scope_denied', 403);
  signal.throwIfAborted();
  const staged = allowStage(request.files);
  const cwd = await mkdtemp(path.join(root, 'neral-plugin-'));
  const env = {
    ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } :
      { PATH: '/usr/local/bin:/usr/bin:/bin' }),
    ...entry.env, HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
  };
  const options = { ...entry, cwd, env };
  try {
    for (const file of staged) await writeFile(path.join(cwd, file.name), file.bytes, { flag: 'wx', mode: 0o600 });
    if (command) return await runCommand(options, signal);
    const transport = new IsolatedStdioTransport(options);
    const client = await connectMcp(transport, signal);
    try {
      const opts = { signal, timeout: pluginTimeoutMs };
      const { tools } = await client.listTools(undefined, opts);
      if (request.kind === 'list') return { tools: tools.filter(tool => entry.tools.has(tool.name)) };
      if (!tools.some(tool => tool.name === request.name)) throw new RunError('plugin_tool_denied', 403);
      return await client.callTool({ name: request.name, arguments: request.args }, opts);
    } finally {
      await client.close();
    }
  } finally {
    // cwd is a newly allocated real directory under the configured scratch root.
    if (!path.relative(root, cwd).startsWith('neral-plugin-') || path.dirname(cwd) !== root) {
      throw new RunError('plugin_workspace_path_denied', 403);
    }
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function createPluginHost(config, { workspaceRoot = os.tmpdir(), authToken } = {}) {
  const validToken = ipcTokenVerifier(authToken);
  const root = await realpath(workspaceRoot);
  let active = false;
  return http.createServer({ requestTimeout: 55_000, headersTimeout: 5000 }, async (req, res) => {
    const send = (status, value) => {
      if (res.destroyed) return;
      const body = JSON.stringify(value);
      if (Buffer.byteLength(body) > maxWireBytes) throw new RunError('plugin_result_limit', 422);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
    };
    const health = req.method === 'GET' && req.url === '/healthz';
    if (!health && (req.method !== 'POST' || req.url !== '/invoke')) return send(404, { code: 'plugin_not_found' });
    if (!validToken(/^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1])) {
      req.resume();
      return send(401, { code: 'plugin_unauthorized' });
    }
    if (health) return send(200, { ok: true });
    if (active) {
      req.resume();
      return send(503, { code: 'plugin_busy' });
    }
    active = true;
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    try {
      const request = await readSandboxMessage(req.iterator({ destroyOnReturn: false }));
      if (!request || typeof request.id !== 'string' || ['run_id', 'project_id', 'agent_id'].some(key =>
        Object.hasOwn(request, key) && (typeof request[key] !== 'string' || !request[key].trim() || request[key].length > 160))) {
        throw new RunError('invalid_plugin_request', 422);
      }
      const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(45_000)]);
      send(200, await invoke(config, request, root, signal));
    } catch (error) {
      req.resume();
      const status = error instanceof RunError && [403, 422].includes(error.status) ? error.status : 503;
      send(status, { code: status === 503 ? 'plugin_unavailable' : error.code });
    } finally {
      active = false;
    }
  });
}
