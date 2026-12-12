import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configurePlugins } from '../src/plugins/bootstrap.mjs';
import { parsePluginHostConfig } from '../src/plugins/config.mjs';
import { createPluginHost } from '../src/plugins/host.mjs';
import { createLocalPluginClient } from '../src/plugins/local.mjs';
import { loadAgentSkill } from '../src/plugins/skills.mjs';
import { createRuntimeRoutes } from '../src/providers/runtime-routes.mjs';
import { listenPrivateSocket } from '../src/sandbox/server.mjs';
import { RunService } from '../src/run-service.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { openSQLite } from '../src/store/run-store.mjs';
import { Worker } from '../src/worker.mjs';
import { fixturePort, own, seed, temp, until } from './fixtures.mjs';

const projectId = 'bookstore';
const agentId = 'agent';
const scope = { project_ids: [projectId], agent_ids: [agentId] };
const stdioTool = 'mcp__local__read_outline';
const remoteTool = 'mcp__remote__get_issue';
const stop = { type: 'stop', finish_reason: 'tool_calls' };
const tool = (call_id, name, args) => ({ type: 'tool_call', call_id, name, arguments_json: JSON.stringify(args) });

function closeServer(dir, server) {
  own(dir, () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
}

async function startRemote(dir) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const frame = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ method: req.method, path: req.url, session: req.headers['mcp-session-id'], frame });
    if (req.method !== 'POST') {
      res.writeHead(req.method === 'DELETE' ? 204 : 405).end();
      return;
    }
    if (frame.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const methods = {
      initialize: params => ({
        protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1.0.0' },
      }),
      'tools/list': () => ({ tools: [
        { name: 'get_issue', inputSchema: {
          type: 'object', properties: { number: { type: 'integer', minimum: 1 } },
          required: ['number'], additionalProperties: false,
        } },
        { name: 'delete_issue', inputSchema: { type: 'object' } },
      ] }),
      'tools/call': params => ({ content: [{ type: 'text', text: 'issue ' + params.arguments.number }],
        structuredContent: { type: 'fixture_issue' } }),
    };
    const action = methods[frame.method];
    const response = { jsonrpc: '2.0', id: frame.id,
      ...(action ? { result: action(frame.params) } : { error: { code: -32601, message: 'Method not found' } }) };
    if (frame.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: message\ndata: ' + JSON.stringify(response) + '\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json',
        ...(frame.method === 'initialize' && { 'Mcp-Session-Id': 'fixture-mcp-session' }) });
      res.end(JSON.stringify(response));
    }
  }).listen(0, '127.0.0.1');
  closeServer(dir, server);
  await once(server, 'listening');
  return { endpoint: 'http://127.0.0.1:' + server.address().port + '/mcp', requests };
}

