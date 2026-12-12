import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDemoProjectAdapter } from '../src/project/demo-adapter.mjs';
import { createHttpProjectAdapter } from '../src/project/http-adapter.mjs';
import { own, demo, fixtureToken, seed, temp, until } from './fixtures.mjs';
import { formalProject, serve } from './fixtures/formal-project.mjs';

const contract = JSON.parse(await readFile(new URL('../../项目协作核心接口.openapi.json', import.meta.url), 'utf8'));
const runKeys = Object.keys(contract.components.schemas.Run.properties).sort();
const serviceToken = 'synthetic-project-service';
const actorToken = 'synthetic-run-operator';
const grant = { bookstore: ['agent'] };
const runRoot = '/api/v1/projects/bookstore/runs';

async function startProcess(dir, entry, env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const finished = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await finished;
    lines.close();
  };
  own(dir, stop);
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    finished.then(([code]) => { throw Error(entry + ' exited with ' + code + ' ' + stderr); }),
  ]);
  const logs = [];
  lines.on('line', line => logs.push(line));
  return { startup: JSON.parse(line), stop, logs };
}

const tool = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('merged API and Worker processes persist a human pause and complete delivery over formal HTTP', { timeout: 35_000 }, async t => {
  const dir = temp(t);
  seed(dir);
  const project = await formalProject(dir, serviceToken);
  const calls = [];
  const endpoint = await serve(dir, (_req, url, bytes, send) => {
    assert.equal(url.pathname, '/v1/chat/completions');
    const body = JSON.parse(bytes);
    calls.push(body);
    let tools;
    if (calls.length === 1) {
      tools = [tool('read', 'read_input', { version_id: 'outline' })];
    } else if (calls.length === 2) {
      assert.match(body.messages.find(msg => msg.tool_call_id === 'read').content, /合成访谈提纲/);
      tools = [tool('ask', 'ask_user', { question: '请确认交付主题' })];
    } else {
      assert.match(body.messages.find(msg => msg.tool_call_id === 'ask').content, /社区读者/);
      tools = [
        tool('write', 'write_draft', { logical_key: 'report', filename: 'report.md', content: '# 社区读者\n' }),
        tool('finish', 'finish', { summary: '观察记录完成', draft_keys: ['report'] }),
      ];
    }
    send(200, {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: tools }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });
  const files = [
    ['HARNESS_PROJECT_GRANTS_FILE', grant],
    ['HARNESS_API_IDENTITIES_FILE', [
      { token: actorToken, subject_id: 'owner', subject_type: 'user',
        project_ids: ['bookstore', 'other-bookstore'], scopes: ['runs:read', 'runs:write'] },
      { token: 'outsider', subject_id: 'outsider', subject_type: 'user', project_ids: ['unrelated'], scopes: ['runs:read'] },
    ]],
    ['HARNESS_ROUTES_FILE', [
      { id: 'demo-template', zone: 'internal', dialect: 'intranet-chat', model: 'synthetic',
        endpoint, capabilities: { streaming: false, tools: true } },
    ]],
  ];
  const env = {
    PORT: '0', HOST: '127.0.0.1', HARNESS_SQLITE_PATH: join(dir, 'runtime.sqlite'),
    HARNESS_CHECKPOINT_KEY: randomBytes(32).toString('hex'), HARNESS_SERVICE_TOKEN: serviceToken,
    PROJECT_SERVICE_BASE_URL: project.baseUrl, HARNESS_DEFAULT_ROUTE_ID: 'demo-template',
    HARNESS_SANDBOX_SOCKET: process.platform === 'win32'
      ? '\\\\.\\pipe\\neral-tool-test-' + randomBytes(8).toString('hex') : join(dir, 'tools.sock'),
    HARNESS_DEFAULT_ROUTE_POLICY: 'internal_only',
  };
  await Promise.all(files.map(async ([key, value]) => {
    env[key] = join(dir, key + '.json');
    await writeFile(env[key], JSON.stringify(value));
  }));
  const sandbox = await startProcess(dir, '../src/sandbox/main.mjs', { HARNESS_SANDBOX_SOCKET: env.HARNESS_SANDBOX_SOCKET });
  assert.equal(sandbox.startup.stage, 'tool_sandbox_ready');
  const api = await startProcess(dir, '../src/api/main.mjs', env);
  const address = 'http://127.0.0.1:' + api.startup.port;
  const request = async (path, { method = 'GET', body, key, token = actorToken, status = 200 } = {}) => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    if (key) headers['Idempotency-Key'] = key;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(address + path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const value = await res.json();
    assert.equal(res.status, status, path + ' ' + JSON.stringify(value));
    return value;
  };
  assert.equal((await request('/healthz')).ok, true);
  assert.equal((await request('/readyz')).ok, true);
  const worker = await startProcess(dir, '../src/worker-main.mjs', env);
  assert.equal(worker.startup.stage, 'worker_started');
  const waiting = await until(async () => {
    const { items } = await request(runRoot + '?task_id=t2');
    if (['failed', 'cancelled', 'retry_wait'].includes(items[0]?.state)) {
      assert.fail(JSON.stringify({ run: await request(runRoot + '/' + items[0].id + '/detail'),
        requests: project.requests }));
    }
    return items[0]?.state === 'waiting_user' && items[0];
  }, 12000).catch(error => {
    throw Error(error.message + '\nWorker: ' + JSON.stringify(worker.logs) + '\nProject: ' + JSON.stringify(project.requests));
  });
  assert.deepEqual(Object.keys(waiting).sort(), runKeys);
  const path = runRoot + '/' + waiting.id;
  const detail = await request(path + '/detail');
  assert.equal(detail.question, '请确认交付主题');
  assert.equal((await request(path, { token: null, status: 401 })).code, 'UNAUTHORIZED');
  assert.equal((await request(path, { token: 'outsider', status: 403 })).code, 'FORBIDDEN');
  assert.equal((await request(path.replace('bookstore', 'other-bookstore'), { status: 404 })).code, 'NOT_FOUND');
  const answer = { expected_step: waiting.step, answer: '社区读者' };
  assert.equal((await request(path + '/resume', {
    method: 'POST', key: 'invalid', body: { ...answer, expected_step: -1 }, status: 422,
  })).code, 'VALIDATION_ERROR');
  assert.equal((await request(path + '/resume', {
    method: 'POST', key: 'stale', body: { ...answer, expected_step: waiting.step - 1 }, status: 409,
  })).code, 'STALE_STEP');
  await worker.stop();
  const resume = { method: 'POST', key: 'answer', body: answer };
  const resumed = await request(path + '/resume', resume);
  assert.equal(resumed.state, 'queued');
  assert.deepEqual(await request(path + '/resume', resume), resumed);
  assert.equal((await request(path + '/resume', {
    ...resume, status: 409, body: { ...answer, answer: '变化' },
  })).code, 'KEY_REUSED');
  await startProcess(dir, '../src/worker-main.mjs', env);
  await until(async () => (await request(path)).state === 'succeeded', 12000);
  const complete = await request(path + '/detail');
  assert.equal(calls.length, 3);
  assert.ok(complete.delivery.submission_id);
  assert.deepEqual(Object.keys(complete.run).sort(), runKeys);
  assert.equal(project.state().projects.bookstore.tasks.find(task => task.id === 't2').status, 'review');
  assert.deepEqual(complete.delivery.file_version_ids, ['version-0']);
  const cancel = await request(path + '/cancel', { method: 'POST', key: 'cancel', status: 202 });
  assert.equal(cancel.state, 'succeeded');
  assert.deepEqual((await request(path + '/detail')).delivery, complete.delivery);
  assert.deepEqual(project.requests.filter(item => item.method === 'POST' && item.path.endsWith('/submissions')).length, 1);
});

test('Demo versions each file on resubmission and hands off the full accepted submission', { timeout: 35_000 }, async t => {
  const dir = temp(t);
  seed(dir);
  let submission = 0;
  let downstreamInputs;
  let downstreamContents;
  const endpoint = await serve(dir, (_req, _url, raw, send) => {
    const { messages } = JSON.parse(raw);
    const { title, input_manifest } = JSON.parse(messages.find(message => message.role === 'system').content);
    const results = messages.filter(message => message.role === 'tool');
    const draft = (key, filename, content) => tool(key, 'write_draft', { logical_key: key, filename, content });
    const finish = keys => tool('finish', 'finish', { summary: '合成交付', draft_keys: keys });
    let calls;
    if (title === '合成任务 t2') {
      if (results.length) {
        calls = [finish(submission === 1 ? ['patch', 'checks'] : ['checks', 'patch'])];
      } else {
        submission++;
        calls = [draft('patch', 'changes.patch', 'patch ' + submission), draft('checks', 'checks.json', 'checks ' + submission)];
      }
    } else {
      downstreamInputs = input_manifest.map(({ version_id }) => version_id);
      if (results.length) {
        downstreamContents = results.map(result => result.content);
        calls = [draft('handoff', 'handoff.md', '已检查前置交付'), finish(['handoff'])];
      } else {
        calls = downstreamInputs.map((version_id, index) => tool('read-' + index, 'read_input', { version_id }));
      }
    }
    send(200, {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });
  const routesFile = join(dir, 'routes.json');
  await writeFile(routesFile, JSON.stringify([{
    id: 'local-files', zone: 'internal', dialect: 'intranet-chat', model: 'synthetic', endpoint,
    capabilities: { streaming: false, tools: true },
  }]));
  const app = await demo(t, dir, { DEMO_HARNESS_ROUTES_FILE: routesFile, DEMO_HARNESS_ROUTE_ID: 'local-files' });
  const action = (op, task, status) => app.request('/api/action', { op, pid: 'bookstore', tid: task.id, rev: task.rev }, status);
  const review = (id, fileCount) => until(async () => {
    const project = await app.project();
    const task = project.tasks.find(item => item.id === id);
    return task.status === 'review' && task.outputs.length === fileCount && { project, task };
  }, 12000);

  await action('start', (await app.project()).tasks[1]);
  const first = await review('t2', 2);
  assert.deepEqual(first.task.latestOutputVersionIds, first.task.outputs);
  await action('start', first.project.tasks[2], 409);
  await action('return', first.task);
  const returned = (await app.project()).tasks[1];
  assert.deepEqual(returned.latestOutputVersionIds, first.task.outputs);
  await action('start', returned);
  const second = await review('t2', 4);
  assert.deepEqual(second.task.latestOutputVersionIds, second.task.outputs.slice(-2));
  const deliverables = (project, ids) => ids.map(id => project.files.find(file => file.id === id));
  const old = deliverables(first.project, first.task.outputs);
  const fresh = deliverables(second.project, second.task.latestOutputVersionIds);
  assert.deepEqual(fresh.map(file => file.name), ['checks.json', 'changes.patch']);
  assert.notEqual(fresh[0].group, fresh[1].group);
  for (const file of fresh) {
    const previous = old.find(item => item.name === file.name);
    assert.equal(file.group, previous.group);
    assert.equal(file.base, previous.id);
    assert.equal(file.n, 2);
    const label = file.name === 'changes.patch' ? 'patch' : 'checks';
    assert.equal(await app.request('/api/download?p=bookstore&f=' + previous.id), label + ' 1');
    assert.equal(await app.request('/api/download?p=bookstore&f=' + file.id), label + ' 2');
  }

  await action('accept', second.task);
  await action('start', (await app.project()).tasks[2]);
  await review('t3', 1);
  assert.deepEqual(downstreamInputs, ['outline', ...second.task.latestOutputVersionIds]);
  assert.equal(downstreamContents.length, 3);
  assert.match(downstreamContents[1], /checks 2/);
  assert.match(downstreamContents[2], /patch 2/);
});

test('Demo adapter is scoped and the workbench reads the persisted Run projection', { timeout: 15_000 }, async t => {
  const dir = temp(t);
  seed(dir);
  const routesFile = join(dir, 'demo-routes.json');
  await writeFile(routesFile, JSON.stringify([{ id: 'configured-template', zone: 'internal', dialect: 'template' }]));
  const app = await demo(t, dir, { HARNESS_SERVICE_TOKEN: serviceToken,
    HARNESS_ALLOWED_PROJECTS: 'bookstore', HARNESS_ALLOWED_AGENTS: 'agent',
    DEMO_HARNESS_ROUTES_FILE: routesFile, DEMO_HARNESS_ROUTE_ID: 'configured-template' });
  const adapter = createDemoProjectAdapter({ baseUrl: app.url, serviceToken });
  assert.deepEqual(await adapter.listProjects(), ['bookstore']);
  await assert.rejects(adapter.listReady('foreign'), { status: 403 });
  await assert.rejects(createDemoProjectAdapter({ baseUrl: app.url, serviceToken: 'bad' }).listProjects(), { status: 401 });
  await app.request('/api/action', { op: 'start', pid: 'bookstore', tid: 't2', rev: 1 });
  const task = await until(async () => {
    const current = (await app.project()).tasks.find(item => item.id === 't2');
    return current.status === 'review' && current;
  });
  const headers = { Authorization: 'Bearer ' + fixtureToken };
  const res = await fetch(app.url + runRoot + '/' + task.harnessRunId + '/detail', { headers });
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.equal(detail.run.route_id, 'configured-template');
  assert.deepEqual(detail.delivery.file_version_ids, task.outputs);
});

test('missing shared control handshake and receipt support are never treated as authoritative', async () => {
  const fetchImpl = async () => new Response('missing', { status: 404 });
  const port = createHttpProjectAdapter({ baseUrl: 'http://127.0.0.1', serviceToken, grants: grant, fetchImpl });
  await assert.rejects(port.ready(), { status: 404 });
  const input = { project_id: 'bookstore', task_id: 't2', agent_id: 'agent' };
  assert.deepEqual(await port.lookupReceipt({ input, operationKey: 'key' }, 'submit'), { status: 'unknown' });
  await assert.rejects(port.readVersion({ input: { ...input, project_id: 'foreign' } }, 'outline'), { status: 403 });
});
