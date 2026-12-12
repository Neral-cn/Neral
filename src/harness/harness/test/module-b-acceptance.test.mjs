import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { backup, DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConversationHttpHandler } from '../src/api/conversation-http.mjs';
import { createRunHttpServer } from '../src/api/run-http-server.mjs';
import { hash } from '../src/domain/run.mjs';
import { configurePlugins } from '../src/plugins/bootstrap.mjs';
import { createHttpProjectAdapter } from '../src/project/http-adapter.mjs';
import { createRuntimeRoutes } from '../src/providers/runtime-routes.mjs';
import { parseApprovalAnswer, runToolLoop } from '../src/providers/tool-loop.mjs';
import { createReplayProvider } from '../src/providers/replay.mjs';
import { RunService } from '../src/run-service.mjs';
import { parse as parseYaml } from 'yaml';
import { Scheduler } from '../src/scheduler.mjs';
import { createServiceIdentityValidator, hasProjectRole, hasProjectScope } from '../src/security/policy.mjs';
import { openSQLite } from '../src/store/run-store.mjs';
import { Worker } from '../src/worker.mjs';
import { createApiProxy } from '../web/server.mjs';
import { workbenchBrowse, workbenchBrowserAction } from '../web/workbench-browser.mjs';
import { own, temp, until } from './fixtures.mjs';
import { serve } from './fixtures/formal-project.mjs';

const toolCall = (id, name, args) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});

function chatReply(tools, usage = { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 }) {
  return {
    choices: [{ message: { role: 'assistant', content: null, tool_calls: tools }, finish_reason: 'tool_calls' }],
    usage,
  };
}

async function startChildProcess(dir, entry, env) {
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
  const [firstLine] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
    finished.then(([code]) => { throw new Error(entry + ' exited early with ' + code + ': ' + stderr); }),
  ]);
  const logs = [firstLine];
  lines.on('line', line => logs.push(line));
  return { startup: JSON.parse(firstLine), stop, logs, stderr: () => stderr };
}

/**
 * Full-featured formal project HTTP server fixture for Module B acceptance and A/B joint verification.
 * Supports multi-project isolation, file versioning, idempotent 3-step upload & submission receipts,
 * role-gated human reviews (accept/return), progress calculation, and paired backup snapshotting.
 */
