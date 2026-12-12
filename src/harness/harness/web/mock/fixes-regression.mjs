import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiProxy, upstreamConfig } from '../server.mjs';
import { createMockApi } from './api.mjs';
import { createRunHttpServer } from '../../src/api/run-http-server.mjs';
import { RunService } from '../../src/run-service.mjs';
import { createServiceIdentityValidator } from '../../src/security/policy.mjs';
import { openSQLite } from '../../src/store/run-store.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}

// 1. P0-7: HARNESS_UPSTREAM without API_UPSTREAM must fail startup (never silently mock)
{
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { ...process.env, PORT: '0', HARNESS_UPSTREAM: 'http://127.0.0.1:4320', API_UPSTREAM: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0, 'web/server.mjs must refuse to start when HARNESS_UPSTREAM is set without API_UPSTREAM');
  assert.match(stderr, /API_UPSTREAM/);
}

// 2. P1-F1: Proxy chunked PUT succeeds with 204 and forwards multiple Set-Cookie headers intact
{
  let receivedBody = Buffer.alloc(0);
  const upstream = http.createServer(async (req, res) => {
    if (req.method === 'PUT' && req.url === '/api/v1/projects/p1/uploads/u1/content') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      receivedBody = Buffer.concat(chunks);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/auth/dev-login') {
      res.setHeader('Set-Cookie', ['sid=abc; HttpOnly; Path=/', 'csrf=xyz; Path=/']);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  const upstreamUrl = await listen(upstream);

  // Also test proxying /runs/* directly to real Harness RunService HTTP server!
  const dir = mkdtempSync(join(tmpdir(), 'neral-web-proxy-'));
  const store = await openSQLite(join(dir, 'run.sqlite'));
  const runService = new RunService(store);
  const run = await store.enqueue({
    project_id: 'p1', task_id: 't1', dispatch_key: 'd1', task_rev: 1,
    owner_id: 'u1', agent_id: 'a1', route_id: 'demo-template', title: 'Proxy Run', acceptance: 'ok', input_manifest: [],
  }, 60_000);
  await store.mutate(run.id, {}, current => {
    current.state = 'waiting_user';
    current.step = 2;
    current.runtime.question = 'Confirm scope?';
  });
  const harnessApi = createRunHttpServer({
    runService,
    identityValidator: createServiceIdentityValidator([
      { token: 'tok1', subject_id: 'u1', subject_type: 'user', project_ids: ['p1'], scopes: ['runs:read', 'runs:write'] },
    ]),
  });
  const { port: harnessPort } = await harnessApi.start(0, '127.0.0.1');
  const harnessUrl = 'http://127.0.0.1:' + harnessPort;

  const proxyHandler = createApiProxy(upstreamUrl, harnessUrl);
  const proxyServer = http.createServer(async (req, res) => {
    await proxyHandler(req, res);
  });
  const proxyUrl = await listen(proxyServer);

  try {
    // 2a. Explicit chunked PUT using raw node:http (Transfer-Encoding: chunked)
    const putPayload = Buffer.from('chunk-one-and-chunk-two-你好世界');
    const putStatus = await new Promise((resolve, reject) => {
      const req = http.request(new URL('/api/v1/projects/p1/uploads/u1/content', proxyUrl), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' },
      }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.write(putPayload.subarray(0, 10));
      req.end(putPayload.subarray(10));
    });
    assert.equal(putStatus, 204, 'Chunked PUT through proxy must succeed with 204');
    assert.deepEqual(receivedBody, putPayload);

    // 2b. Multiple Set-Cookie headers preserved
    const loginRes = await fetch(proxyUrl + '/api/v1/auth/dev-login', { method: 'POST' });
    assert.equal(loginRes.status, 200);
    assert.deepEqual(loginRes.headers.getSetCookie(), ['sid=abc; HttpOnly; Path=/', 'csrf=xyz; Path=/']);

    // 2c. Proxy <-> Real Harness Run API (6-field Run, /detail, resume 200/409, cancel 202)
    const headers = { Authorization: 'Bearer tok1' };
    const runRes = await fetch(`${proxyUrl}/api/v1/projects/p1/runs/${run.id}`, { headers });
    assert.equal(runRes.status, 200);
    const runBody = await runRes.json();
    assert.deepEqual(Object.keys(runBody).sort(), ['id', 'route_id', 'state', 'step', 'task_id', 'task_rev']);
    assert.equal(runBody.state, 'waiting_user');

    const staleRes = await fetch(`${proxyUrl}/api/v1/projects/p1/runs/${run.id}/resume`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'k-stale' },
      body: JSON.stringify({ expected_step: 1, answer: 'yes' }),
    });
    assert.equal(staleRes.status, 409);

    const resumeRes = await fetch(`${proxyUrl}/api/v1/projects/p1/runs/${run.id}/resume`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'k-ok' },
      body: JSON.stringify({ expected_step: 2, answer: 'yes' }),
    });
    assert.equal(resumeRes.status, 200);
    assert.equal((await resumeRes.json()).state, 'queued');

    const cancelRes = await fetch(`${proxyUrl}/api/v1/projects/p1/runs/${run.id}/cancel`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'k-cancel' },
    });
    assert.equal(cancelRes.status, 202);
  } finally {
    await close(proxyServer);
    await close(upstream);
    await harnessApi.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// 3. P1-F14: Static security headers on real web/server.mjs process
{
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', API_UPSTREAM: '', HARNESS_UPSTREAM: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const [chunk] = await once(child.stdout, 'data');
    const url = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    const indexRes = await fetch(url + '/');
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(indexRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(indexRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  } finally {
    child.kill();
    await once(child, 'exit');
  }
}

// 4. P1-F8: Mock API concurrent PATCH /plan supersedes old job & cancel on completed run returns 202
{
  const server = http.createServer();
  const portUrl = await listen(server);
  const mock = createMockApi({ baseUrl: portUrl });
  server.on('request', async (req, res) => {
    if ((await mock.handle(req, res)) === false) res.writeHead(404).end();
  });
  try {
    const login = await fetch(portUrl + '/api/v1/auth/dev-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: '管理员' }),
    }).then(r => r.json());
    const auth = (key) => ({
      Authorization: 'Bearer ' + login.access_token,
      'Content-Type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
    });
    const { items: tasks } = await fetch(portUrl + '/api/v1/projects/p_report/tasks', { headers: auth() }).then(r => r.json());
    const t2 = tasks[1];
    const t3 = tasks[2];
    const headBefore = await fetch(portUrl + '/api/v1/projects/p_report/plan', { headers: auth() }).then(r => r.json());

    // Two concurrent PATCH /plan on different tasks with same base_plan_rev -> first must be superseded
    const job1 = await fetch(portUrl + '/api/v1/projects/p_report/plan', {
      method: 'PATCH', headers: auth('patch-1'),
      body: JSON.stringify({ base_plan_rev: headBefore.active_plan_rev, base_edit_seq: headBefore.edit_seq, reason: 'r1', ops: [{ op: 'edit', task_id: t2.id, fields: { points: 4 } }] }),
    }).then(r => r.json());
    const job2 = await fetch(portUrl + '/api/v1/projects/p_report/plan', {
      method: 'PATCH', headers: auth('patch-2'),
      body: JSON.stringify({ base_plan_rev: headBefore.active_plan_rev, base_edit_seq: headBefore.edit_seq, reason: 'r2', ops: [{ op: 'edit', task_id: t3.id, fields: { points: 6 } }] }),
    }).then(r => r.json());

    const j1Check = await fetch(portUrl + '/api/v1/projects/p_report/plan-jobs/' + job1.id, { headers: auth() }).then(r => r.json());
    assert.equal(j1Check.state, 'superseded', 'Prior queued plan job must be superseded');
    await new Promise(r => setTimeout(r, 1800));
    const j2Check = await fetch(portUrl + '/api/v1/projects/p_report/plan-jobs/' + job2.id, { headers: auth() }).then(r => r.json());
    assert.equal(j2Check.state, 'published');
    assert.equal(j2Check.published_rev, headBefore.active_plan_rev + 1, 'plan_rev must advance by 1, not 2');

    // Cancel on completed/cancelled run returns 202 (not 409)
    const { items: runs } = await fetch(`${portUrl}/api/v1/projects/p_report/runs?task_id=${t3.id}`, { headers: auth() }).then(r => r.json());
    if (runs.length) {
      const c1 = await fetch(`${portUrl}/api/v1/projects/p_report/runs/${runs[0].id}/cancel`, { method: 'POST', headers: auth('c-1') });
      assert.equal(c1.status, 202);
      const c2 = await fetch(`${portUrl}/api/v1/projects/p_report/runs/${runs[0].id}/cancel`, { method: 'POST', headers: auth('c-2') });
      assert.equal(c2.status, 202);
    }
  } finally {
    await close(server);
  }
}

// 5. P1-F2: Verify pure-JS SHA-256 and UUIDv4 fallbacks inside web/src/lib/crypto.ts
{
  const { sha256Hex, newKey } = await import('../src/lib/crypto.ts');
  const origCrypto = globalThis.crypto;
  // Simulate plain HTTP LAN context where crypto.subtle and crypto.randomUUID are undefined
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: origCrypto.getRandomValues.bind(origCrypto) },
  });
  try {
    for (const sample of ['', 'hello world', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), '独立书店读者调研报告 · 2026']) {
      const bytes = new TextEncoder().encode(sample);
      const expected = createHash('sha256').update(bytes).digest('hex');
      assert.equal(await sha256Hex(new Blob([bytes])), expected, 'pure-JS sha256 mismatch for length ' + bytes.length);
    }
    const id = newKey();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: origCrypto });
  }
}

