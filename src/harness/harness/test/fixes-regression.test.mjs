import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRunHttpServer } from '../src/api/run-http-server.mjs';
import { RunError, hash } from '../src/domain/run.mjs';
import { parsePluginHostConfig } from '../src/plugins/config.mjs';
import { createPluginHost } from '../src/plugins/host.mjs';
import { createLocalPluginClient } from '../src/plugins/local.mjs';
import { IsolatedStdioTransport } from '../src/plugins/mcp.mjs';
import { createPluginRuntime } from '../src/plugins/runtime.mjs';
import { createHttpProjectAdapter } from '../src/project/http-adapter.mjs';
import { createProjectHttpClient } from '../src/project/port.mjs';
import { createIntranetChatAdapter } from '../src/providers/intranet-openai-chat.mjs';
import { createProviderRouter } from '../src/providers/router.mjs';
import { createReplayProvider } from '../src/providers/replay.mjs';
import { runToolLoop } from '../src/providers/tool-loop.mjs';
import { RunService } from '../src/run-service.mjs';
import { createSocketToolSandbox } from '../src/sandbox/client.mjs';
import { createToolSandboxServer, listenPrivateSocket } from '../src/sandbox/server.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { createServiceIdentityValidator, hasProjectRole, hasProjectScope } from '../src/security/policy.mjs';
import { openSQLite } from '../src/store/run-store.mjs';
import { createToolRegistry } from '../src/tools/registry.mjs';
import { Worker } from '../src/worker.mjs';
import { fixturePort, own, routes, seed, temp, writeState } from './fixtures.mjs';
import { formalProject, serve } from './fixtures/formal-project.mjs';

function makeRunInput(overrides = {}) {
  return {
    project_id: 'bookstore', task_id: 't2', spec_rev: 1,
    owner_id: 'owner', agent_id: 'agent', route_id: 'test-route',
    acceptance_criteria: 'Deliver verified output.',
    input_manifest: [{ project_id: 'bookstore', version_id: 'outline', name: '提纲.md' }],
    allowed_tools: ['read_input', 'write_draft', 'ask_user', 'finish'],
    ...overrides,
  };
}

test('P0-2: non-replay provider delta-only tool call without committed final tool_call executes zero tools', async t => {
  const registry = createToolRegistry();
  const execute = t.mock.method(registry, 'execute');
  const provider = {
    dialect: 'intranet-chat',
    capabilities: { streaming: true, tools: true },
    async *stream() {
      yield { type: 'tool_call_delta', call_id: 'c1', name: 'write_draft', arguments_delta: '{"logical_key":"m","filename":"a.md","content":"x"}' };
      yield { type: 'stop', finish_reason: 'tool_calls' };
    },
  };
  const outcome = await runToolLoop({ runInput: makeRunInput(), provider, toolRegistry: registry });
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.error.code, 'VALIDATION_ERROR');
  assert.equal(execute.mock.callCount(), 0);
});

test('P0-2: committed tool_call with non-committed finish_reason (incomplete / content_filter / unknown) executes zero tools', async t => {
  for (const reason of ['incomplete', 'content_filter', 'max_output_tokens', 'unknown_reason']) {
    const registry = createToolRegistry();
    const execute = t.mock.method(registry, 'execute');
    const provider = createReplayProvider({
      turns: [[
        { type: 'tool_call', call_id: 'c1', name: 'write_draft', complete: true, arguments_json: JSON.stringify({ logical_key: 'm', filename: 'a.md', content: 'x' }) },
        { type: 'stop', finish_reason: reason },
      ]],
    });
    const outcome = await runToolLoop({ runInput: makeRunInput(), provider, toolRegistry: registry });
    assert.equal(outcome.outcome, 'failed', 'should fail for reason ' + reason);
    assert.equal(execute.mock.callCount(), 0, 'must execute zero tools for reason ' + reason);
  }
});