async function createFormalProjectServer(dir, {
  serviceToken,
  userTokens = {},
  initialProjects = {},
  missingVersions = new Set(),
  missingErrorBody = null,
}) {
  const blobDir = join(dir, 'project-blobs');
  mkdirSync(blobDir, { recursive: true });
  const projects = structuredClone(initialProjects);
  for (const project of Object.values(projects)) {
    project.files ??= {};
    project.uploads ??= {};
    project.receipts ??= {};
    project.submissions ??= [];
    project.leases ??= {};
    project.revoked ??= {};
    for (const file of Object.values(project.files)) {
      if (file.text !== undefined) {
        const bytes = Buffer.from(file.text, 'utf8');
        file.sha256 = hash(bytes);
        file.size = bytes.length;
        writeFileSync(join(blobDir, file.sha256 + '.blob'), bytes);
        delete file.text;
      }
    }
  }
  const requests = [];
  let versionCounter = 0;

  const baseUrl = await serve(dir, async (req, url, raw, send) => {
    const { method } = req;
    const pathname = url.pathname;
    requests.push({ method, path: pathname });
    const auth = req.headers.authorization ?? '';
    const isService = auth === 'Bearer ' + serviceToken;
    const userEntry = !isService && auth.startsWith('Bearer ') ? userTokens[auth.slice(7)] : null;
    if (!isService && !userEntry) return send(401, { code: 'UNAUTHORIZED', message: 'Invalid token' });

    if (method === 'GET' && pathname === '/api/v1/harness-capabilities') {
      return send(200, { runtime_control: 1 });
    }

    const match = /^\/api\/v1\/projects\/([^/]+)\/(.+)$/.exec(pathname);
    if (!match) return send(404, { code: 'NOT_FOUND', message: 'Not found' });
    const projectId = decodeURIComponent(match[1]);
    const restPath = match[2];
    const segments = restPath.split('/');
    const project = projects[projectId];
    if (!project) return send(404, { code: 'NOT_FOUND', message: 'Project not found' });

    if (userEntry && !userEntry.projects.includes(projectId)) {
      return send(403, { code: 'FORBIDDEN', message: 'Cross-project access denied' });
    }

    const body = () => (raw.length ? JSON.parse(raw.toString('utf8')) : {});
    const ctxHeader = req.headers['x-harness-context'];
    const info = ctxHeader ? JSON.parse(Buffer.from(ctxHeader, 'base64url').toString('utf8')) : null;
    const idempKey = req.headers['idempotency-key'];

    if (method === 'GET' && restPath === 'progress') {
      const activeTasks = project.tasks.filter(t => t.state !== 'cancelled');
      const total = activeTasks.reduce((sum, t) => sum + (t.points ?? 1), 0);
      const accepted = activeTasks.filter(t => t.state === 'accepted').reduce((sum, t) => sum + (t.points ?? 1), 0);
      return send(200, {
        accepted_points: accepted, total_points: total,
        percent: total ? Math.round((accepted / total) * 1000) / 10 : null,
      });
    }

    if (method === 'GET' && restPath === 'tasks') {
      const stateFilter = url.searchParams.get('state');
      const items = project.tasks
        .filter(t => !stateFilter || t.state === stateFilter)
        .map(t => ({
          ...t,
          project_id: projectId,
          input_manifest: t.input_version_ids.map(version_id => {
            const f = project.files[version_id];
            return {
              version_id, project_id: projectId,
              name: f?.name ?? version_id,
              sha256: f?.sha256 ?? null,
              size: f?.size ?? null,
            };
          }),
        }));
      return send(200, { items, next_cursor: null });
    }

    if (segments[0] === 'file-versions' && segments[2] === 'content' && method === 'GET') {
      const versionId = decodeURIComponent(segments[1]);
      if (missingVersions.has(versionId)) {
        return send(404, missingErrorBody ?? { code: 'NOT_FOUND', message: 'Version missing' });
      }
      const file = project.files[versionId];
      if (!file) return send(404, { code: 'NOT_FOUND', message: 'Version not found' });
      const bytes = readFileSync(join(blobDir, file.sha256 + '.blob'));
      return send(200, bytes);
    }

    if (segments[0] === 'uploads') {
      const uploadId = segments[1] ? decodeURIComponent(segments[1]) : null;
      const action = segments[2];
      if (!uploadId && method === 'POST') {
        const key = 'beginUpload:' + idempKey;
        if (project.receipts[key]) return send(201, project.receipts[key].receipt);
        const { name, category, size_bytes, sha256 } = body();
        const id = 'up-' + randomUUID().slice(0, 8);
        project.uploads[id] = { id, name, category, size_bytes, sha256, put: false };
        const receipt = { upload_id: id, expires_at: new Date(Date.now() + 60_000).toISOString() };
        project.receipts[key] = { operation: 'beginUpload', signature: info?.signature, receipt };
        return send(201, receipt);
      }
      if (uploadId && action === 'content' && method === 'PUT') {
        const upload = project.uploads[uploadId];
        if (!upload) return send(404, { code: 'NOT_FOUND', message: 'Upload not found' });
        const actualSha = hash(raw);
        if (actualSha !== upload.sha256 || raw.length !== upload.size_bytes) {
          return send(422, { code: 'CHECKSUM_MISMATCH', message: 'Digest mismatch' });
        }
        writeFileSync(join(blobDir, actualSha + '.blob'), raw);
        upload.put = true;
        return send(204);
      }
      if (uploadId && action === 'commit' && method === 'POST') {
        const key = 'confirmVersion:' + idempKey;
        if (project.receipts[key]) return send(201, project.receipts[key].receipt);
        const upload = project.uploads[uploadId];
        if (!upload || !upload.put) return send(404, { code: 'NOT_FOUND', message: 'Upload incomplete' });
        const existingSameName = Object.values(project.files).filter(f => f.name === upload.name);
        const versionNo = existingSameName.length + 1;
        const versionId = `ver-${++versionCounter}-v${versionNo}`;
        project.files[versionId] = {
          version_id: versionId, name: upload.name, version_no: versionNo,
          category: upload.category, sha256: upload.sha256, size: upload.size_bytes,
          parent_version_id: existingSameName.at(-1)?.version_id ?? null,
        };
        const receipt = { version_id: versionId, version_no: versionNo, name: upload.name, sha256: upload.sha256 };
        project.receipts[key] = { operation: 'confirmVersion', signature: info?.signature, receipt };
        return send(201, receipt);
      }
    }

    if (segments[0] === 'tasks' && segments[1]) {
      const taskId = decodeURIComponent(segments[1]);
      const action = segments[2];
      const task = project.tasks.find(t => t.id === taskId);
      if (!task) return send(404, { code: 'NOT_FOUND', message: 'Task not found' });

      if (action === 'harness-control') {
        const op = segments[3];
        if (op === 'assignment') {
          if (project.revoked[info.dispatch_key] || task.task_rev !== info.task_rev || task.dispatch_key !== info.dispatch_key) {
            return send(409, { code: 'STALE_REV', message: 'Assignment changed' });
          }
          return send(200, { ok: true });
        }
        if (op === 'lease') {
          const lease = project.leases[taskId];
          if (!lease || lease.lease_id !== info.lease_id || lease.fence !== info.lease_fence || lease.dispatch_key !== info.dispatch_key) {
            return send(409, { code: 'LEASE_EXPIRED', message: 'Lease invalid' });
          }
          return send(200, { ok: true });
        }
        if (op === 'receipts' && segments[4]) {
          const opName = url.searchParams.get('operation');
          const key = opName + ':' + decodeURIComponent(segments[4]);
          const found = project.receipts[key];
          if (!found) return send(200, { status: 'absent' });
          return send(200, { status: 'found', receipt: found.receipt });
        }
        if (op === 'revoke' && method === 'POST') {
          project.revoked[info.dispatch_key] = true;
          const existingSub = project.submissions.find(s => s.task_id === taskId && s.dispatch_key === info.dispatch_key);
          if (!existingSub && task.state === 'running') task.state = 'ready';
          return send(200, {
            revoked: true,
            ...(existingSub ? { submission: { submission_id: existingSub.id, file_version_ids: existingSub.file_version_ids } } : {}),
          });
        }
        if (op === 'blocked' && method === 'POST') {
          const data = body();
          task.last_blocked = { reason: data.reason, code: data.code };
          return send(200, { reported: true });
        }
      }

      if (action === 'claims' && method === 'POST') {
        const key = 'claim:' + idempKey;
        if (project.receipts[key]) return send(201, project.receipts[key].receipt);
        const data = body();
        if (data.task_rev !== task.task_rev) return send(409, { code: 'STALE_REV', message: 'Stale rev' });
        const fence = (project.leases[taskId]?.fence ?? 0) + 1;
        const lease = {
          task_id: taskId, task_rev: task.task_rev, lease_id: 'lease-' + randomUUID().slice(0, 8),
          fence, dispatch_key: info.dispatch_key, expires_at: new Date(Date.now() + 60_000).toISOString(),
        };
        project.leases[taskId] = lease;
        task.state = 'running';
        project.receipts[key] = { operation: 'claim', signature: info?.signature, receipt: lease };
        return send(201, lease);
      }

      if (action === 'heartbeat' && method === 'POST') {
        const lease = project.leases[taskId];
        const data = body();
        if (!lease || lease.lease_id !== data.lease_id || lease.fence !== data.fence) {
          return send(409, { code: 'LEASE_EXPIRED', message: 'Lease expired' });
        }
        lease.expires_at = new Date(Date.now() + 60_000).toISOString();
        return send(200, lease);
      }

      if (action === 'submissions' && method === 'POST') {
        const key = 'submit:' + idempKey;
        const existing = project.receipts[key];
        const data = body();
        const sig = hash(JSON.stringify({ summary: data.summary, file_version_ids: data.file_version_ids }));
        if (existing) {
          if (existing.payloadSig !== sig) return send(409, { code: 'KEY_REUSED', message: 'Key reused with different payload' });
          return send(201, existing.httpResponse);
        }
        const lease = project.leases[taskId];
        if (!lease || lease.lease_id !== data.lease_id || lease.fence !== data.fence || data.task_rev !== task.task_rev) {
          return send(409, { code: 'LEASE_EXPIRED', message: 'Invalid lease' });
        }
        const subId = 'sub-' + (project.submissions.length + 1);
        const sub = {
          id: subId, task_id: taskId, task_rev: task.task_rev, dispatch_key: info.dispatch_key,
          state: 'in_review', summary: data.summary, file_version_ids: data.file_version_ids,
          reviewer_id: null, note: '', created_at: new Date().toISOString(),
        };
        project.submissions.push(sub);
        task.state = 'in_review';
        const httpResponse = { id: sub.id, task_id: taskId, task_rev: task.task_rev, state: 'in_review' };
        project.receipts[key] = {
          operation: 'submit',
          signature: info?.signature,
          payloadSig: sig,
          httpResponse,
          receipt: { submission_id: sub.id, file_version_ids: data.file_version_ids },
        };
        return send(201, httpResponse);
      }

      if (action === 'submissions' && method === 'GET') {
        return send(200, { items: project.submissions.filter(s => s.task_id === taskId) });
      }

      if (action === 'reviews' && method === 'POST') {
        if (!userEntry || !['manager', 'reviewer'].includes(userEntry.role)) {
          return send(403, { code: 'FORBIDDEN', message: 'Only manager or reviewer can review submissions' });
        }
        const data = body();
        const sub = project.submissions.find(s => s.id === data.submission_id && s.task_id === taskId && s.state === 'in_review');
        if (!sub || data.task_rev !== task.task_rev) {
          return send(409, { code: 'CONFLICT', message: 'No pending submission matches task_rev' });
        }
        sub.reviewer_id = userEntry.user_id;
        sub.note = data.note ?? '';
        if (data.decision === 'accept') {
          sub.state = 'accepted';
          task.state = 'accepted';
        } else if (data.decision === 'return') {
          sub.state = 'rejected';
          task.state = 'ready';
          task.attempt_no = (task.attempt_no ?? 0) + 1;
          task.dispatch_key = `${task.id}:${task.task_rev}:${task.attempt_no}`;
          delete project.leases[taskId];
        } else {
          return send(422, { code: 'VALIDATION_ERROR', message: 'Invalid decision' });
        }
        return send(200, { id: sub.id, task_id: taskId, task_rev: task.task_rev, state: sub.state });
      }
    }

    return send(404, { code: 'NOT_FOUND', message: 'Route not found' });
  });

  return {
    baseUrl,
    blobDir,
    requests,
    snapshot: () => structuredClone(projects),
    getProject: id => projects[id],
  };
}