// 6. P1-F7 & P2: Verify format.ts deriveSchedule cycle detection, invalid deadline safety, calendar date parsing, and 6-row month check
{
  const { deriveSchedule, diffDays, monthFirst, addDays, parseCalendarDate } = await import('../src/lib/format.ts');
  const members = [{ user_id: 'u1', username: 'A', position: '', skills: [], preferred_model: '', weekly_capacity_hours: 40, role: 'manager' }];
  const baseTask = (id, extra) => ({
    id, project_id: 'p1', task_rev: 1, title: id, state: 'ready', acceptance: 'ok',
    depends_on: [], owner_id: 'u1', agent_id: null, input_version_ids: [], points: 2,
    hold_reason: null, executor: 'mcp', effort_hours: 16, priority: 1, skills: [], required_tools: [],
    deadline: null, assignment_locked: false, ...extra,
  });
  const scheduled = deriveSchedule([
    baseTask('cyc1', { depends_on: ['cyc2'] }),
    baseTask('cyc2', { depends_on: ['cyc1'] }),
    baseTask('bad-date', { deadline: 'not-a-date' }),
    baseTask('after-bad', { depends_on: ['bad-date'] }),
    baseTask('overdue', { effort_hours: 40, deadline: '2026-05-02' }),
  ], members, '2026-05-01T00:00:00Z', 'u1');

  assert.equal(scheduled.find(i => i.task.id === 'cyc1')?.hasCycle, true);
  assert.equal(scheduled.find(i => i.task.id === 'cyc2')?.hasCycle, true);
  assert.equal(scheduled.find(i => i.task.id === 'bad-date')?.invalidDeadline, true);
  assert.equal(Number.isFinite(scheduled.find(i => i.task.id === 'after-bad')?.end.getTime()), true);
  assert.equal(scheduled.find(i => i.task.id === 'overdue')?.overdue, true);
  const parsedDate = parseCalendarDate('2026-05-01');
  assert.equal(parsedDate?.getFullYear(), 2026);
  assert.equal(parsedDate?.getMonth(), 4);
  assert.equal(parsedDate?.getDate(), 1);

  // MonthGrid row count check for August 2027 (31 days, starts on Sunday -> 6 rows, NOT 7)
  const aug2027 = monthFirst(new Date(2027, 7, 1));
  const offset = (aug2027.getDay() + 6) % 7;
  const gridStart = addDays(aug2027, -offset);
  const weeks = Math.ceil(diffDays(gridStart, monthFirst(aug2027, 1)) / 7);
  assert.equal(weeks, 6, '31-day Sunday-starting month must render 6 rows, not 7');
}

console.log('PASS all frontend proxy, security, crypto fallback, schedule, and mock regression checks.');

{
  const { projectGoal } = await import('../src/lib/home-intent.mjs');
  for (const question of ['如何新建项目？','请勿创建项目','创建项目需要什么','新项目的进展','讨论项目','/goalkeeper','新建项目时的注意事项']) {
    assert.equal(projectGoal(question), null, question);
  }
  for (const command of ['创建项目：周报','请帮我新建一个项目 周报','/goal 创建项目：周报','New project: 周报','/project 周报']) {
    assert.equal(projectGoal(command),'周报',command);
  }
  const {deriveSchedule,diffDays} = await import('../src/lib/format.ts');
  const tasks = ['u1','u1','u2','u3'].map((owner_id,i)=>({
    id:String(i),state:'ready',owner_id,effort_hours:i===0?24:8,depends_on:i===3?['1']:[]
  }));
  const [one,two,parallel,next] = deriveSchedule(tasks,[],'2026-12-12','u1');
  assert.equal(diffDays(one.end,two.start),1);
  assert.equal(diffDays(one.start,parallel.start),0);
  assert.equal(diffDays(two.end,next.start),1);
}