test('P0-3: project-scoped roles prevent cross-project manager escalation and expired credentials return 401', async t => {
  const validator = createServiceIdentityValidator([
    {
      token: 'mixed-role-token', subject_id: 'alice', subject_type: 'user',
      project_ids: ['proj-a', 'proj-b'], scopes: ['runs:read', 'runs:write'],
      project_roles: { 'proj-a': ['manager'], 'proj-b': ['member'] },
    },
    {
      token: 'flat-multi-token', subject_id: 'bob', subject_type: 'user',
      project_ids: ['proj-a', 'proj-b'], scopes: ['runs:read'],
      roles: ['manager'],
    },
    {
      token: 'expired-token', subject_id: 'carol', subject_type: 'user',
      project_ids: ['proj-a'], scopes: ['runs:read'],
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    },
  ]);

  const alice = validator.authenticate('Bearer mixed-role-token');
  assert.equal(hasProjectRole(alice, 'proj-a', 'manager'), true);
  assert.equal(hasProjectRole(alice, 'proj-b', 'manager'), false);
  assert.equal(hasProjectScope(alice, 'proj-a', 'runs:read'), true);

  const bob = validator.authenticate('Bearer flat-multi-token');
  assert.equal(hasProjectRole(bob, 'proj-a', 'manager'), false, 'flat manager role across multi-project identity must not escalate');
  assert.equal(hasProjectRole(bob, 'proj-b', 'manager'), false);

  assert.throws(() => validator.authenticate('Bearer expired-token'), err => err.status === 401 && err.code === 'UNAUTHORIZED');

  // Verify HTTP server enforces project-scoped manager role (404 on proj-b, 200 on proj-a)
  const dir = temp(t);
  const store = await openSQLite(join(dir, 'auth.sqlite'));
  own(dir, () => store.close());
  const runA = await store.enqueue({
    project_id: 'proj-a', task_id: 't1', dispatch_key: 'd1', task_rev: 1,
    owner_id: 'other-user', agent_id: 'agent', route_id: 'demo-template', title: 'A', acceptance: 'ok', input_manifest: [],
  }, 60_000);
  const runB = await store.enqueue({
    project_id: 'proj-b', task_id: 't1', dispatch_key: 'd1', task_rev: 1,
    owner_id: 'other-user', agent_id: 'agent', route_id: 'demo-template', title: 'B', acceptance: 'ok', input_manifest: [],
  }, 60_000);
  const api = createRunHttpServer({
    runService: new RunService(store),
    identityValidator: validator,
    authorizeRun(identity, meta, action, projectId) {
      const scope = ['resume', 'cancel'].includes(action) ? 'runs:write' : 'runs:read';
      return hasProjectScope(identity, projectId, scope) &&
        (identity.subject_id === meta.owner_id || hasProjectRole(identity, projectId, 'manager'));
    },
  });
  const { port } = await api.start(0, '127.0.0.1');
  own(dir, () => api.close());
  const headers = { Authorization: 'Bearer mixed-role-token' };
  const okA = await fetch(`http://127.0.0.1:${port}/api/v1/projects/proj-a/runs/${runA.id}`, { headers });
  assert.equal(okA.status, 200);
  const deniedB = await fetch(`http://127.0.0.1:${port}/api/v1/projects/proj-b/runs/${runB.id}`, { headers });
  assert.equal(deniedB.status, 404);
});