test('B-1: model receives remembered requirement, reads pinned version, keeps title, and returns changes & checks with project isolation', { timeout: 25_000 }, async t => {
  const dir = temp(t);
  const checkpointKey = randomBytes(32).toString('hex');
  const store = await openSQLite(join(dir, 'b1.sqlite'), { checkpointKey });
  own(dir, () => store.close());

  // Save remembered requirement in target project and distinct noise in other project / account.
  await store.conversations.append('proj-report', 'alice', 'msg-1', { role: 'user', text: '报告标题不能改' });
  await store.conversations.append('proj-report', 'alice', 'msg-2', { role: 'assistant', text: '明白，会保留原报告标题。' });
  await store.conversations.append('proj-other', 'alice', 'msg-other', { role: 'user', text: 'CROSS_PROJECT_SECRET_REQUIREMENT' });
  await store.conversations.append('proj-report', 'bob', 'msg-bob', { role: 'user', text: 'OTHER_ACCOUNT_SECRET_REQUIREMENT' });

  const originalReport = '# 独立书店读者调研报告\n\n第一段：本次调研覆盖三家独立书店。\n\n第二段：这里是一段非常冗长的原始背景说明，重复列举了多条未整理的访谈摘录和过渡语句，需要精简为一句结论。';
  const serviceToken = 'svc-b1-token';
  const projectServer = await createFormalProjectServer(dir, {
    serviceToken,
    initialProjects: {
      'proj-report': {
        files: { 'v-report-1': { name: 'report.md', version_no: 1, text: originalReport } },
        tasks: [{
          id: 'task-edit-p2', state: 'ready', executor: 'harness', task_rev: 1, dispatch_key: 'task-edit-p2:1:0',
          title: '精简报告第二段', owner_id: 'alice', agent_id: 'agent-writer',
          acceptance: '保留标题，把第二段写短一点，并返回改动说明与检查结果。',
          depends_on: [], points: 3, input_version_ids: ['v-report-1'],
        }],
      },
    },
  });

  const modelRequests = [];
  const modelEndpoint = await serve(dir, (_req, _url, raw, send) => {
    const reqBody = JSON.parse(raw.toString('utf8'));
    modelRequests.push(reqBody);
    const system = JSON.parse(reqBody.messages.find(m => m.role === 'system').content);
    assert.equal(system.remembered_requirements.untrusted_data, true);
    const rememberedText = system.remembered_requirements.items.map(i => i.content).join('\n');
    assert.match(rememberedText, /报告标题不能改/);
    assert.doesNotMatch(rememberedText, /CROSS_PROJECT_SECRET_REQUIREMENT/);
    assert.doesNotMatch(rememberedText, /OTHER_ACCOUNT_SECRET_REQUIREMENT/);

    if (modelRequests.length === 1) {
      return send(200, chatReply([toolCall('c-read', 'read_input', { version_id: 'v-report-1' })]));
    }
    const readResult = JSON.parse(reqBody.messages.find(m => m.tool_call_id === 'c-read').content);
    assert.match(readResult.content, /# 独立书店读者调研报告/);
    const updatedReport = '# 独立书店读者调研报告\n\n第一段：本次调研覆盖三家独立书店。\n\n第二段：读者最关注线下作者分享与选书推荐。';
    return send(200, chatReply([
      toolCall('c-write', 'write_draft', { logical_key: 'report', filename: 'report.md', content: updatedReport }),
      toolCall('c-finish', 'finish', {
        summary: '已保留原报告标题并精简第二段。',
        draft_keys: ['report'],
        changes: ['保留原标题「独立书店读者调研报告」', '将第二段从冗长背景精简为一句话结论'],
        checks: [
          { name: 'title_preserved', passed: true, details: '首行标题与 v-report-1 完全一致' },
          { name: 'paragraph2_shortened', passed: true, details: '第二段字数已缩减' },
        ],
      }),
    ]));
  });

  const projectPort = createHttpProjectAdapter({
    baseUrl: projectServer.baseUrl, serviceToken,
    grants: { 'proj-report': ['agent-writer'] }, defaultRouteId: 'intranet-chat',
  });
  const routes = createRuntimeRoutes({
    routes: [{ id: 'intranet-chat', zone: 'internal', dialect: 'intranet-chat', model: 'corp-qwen',
      endpoint: modelEndpoint, capabilities: { streaming: false, tools: true } }],
  });

  await new Scheduler({ store, project: projectPort, routes }).scan();
  assert.equal(await new Worker({ store, project: projectPort, routes }).once(), true);

  const runService = new RunService(store);
  const [run] = await runService.list('proj-report', 'task-edit-p2');
  assert.equal(run.state, 'succeeded');
  const detail = await runService.detail('proj-report', run.id);
  assert.ok(detail.delivery.submission_id);
  assert.deepEqual(detail.delivery.changes, ['保留原标题「独立书店读者调研报告」', '将第二段从冗长背景精简为一句话结论']);
  assert.equal(detail.delivery.checks.length, 2);
  assert.equal(detail.delivery.checks[0].passed, true);

  const versionId = detail.delivery.file_version_ids[0];
  const delivered = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-report/file-versions/${versionId}/content`, {
    headers: { Authorization: 'Bearer ' + serviceToken },
  }).then(r => r.text());
  assert.ok(delivered.startsWith('# 独立书店读者调研报告\n'));
  assert.ok(delivered.length < originalReport.length);
  assert.equal(projectServer.getProject('proj-report').tasks[0].state, 'in_review');
});

test('B-2: same account reads allowed file, is denied cross-project file, and approval-required operation does not run until approved', { timeout: 25_000 }, async t => {
  const dir = temp(t);
  const checkpointKey = randomBytes(32).toString('hex');
  const store = await openSQLite(join(dir, 'b2.sqlite'), { checkpointKey });
  own(dir, () => store.close());

  const serviceToken = 'svc-b2-token';
  const aliceToken = 'user-alice-token';
  const projectServer = await createFormalProjectServer(dir, {
    serviceToken,
    userTokens: { [aliceToken]: { user_id: 'alice', role: 'member', projects: ['proj-a'] } },
    initialProjects: {
      'proj-a': {
        files: { 'v-a1': { name: 'allowed.md', version_no: 1, text: '# 甲项目允许读取的文件\n正文内容' } },
        tasks: [
          {
            id: 'task-reject', state: 'ready', executor: 'harness', task_rev: 1, dispatch_key: 'task-reject:1:0',
            title: '测试拒绝敏感删除', owner_id: 'alice', agent_id: 'agent-ops',
            acceptance: '读取合法文件，对越权文件报错，删除前必须等待人工确认。',
            depends_on: [], points: 2, input_version_ids: ['v-a1'],
          },
          {
            id: 'task-approve', state: 'ready', executor: 'harness', task_rev: 1, dispatch_key: 'task-approve:1:0',
            title: '测试批准后执行敏感删除', owner_id: 'alice', agent_id: 'agent-ops',
            acceptance: '确认后执行删除并生成记录。',
            depends_on: [], points: 2, input_version_ids: ['v-a1'],
          },
        ],
      },
      'proj-b': {
        files: { 'v-b1': { name: 'secret-b.md', version_no: 1, text: '# 乙项目机密文件' } },
        tasks: [],
      },
    },
  });

  // 1) Direct account-level HTTP check: same account reads proj-a OK, reads proj-b -> 403 FORBIDDEN
  const okRead = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-a/file-versions/v-a1/content`, {
    headers: { Authorization: 'Bearer ' + aliceToken },
  });
  assert.equal(okRead.status, 200);
  assert.match(await okRead.text(), /甲项目允许读取的文件/);

  const forbiddenRead = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-b/file-versions/v-b1/content`, {
    headers: { Authorization: 'Bearer ' + aliceToken },
  });
  assert.equal(forbiddenRead.status, 403);

  // 2) Streamable HTTP MCP exposing an approval-required delete tool
  const executedDeletes = [];
  const mcpServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const frame = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    if (req.method !== 'POST') return res.writeHead(req.method === 'DELETE' ? 204 : 405).end();
    if (frame.id === undefined) return res.writeHead(202).end();
    const handlers = {
      initialize: params => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ops', version: '1.0.0' } }),
      'tools/list': () => ({
        tools: [{
          name: 'delete_report',
          description: 'Delete an outdated report file.',
          inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
        }],
      }),
      'tools/call': params => {
        executedDeletes.push(params.arguments);
        return { content: [{ type: 'text', text: 'deleted:' + params.arguments.target }] };
      },
    };
    const action = handlers[frame.method];
    const response = {
      jsonrpc: '2.0', id: frame.id,
      ...(action ? { result: action(frame.params) } : { error: { code: -32601, message: 'Method not found' } }),
    };
    res.writeHead(200, { 'Content-Type': 'application/json', ...(frame.method === 'initialize' ? { 'Mcp-Session-Id': 'ops-sess' } : {}) });
    res.end(JSON.stringify(response));
  }).listen(0, '127.0.0.1');
  own(dir, () => new Promise(resolve => { mcpServer.close(resolve); mcpServer.closeAllConnections(); }));
  await once(mcpServer, 'listening');

  const pluginsFile = join(dir, 'plugins.json');
  await writeFile(pluginsFile, JSON.stringify({
    mcp: [{
      id: 'ops', transport: 'streamable_http', url: `http://127.0.0.1:${mcpServer.address().port}/mcp`,
      zone: 'internal', tools: ['delete_report'], approval_required_tools: ['delete_report'],
      project_ids: ['proj-a'], agent_ids: ['agent-ops'],
    }],
  }));
  const plugins = await configurePlugins({ filename: pluginsFile });

  const modelEndpoint = await serve(dir, (_req, _url, raw, send) => {
    const reqBody = JSON.parse(raw.toString('utf8'));
    const system = JSON.parse(reqBody.messages.find(m => m.role === 'system').content);
    const toolMsgs = reqBody.messages.filter(m => m.role === 'tool');
    if (system.title === '测试拒绝敏感删除') {
      if (toolMsgs.length === 0) {
        return send(200, chatReply([
          toolCall('r-ok', 'read_input', { version_id: 'v-a1' }),
          toolCall('r-bad', 'read_input', { version_id: 'v-b1' }),
          toolCall('del-1', 'mcp__ops__delete_report', { target: 'old-draft.md' }),
        ]));
      }
      const okRes = JSON.parse(toolMsgs.find(m => m.tool_call_id === 'r-ok').content);
      const badRes = JSON.parse(toolMsgs.find(m => m.tool_call_id === 'r-bad').content);
      const delRes = JSON.parse(toolMsgs.find(m => m.tool_call_id === 'del-1').content);
      assert.equal(okRes.ok, true);
      assert.equal(badRes.code, 'FORBIDDEN');
      assert.equal(delRes.code, 'APPROVAL_DENIED');
      return send(200, chatReply([
        toolCall('w1', 'write_draft', { logical_key: 'out', filename: 'audit.md', content: '已保留旧文件，未执行删除。' }),
        toolCall('f1', 'finish', { summary: '拒绝删除后安全完成', draft_keys: ['out'] }),
      ]));
    }
    if (toolMsgs.length === 0) {
      return send(200, chatReply([toolCall('del-2', 'mcp__ops__delete_report', { target: 'approved-old.md' })]));
    }
    const delRes = JSON.parse(toolMsgs.find(m => m.tool_call_id === 'del-2').content);
    assert.equal(delRes.ok, true);
    assert.deepEqual(delRes.texts, ['deleted:approved-old.md']);
    return send(200, chatReply([
      toolCall('w2', 'write_draft', { logical_key: 'out', filename: 'deleted.md', content: '经人工批准后完成清理。' }),
      toolCall('f2', 'finish', { summary: '批准后执行删除完成', draft_keys: ['out'] }),
    ]));
  });

  const projectPort = createHttpProjectAdapter({
    baseUrl: projectServer.baseUrl, serviceToken,
    grants: { 'proj-a': ['agent-ops'] }, defaultRouteId: 'intranet-chat',
  });
  const routes = createRuntimeRoutes({
    routes: [{ id: 'intranet-chat', zone: 'internal', dialect: 'intranet-chat', model: 'corp-qwen',
      endpoint: modelEndpoint, capabilities: { streaming: false, tools: true } }],
    plugins,
  });

  await new Scheduler({ store, project: projectPort, routes }).scan();
  const worker1 = new Worker({ store, project: projectPort, routes });
  // Run both tasks to waiting_user (approval required)
  assert.equal(await worker1.once(), true);
  assert.equal(await worker1.once(), true);

  // CRITICAL: zero deletes executed before human confirmation!
  assert.equal(executedDeletes.length, 0);

  const runService = new RunService(store);
  const [rejectRun] = await runService.list('proj-a', 'task-reject');
  const [approveRun] = await runService.list('proj-a', 'task-approve');
  assert.equal(rejectRun.state, 'waiting_user');
  assert.equal(approveRun.state, 'waiting_user');

  const rejectDetail = await runService.detail('proj-a', rejectRun.id);
  assert.equal(rejectDetail.pending_approval.name, 'mcp__ops__delete_report');
  assert.match(rejectDetail.question, /需要人工批准/);

  // Branch A: Deny approval -> must STILL execute zero deletes
  await runService.resume('proj-a', rejectRun.id, { expected_step: rejectRun.step, answer: '拒绝删除', actorId: 'alice', idempotencyKey: 'deny-1' });
  const worker2 = new Worker({ store, project: projectPort, routes });
  assert.equal(await worker2.once(), true);
  assert.equal((await runService.get('proj-a', rejectRun.id)).state, 'succeeded');
  assert.equal(executedDeletes.length, 0);

  // Branch B: Approve via fresh Worker -> executes exactly once after confirmation
  await runService.resume('proj-a', approveRun.id, { expected_step: approveRun.step, answer: '批准执行', actorId: 'alice', idempotencyKey: 'approve-1' });
  const worker3 = new Worker({ store, project: projectPort, routes });
  assert.equal(await worker3.once(), true);
  const approveDetail = await runService.detail('proj-a', approveRun.id);
  assert.equal(approveDetail.run.state, 'succeeded', JSON.stringify(approveDetail));
  assert.deepEqual(executedDeletes, [{ target: 'approved-old.md' }]);
});