async function seedSkill(dir) {
  const skill = join(dir, 'code-review');
  await mkdir(join(skill, 'references'), { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: code-review\ndescription: >-\n  Apply a repeatable review.\n---\nCheck the acceptance criteria.\n');
  await writeFile(join(skill, 'references', 'report.md'), '# Evidence');
  return skill;
}

test('Worker uses local MCP, Streamable HTTP MCP, a Skill and a CLI command to submit a real run', { timeout: 20_000 }, async t => {
  const dir = temp(t);
  seed(dir);
  const skillDir = await seedSkill(dir);
  const remote = await startRemote(dir);
  const fixture = fileURLToPath(new URL('./fixtures/mcp-stdio.mjs', import.meta.url));
  const scratch = join(dir, 'plugin-scratch');
  await mkdir(scratch);
  const host = await createPluginHost(parsePluginHostConfig({
    mcp: [{ id: 'local', command: process.execPath, args: [fixture], tools: ['read_outline'] }],
    commands: [{ id: 'verify', command: process.execPath, args: [fixture, '--verify'] },
      { id: 'wait', command: process.execPath, args: [fixture, '--wait'] }],
  }), { workspaceRoot: scratch });
  const socket = process.platform === 'win32'
    ? '\\\\.\\pipe\\neral-plugin-test-' + process.pid : join(dir, 'plugins.sock');
  await listenPrivateSocket(host, socket);
  closeServer(dir, host);
  const filename = join(dir, 'plugins.json');
  await writeFile(filename, JSON.stringify({
    mcp: [
      { ...scope, id: 'local', transport: 'stdio', tools: ['read_outline'], stage_inputs: true },
      { ...scope, id: 'remote', transport: 'streamable_http', url: remote.endpoint, tools: ['get_issue'] },
    ],
    commands: [{ ...scope, id: 'verify', description: 'Verify staged input.', stage_inputs: true }],
    skills: [{ ...scope, path: skillDir }],
  }));
  const plugins = await configurePlugins({ filename, socket });
  assert.deepEqual(plugins.grantedNames({ project_id: 'other', agent_id: agentId }), []);
  assert.deepEqual(plugins.grantedNames({ project_id: projectId, agent_id: 'other' }), []);
  const { port, state } = fixturePort(dir);
  const store = await openSQLite(join(dir, 'plugins-test.sqlite'));
  own(dir, () => store.close());
  const routes = createRuntimeRoutes({
    routes: [{ id: 'demo-template', zone: 'internal', dialect: 'replay' }],
    plugins,
    replayConfig: { 'demo-template': { turns: [
      request => {
        const available = request.tools.map(item => item.name);
        for (const name of [stdioTool, remoteTool, 'read_skill', 'cli__verify']) assert.ok(available.includes(name));
        assert.ok(!available.includes('mcp__remote__delete_issue') && !available.includes('mcp__local__hidden_tool'));
        assert.deepEqual(JSON.parse(request.system).available_skills, [{ name: 'code-review', description: 'Apply a repeatable review.' }]);
        return [
          tool('skill', 'read_skill', { name: 'code-review', file: 'references/report.md' }),
          tool('invalid', remoteTool, { number: 0 }),
          tool('http', remoteTool, { number: 42 }),
          tool('stdio', stdioTool, {}),
          tool('cli', 'cli__verify', {}),
          stop,
        ];
      },
      request => {
        const result = Object.fromEntries(request.messages.filter(item => item.role === 'tool')
          .map(item => [item.call_id, JSON.parse(item.content)]));
        assert.equal(result.skill.content, '# Evidence');
        assert.equal(result.invalid.code, 'plugin_arguments_invalid');
        assert.deepEqual(result.http.texts, ['issue 42']);
        assert.equal(result.http.structured_content.type, 'fixture_issue');
        assert.match(result.stdio.texts[0], /合成访谈提纲 \| has_service_token=false/);
        assert.match(result.cli.stdout, /verified # 合成访谈提纲/);
        return [
          tool('w', 'write_draft', { logical_key: 'report', filename: 'plugin-report.md', content: 'Verified issue 42.' }),
          tool('f', 'finish', { summary: 'Plugin report ready.' }),
          stop,
        ];
      },
    ] } },
  });
  const [ready] = (await port.listReady(projectId, { limit: 10 })).items;
  assert.equal(routes.get('demo-template').allows({ ...ready, policy: { allowed_tools: ['mcp__remote__delete_issue'] } }), false);
  await new Scheduler({ project: port, routes, store }).scan();
  assert.equal(await new Worker({ project: port, routes, store }).once(), true);
  const [run] = await new RunService(store).list(projectId, 't2');
  const detail = await new RunService(store).detail(projectId, run.id);
  assert.equal(run.state, 'succeeded', JSON.stringify(detail));
  const task = state().projects[projectId].tasks.find(item => item.id === 't2');
  assert.equal(task.status, 'review');
  const artifact = state().projects[projectId].files.find(file => task.outputs.includes(file.id));
  assert.equal(await readFile(join(dir, artifact.hash + '.blob'), 'utf8'), 'Verified issue 42.');
  assert.deepEqual(await readdir(scratch), []);
  assert.deepEqual(detail.events.filter(event => event.kind === 'plugin_tool').map(({ details }) => details), [
    { name: 'read_skill', status: 'succeeded' }, { name: remoteTool, status: 'succeeded' },
    { name: stdioTool, status: 'succeeded' }, { name: 'cli__verify', status: 'succeeded' },
  ]);
  const toolCalls = remote.requests.filter(request => request.frame?.method === 'tools/call');
  assert.deepEqual(toolCalls.map(item => item.frame.params.arguments), [{ number: 42 }]);
  assert.equal(toolCalls[0].session, 'fixture-mcp-session');
  assert.ok(remote.requests.some(request => request.method === 'DELETE'));

  const local = createLocalPluginClient(socket);
  const controller = new AbortController();
  const closed = assert.rejects(local.call({ kind: 'command', id: 'wait' }, controller.signal), /task cancelled/);
  await until(async () => {
    const [job] = await readdir(scratch);
    return job && (await readdir(join(scratch, job))).includes('running');
  });
  controller.abort(new Error('task cancelled'));
  await closed;
  await until(async () => (await readdir(scratch)).length === 0);
});

test('Agent Skills use YAML and reject files outside the selected skill bundle', async t => {
  const dir = temp(t);
  const skill = await loadAgentSkill(await seedSkill(dir));
  assert.equal(skill.description, 'Apply a repeatable review.');
  assert.equal(await skill.read(), 'Check the acceptance criteria.\n');
  assert.equal(await skill.read('references/report.md'), '# Evidence');
  await assert.rejects(skill.read('references/../../workspace.json'), { code: 'skill_path_denied' });
});
