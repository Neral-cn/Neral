// 模拟服务的端到端自检：node mock/smoke.mjs
// 覆盖登录、任务状态机、三步上传、验收解锁、托管运行的人工回答、计划变更、幂等键和项目隔离。
import http from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createMockApi } from './api.mjs';

// 隔离模型配置，避免写到用户目录。
const configDir = mkdtempSync(join(tmpdir(), 'neral-ai-test-'));
process.env.NERAL_CONFIG_DIR = configDir;
const api = createMockApi({ baseUrl: 'http://127.0.0.1:5173' });
const server = http.createServer(async (req, res) => {
  if (!(await api.handle(req, res))) {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/api/v1`;
let keySeq = 0;
const client = (token) => async (method, path, body, { key = 'k' + ++keySeq, raw = false, expect = 200 } = {}) => {
  const headers = { Authorization: `Bearer ${token}` };
  if (method !== 'GET') headers['Idempotency-Key'] = key;
  if (body !== undefined && !raw) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  assert.equal(response.status, expect, `${method} ${path} -> ${response.status} ${await response.clone().text()}`);
  return response.status === 204 ? null : response.json();
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, label, timeout = 8000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('等待超时：' + label);
    await wait(120);
  }
};

try {
  const login = async (username) => (await fetch(base + '/auth/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }) })).json();
  const admin = client((await login('管理员')).access_token);
  const lin = client((await login('林知夏')).access_token);
  const zhou = client((await login('周序')).access_token);

  const me = await admin('GET', '/me');
  assert.equal(me.username, '管理员');
  const projects = await admin('GET', '/projects');
  assert.deepEqual(projects.items.map((p) => p.id), ['p_report']);
  assert.equal(projects.items[0].percent, 20);
  await admin('GET', '/projects/p_brand/tasks', undefined, { expect: 404 });

  // 工作区：默认未选择；可手动保存；非桌面版不支持系统文件夹选择。
  const workspace = await admin('GET', '/workspace');
  assert.equal(workspace.path, null);
  const savedWorkspace = await admin('PUT', '/workspace', { path: 'D:\\work\\demo', name: 'demo' });
  assert.deepEqual(savedWorkspace, { path: 'D:\\work\\demo', name: 'demo' });
  const chineseWorkspace = { path: 'D:\\项目\\Neral 测试用工作区.v2', name: 'Neral 测试用工作区.v2' };
  assert.deepEqual(await admin('PUT', '/workspace', chineseWorkspace), chineseWorkspace);
  assert.deepEqual(await admin('PUT', '/workspace', { path: chineseWorkspace.path }), chineseWorkspace);
  await admin('PUT', '/workspace', { path: 'D:\\项目\\\uFFFD' }, { expect: 422 });
  assert.deepEqual(await admin('GET', '/workspace'), chineseWorkspace);
  await admin('POST', '/workspace/pick', undefined, { expect: 501 });

  // 模型配置：未配置时对话拒绝；保存后只露出掩码；可以清除。
  const ai0 = await admin('GET', '/ai/config');
  assert.equal(ai0.configured, false);
  await admin('POST', '/ai/chat', { message: '你好' }, { expect: 409 });
  const ai1 = await admin('PUT', '/ai/config', { provider: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'fake-1', key: 'sk-local-1234' });
  assert.equal(ai1.configured, true);
  assert.equal(ai1.keyHint, '••••1234');
  assert.equal('key' in ai1, false);
  await admin('PUT', '/ai/config', { provider: 'nope' }, { expect: 422 });
  await admin('DELETE', '/ai/config');
  assert.equal((await admin('GET', '/ai/config')).configured, false);

  // 幂等键：同键同参重放，同键异参 409。
  const claimKey = 'claim-1';
  const claimed = await zhou('POST', '/projects/p_report/tasks/t_clean/claims', { task_rev: 1 }, { key: claimKey, expect: 201 });
  const replay = await zhou('POST', '/projects/p_report/tasks/t_clean/claims', { task_rev: 1 }, { key: claimKey, expect: 201 });
  assert.deepEqual(replay, claimed);
  await zhou('POST', '/projects/p_report/tasks/t_clean/claims', { task_rev: 2 }, { key: claimKey, expect: 409 });
  await zhou('POST', '/projects/p_report/tasks/t_clean/claims', { task_rev: 1 }, { expect: 409 });
  await zhou('POST', '/projects/p_report/tasks/t_clean/heartbeat', { task_rev: 1, lease_id: claimed.lease_id, fence: claimed.fence });

  // 三步上传：声明大小和哈希，校验后确认成不可变版本。
  const bytes = Buffer.from('# 数据清洗结果\n\n有效样本 318 条。\n', 'utf8');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const upload = await zhou('POST', '/projects/p_report/uploads', { name: '清洗结果.md', category: 'report', size_bytes: bytes.length, sha256: sha }, { expect: 201 });
  await zhou('PUT', `/projects/p_report/uploads/${upload.upload_id}/content`, Buffer.from('内容不一致'), { raw: true, expect: 422 });
  await zhou('PUT', `/projects/p_report/uploads/${upload.upload_id}/content`, bytes, { raw: true, expect: 204 });
  const version = await zhou('POST', `/projects/p_report/uploads/${upload.upload_id}/commit`, undefined, { expect: 201 });
  assert.equal(version.version_no, 1);
  const download = await fetch(`${base}/projects/p_report/file-versions/${version.version_id}/content`, { headers: { Authorization: `Bearer ${(await login('周序')).access_token}` } });
  assert.equal(download.headers.get('x-file-sha256'), sha);

  const archiveVersion = async (base_version_id) => {
    const prepared = await zhou('POST', '/projects/p_report/uploads', {
      name: '清洗结果.md', category: 'report', size_bytes: bytes.length, sha256: sha, file_id: version.file_id, base_version_id,
    }, { expect: 201 });
    await zhou('PUT', `/projects/p_report/uploads/${prepared.upload_id}/content`, bytes, { raw: true, expect: 204 });
    return zhou('POST', `/projects/p_report/uploads/${prepared.upload_id}/commit`, undefined, { expect: 201 });
  };
  const nextVersion = await archiveVersion(version.version_id);
  const conflicting = await archiveVersion(version.version_id);
  const updated = await archiveVersion(nextVersion.version_id);
  assert.equal(nextVersion.is_conflict, false);
  assert.equal(conflicting.is_conflict, true);
  assert.equal(conflicting.parent_version_id, version.version_id);
  assert.equal(updated.is_conflict, false);
  assert.equal(updated.version_no, 4);

  const submitted = await zhou('POST', '/projects/p_report/tasks/t_clean/submissions', { task_rev: 1, lease_id: claimed.lease_id, fence: claimed.fence, summary: '清洗完成', file_version_ids: [version.version_id] }, { expect: 201 });
  await lin('POST', '/projects/p_report/tasks/t_clean/reviews', { task_rev: 1, submission_id: submitted.id, decision: 'accept', note: '' }, { expect: 403 });
  // 运行设置：模型路由、执行模式与工具会应用到此后派发的托管运行。
  const defaultRuntime = await admin('GET', '/projects/p_report/runtime');
  assert.equal(defaultRuntime.approval, 'auto');
  assert.equal(defaultRuntime.model_route, null);
  await lin('PUT', '/projects/p_report/runtime', { model_route: 'anthropic-messages' }, { expect: 403 });
  const savedRuntime = await admin('PUT', '/projects/p_report/runtime', { model_route: 'anthropic-messages', approval: 'approve', tools: { browser: false, terminal: true } });
  assert.deepEqual(savedRuntime, { model_route: 'anthropic-messages', approval: 'approve', tools: { browser: false, terminal: true } });
  await admin('PUT', '/projects/p_report/runtime', { model_route: 'bad route!' }, { expect: 422 });
  await admin('POST', '/projects/p_report/tasks/t_clean/reviews', { task_rev: 1, submission_id: submitted.id, decision: 'accept', note: '可复核' });
  const progress = await admin('GET', '/projects/p_report/progress');
  assert.equal(progress.accepted_points, 5);
  assert.equal(progress.percent, 50);

  // 后继任务就绪后由托管运行领取：使用项目路由与工具，先人工回答，再等提交批准。
  const ready = await admin('GET', '/projects/p_report/tasks/t_write');
  assert.equal(ready.state, 'running');
  assert.deepEqual(ready.input_version_ids.sort(), ['v_brief', version.version_id].sort());
  const runs = await admin('GET', '/projects/p_report/runs?task_id=t_write');
  const runId = runs.items[0].id;
  const detail = await until(async () => {
    const value = await admin('GET', `/projects/p_report/runs/${runId}/detail`);
    return value.run.state === 'waiting_user' ? value : null;
  }, '运行等待人工回答');
  assert.equal(detail.run.route_id, 'anthropic-messages');
  assert.deepEqual(detail.tools, { browser: false, terminal: true });
  await admin('POST', `/projects/p_report/runs/${runId}/resume`, { expected_step: detail.run.step + 1, answer: '读者是管理层' }, { expect: 409 });
  await admin('POST', `/projects/p_report/runs/${runId}/resume`, { expected_step: detail.run.step, answer: '读者是管理层，重点写预算与培训建议。' });
  const approval = await until(async () => {
    const value = await admin('GET', `/projects/p_report/runs/${runId}/detail`);
    return value.run.state === 'waiting_user' && value.question?.kind === 'approve' ? value : null;
  }, '运行等待提交批准');
  await admin('POST', `/projects/p_report/runs/${runId}/resume`, { expected_step: approval.run.step, answer: '提交' });
  const done = await until(async () => {
    const value = await admin('GET', `/projects/p_report/runs/${runId}/detail`);
    return value.run.state === 'succeeded' ? value : null;
  }, '运行提交交付');
  assert.equal(done.artifacts[0].name, '撰写报告.md');
  const review = await admin('GET', '/projects/p_report/tasks/t_write/submissions');
  await admin('POST', '/projects/p_report/tasks/t_write/reviews', { task_rev: 1, submission_id: review.items[0].id, decision: 'accept', note: '结论清楚' });
  const final = await admin('GET', '/projects/p_report/progress');
  assert.equal(final.percent, 100);

  // 计划变更：新增 2 点任务后进度按新分母计算；依赖成环时作业失败并保留原计划。
  const head = await admin('GET', '/projects/p_report/plan');
  const patch = await admin('PATCH', '/projects/p_report/plan', { base_plan_rev: head.active_plan_rev, base_edit_seq: head.edit_seq, reason: '补充复核', ops: [{ op: 'add', task_id: 't_review', fields: { title: '复核', acceptance: '核对数字与来源。', points: 2, effort_hours: 8, executor: 'mcp' } }] }, { expect: 202 });
  const published = await until(async () => {
    const job = await admin('GET', `/projects/p_report/plan-jobs/${patch.id}`);
    return job.state === 'published' ? job : null;
  }, '计划发布');
  assert.equal(published.published_rev, head.active_plan_rev + 1);
  const after = await admin('GET', '/projects/p_report/progress');
  assert.equal(after.total_points, 12);
  assert.equal(after.percent, 83.3);
  const cyclic = await admin('PATCH', '/projects/p_report/plan', { base_plan_rev: after.plan_rev, base_edit_seq: 0, reason: '制造环', ops: [{ op: 'add', task_id: 't_loop', fields: { title: '循环任务', acceptance: '用于验证依赖成环。', points: 1, effort_hours: 8, executor: 'mcp', depends_on: ['t_review'] } }, { op: 'edit', task_id: 't_review', fields: { depends_on: ['t_loop'] } }] }, { expect: 202 });
  const failed = await until(async () => {
    const job = await admin('GET', `/projects/p_report/plan-jobs/${cyclic.id}`);
    return job.state === 'failed' ? job : null;
  }, '计划作业失败');
  assert.match(failed.problem.message, /成环/);
  const kept = await admin('GET', '/projects/p_report/tasks/t_loop', undefined, { expect: 404 });
  assert.equal(kept.code, 'NOT_FOUND');
  await admin('PATCH', '/projects/p_report/plan', { base_plan_rev: 0, base_edit_seq: 0, reason: '过期', ops: [{ op: 'remove', task_id: 't_review' }] }, { expect: 409 });

  // 邀请与兑换：一次性链接，第二位成员兑换后加入项目。
  const invite = await admin('POST', '/projects/p_report/invites', { project_role: 'reviewer', ttl_minutes: 60 }, { expect: 201 });
  const token = new URL(invite.invite_url.replace('/#/', '/')).searchParams.get('token');
  const membership = await zhou('POST', '/invites/redeem', { invite_token: token });
  assert.equal(membership.role, 'reviewer');
  await zhou('POST', '/invites/redeem', { invite_token: token }, { expect: 409 });

  // 事件流：按游标续订，能读到新增事件。
  const events = await fetch(`${base}/projects/p_report/events?after=${final.event_cursor}`, { headers: { Authorization: `Bearer ${(await login('管理员')).access_token}` } });
  assert.equal(events.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = events.body.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /event: message/);
  await reader.cancel();

  console.log('PASS 模拟服务：登录、任务状态机、三步上传、验收解锁、托管运行、计划变更、幂等键、邀请与项目隔离。');
} finally {
  server.close();
  rmSync(configDir, { recursive: true, force: true });
}