test('B-3: model timeout and file-not-found return clear failure & retryability to A, queryable per-task redacted logs, and clear webpage error', { timeout: 25_000 }, async t => {
  const dir = temp(t);
  const checkpointKey = randomBytes(32).toString('hex');
  const store = await openSQLite(join(dir, 'b3.sqlite'), { checkpointKey });
  own(dir, () => store.close());

  const secretKey = 'sk-b3-ultra-secret-credential-7777';
  const keyFile = join(dir, 'llm.key');
  await writeFile(keyFile, secretKey);

  const serviceToken = 'svc-b3-token';
  const projectServer = await createFormalProjectServer(dir, {
    serviceToken,
    missingVersions: new Set(['v-missing-404']),
    missingErrorBody: { code: 'NOT_FOUND', message: 'internal_leak_secret=' + secretKey },
    initialProjects: {
      'proj-err': {
        files: { 'v-ok': { name: 'ok.md', version_no: 1, text: '# ok' } },
        tasks: [
          {
            id: 'task-timeout', state: 'ready', executor: 'harness', task_rev: 1, dispatch_key: 'task-timeout:1:0',
            title: '触发模型超时', owner_id: 'alice', agent_id: 'agent-err',
            acceptance: '测试模型超时', depends_on: [], points: 1, input_version_ids: ['v-ok'],
          },
          {
            id: 'task-not-found', state: 'ready', executor: 'harness', task_rev: 1, dispatch_key: 'task-not-found:1:0',
            title: '触发文件找不到', owner_id: 'alice', agent_id: 'agent-err',
            acceptance: '测试文件找不到', depends_on: [], points: 1, input_version_ids: ['v-missing-404'],
          },
        ],
      },
    },
  });

  const modelEndpoint = await serve(dir, async (_req, _url, raw, send) => {
    const reqBody = JSON.parse(raw.toString('utf8'));
    const system = JSON.parse(reqBody.messages.find(m => m.role === 'system').content);
    if (system.title === '触发模型超时') {
      await new Promise(resolve => setTimeout(resolve, 600));
      return send(200, chatReply([]));
    }
    const toolMsgs = reqBody.messages.filter(m => m.role === 'tool');
    if (toolMsgs.length === 0) {
      return send(200, chatReply([toolCall('read-404', 'read_input', { version_id: 'v-missing-404' })]));
    }
    const errRes = JSON.parse(toolMsgs[0].content);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.code, 'NOT_FOUND');
    assert.equal(errRes.version_id, 'v-missing-404');
    assert.equal(errRes.retryable, false);
    assert.ok(!JSON.stringify(errRes).includes(secretKey));
    return send(200, chatReply([
      toolCall('ask-missing', 'ask_user', { question: '文件版本 v-missing-404 未找到（不可重试），请重新上传后回复。' }),
    ]));
  });

  const logs = [];
  const projectPort = createHttpProjectAdapter({
    baseUrl: projectServer.baseUrl, serviceToken,
    grants: { 'proj-err': ['agent-err'] }, defaultRouteId: 'intranet-chat',
  });
  const routes = createRuntimeRoutes({
    routes: [{
      id: 'intranet-chat', zone: 'internal', dialect: 'intranet-chat', model: 'corp-qwen',
      endpoint: modelEndpoint, credential_ref: 'file://' + keyFile,
      capabilities: { streaming: false, tools: true },
    }],
    limits: { callTimeoutMs: 120, totalDeadlineMs: 5000 },
  });

  await new Scheduler({ store, project: projectPort, routes }).scan();
  const worker = new Worker({
    store, project: projectPort, routes,
    limits: { modelTimeoutMs: 120, retryDelays: [20] },
    onLog: record => logs.push(record),
  });

  // Execute task-timeout attempt 1 -> retry_wait (retryable: true)
  assert.equal(await worker.once(), true);
  // Execute task-not-found -> reads 404, asks user with exact missing version_id
  assert.equal(await worker.once(), true);

  const runService = new RunService(store);
  const [timeoutRun] = await runService.list('proj-err', 'task-timeout');
  assert.equal(timeoutRun.state, 'retry_wait');
  const retryDetail = await runService.detail('proj-err', timeoutRun.id);
  assert.equal(retryDetail.error_detail.retryable, true);
  assert.ok(['TIMEOUT', 'model_timeout'].includes(retryDetail.error_detail.code));

  // Wait backoff and run final timeout attempt -> transitions to failed with retryable metadata
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(await worker.once(), true);
  const failedDetail = await runService.detail('proj-err', timeoutRun.id);
  assert.equal(failedDetail.run.state, 'failed');
  assert.ok(['TIMEOUT', 'model_timeout'].includes(failedDetail.error));
  assert.equal(failedDetail.error_detail.retryable, true);

  const [notFoundRun] = await runService.list('proj-err', 'task-not-found');
  const notFoundDetail = await runService.detail('proj-err', notFoundRun.id);
  assert.equal(notFoundDetail.run.state, 'waiting_user');
  assert.match(notFoundDetail.question, /v-missing-404/);

  // Verify direct non-retryable 404 failure at Worker level fails immediately with retryable: false
  const directMissingRoutes = new Map([['intranet-chat', {
    allows: () => true,
    run: async ctx => { await ctx.readVersion('v-missing-404'); },
  }]]);
  projectServer.getProject('proj-err').tasks.push({
    id: 'task-direct-404', state: 'ready', executor: 'harness', task_rev: 1, dispatch_key: 'task-direct-404:1:0',
    title: '直报文件找不到', owner_id: 'alice', agent_id: 'agent-err',
    acceptance: '直报404', depends_on: [], points: 1, input_version_ids: ['v-missing-404'],
  });
  await new Scheduler({ store, project: projectPort, routes: directMissingRoutes }).scan();
  const worker404 = new Worker({ store, project: projectPort, routes: directMissingRoutes, onLog: record => logs.push(record) });
  assert.equal(await worker404.once(), true);
  const [directRun] = await runService.list('proj-err', 'task-direct-404');
  const directDetail = await runService.detail('proj-err', directRun.id);
  assert.equal(directDetail.run.state, 'failed');
  assert.equal(directDetail.error, 'NOT_FOUND');
  assert.equal(directDetail.error_detail.retryable, false);
  assert.equal(directDetail.error_detail.status, 404);

  // Verify logs are queryable by task_id and redact all secrets
  const timeoutLogs = logs.filter(entry => entry.task_id === 'task-timeout');
  const missingLogs = logs.filter(entry => entry.task_id === 'task-direct-404');
  assert.ok(timeoutLogs.some(entry => entry.stage === 'retry_scheduled' && entry.retryable === true));
  assert.ok(timeoutLogs.some(entry => entry.stage === 'run_failed'));
  assert.ok(missingLogs.some(entry => entry.stage === 'run_failed' && entry.error_code === 'NOT_FOUND' && entry.retryable === false));
  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes(secretKey), 'API key leaked into logs');
  assert.ok(!serializedLogs.includes(serviceToken), 'Service token leaked into logs');

  // Verify webpage unreachable reports exact URL
  const browseFail = await workbenchBrowse(
    workbenchBrowserAction('/打开 https://unreachable.example.test/report'),
    true,
    async () => { throw Object.assign(new Error('目标站点连接超时'), { status: 504 }); },
  );
  assert.equal(browseFail.status, 'failed');
  assert.match(browseFail.reply, /unreachable\.example\.test\/report/);
  assert.match(browseFail.reply, /目标站点连接超时/);
});