test('P0-3: live reload of HARNESS_API_IDENTITIES_FILE revokes removed tokens without restarting API', { timeout: 15_000 }, async t => {
  const dir = temp(t);
  seed(dir);
  const project = await formalProject(dir, 'svc-tok');
  const grantsFile = join(dir, 'grants.json');
  const idsFile = join(dir, 'ids.json');
  await writeFile(grantsFile, JSON.stringify({ bookstore: ['agent'] }));
  await writeFile(idsFile, JSON.stringify([
    { token: 'live-tok', subject_id: 'owner', subject_type: 'user', project_ids: ['bookstore'], scopes: ['runs:read'] },
  ]));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/api/main.mjs', import.meta.url))], {
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1',
      HARNESS_SQLITE_PATH: join(dir, 'live.sqlite'),
      HARNESS_CHECKPOINT_KEY: randomBytes(32).toString('hex'),
      HARNESS_SERVICE_TOKEN: 'svc-tok',
      PROJECT_SERVICE_BASE_URL: project.baseUrl,
      HARNESS_PROJECT_GRANTS_FILE: grantsFile,
      HARNESS_API_IDENTITIES_FILE: idsFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  own(dir, async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  const [firstLine] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
  const { port } = JSON.parse(firstLine);
  lines.close();

  const res1 = await fetch(`http://127.0.0.1:${port}/api/v1/projects/bookstore/runs?task_id=t2`, {
    headers: { Authorization: 'Bearer live-tok' },
  });
  assert.equal(res1.status, 200);

  // Revoke token on disk (changing size and mtime)
  await new Promise(r => setTimeout(r, 30));
  await writeFile(idsFile, JSON.stringify([
    { token: 'rotated-tok-longer', subject_id: 'owner', subject_type: 'user', project_ids: ['bookstore'], scopes: ['runs:read'] },
  ]));
  const res2 = await fetch(`http://127.0.0.1:${port}/api/v1/projects/bookstore/runs?task_id=t2`, {
    headers: { Authorization: 'Bearer live-tok' },
  });
  assert.equal(res2.status, 401);
  const res3 = await fetch(`http://127.0.0.1:${port}/api/v1/projects/bookstore/runs?task_id=t2`, {
    headers: { Authorization: 'Bearer rotated-tok-longer' },
  });
  assert.equal(res3.status, 200);
});

test('P0-6a: internal_only blocks internal hostname resolving to public IP before fetch is called', async () => {
  let fetchCalls = 0;
  const router = createProviderRouter({
    routes: [{ id: 'corp', zone: 'internal', dialect: 'intranet-chat', model: 'qwen', endpoint: 'http://llm.corp.internal' }],
    allowedInternalHosts: ['llm.corp.internal'],
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => {
      fetchCalls++;
      return new Response('{}', { status: 200 });
    },
  });
  const { adapter } = router.resolve({ runInput: makeRunInput({ route_id: 'corp', route_policy: 'internal_only' }) });
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [] })) {
      // consume
    }
  }, err => err.code === 'ROUTE_DENIED' && err.status === 403);
  assert.equal(fetchCalls, 0);
});

test('P0-6b: ProjectPort sanitizes upstream error body and never leaks secrets into model messages', async () => {
  const secretLeak = 'SECRET_SIGNED_URL=https://s3.internal/private?token=supersecret';
  const client = createProjectHttpClient({
    baseUrl: 'http://127.0.0.1:9999',
    serviceToken: 'svc',
    fetchImpl: async () => new Response(JSON.stringify({ code: 'NOT_FOUND', message: secretLeak }), {
      status: 404, headers: { 'content-type': 'application/json' },
    }),
  });
  await assert.rejects(() => client.json('/api/v1/projects/bookstore/tasks'), err => {
    assert.equal(err.code, 'NOT_FOUND');
    assert.ok(!err.message.includes('supersecret'), 'ProjectPort must not echo raw upstream message');
    return true;
  });

  // Also verify tool-loop does not echo arbitrary exception text into model tool message
  let seenToolMessage;
  const provider = createReplayProvider({
    turns: [
      [
        { type: 'tool_call', call_id: 'r1', name: 'read_input', complete: true, arguments_json: '{"version_id":"outline"}' },
        { type: 'stop', finish_reason: 'tool_calls' },
      ],
      request => {
        seenToolMessage = request.messages.find(m => m.role === 'tool' && m.call_id === 'r1')?.content;
        return [
          { type: 'tool_call', call_id: 'w1', name: 'write_draft', complete: true, arguments_json: '{"logical_key":"m","filename":"a.md","content":"ok"}' },
          { type: 'tool_call', call_id: 'f1', name: 'finish', complete: true, arguments_json: '{"summary":"done","draft_keys":["m"]}' },
          { type: 'stop', finish_reason: 'tool_calls' },
        ];
      },
    ],
  });
  const outcome = await runToolLoop({
    runInput: makeRunInput(),
    provider,
    toolRegistry: createToolRegistry(),
    projectPort: {
      async readVersion() {
        throw Object.assign(new Error(secretLeak), { code: 'NOT_FOUND', status: 404 });
      },
    },
  });
  assert.equal(outcome.outcome, 'finished');
  assert.ok(seenToolMessage);
  assert.ok(!seenToolMessage.includes('supersecret'), 'Raw exception text must never enter model context');
});