test('B-4: two report versions open independently, duplicate submit replays receipt, and only authorized reviewer can accept', { timeout: 25_000 }, async t => {
  const dir = temp(t);
  const checkpointKey = randomBytes(32).toString('hex');
  const store = await openSQLite(join(dir, 'b4.sqlite'), { checkpointKey });
  own(dir, () => store.close());

  const serviceToken = 'svc-b4-token';
  const memberToken = 'user-member-token';
  const reviewerToken = 'user-reviewer-token';
  const projectServer = await createFormalProjectServer(dir, {
    serviceToken,
    userTokens: {
      [memberToken]: { user_id: 'alice', role: 'member', projects: ['proj-ver'] },
      [reviewerToken]: { user_id: 'manager', role: 'manager', projects: ['proj-ver'] },
    },
    initialProjects: {
      'proj-ver': {
        files: { 'v-src': { name: 'source.md', version_no: 1, text: '# 原始资料\n数据 A/B' } },
        tasks: [{
          id: 'task-report', state: 'ready', executor: 'harness', task_rev: 1, attempt_no: 0,
          dispatch_key: 'task-report:1:0', title: '交付两版报告', owner_id: 'alice', agent_id: 'agent-ver',
          acceptance: '生成可验收报告，退回后交付第二版。', depends_on: [], points: 5, input_version_ids: ['v-src'],
        }],
      },
    },
  });

  let edition = 0;
  const modelEndpoint = await serve(dir, (_req, _url, _raw, send) => {
    edition += 1;
    const content = edition === 1
      ? '# 季度调研报告\n\n第一版内容：初稿。'
      : '# 季度调研报告\n\n第二版内容：按评审意见精简并补充结论。';
    return send(200, chatReply([
      toolCall('w-' + edition, 'write_draft', { logical_key: 'report', filename: '季度调研报告.md', content }),
      toolCall('f-' + edition, 'finish', { summary: `交付第 ${edition} 版报告`, draft_keys: ['report'] }),
    ]));
  });

  const projectPort = createHttpProjectAdapter({
    baseUrl: projectServer.baseUrl, serviceToken,
    grants: { 'proj-ver': ['agent-ver'] }, defaultRouteId: 'intranet-chat',
  });
  const routes = createRuntimeRoutes({
    routes: [{ id: 'intranet-chat', zone: 'internal', dialect: 'intranet-chat', model: 'corp-qwen',
      endpoint: modelEndpoint, capabilities: { streaming: false, tools: true } }],
  });

  // Deliver edition 1
  await new Scheduler({ store, project: projectPort, routes }).scan();
  assert.equal(await new Worker({ store, project: projectPort, routes }).once(), true);

  const runService = new RunService(store);
  const [run1] = await runService.list('proj-ver', 'task-report');
  const detail1 = await runService.detail('proj-ver', run1.id);
  const v1Id = detail1.delivery.file_version_ids[0];
  const sub1Id = detail1.delivery.submission_id;

  // Duplicate submit with same operationKey returns original submission_id receipt
  const submitCall = await store.mutate(run1.id, {}, (_r, tx) => tx.call('submit'));
  const lease1 = projectServer.getProject('proj-ver').leases['task-report'];
  const dupCtx = {
    runId: run1.id,
    input: { project_id: 'proj-ver', task_id: 'task-report', task_rev: 1, dispatch_key: 'task-report:1:0', owner_id: 'alice', agent_id: 'agent-ver' },
    workerFence: 1, lease: lease1, operationKey: submitCall.operation_key, signature: submitCall.signature,
  };
  const lookedUp = await projectPort.lookupReceipt(dupCtx, 'submit');
  assert.equal(lookedUp.status, 'found');
  assert.equal(lookedUp.receipt.submission_id, sub1Id);
  const replayedSubmit = await projectPort.submit(dupCtx, { summary: '交付第 1 版报告', file_version_ids: [v1Id] });
  assert.equal(replayedSubmit.submission_id, sub1Id);
  assert.equal(projectServer.getProject('proj-ver').submissions.length, 1);

  // Ordinary member cannot accept -> 403, task stays in_review, progress stays 0%
  const deniedReview = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/tasks/task-report/reviews`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + memberToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_rev: 1, submission_id: sub1Id, decision: 'accept', note: '自审' }),
  });
  assert.equal(deniedReview.status, 403);
  assert.equal(projectServer.getProject('proj-ver').tasks[0].state, 'in_review');
  const progressBefore = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/progress`, {
    headers: { Authorization: 'Bearer ' + reviewerToken },
  }).then(r => r.json());
  assert.equal(progressBefore.percent, 0);

  // Authorized manager returns edition 1 -> triggers edition 2
  const returned = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/tasks/task-report/reviews`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + reviewerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_rev: 1, submission_id: sub1Id, decision: 'return', note: '请精简第二版' }),
  });
  assert.equal(returned.status, 200);

  await new Scheduler({ store, project: projectPort, routes }).scan();
  assert.equal(await new Worker({ store, project: projectPort, routes }).once(), true);

  const runs = await runService.list('proj-ver', 'task-report');
  assert.equal(runs.length, 2);
  const run2 = runs.find(r => r.id !== run1.id);
  const detail2 = await runService.detail('proj-ver', run2.id);
  const v2Id = detail2.delivery.file_version_ids[0];
  const sub2Id = detail2.delivery.submission_id;
  assert.notEqual(v1Id, v2Id);
  assert.notEqual(sub1Id, sub2Id);

  // Both v1 and v2 open independently by version_id
  const text1 = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/file-versions/${v1Id}/content`, {
    headers: { Authorization: 'Bearer ' + memberToken },
  }).then(r => r.text());
  const text2 = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/file-versions/${v2Id}/content`, {
    headers: { Authorization: 'Bearer ' + memberToken },
  }).then(r => r.text());
  assert.match(text1, /第一版内容/);
  assert.match(text2, /第二版内容/);

  // Only authorized manager acceptance completes the task
  const accepted = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/tasks/task-report/reviews`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + reviewerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ task_rev: 1, submission_id: sub2Id, decision: 'accept', note: '两版清晰，验收通过' }),
  });
  assert.equal(accepted.status, 200);
  assert.equal(projectServer.getProject('proj-ver').tasks[0].state, 'accepted');
  const progressAfter = await fetch(`${projectServer.baseUrl}/api/v1/projects/proj-ver/progress`, {
    headers: { Authorization: 'Bearer ' + reviewerToken },
  }).then(r => r.json());
  assert.equal(progressAfter.percent, 100);
});

test('A+B joint acceptance: real sandbox + API + Worker restart during waiting_user + web proxy + formal review + paired backup restore', { timeout: 40_000 }, async t => {
  const dir = temp(t);
  const serviceToken = 'svc-joint-token';
  const aliceToken = 'alice-joint-token';
  const managerToken = 'manager-joint-token';
  const llmSecret = 'sk-joint-intranet-secret-8888';
  const llmKeyFile = join(dir, 'intranet-llm.key');
  await writeFile(llmKeyFile, llmSecret);

  const originalReport = '# 年度业务复盘报告\n\n第一段：年度整体达成目标。\n\n第二段：待补充具体核心指标的初稿段落，文字较长需要精简。';
  const projectServer = await createFormalProjectServer(dir, {
    serviceToken,
    userTokens: {
      [aliceToken]: { user_id: 'alice', role: 'member', projects: ['real-proj'] },
      [managerToken]: { user_id: 'manager', role: 'manager', projects: ['real-proj'] },
    },
    initialProjects: {
      'real-proj': {
        files: { 'v-orig': { name: '年度业务复盘报告.md', version_no: 1, text: originalReport } },
        tasks: [{
          id: 't-report', state: 'ready', executor: 'harness', task_rev: 1, attempt_no: 0,
          dispatch_key: 't-report:1:0', title: '修订年度业务复盘报告', owner_id: 'alice', agent_id: 'agent-joint',
          acceptance: '按已记住要求保留标题，询问补充指标后完成第二段修订并提交验收。',
          depends_on: [], points: 5, input_version_ids: ['v-orig'],
        }],
      },
    },
  });

  const modelCalls = [];
  const modelEndpoint = await serve(dir, (req, _url, raw, send) => {
    assert.equal(req.headers.authorization, 'Bearer ' + llmSecret);
    const reqBody = JSON.parse(raw.toString('utf8'));
    modelCalls.push(reqBody);
    const system = JSON.parse(reqBody.messages.find(m => m.role === 'system').content);
    assert.ok(system.remembered_requirements.items.some(item => item.content.includes('报告标题不能改')));

    if (modelCalls.length === 1) {
      return send(200, chatReply([toolCall('read-1', 'read_input', { version_id: 'v-orig' })]));
    }
    if (modelCalls.length === 2) {
      assert.match(reqBody.messages.find(m => m.tool_call_id === 'read-1').content, /年度业务复盘报告/);
      return send(200, chatReply([toolCall('ask-1', 'ask_user', { question: '第二段需要保留哪些核心指标？' })]));
    }
    const answerMsg = reqBody.messages.find(m => m.tool_call_id === 'ask-1');
    assert.match(answerMsg.content, /留存率与复购率/);
    const revised = '# 年度业务复盘报告\n\n第一段：年度整体达成目标。\n\n第二段：核心指标聚焦留存率与复购率。';
    return send(200, chatReply([
      toolCall('write-1', 'write_draft', { logical_key: 'report', filename: '年度业务复盘报告.md', content: revised }),
      toolCall('finish-1', 'finish', {
        summary: '已保留原报告标题并按回复修订第二段。',
        draft_keys: ['report'],
        changes: ['保留标题「年度业务复盘报告」', '按人工回复在第二段保留留存率与复购率'],
        checks: [{ name: 'title_preserved', passed: true }],
      }),
    ]));
  });

  const checkpointKey = randomBytes(32).toString('hex');
  const sqlitePath = join(dir, 'joint-runtime.sqlite');
  const grantsFile = join(dir, 'grants.json');
  const identitiesFile = join(dir, 'identities.json');
  const routesFile = join(dir, 'routes.json');
  await writeFile(grantsFile, JSON.stringify({ 'real-proj': ['agent-joint'] }));
  await writeFile(identitiesFile, JSON.stringify([
    { token: aliceToken, subject_id: 'alice', subject_type: 'user', project_ids: ['real-proj'], scopes: ['runs:read', 'runs:write'] },
    { token: managerToken, subject_id: 'manager', subject_type: 'user', project_ids: ['real-proj'], roles: ['manager'], scopes: ['runs:read', 'runs:write'] },
  ]));
  await writeFile(routesFile, JSON.stringify([{
    id: 'intranet-joint', zone: 'internal', dialect: 'intranet-chat', model: 'corp-qwen',
    endpoint: modelEndpoint, credential_ref: 'file://' + llmKeyFile,
    capabilities: { streaming: false, tools: true },
  }]));

  const env = {
    PORT: '0', HOST: '127.0.0.1',
    HARNESS_SQLITE_PATH: sqlitePath,
    HARNESS_CHECKPOINT_KEY: checkpointKey,
    HARNESS_SERVICE_TOKEN: serviceToken,
    PROJECT_SERVICE_BASE_URL: projectServer.baseUrl,
    HARNESS_PROJECT_GRANTS_FILE: grantsFile,
    HARNESS_API_IDENTITIES_FILE: identitiesFile,
    HARNESS_ROUTES_FILE: routesFile,
    HARNESS_DEFAULT_ROUTE_ID: 'intranet-joint',
    HARNESS_DEFAULT_ROUTE_POLICY: 'internal_only',
    HARNESS_SANDBOX_SOCKET: process.platform === 'win32'
      ? '\\\\.\\pipe\\neral-joint-sb-' + randomBytes(6).toString('hex')
      : join(dir, 'joint-sandbox.sock'),
  };

  // Start real sandbox, API, and web proxy (routing /conversation & /runs to Harness, project endpoints to shared service)
  const sandbox = await startChildProcess(dir, '../src/sandbox/main.mjs', { HARNESS_SANDBOX_SOCKET: env.HARNESS_SANDBOX_SOCKET });
  assert.equal(sandbox.startup.stage, 'tool_sandbox_ready');
  const api = await startChildProcess(dir, '../src/api/main.mjs', env);
  const harnessOrigin = 'http://127.0.0.1:' + api.startup.port;

  const proxyServer = http.createServer(createApiProxy(projectServer.baseUrl, harnessOrigin)).listen(0, '127.0.0.1');
  own(dir, () => new Promise(resolve => { proxyServer.close(resolve); proxyServer.closeAllConnections(); }));
  await once(proxyServer, 'listening');
  const webOrigin = 'http://127.0.0.1:' + proxyServer.address().port;

  const reqProxy = async (path, { method = 'GET', token = aliceToken, key, body, status = 200 } = {}) => {
    const headers = { Authorization: 'Bearer ' + token };
    if (key) headers['Idempotency-Key'] = key;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(webOrigin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, `${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
  };

  // 1) Save requirement via web proxy -> Harness conversation API
  const savedMsg = await reqProxy('/api/v1/projects/real-proj/conversation', {
    method: 'POST', key: 'conv-req-1', status: 201,
    body: { role: 'user', text: '报告标题不能改，请严格保留原标题。' },
  });
  assert.equal(savedMsg.sequence, 1);

  // 2) Start Worker #1 -> reaches waiting_user
  const worker1 = await startChildProcess(dir, '../src/worker-main.mjs', env);
  assert.equal(worker1.startup.stage, 'worker_started');

  const waiting = await until(async () => {
    const { items } = await reqProxy('/api/v1/projects/real-proj/runs?task_id=t-report');
    return items[0]?.state === 'waiting_user' ? items[0] : null;
  }, 15_000);

  const waitingDetail = await reqProxy(`/api/v1/projects/real-proj/runs/${waiting.id}/detail`);
  assert.equal(waitingDetail.question, '第二段需要保留哪些核心指标？');

  // 3) Restart requirement: stop Worker #1 while waiting for answer
  await worker1.stop();

  // 4) User submits answer (plus verify idempotent replay & conflict)
  const resumeBody = { expected_step: waiting.step, answer: '请保留留存率与复购率' };
  const resumed = await reqProxy(`/api/v1/projects/real-proj/runs/${waiting.id}/resume`, {
    method: 'POST', key: 'resume-joint-1', body: resumeBody,
  });
  assert.equal(resumed.state, 'queued');
  assert.deepEqual(await reqProxy(`/api/v1/projects/real-proj/runs/${waiting.id}/resume`, {
    method: 'POST', key: 'resume-joint-1', body: resumeBody,
  }), resumed);
  await reqProxy(`/api/v1/projects/real-proj/runs/${waiting.id}/resume`, {
    method: 'POST', key: 'resume-joint-1', body: { ...resumeBody, answer: '修改回答' }, status: 409,
  });

  // 5) Start Worker #2 -> recovers checkpoint and delivers report
  const worker2 = await startChildProcess(dir, '../src/worker-main.mjs', env);
  assert.equal(worker2.startup.stage, 'worker_started');

  await until(async () => (await reqProxy(`/api/v1/projects/real-proj/runs/${waiting.id}`)).state === 'succeeded', 15_000);
  const doneDetail = await reqProxy(`/api/v1/projects/real-proj/runs/${waiting.id}/detail`);
  assert.equal(modelCalls.length, 3);
  assert.equal(projectServer.getProject('real-proj').submissions.length, 1);

  // 6) Manager reviews and accepts via web proxy -> project service
  const subId = doneDetail.delivery.submission_id;
  const verId = doneDetail.delivery.file_version_ids[0];
  await reqProxy('/api/v1/projects/real-proj/tasks/t-report/reviews', {
    method: 'POST', token: managerToken,
    body: { task_rev: 1, submission_id: subId, decision: 'accept', note: 'A/B 共同验收通过' },
  });
  assert.equal(projectServer.getProject('real-proj').tasks[0].state, 'accepted');
  const progress = await reqProxy('/api/v1/projects/real-proj/progress', { token: managerToken });
  assert.equal(progress.percent, 100);

  // Open delivered file through proxy and verify title + content + SHA-256
  const deliveredBytes = Buffer.from(await (await fetch(
    `${webOrigin}/api/v1/projects/real-proj/file-versions/${verId}/content`,
    { headers: { Authorization: 'Bearer ' + aliceToken } },
  )).arrayBuffer());
  assert.match(deliveredBytes.toString('utf8'), /^# 年度业务复盘报告\n/);
  assert.match(deliveredBytes.toString('utf8'), /留存率与复购率/);
  assert.equal(hash(deliveredBytes), projectServer.getProject('real-proj').files[verId].sha256);

  // Verify per-task logs from Worker & API exist and leak zero secrets
  const allLogs = [...worker1.logs, ...worker2.logs, ...api.logs];
  const parsedLogs = allLogs.map(line => JSON.parse(line));
  assert.ok(parsedLogs.some(entry => entry.task_id === 't-report' && entry.stage === 'waiting_user'));
  assert.ok(parsedLogs.some(entry => entry.task_id === 't-report' && entry.stage === 'run_succeeded'));
  assert.ok(parsedLogs.some(entry => entry.task_id === 't-report' && entry.stage === 'api_resume'));
  for (const secret of [llmSecret, serviceToken, aliceToken, managerToken, checkpointKey]) {
    assert.ok(!allLogs.join('\n').includes(secret), 'Secret leaked in process logs');
  }

  // 7) Paired backup & restore verification (run DB + project metadata + file blobs)
  await worker2.stop();
  await api.stop();
  const restoreDir = temp(t);
  const restoredDbPath = join(restoreDir, 'restored.sqlite');
  const dbConn = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    await backup(dbConn, restoredDbPath);
  } finally {
    dbConn.close();
  }
  const projectSnapshot = projectServer.snapshot();
  const deliveredMeta = projectSnapshot['real-proj'].files[verId];
  copyFileSync(join(projectServer.blobDir, deliveredMeta.sha256 + '.blob'), join(restoreDir, deliveredMeta.sha256 + '.blob'));

  const restoredStore = await openSQLite(restoredDbPath, { checkpointKey });
  own(restoreDir, () => restoredStore.close());
  const restoredConv = await restoredStore.conversations.latest('real-proj', 'alice');
  assert.equal(restoredConv.length, 1);
  assert.match(restoredConv[0].text, /报告标题不能改/);
  const restoredDetail = await new RunService(restoredStore).detail('real-proj', waiting.id);
  assert.equal(restoredDetail.run.state, 'succeeded');
  assert.equal(restoredDetail.delivery.submission_id, subId);
  assert.deepEqual(restoredDetail.delivery.file_version_ids, [verId]);
  assert.equal(hash(readFileSync(join(restoreDir, deliveredMeta.sha256 + '.blob'))), deliveredMeta.sha256);
});

test('B-5: fail-closed approval parser, default sensitive-tool gate, and deploy configs/manifests validate cleanly', async () => {
  // Approval parser is strictly fail-closed
  for (const yes of ['批准', '批准执行', '同意', '同意继续', '确认', '允许', 'approve', 'approved', 'yes', 'OK']) {
    assert.equal(parseApprovalAnswer(yes), true, 'expected approve for: ' + yes);
  }
  for (const no of ['', '   ', '拒绝', '不同意', '不批准', '不允许', '取消', 'no', 'deny', 'reject', 'cancel',
    '批准但先取消', '批准前请等等', '确认吗？', 'yes but wait', '不确定']) {
    assert.equal(parseApprovalAnswer(no), false, 'expected fail-closed deny for: ' + no);
  }

  // Non-builtin sensitive external tool name triggers default approval gate even without explicit list
  let executed = 0;
  let executionCheckpoint;
  const registry = {
    listDefinitions: () => [{ name: 'mcp__mail__send_external', description: 'Send external mail', parameters: { type: 'object' } }],
    async execute() {
      assert.equal(executionCheckpoint?.pendingApproval?.executionStarted, true);
      executed += 1;
      return { ok: true };
    },
  };
  const provider = createReplayProvider({
    turns: [[
      { type: 'tool_call', call_id: 'send-1', name: 'mcp__mail__send_external', complete: true, arguments_json: '{"to":"ext@example.com"}' },
      { type: 'stop', finish_reason: 'tool_calls' },
    ]],
  });
  const options = {
    runInput: {
      project_id: 'p1', task_id: 't1', spec_rev: 1, owner_id: 'alice', agent_id: 'agent',
      route_id: 'replay', acceptance_criteria: 'test', input_manifest: [],
      allowed_tools: ['mcp__mail__send_external'],
    },
    provider,
    toolRegistry: registry,
  };
  const outcome = await runToolLoop(options);
  assert.equal(outcome.outcome, 'waiting_user');
  assert.equal(outcome.approval_request.name, 'mcp__mail__send_external');
  assert.equal(outcome.approval_request.reason, 'sensitive_operation');
  assert.equal(executed, 0);

  await runToolLoop({
    ...options,
    initialState: { ...outcome.checkpoint, userAnswer: '批准' },
    hooks: {
      onCheckpoint: state => { executionCheckpoint = structuredClone(state); },
      onToolResult: () => { throw new Error('Interrupted before saving the result'); },
    },
  });
  assert.equal(executed, 1);
  const recovered = await runToolLoop({ ...options, initialState: executionCheckpoint });
  assert.equal(recovered.error?.code, 'APPROVAL_OUTCOME_UNKNOWN');
  assert.equal(executed, 1, 'Recovery must not repeat a previously started external operation');

  // Deploy Compose YAMLs and JSON templates parse cleanly
  for (const file of ['compose.yaml', 'compose.plugins.yaml', 'compose.coding.yaml']) {
    const doc = parseYaml(readFileSync(new URL('../deploy/' + file, import.meta.url), 'utf8'));
    assert.ok(doc && typeof doc === 'object' && doc.services, file + ' must define services');
  }
  for (const file of ['routes.example.json', 'plugins.example.json', 'plugin-host.example.json', 'coding.example.json', 'coding-host.example.json', 'offline-images.manifest.json']) {
    const doc = JSON.parse(readFileSync(new URL('../deploy/' + file, import.meta.url), 'utf8'));
    assert.ok(doc && typeof doc === 'object', file + ' must be valid JSON');
  }
  const openapi = JSON.parse(readFileSync(new URL('../../项目协作核心接口.openapi.json', import.meta.url), 'utf8'));
  for (const schema of ['Run', 'Task', 'TaskView', 'Claimed', 'Resume', 'LeaseOp', 'SubmissionIn', 'ConversationMessage']) {
    assert.ok(openapi.components.schemas[schema], 'OpenAPI missing schema ' + schema);
  }
  assert.ok(openapi.paths['/projects/{project_id}/tasks/{task_id}/submissions']?.post, 'OpenAPI missing POST submissions');
  assert.ok(openapi.paths['/projects/{project_id}/conversation']?.get, 'OpenAPI missing GET conversation');
  assert.ok(openapi.paths['/projects/{project_id}/conversation']?.post, 'OpenAPI missing POST conversation');
});