test('P1-B1: definitive revoke failure (task_not_found) converges cleanly instead of infinite retry_wait', async t => {
  const dir = temp(t);
  seed(dir);
  const store = await openSQLite(join(dir, 'revoke.sqlite'));
  own(dir, () => store.close());
  let revokeCalls = 0;
  const { port } = fixturePort(dir);
  const wrapped = {
    ...port,
    async revoke() {
      revokeCalls++;
      throw Object.assign(new RunError('task_not_found', 404), { definitive: true });
    },
  };
  const service = new RunService(store);
  const [ready] = (await wrapped.listReady('bookstore', { limit: 10 })).items;
  const run = await store.enqueue(ready, 60_000);
  await service.cancel('bookstore', run.id, { actorId: 'owner', idempotencyKey: 'c1' });
  const worker = new Worker({ store, project: wrapped, routes: routes() });
  assert.equal(await worker.once(), true);
  const after = await store.get('bookstore', run.id);
  assert.equal(after.state, 'cancelled');
  assert.equal(revokeCalls, 1);
  // Active-run unique index must be free so a new dispatch can enqueue
  const next = await store.enqueue({ ...ready, dispatch_key: 'd-next' }, 60_000);
  assert.ok(next?.id && next.id !== run.id);
});

test('P1-B2: formal assignment 404 maps to project_assignment_changed and reconciles waiting_user run', async t => {
  const dir = temp(t);
  const store = await openSQLite(join(dir, 'reconcile.sqlite'));
  own(dir, () => store.close());
  const httpPort = createHttpProjectAdapter({
    baseUrl: 'http://127.0.0.1:9999',
    serviceToken: 'svc',
    grants: { bookstore: ['agent'] },
    fetchImpl: async url => {
      if (String(url).includes('/harness-control/assignment')) {
        return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'gone' }), {
          status: 404, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const input = {
    project_id: 'bookstore', task_id: 't2', dispatch_key: 'd1', task_rev: 1,
    owner_id: 'owner', agent_id: 'agent', route_id: 'demo-template', title: 'T', acceptance: 'ok', input_manifest: [],
  };
  await assert.rejects(() => httpPort.inspect({ input, runId: 'r1', workerFence: 1 }), err =>
    err.code === 'project_assignment_changed' && err.definitive === true);

  const run = await store.enqueue(input, 60_000);
  await store.mutate(run.id, {}, current => {
    current.state = 'waiting_user';
    current.runtime.question = 'hi';
  });
  const scheduler = new Scheduler({ store, project: httpPort, routes: routes() });
  await scheduler.reconcile();
  const updated = await store.get('bookstore', run.id);
  assert.equal(updated.runtime.stop?.state, 'failed');
  assert.equal(updated.runtime.stop?.code, 'project_assignment_changed');
  assert.equal(updated.state, 'queued');
});

test('P1-B3: expired upload ticket (upload_not_found) opens a fresh upload generation and succeeds', async t => {
  const dir = temp(t);
  seed(dir);
  const store = await openSQLite(join(dir, 'upload.sqlite'));
  own(dir, () => store.close());
  const { port } = fixturePort(dir);
  let beginCount = 0;
  let failedOnce = false;
  const flakyPort = {
    ...port,
    async beginUpload(ctx, value) {
      beginCount++;
      return port.beginUpload(ctx, value);
    },
    async putArtifact(ctx, value) {
      if (!failedOnce) {
        failedOnce = true;
        throw Object.assign(new RunError('upload_not_found', 404), { definitive: true });
      }
      return port.putArtifact(ctx, value);
    },
  };
  await new Scheduler({ store, project: flakyPort, routes: routes() }).scan();
  const worker = new Worker({ store, project: flakyPort, routes: routes() });
  assert.equal(await worker.once(), true);
  const [run] = await store.list('bookstore', 't2');
  assert.equal(run.state, 'succeeded');
  assert.equal(beginCount, 2, 'must open a second upload generation after upload_not_found');
});

test('P1-B8: intranet-openai-chat sends stream_options.include_usage and preserves reasoning_content', async t => {
  const requests = [];
  const endpoint = await serve(temp(t), (_req, _url, raw, send) => {
    const body = JSON.parse(raw);
    requests.push(body);
    if (requests.length === 1) {
      send(200, {
        choices: [{
          message: {
            role: 'assistant', content: null, reasoning_content: 'chain-of-thought-turn-1',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_input', arguments: '{"version_id":"outline"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    } else {
      send(200, {
        choices: [{
          message: {
            role: 'assistant', content: null,
            tool_calls: [
              { id: 'w1', type: 'function', function: { name: 'write_draft', arguments: '{"logical_key":"m","filename":"a.md","content":"ok"}' } },
              { id: 'f1', type: 'function', function: { name: 'finish', arguments: '{"summary":"ok","draft_keys":["m"]}' } },
            ],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      });
    }
  });
  const adapter = createIntranetChatAdapter({
    route: { id: 'ds', zone: 'internal', dialect: 'intranet-chat', model: 'deepseek', endpoint, capabilities: { streaming: true, tools: true, reasoning_content: true } },
  });
  const outcome = await runToolLoop({
    runInput: makeRunInput({ route_id: 'ds' }),
    provider: adapter,
    toolRegistry: createToolRegistry(),
    projectPort: { async readVersion() { return { version_id: 'outline', content: Buffer.from('source') }; } },
  });
  assert.equal(outcome.outcome, 'finished');
  assert.deepEqual(requests[0].stream_options, { include_usage: true });
  const assistantTurn1 = requests[1].messages.find(m => m.role === 'assistant');
  assert.equal(assistantTurn1.reasoning_content, 'chain-of-thought-turn-1');
});

test('P1-B10: tampered blob fails SHA-256 verification on both Demo and HTTP adapters', async t => {
  const dir = temp(t);
  const state = seed(dir);
  const outlineHash = state.projects.bookstore.files[0].hash;
  // Tamper with blob on disk
  await writeFile(join(dir, outlineHash + '.blob'), Buffer.from('TAMPERED BYTES'));
  const { port } = fixturePort(dir);
  const [ready] = (await port.listReady('bookstore', { limit: 10 })).items;
  const lease = await port.claim({ input: ready, runId: 'r1', workerFence: 1, operationKey: hash('op1'), signature: hash('sig1') });
  assert.throws(() => port.readVersion({ input: ready, runId: 'r1', workerFence: 1, lease }, 'outline'),
    err => err.code === 'version_digest_mismatch');

  // HTTP adapter without X-File-Sha256 header still verifies against manifest sha256
  const httpPort = createHttpProjectAdapter({
    baseUrl: 'http://127.0.0.1:9999',
    serviceToken: 'svc',
    grants: { bookstore: ['agent'] },
    fetchImpl: async url => {
      if (String(url).includes('/harness-control/lease')) {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(Buffer.from('CORRUPT'), { status: 200 });
    },
  });
  await assert.rejects(() => httpPort.readVersion({
    input: {
      project_id: 'bookstore', task_id: 't2', dispatch_key: 'd1', task_rev: 1,
      owner_id: 'owner', agent_id: 'agent',
      input_manifest: [{ version_id: 'outline', sha256: outlineHash }],
    },
    runId: 'r1', workerFence: 1, lease,
  }, 'outline'), err => err.code === 'version_digest_mismatch');
});

test('P1-B11a: SQLite migrates legacy plaintext steps rows cleanly when checkpointKey is enabled', async t => {
  const filename = join(temp(t), 'legacy-steps.sqlite');
  const old = new DatabaseSync(filename);
  try {
    old.exec(await readFile(new URL('../migrations/001-runtime.sql', import.meta.url), 'utf8'));
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1)');
    old.exec(`INSERT INTO runs (id, project_id, task_id, spec_rev, dispatch_key, owner_id, agent_id, route_id,
      state, next_attempt_at, deadline, created_at, updated_at, input, runtime)
      VALUES ('r1','p1','t1',1,'d1','o1','a1','local','waiting_user',0,9999999999999,0,0,'{}','{}')`);
    old.prepare('INSERT INTO steps VALUES (?,?,?,?,?,?)')
      .run('r1', 1, 'checkpoint', JSON.stringify({ messages: [] }), JSON.stringify({ turn: 1 }), Date.now());
  } finally {
    old.close();
  }
  const store = await openSQLite(filename, { checkpointKey: 'cd'.repeat(32) });
  try {
    const checkpoint = await store.mutate('r1', {}, (_run, tx) => tx.checkpoint());
    assert.deepEqual(checkpoint, { messages: [] });
  } finally {
    await store.close();
  }
});

test('P1-B11b: demo-port listReady paginates a_b, a-b, a0 without skipping any task', async t => {
  const dir = temp(t);
  const state = seed(dir);
  const baseTask = state.projects.bookstore.tasks[1];
  state.projects.bookstore.tasks = [
    state.projects.bookstore.tasks[0],
    { ...baseTask, id: 'a_b' },
    { ...baseTask, id: 'a-b' },
    { ...baseTask, id: 'a0' },
  ];
  writeState(dir, state);
  const { port } = fixturePort(dir);
  const seen = [];
  let cursor;
  do {
    const page = port.listReady('bookstore', { cursor, limit: 1 });
    seen.push(...page.items.map(i => i.task_id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen.sort(), ['a-b', 'a0', 'a_b']);
});

test('P1-E1 & P0-5 & P1-E3: ReadBuffer 1 MiB cap, plugin/sandbox IPC authToken enforcement, and deployment internal_only MCP guard', async t => {
  // P1-E1: ReadBuffer maxBufferSize is 1 MiB (not 10 MiB default)
  const transport = new IsolatedStdioTransport({ command: process.execPath, args: ['-v'], cwd: process.cwd(), env: {} });
  assert.throws(() => transport.buffer.append(Buffer.alloc(1024 * 1024 + 16, 0x61)), /maximum|size|exceed|limit/i);

  // P0-5: Plugin host rejects missing/wrong authToken with 401 and accepts valid token
  const dir = temp(t);
  const scratch = join(dir, 'plug');
  await mkdir(scratch);
  const host = await createPluginHost(parsePluginHostConfig({ mcp: [], commands: [] }), {
    workspaceRoot: scratch, authToken: 'secret-plugin-ipc',
  });
  const pluginSock = process.platform === 'win32'
    ? '\\\\.\\pipe\\neral-plug-auth-' + randomBytes(6).toString('hex')
    : join(dir, 'plug.sock');
  await listenPrivateSocket(host, pluginSock);
  own(dir, () => new Promise(resolve => { host.close(resolve); host.closeAllConnections(); }));
  const badClient = createLocalPluginClient(pluginSock, { authToken: 'wrong' });
  const goodClient = createLocalPluginClient(pluginSock, { authToken: 'secret-plugin-ipc' });
  await assert.rejects(() => badClient.ready(), err => err.status === 401);
  assert.equal(await goodClient.ready(), true);

  // P0-5: Sandbox server rejects missing/wrong authToken with 401 and accepts valid token
  const sbServer = createToolSandboxServer({ authToken: 'secret-sandbox-ipc' });
  const sbSock = process.platform === 'win32'
    ? '\\\\.\\pipe\\neral-sb-auth-' + randomBytes(6).toString('hex')
    : join(dir, 'sb.sock');
  await listenPrivateSocket(sbServer, sbSock);
  own(dir, () => new Promise(resolve => { sbServer.close(resolve); sbServer.closeAllConnections(); }));
  const badSb = createSocketToolSandbox(sbSock, { authToken: 'wrong' });
  const goodSb = createSocketToolSandbox(sbSock, { authToken: 'secret-sandbox-ipc' });
  await assert.rejects(() => badSb.run('ask_user', { question: 'hi' }), err => err.status === 401);
  const okSb = await goodSb.run('ask_user', { question: 'hi' });
  assert.equal(okSb.action, 'waiting_user');

  // P1-E3: Deployment defaultRoutePolicy='internal_only' blocks cloud remote MCP even if task claims cloud_allowed
  const runtime = createPluginRuntime({
    config: {
      mcp: [{
        id: 'ext', transport: 'streamable_http', url: 'https://mcp.example.com/rpc',
        zone: 'cloud', tools: ['search'], projectIds: ['bookstore'],
      }],
      commands: [],
      skills: [],
    },
    defaultRoutePolicy: 'internal_only',
  });
  const granted = runtime.grantedNames({
    project_id: 'bookstore', agent_id: 'agent', policy: { route_policy: 'cloud_allowed', data_classification: 'internal' },
  });
  assert.deepEqual(granted, []);
});
