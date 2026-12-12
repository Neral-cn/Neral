// 大文件与清理回归：node mock/smoke.mjs（npm run mock:test）。
// 覆盖 >100 MiB 真实流式上传下载、部署上限、失败与中断、并发写入、公开字段和正常停机清理。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockApi } from './api.mjs';

const servers = new Set();
const stagingDirectories = async () =>
  (await readdir(work)).filter((name) => name.startsWith('neral-demo-uploads-'));
const partialUploads = async () => (await Promise.all(
  (await stagingDirectories()).map((name) => readdir(join(work, name))),
)).flat().filter((name) => name.endsWith('.part'));

async function startApi(limit, now) {
  const api = createMockApi({ uploadDirectory: work, uploadLimit: limit ?? '', now });
  const server = http.createServer((req, res) => {
    api.handle(req, res).then((handled) => { if (!handled) res.writeHead(404).end(); }).catch((error) => {
      console.error('[smoke]', error);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const instance = {
    api,
    origin,
    async close() {
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections?.();
      await Promise.all([closed, api.close()]);
      servers.delete(instance);
    },
  };
  servers.add(instance);
  return instance;
}

async function call(origin, path, { method = 'GET', token, body, key, stream } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method !== 'GET') headers['Idempotency-Key'] = key ?? crypto.randomUUID();
  let payload;
  if (stream) {
    payload = Readable.toWeb(stream);
    headers['Content-Type'] = 'application/octet-stream';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(origin + '/api/v1' + path, { method, headers, body: payload, duplex: stream ? 'half' : undefined });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

async function login(origin, username) {
  const { data } = await call(origin, '/auth/dev-login', { method: 'POST', body: { username } });
  return data.access_token;
}

async function digestOf(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// 最小 bencode 编码，用于构造可验证的私有 .torrent。
const benc = (value) => {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length + ':'), value]);
  if (typeof value === 'string') return benc(Buffer.from(value, 'utf8'));
  if (typeof value === 'number') return Buffer.from('i' + value + 'e');
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(benc), Buffer.from('e')]);
  return Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort().flatMap((key) => [benc(key), benc(value[key])]), Buffer.from('e')]);
};
const privateTorrent = (name, bytes, announce) => {
  const pieceLength = 256 * 1024;
  const pieces = [];
  for (let offset = 0; offset < bytes.length; offset += pieceLength) {
    pieces.push(createHash('sha1').update(bytes.subarray(offset, offset + pieceLength)).digest());
  }
  const info = { length: bytes.length, name, 'piece length': pieceLength, pieces: Buffer.concat(pieces), private: 1 };
  return {
    torrent: benc({ announce, info }),
    infoHash: createHash('sha1').update(benc(info)).digest('hex'),
    name,
    length: bytes.length,
  };
};

async function writeRandomFile(path, size) {
  const out = createWriteStream(path);
  for (let written = 0; written < size;) {
    const chunk = randomBytes(Math.min(4 * 1024 * 1024, size - written));
    written += chunk.length;
    if (!out.write(chunk)) await once(out, 'drain');
  }
  await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
}

async function declareUpload(origin, token, project, file, size, sha256, extra = {}) {
  return call(origin, `/projects/${project}/uploads`, {
    method: 'POST', token,
    body: { name: file.split(/[\\/]/).at(-1), category: 'other', size_bytes: size, sha256, ...extra },
  });
}

async function waitForPartial(count) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await partialUploads()).length === count) return;
    await delay(10);
  }
  assert.fail(`暂存片段应为 ${count} 份`);
}

async function beginPartial(origin, token, uploadId) {
  const request = http.request(origin + `/api/v1/projects/p_report/uploads/${uploadId}/content`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Length': 64 * 1024 },
  });
  request.on('error', () => {});
  const closed = new Promise((resolve) => request.once('close', resolve));
  request.write(Buffer.alloc(4096));
  await waitForPartial(1);
  return { request, closed };
}

const work = await mkdtemp(join(tmpdir(), 'neral-smoke-'));
try {
  // 1. 真实 >100 MiB 上传、公开字段和流式下载校验。
  const large = await startApi();
  const token = await login(large.origin, '林知夏');
  const bigPath = join(work, '大文件.bin');
  const bigSize = 120 * 1024 * 1024;
  await writeRandomFile(bigPath, bigSize);
  const bigHash = await digestOf(bigPath);
  const declared = await declareUpload(large.origin, token, 'p_report', bigPath, bigSize, bigHash);
  assert.equal(declared.status, 201, JSON.stringify(declared.data));
  const written = await call(large.origin, `/projects/p_report/uploads/${declared.data.upload_id}/content`, {
    method: 'PUT', token, stream: createReadStream(bigPath),
  });
  assert.equal(written.status, 204);
  const committed = await call(large.origin, `/projects/p_report/uploads/${declared.data.upload_id}/commit`, { method: 'POST', token });
  assert.equal(committed.status, 201, JSON.stringify(committed.data));
  assert.equal(committed.data.sha256, bigHash);
  for (const field of ['_path', '_bytes', '_project_id']) {
    assert.ok(!(field in committed.data), `提交结果不应包含 ${field}`);
  }
  const listed = await call(large.origin, '/projects/p_report/file-versions', { token });
  const found = listed.data.items.find((item) => item.version_id === committed.data.version_id);
  assert.ok(found, '版本列表应包含新版本');
  assert.ok(!('_path' in found) && !('_bytes' in found), '版本列表不应暴露内部字段');

  const download = await fetch(large.origin + `/api/v1/projects/p_report/file-versions/${committed.data.version_id}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(download.status, 200);
  assert.equal(Number(download.headers.get('Content-Length')), bigSize);
  const hash = createHash('sha256');
  let received = 0;
  for await (const chunk of download.body) {
    received += chunk.length;
    hash.update(chunk);
  }
  assert.equal(received, bigSize);
  assert.equal(hash.digest('hex'), bigHash);
  await large.close();

  // 2. 并发写入同一上传：只有一个写入者，失败的请求不会删掉正常请求的文件。
  const race = await startApi();
  const raceToken = await login(race.origin, '林知夏');
  const racePath = join(work, '并发.bin');
  await writeFile(racePath, randomBytes(2 * 1024 * 1024));
  const raceHash = await digestOf(racePath);
  const raceUpload = await declareUpload(race.origin, raceToken, 'p_report', racePath, 2 * 1024 * 1024, raceHash);
  const put = () => call(race.origin, `/projects/p_report/uploads/${raceUpload.data.upload_id}/content`, {
    method: 'PUT', token: raceToken, stream: createReadStream(racePath),
  });
  const results = await Promise.all([put(), put()]);
  assert.deepEqual(results.map((result) => result.status).sort(), [204, 409]);
  const raceCommit = await call(race.origin, `/projects/p_report/uploads/${raceUpload.data.upload_id}/commit`, { method: 'POST', token: raceToken });
  assert.equal(raceCommit.status, 201, JSON.stringify(raceCommit.data));
  assert.equal(raceCommit.data.sha256, raceHash);

  // 3. 错误哈希和超限都会被拒绝，并且不留暂存文件。
  const badPath = join(work, '错哈希.bin');
  await writeFile(badPath, randomBytes(64 * 1024));
  const badUpload = await declareUpload(race.origin, raceToken, 'p_report', badPath, 64 * 1024, 'f'.repeat(64));
  const badPut = await call(race.origin, `/projects/p_report/uploads/${badUpload.data.upload_id}/content`, {
    method: 'PUT', token: raceToken, stream: createReadStream(badPath),
  });
  assert.equal(badPut.status, 422);
  assert.equal(badPut.data.code, 'CHECKSUM_MISMATCH');
  const oversize = await declareUpload(race.origin, raceToken, 'p_report', badPath, 64 * 1024, await digestOf(badPath));
  const oversizePut = await call(race.origin, `/projects/p_report/uploads/${oversize.data.upload_id}/content`, {
    method: 'PUT', token: raceToken, stream: createReadStream(join(work, '大文件.bin')),
  });
  assert.equal(oversizePut.status, 413);
  assert.deepEqual(await partialUploads(), [], '失败的上传不应留下暂存文件');

  const uploadHash = await digestOf(badPath);
  const interrupted = await declareUpload(race.origin, raceToken, 'p_report', badPath, 64 * 1024, uploadHash);
  const { upload_id: interruptedId } = interrupted.data;
  const { request, closed } = await beginPartial(race.origin, raceToken, interruptedId);
  request.destroy();
  await closed;
  await waitForPartial(0);
  const resumed = await call(race.origin, `/projects/p_report/uploads/${interruptedId}/content`, {
    method: 'PUT', token: raceToken, stream: createReadStream(badPath),
  });
  assert.equal(resumed.status, 204, '连接中断后可以重新上传同一文件');

  const active = await declareUpload(race.origin, raceToken, 'p_report', badPath, 64 * 1024, uploadHash);
  const pending = await beginPartial(race.origin, raceToken, active.data.upload_id);
  await race.close();
  await pending.closed;
  assert.deepEqual(await stagingDirectories(), [], '停机应等待活动上传释放文件句柄，再删除暂存目录');

  // 4. 部署上限可配置：超过上限的声明直接被拒绝。
  const limited = await startApi(1024 * 1024);
  const limitedToken = await login(limited.origin, '林知夏');
  assert.equal((await call(limited.origin, '/limits')).status, 401);
  const limits = await call(limited.origin, '/limits', { token: limitedToken });
  assert.equal(limits.data.max_upload_bytes, 1024 * 1024);
  assert.equal(limits.data.max_upload_source, 'deployment');
  const refused = await declareUpload(limited.origin, limitedToken, 'p_report', bigPath, bigSize, bigHash);
  assert.equal(refused.status, 422);
  const invalidSize = await declareUpload(limited.origin, limitedToken, 'p_report', badPath, 3.5, uploadHash);
  assert.equal(invalidSize.status, 422);
  await limited.close();

  const fallback = await startApi('invalid');
  const fallbackToken = await login(fallback.origin, '林知夏');
  const defaultLimits = await call(fallback.origin, '/limits', { token: fallbackToken });
  assert.deepEqual(defaultLimits.data, { max_upload_bytes: 1024 ** 3, max_upload_source: 'default' });
  await fallback.close();

  assert.deepEqual(await stagingDirectories(), [], '正常停机后不应留下暂存目录');

  // 5. 任务完成、验收、退回、重开、权限与进度口径。
  let taskClock = Date.now();
  const flow = await startApi(undefined, () => taskClock);
  const admin = await login(flow.origin, '管理员');
  const lin = await login(flow.origin, '林知夏');
  const zhou = await login(flow.origin, '周序');
  const taskOf = async (taskId, token) => (await call(flow.origin, `/projects/p_report/tasks/${taskId}`, { token })).data;
  const progressOf = async () => (await call(flow.origin, '/projects/p_report/progress', { token: admin })).data;
  const uploadVersion = async (token, name, text) => {
    const path = join(work, name);
    await writeFile(path, text);
    const size = Buffer.byteLength(text);
    const digest = createHash('sha256').update(text).digest('hex');
    const declared = await declareUpload(flow.origin, token, 'p_report', path, size, digest);
    assert.equal(declared.status, 201, JSON.stringify(declared.data));
    const written = await call(flow.origin, `/projects/p_report/uploads/${declared.data.upload_id}/content`, {
      method: 'PUT', token, stream: createReadStream(path),
    });
    assert.equal(written.status, 204, JSON.stringify(written.data));
    const committed = await call(flow.origin, `/projects/p_report/uploads/${declared.data.upload_id}/commit`, { method: 'POST', token });
    assert.equal(committed.status, 201, JSON.stringify(committed.data));
    return committed.data;
  };

  const initialProgress = await progressOf();
  assert.equal(initialProgress.accepted_points, 2, '初始只有已完成的摘要任务计分');
  assert.equal(initialProgress.total_points, 10);
  assert.equal((await taskOf('t_write', admin)).state, 'planned', '前置未完成时报告任务等待');

  const claim = () => call(flow.origin, '/projects/p_report/tasks/t_clean/claims', { method: 'POST', token: zhou, body: { task_rev: 1 } });
  const firstClaim = await claim();
  assert.equal(firstClaim.status, 201, JSON.stringify(firstClaim.data));
  const credentials = { task_rev: 1, lease_id: firstClaim.data.lease_id, fence: firstClaim.data.fence };
  const unrelatedBlock = await call(flow.origin, '/projects/p_report/tasks/t_clean/block', {
    method: 'POST', token: lin, body: { ...credentials, reason: '不属于我的任务' },
  });
  assert.equal(unrelatedBlock.status, 403);
  taskClock = Date.parse(firstClaim.data.expires_at);
  const expiredRenewal = await call(flow.origin, '/projects/p_report/tasks/t_clean/heartbeat', {
    method: 'POST', token: zhou, body: credentials,
  });
  assert.equal(expiredRenewal.status, 409);
  const expiredCompletion = await call(flow.origin, '/projects/p_report/tasks/t_clean/complete', {
    method: 'POST', token: zhou, body: credentials,
  });
  assert.equal(expiredCompletion.status, 409);
  const claimClean = await claim();
  assert.equal(claimClean.status, 201, JSON.stringify(claimClean.data));
  assert.ok(claimClean.data.fence > firstClaim.data.fence);
  const cleanFile = await uploadVersion(zhou, '清洗结果.md', '# 清洗结果\n\n- 原始记录 120 条\n- 复核通过\n');
  const submitClean = await call(flow.origin, '/projects/p_report/tasks/t_clean/submissions', {
    method: 'POST', token: zhou,
    body: { task_rev: 1, lease_id: claimClean.data.lease_id, fence: claimClean.data.fence, summary: '已清洗并附结果。', file_version_ids: [cleanFile.version_id] },
  });
  assert.equal(submitClean.status, 201, JSON.stringify(submitClean.data));
  assert.equal((await progressOf()).accepted_points, 5, '提交交付并完成时立即计入进度');
  const cleanAfterSubmit = await taskOf('t_clean', admin);
  assert.equal(cleanAfterSubmit.state, 'in_review');
  assert.equal(cleanAfterSubmit.review_state, 'pending');
  assert.equal(cleanAfterSubmit.completion_kind, 'delivery');
  assert.equal(cleanAfterSubmit.review_file_count, 1);
  assert.equal((await taskOf('t_write', admin)).state, 'ready', '前置任务完成即释放下游任务');

  const memberReview = await call(flow.origin, '/projects/p_report/tasks/t_clean/reviews', {
    method: 'POST', token: lin, body: { task_rev: 1, submission_id: submitClean.data.id, decision: 'accept', note: '' },
  });
  assert.equal(memberReview.status, 403, '普通成员不能验收');
  const acceptedClean = await call(flow.origin, '/projects/p_report/tasks/t_clean/reviews', {
    method: 'POST', token: admin, body: { task_rev: 1, submission_id: submitClean.data.id, decision: 'accept', note: '复核通过。' },
  });
  assert.equal(acceptedClean.status, 200, JSON.stringify(acceptedClean.data));
  assert.equal((await progressOf()).accepted_points, 5, '管理员验收不重复计分');
  const versionsAfterAccept = await call(flow.origin, '/projects/p_report/file-versions', { token: admin });
  assert.ok(versionsAfterAccept.data.items.some((item) => item.version_id === cleanFile.version_id), '验收后文件版本仍可查');

  const reopenClean = await call(flow.origin, '/projects/p_report/tasks/t_clean/reopen', { method: 'POST', token: admin, body: { task_rev: 1 } });
  assert.equal(reopenClean.status, 200, JSON.stringify(reopenClean.data));
  const cleanRev = reopenClean.data.task_rev;
  assert.equal(cleanRev, 2);
  assert.equal((await progressOf()).accepted_points, 2, '重新打开后进度立即回落');
  assert.equal((await taskOf('t_write', admin)).state, 'planned', '前置被重开后下游回到等待');

  const claimCleanAgain = await call(flow.origin, '/projects/p_report/tasks/t_clean/claims', { method: 'POST', token: zhou, body: { task_rev: cleanRev } });
  assert.equal(claimCleanAgain.status, 201, JSON.stringify(claimCleanAgain.data));
  const wrongLease = await call(flow.origin, '/projects/p_report/tasks/t_clean/complete', {
    method: 'POST', token: zhou,
    body: { task_rev: cleanRev, lease_id: 'L_wrong', fence: 0, summary: '' },
  });
  assert.equal(wrongLease.status, 409, '错误领取不能标记完成');
  const completeClean = await call(flow.origin, '/projects/p_report/tasks/t_clean/complete', {
    method: 'POST', token: zhou,
    body: { task_rev: cleanRev, lease_id: claimCleanAgain.data.lease_id, fence: claimCleanAgain.data.fence, summary: '数据复核完成。' },
  });
  assert.equal(completeClean.status, 201, JSON.stringify(completeClean.data));
  assert.equal((await progressOf()).accepted_points, 5, '无附件直接完成也立即计分');
  const cleanDone = await taskOf('t_clean', admin);
  assert.equal(cleanDone.state, 'accepted');
  assert.equal(cleanDone.review_state, 'pending', '直接完成不伪造验收');
  assert.equal(cleanDone.completion_kind, 'completion');
  const memberReopen = await call(flow.origin, '/projects/p_report/tasks/t_clean/reopen', { method: 'POST', token: zhou, body: { task_rev: 1 } });
  assert.equal(memberReopen.status, 403, '普通成员不能重新打开任务');
  const acceptCompletion = await call(flow.origin, '/projects/p_report/tasks/t_clean/reviews', {
    method: 'POST', token: admin, body: { task_rev: cleanRev, submission_id: completeClean.data.id, decision: 'accept', note: '' },
  });
  assert.equal(acceptCompletion.status, 200, JSON.stringify(acceptCompletion.data));
  assert.equal((await progressOf()).accepted_points, 5, '直接完成的验收登记不重复计分');

  const claimWrite = await call(flow.origin, '/projects/p_report/tasks/t_write/claims', { method: 'POST', token: lin, body: { task_rev: 1 } });
  assert.equal(claimWrite.status, 201, JSON.stringify(claimWrite.data));
  const writeFileVersion = await uploadVersion(lin, '调研报告.md', '# 客户调研报告\n\n## 结论\n\n- 培训与分期付款是可行方向\n');
  const submitWrite = await call(flow.origin, '/projects/p_report/tasks/t_write/submissions', {
    method: 'POST', token: lin,
    body: { task_rev: 1, lease_id: claimWrite.data.lease_id, fence: claimWrite.data.fence, summary: '报告初稿完成。', file_version_ids: [writeFileVersion.version_id] },
  });
  assert.equal(submitWrite.status, 201, JSON.stringify(submitWrite.data));
  assert.equal((await progressOf()).accepted_points, 10);
  const returnWrite = await call(flow.origin, '/projects/p_report/tasks/t_write/reviews', {
    method: 'POST', token: admin, body: { task_rev: 1, submission_id: submitWrite.data.id, decision: 'return', note: '补充行动建议。' },
  });
  assert.equal(returnWrite.status, 200, JSON.stringify(returnWrite.data));
  assert.equal((await progressOf()).accepted_points, 5, '退回后进度正确回落');
  const returnedTask = await taskOf('t_write', admin);
  assert.equal(returnedTask.state, 'ready');
  assert.equal(returnedTask.task_rev, 2);
  const writeRev = returnedTask.task_rev;
  const claimWriteAgain = await call(flow.origin, '/projects/p_report/tasks/t_write/claims', { method: 'POST', token: lin, body: { task_rev: writeRev } });
  assert.equal(claimWriteAgain.status, 201, JSON.stringify(claimWriteAgain.data));
  const completeWrite = await call(flow.origin, '/projects/p_report/tasks/t_write/complete', {
    method: 'POST', token: lin,
    body: { task_rev: writeRev, lease_id: claimWriteAgain.data.lease_id, fence: claimWriteAgain.data.fence, summary: '' },
  });
  assert.equal(completeWrite.status, 201, JSON.stringify(completeWrite.data));
  assert.equal((await progressOf()).accepted_points, 10);
  const otherMemberComplete = await call(flow.origin, '/projects/p_report/tasks/t_write/complete', {
    method: 'POST', token: zhou, body: { task_rev: 1, summary: '' },
  });
  assert.equal(otherMemberComplete.status, 409, '已完成任务不能被其他成员重复完成');
  const memberAcceptWrite = await call(flow.origin, '/projects/p_report/tasks/t_write/reviews', {
    method: 'POST', token: zhou, body: { task_rev: 1, submission_id: completeWrite.data.id, decision: 'accept', note: '' },
  });
  assert.equal(memberAcceptWrite.status, 403, '普通成员不能验收直接完成');
  const acceptWrite = await call(flow.origin, '/projects/p_report/tasks/t_write/reviews', {
    method: 'POST', token: admin, body: { task_rev: writeRev, submission_id: completeWrite.data.id, decision: 'accept', note: '' },
  });
  assert.equal(acceptWrite.status, 200, JSON.stringify(acceptWrite.data));
  assert.equal((await progressOf()).accepted_points, 10, '全部完成后进度保持 100%');
  const staleComplete = await call(flow.origin, '/projects/p_report/tasks/t_write/complete', {
    method: 'POST', token: lin, body: { task_rev: 99, summary: '' },
  });
  assert.equal(staleComplete.status, 409, '旧任务修订不能写入完成');

  const cleanHistory = await call(flow.origin, '/projects/p_report/tasks/t_clean/submissions', { token: admin });
  assert.equal(cleanHistory.data.items.length, 2, '重开后提交与验收历史保留');
  assert.equal(cleanHistory.data.items[0].submitter_id, 'u_zhou');
  assert.equal(cleanHistory.data.items[0].kind, 'delivery');
  assert.deepEqual(cleanHistory.data.items[0].file_version_ids, [cleanFile.version_id], '已提交文件版本不可变');
  assert.equal(cleanHistory.data.items[0].reviewer_id, 'u_admin');
  assert.equal(cleanHistory.data.items[1].kind, 'completion');
  assert.deepEqual(cleanHistory.data.items[1].file_version_ids, []);
  const writeHistory = await call(flow.origin, '/projects/p_report/tasks/t_write/submissions', { token: admin });
  assert.equal(writeHistory.data.items.length, 2);
  assert.equal(writeHistory.data.items[0].state, 'rejected', '退回记录保留');
  assert.deepEqual(writeHistory.data.items[0].file_version_ids, [writeFileVersion.version_id]);
  assert.equal(writeHistory.data.items[1].kind, 'completion');
  const cleanRuns = await call(flow.origin, '/projects/p_report/runs?task_id=t_clean', { token: admin });
  const writeRuns = await call(flow.origin, '/projects/p_report/runs?task_id=t_write', { token: admin });
  assert.equal(cleanRuns.data.items.length, 0, '成员完成任务不创建托管运行');
  assert.equal(writeRuns.data.items.length, 0, '完成与重开不触发新运行');
  await flow.close();

  // 6. 能力握手、自定义类别、私有磁力/种子、领取状态与移出成员。
  let extraClock = Date.now();
  const extra = await startApi(undefined, () => extraClock);
  const exAdmin = await login(extra.origin, '管理员');
  const exLin = await login(extra.origin, '林知夏');
  const exZhou = await login(extra.origin, '周序');
  const ex = (path, options) => call(extra.origin, path, options);

  // 能力握手与版本头：前端据此区分新版 mock、旧驻留实例和上游 404。
  const capsResponse = await fetch(extra.origin + '/api/v1/capabilities', { headers: { Authorization: `Bearer ${exLin}` } });
  assert.equal(capsResponse.status, 200);
  assert.equal(capsResponse.headers.get('x-neral-api-version'), '2');
  const caps = await capsResponse.json();
  assert.ok(caps.features.includes('file.custom-category') && caps.features.includes('task.reopen') && caps.features.includes('member.remove'), '能力握手应声明新版功能');
  assert.equal(caps.transfer.bridge, false);
  const projectsResponse = await fetch(extra.origin + '/api/v1/projects', { headers: { Authorization: `Bearer ${exLin}` } });
  assert.equal(projectsResponse.headers.get('x-neral-api-version'), '2', '普通 JSON 响应也带版本头');

  // 自定义类别：去首尾空格后持久化，与 MIME/后缀独立，可在列表过滤。
  const customText = 'custom category\n';
  const customPath = join(work, '自定义类别.txt');
  await writeFile(customPath, customText);
  const customSize = Buffer.byteLength(customText);
  const customDigest = createHash('sha256').update(customText).digest('hex');
  const customDeclared = await ex('/projects/p_report/uploads', { method: 'POST', token: exLin, body: {
    name: '自定义类别.txt', category: '  市场资料  ', size_bytes: customSize, sha256: customDigest,
  } });
  assert.equal(customDeclared.status, 201, JSON.stringify(customDeclared.data));
  const customWritten = await ex(`/projects/p_report/uploads/${customDeclared.data.upload_id}/content`, {
    method: 'PUT', token: exLin, stream: createReadStream(customPath),
  });
  assert.equal(customWritten.status, 204);
  const customCommit = await ex(`/projects/p_report/uploads/${customDeclared.data.upload_id}/commit`, { method: 'POST', token: exLin });
  assert.equal(customCommit.status, 201, JSON.stringify(customCommit.data));
  assert.equal(customCommit.data.category, '市场资料', '自定义类别应去掉首尾空格后原样保存');
  assert.equal(customCommit.data.mime, 'text/plain', 'MIME 由文件后缀决定，与业务类别无关');
  const otherMemberFile = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${customCommit.data.version_id}/content`, {
    headers: { Authorization: `Bearer ${exZhou}` },
  });
  assert.equal(otherMemberFile.status, 200, '普通成员可下载他人在同一个项目上传的普通文件');
  assert.equal(await otherMemberFile.text(), customText);
  const customList = await ex('/projects/p_report/file-versions?category=' + encodeURIComponent('市场资料'), { token: exLin });
  assert.ok(customList.data.items.some((item) => item.version_id === customCommit.data.version_id), '按自定义类别筛选能查到版本');
  const planList = await ex('/projects/p_report/file-versions?category=plan', { token: exLin });
  assert.ok(!planList.data.items.some((item) => item.version_id === customCommit.data.version_id), '别的预设类别不会包含自定义类别版本');
  const emptyCategory = await ex('/projects/p_report/uploads', { method: 'POST', token: exLin, body: {
    name: '空类别.txt', category: '   ', size_bytes: 1, sha256: 'a'.repeat(64),
  } });
  assert.equal(emptyCategory.status, 422, '空类别应被拒绝');
  const longCategory = await ex('/projects/p_report/uploads', { method: 'POST', token: exLin, body: {
    name: '长类别.txt', category: '类'.repeat(33), size_bytes: 1, sha256: 'a'.repeat(64),
  } });
  assert.equal(longCategory.status, 422, '超长类别应被拒绝');

  // 私有磁力登记：项目内种源可用时立即可取回原文件；刷新（重新查询）后类别与传输信息仍在。
  const magnetPayload = randomBytes(320 * 1024);
  const magnetSha = createHash('sha256').update(magnetPayload).digest('hex');
  const announce = 'neral://demo-host/p_report/announce';
  // 用同一份内容构造规范私有种子，磁力登记使用其真实 info hash，便于验证 .torrent 导出。
  const magnetMeta = privateTorrent('磁力样例.bin', magnetPayload, announce);
  const magnetHash = magnetMeta.infoHash;
  const seedMagnet = await ex('/projects/p_report/seeds', { method: 'POST', token: exLin, body: {
    content_base64: magnetPayload.toString('base64'), sha256: magnetSha, info_hash: magnetHash, announce, name: '磁力样例.bin',
  } });
  assert.equal(seedMagnet.status, 201, JSON.stringify(seedMagnet.data));
  assert.equal(seedMagnet.data.availability, 'seeding');
  const differentPayload = await ex('/projects/p_report/seeds', { method: 'POST', token: exLin, body: {
    content_base64: Buffer.from('different bytes').toString('base64'), info_hash: magnetHash, announce, name: '磁力样例.bin',
  } });
  assert.equal(differentPayload.status, 422, '原始文件必须匹配种子 hash，既有版本不可替换字节');
  const magnet = 'magnet:?' + new URLSearchParams({ xt: 'urn:btih:' + magnetHash, dn: '磁力样例.bin', tr: announce }).toString();
  const magnetDeclared = await ex('/projects/p_report/uploads', { method: 'POST', token: exZhou, body: {
    mode: 'magnet', magnet, name: '磁力样例.bin', category: '交付素材', task_id: 't_clean',
  } });
  assert.equal(magnetDeclared.status, 201, JSON.stringify(magnetDeclared.data));
  const magnetCommit = await ex(`/projects/p_report/uploads/${magnetDeclared.data.upload_id}/commit`, { method: 'POST', token: exZhou });
  assert.equal(magnetCommit.status, 201, JSON.stringify(magnetCommit.data));
  assert.equal(magnetCommit.data.category, '交付素材');
  assert.equal(magnetCommit.data.task_id, 't_clean', '磁力版本保留任务绑定');
  assert.equal(magnetCommit.data.sha256, magnetSha, '有项目内种源时版本回填 SHA-256');
  assert.equal(magnetCommit.data.size_bytes, magnetPayload.length);
  assert.equal(magnetCommit.data.transfer.kind, 'magnet');
  assert.equal(magnetCommit.data.transfer.info_hash, magnetHash);
  assert.equal(magnetCommit.data.transfer.availability, 'seeding');
  const magnetRefreshed = await ex('/projects/p_report/file-versions?category=' + encodeURIComponent('交付素材'), { token: exAdmin });
  const magnetListed = magnetRefreshed.data.items.find((item) => item.version_id === magnetCommit.data.version_id);
  assert.ok(magnetListed, '刷新后磁力版本仍可查');
  assert.equal(magnetListed.category, '交付素材');
  assert.equal(magnetListed.transfer.availability, 'seeding');
  const magnetContent = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${magnetCommit.data.version_id}/content`, {
    headers: { Authorization: `Bearer ${exLin}` },
  });
  assert.equal(magnetContent.status, 200);
  const magnetBytes = Buffer.from(await magnetContent.arrayBuffer());
  assert.equal(createHash('sha256').update(magnetBytes).digest('hex'), magnetSha, '磁力版本下载到的是原文件字节');
  const magnetTorrent = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${magnetCommit.data.version_id}/torrent`, {
    headers: { Authorization: `Bearer ${exZhou}` },
  });
  assert.equal(magnetTorrent.status, 200, '在线种源可导出对应 .torrent');
  assert.ok((await magnetTorrent.arrayBuffer()).byteLength > 0);
  const publicMagnet = 'magnet:?' + new URLSearchParams({ xt: 'urn:btih:' + magnetHash, dn: '磁力样例.bin', tr: 'http://tracker.example/announce' }).toString();
  const publicRejected = await ex('/projects/p_report/uploads', { method: 'POST', token: exZhou, body: {
    mode: 'magnet', magnet: publicMagnet, name: '公共来源.bin', category: '交付素材',
  } });
  assert.equal(publicRejected.status, 422, '公共 tracker 磁力被拒绝');
  const dhtMagnet = magnet + '&so=0-' + '0'.repeat(8);
  const dhtRejected = await ex('/projects/p_report/uploads', { method: 'POST', token: exZhou, body: {
    mode: 'magnet', magnet: dhtMagnet, name: 'DHT 来源.bin', category: '交付素材',
  } });
  assert.equal(dhtRejected.status, 422, 'DHT 等额外来源被拒绝');

  // 外项目种源不能让自己的项目下载：版本登记成功但保持等待做种，不伪造字节。
  const foreignPayload = Buffer.from('foreign payload');
  const foreignTracker = 'neral://demo-host/p_brand/announce';
  const foreignHash = privateTorrent('外项目.bin', foreignPayload, foreignTracker).infoHash;
  const foreignSeed = await ex('/projects/p_brand/seeds', { method: 'POST', token: exLin, body: {
    content_base64: foreignPayload.toString('base64'), info_hash: foreignHash, announce: foreignTracker, name: '外项目.bin',
  } });
  assert.equal(foreignSeed.status, 201, JSON.stringify(foreignSeed.data));
  const foreignMagnet = 'magnet:?' + new URLSearchParams({ xt: 'urn:btih:' + foreignHash, dn: '外项目.bin', tr: announce }).toString();
  const foreignDeclared = await ex('/projects/p_report/uploads', { method: 'POST', token: exLin, body: {
    mode: 'magnet', magnet: foreignMagnet, name: '外项目.bin', category: '交付素材',
  } });
  assert.equal(foreignDeclared.status, 201);
  const foreignCommit = await ex(`/projects/p_report/uploads/${foreignDeclared.data.upload_id}/commit`, { method: 'POST', token: exLin });
  assert.equal(foreignCommit.status, 201);
  assert.equal(foreignCommit.data.transfer.availability, 'waiting', '外项目种源不会被本项目当成可下载');
  assert.equal(foreignCommit.data.sha256, '');
  const foreignContent = await ex(`/projects/p_report/file-versions/${foreignCommit.data.version_id}/content`, { token: exLin });
  assert.equal(foreignContent.status, 503);
  assert.equal(foreignContent.data.code, 'SEED_UNAVAILABLE', '等待做种时明确返回等待状态');

  // 种子模式：先登记种源，再上传规范私有 .torrent；停止做种显示等待，恢复后原文件可取回。
  const torrentPayload = randomBytes(600 * 1024);
  const torrentSha = createHash('sha256').update(torrentPayload).digest('hex');
  const built = privateTorrent('种子样例.bin', torrentPayload, announce);
  const torrentSeed = await ex('/projects/p_report/seeds', { method: 'POST', token: exLin, body: {
    content_base64: torrentPayload.toString('base64'), sha256: torrentSha, info_hash: built.infoHash, announce, name: built.name,
  } });
  assert.equal(torrentSeed.status, 201, JSON.stringify(torrentSeed.data));
  const torrentPath = join(work, '种子样例.torrent');
  await writeFile(torrentPath, built.torrent);
  const torrentDigest = createHash('sha256').update(built.torrent).digest('hex');
  const torrentDeclared = await ex('/projects/p_report/uploads', { method: 'POST', token: exLin, body: {
    mode: 'torrent', name: '种子样例.torrent', category: '素材', size_bytes: built.torrent.length, sha256: torrentDigest, task_id: 't_write',
  } });
  assert.equal(torrentDeclared.status, 201, JSON.stringify(torrentDeclared.data));
  const torrentWritten = await ex(`/projects/p_report/uploads/${torrentDeclared.data.upload_id}/content`, {
    method: 'PUT', token: exLin, stream: createReadStream(torrentPath),
  });
  assert.equal(torrentWritten.status, 204);
  const torrentCommit = await ex(`/projects/p_report/uploads/${torrentDeclared.data.upload_id}/commit`, { method: 'POST', token: exLin });
  assert.equal(torrentCommit.status, 201, JSON.stringify(torrentCommit.data));
  assert.equal(torrentCommit.data.name, '种子样例.bin', '种子版本使用元数据里的原文件名');
  assert.equal(torrentCommit.data.transfer.kind, 'torrent');
  assert.equal(torrentCommit.data.transfer.info_hash, built.infoHash);
  assert.equal(torrentCommit.data.sha256, torrentSha);
  assert.equal(torrentCommit.data.size_bytes, torrentPayload.length);
  const torrentExport = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${torrentCommit.data.version_id}/torrent`, {
    headers: { Authorization: `Bearer ${exLin}` },
  });
  assert.equal(torrentExport.status, 200);
  assert.deepEqual(Buffer.from(await torrentExport.arrayBuffer()), built.torrent, '导出 .torrent 与上传的元数据一致');
  const torrentDownload = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${torrentCommit.data.version_id}/content`, {
    headers: { Authorization: `Bearer ${exZhou}` },
  });
  assert.equal(torrentDownload.status, 200);
  assert.equal(createHash('sha256').update(Buffer.from(await torrentDownload.arrayBuffer())).digest('hex'), torrentSha);
  const stopped = await ex(`/projects/p_report/seeds/${built.infoHash}/status`, { method: 'POST', token: exLin, body: { active: false } });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.availability, 'waiting');
  const waitingList = await ex('/projects/p_report/file-versions?category=' + encodeURIComponent('素材'), { token: exLin });
  assert.equal(waitingList.data.items.find((item) => item.version_id === torrentCommit.data.version_id)?.transfer.availability, 'waiting', '停止做种后版本显示等待');
  const waitingContent = await ex(`/projects/p_report/file-versions/${torrentCommit.data.version_id}/content`, { token: exLin });
  assert.equal(waitingContent.status, 503, '停止做种后不返回缓存字节');
  const stillExport = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${torrentCommit.data.version_id}/torrent`, {
    headers: { Authorization: `Bearer ${exLin}` },
  });
  assert.equal(stillExport.status, 200, '已上传的 .torrent 元数据在停止做种后仍可查');
  const seedResumed = await ex(`/projects/p_report/seeds/${built.infoHash}/status`, { method: 'POST', token: exLin, body: { active: true } });
  assert.equal(seedResumed.status, 200);
  assert.equal(seedResumed.data.availability, 'seeding');
  const resumedContent = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${torrentCommit.data.version_id}/content`, {
    headers: { Authorization: `Bearer ${exZhou}` },
  });
  assert.equal(resumedContent.status, 200, '恢复做种后可继续下载');
  assert.equal(createHash('sha256').update(Buffer.from(await resumedContent.arrayBuffer())).digest('hex'), torrentSha);

  // 领取状态字段：只暴露持有人与到期时间；他人有效领取时不能重领；过期后才有资格者接手。
  extraClock = Date.now();
  const exClaim = await ex('/projects/p_report/tasks/t_clean/claims', { method: 'POST', token: exZhou, body: { task_rev: 1 } });
  assert.equal(exClaim.status, 201, JSON.stringify(exClaim.data));
  const exCreds = { task_rev: 1, lease_id: exClaim.data.lease_id, fence: exClaim.data.fence };
  const activeView = (await ex('/projects/p_report/tasks/t_clean', { token: exAdmin })).data;
  assert.equal(activeView.claim_holder_id, 'u_zhou');
  assert.equal(activeView.claim_active, true);
  assert.equal(activeView.claim_expired, false);
  assert.ok(activeView.claim_expires_at, '应给出领取到期时间');
  assert.ok(!('lease_id' in activeView) && !('fence' in activeView), '不公开领取凭据');
  const otherBlocked = await ex('/projects/p_report/tasks/t_clean/claims', { method: 'POST', token: exAdmin, body: { task_rev: 1 } });
  assert.equal(otherBlocked.status, 409, '他人持有有效领取时不能重领');
  assert.equal(otherBlocked.data.code, 'ALREADY_CLAIMED');
  extraClock += 60_000;
  const stillActive = (await ex('/projects/p_report/tasks/t_clean', { token: exAdmin })).data;
  assert.equal(stillActive.claim_expired, false, '未到服务端到期时间不能判定过期');
  const renewed = await ex('/projects/p_report/tasks/t_clean/heartbeat', { method: 'POST', token: exZhou, body: exCreds });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.data));
  extraClock = Date.parse(renewed.data.expires_at) + 1;
  const expiredView = (await ex('/projects/p_report/tasks/t_clean', { token: exAdmin })).data;
  assert.equal(expiredView.claim_expired, true, '超过服务端到期时间才标记过期');
  assert.equal(expiredView.claim_active, false);
  const takeover = await ex('/projects/p_report/tasks/t_clean/claims', { method: 'POST', token: exAdmin, body: { task_rev: 1 } });
  assert.equal(takeover.status, 201, '过期后管理员可以接手领取');
  const staleHeartbeat = await ex('/projects/p_report/tasks/t_clean/heartbeat', { method: 'POST', token: exZhou, body: exCreds });
  assert.equal(staleHeartbeat.status, 409, '旧领取凭据在他人接手后失效');

  // 移出成员：现有名册消失、旧会话/旧邀请不能重进，历史身份与任务/文件引用保持可识别。
  const inviteOld = await ex('/projects/p_report/invites', { method: 'POST', token: exAdmin, body: { project_role: 'member', ttl_minutes: 60 } });
  assert.equal(inviteOld.status, 201, JSON.stringify(inviteOld.data));
  const oldToken = new URL(inviteOld.data.invite_url).hash.split('token=')[1];
  const progressBeforeRemoval = (await ex('/projects/p_report/progress', { token: exAdmin })).data;
  const removed = await ex('/projects/p_report/members/u_zhou', { method: 'DELETE', token: exAdmin });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const roster = await ex('/projects/p_report/members', { token: exAdmin });
  assert.ok(!roster.data.items.some((item) => item.user_id === 'u_zhou' && !item.former), '被移出成员不再出现在现有名册');
  const former = roster.data.items.find((item) => item.user_id === 'u_zhou' && item.former);
  assert.ok(former, '历史身份投影保留最少显示名');
  assert.equal(former.username, '周序');
  assert.equal(former.removed_at, removed.data.removed_at);
  const oldSession = await ex('/projects/p_report/progress', { token: exZhou });
  assert.equal(oldSession.status, 404, '旧会话不能再进入项目');
  const oldFiles = await ex('/projects/p_report/file-versions', { token: exZhou });
  assert.equal(oldFiles.status, 404);
  const oldRedeem = await ex('/invites/redeem', { method: 'POST', token: exZhou, body: { invite_token: oldToken } });
  assert.equal(oldRedeem.status, 403, '移出前发出的旧邀请失效');
  assert.equal(oldRedeem.data.code, 'MEMBERSHIP_REVOKED');
  const taskHistory = (await ex('/projects/p_report/tasks/t_clean', { token: exAdmin })).data;
  assert.equal(taskHistory.owner_id, 'u_zhou', '历史任务负责人仍可识别');
  const briefHistory = (await ex('/projects/p_report/tasks/t_brief', { token: exAdmin })).data;
  assert.equal(briefHistory.completed_by, 'u_lin');
  assert.equal(briefHistory.state, 'accepted', '历史完成状态不被移出操作改写');
  const progressAfterRemoval = (await ex('/projects/p_report/progress', { token: exAdmin })).data;
  assert.equal(progressAfterRemoval.accepted_points, progressBeforeRemoval.accepted_points, '完成点数不因移出成员变化');
  const removedUpload = await ex('/projects/p_report/file-versions?category=' + encodeURIComponent('交付素材'), { token: exAdmin });
  assert.ok(removedUpload.data.items.some((item) => item.version_id === magnetCommit.data.version_id && item.uploader_id === 'u_zhou'), '被移出成员的历史文件版本与真实提交者保持可识别');
  const adminMagnetContent = await fetch(extra.origin + `/api/v1/projects/p_report/file-versions/${magnetCommit.data.version_id}/content`, {
    headers: { Authorization: `Bearer ${exAdmin}` },
  });
  assert.equal(adminMagnetContent.status, 200, '历史文件引用对仍有权限的成员可下载');
  assert.equal(createHash('sha256').update(Buffer.from(await adminMagnetContent.arrayBuffer())).digest('hex'), magnetSha);
  // 管理员重新发出邀请后可再次加入（新邀请不受旧移出记录影响）。
  extraClock += 1000;
  const inviteNew = await ex('/projects/p_report/invites', { method: 'POST', token: exAdmin, body: { project_role: 'member', ttl_minutes: 60 } });
  const newToken = new URL(inviteNew.data.invite_url).hash.split('token=')[1];
  const newRedeem = await ex('/invites/redeem', { method: 'POST', token: exZhou, body: { invite_token: newToken } });
  assert.equal(newRedeem.status, 200, JSON.stringify(newRedeem.data));
  const rosterAgain = await ex('/projects/p_report/members', { token: exAdmin });
  assert.ok(rosterAgain.data.items.some((item) => item.user_id === 'u_zhou' && !item.former), '新邀请可重新加入');
  assert.ok(!rosterAgain.data.items.some((item) => item.user_id === 'u_zhou' && item.former), '重新加入后不再显示为历史身份');
  const removedAgain = await ex('/projects/p_report/members/u_zhou', { method: 'DELETE', token: exAdmin });
  assert.equal(removedAgain.status, 200);
  await extra.close();

  console.log('PASS 120 MiB 流式上传下载、公开字段、并发写入、取消后重试、部署上限与停机清理');
  console.log('PASS 任务提交/直接完成/验收/退回/重开、进度只计一次、领取过期重领、权限拒绝、前置释放与历史保留');
  console.log('PASS 能力握手、自定义类别持久化/过滤、私有磁力/种子登记与做种状态、领取到期字段、移出成员与历史身份');
} finally {
  await Promise.allSettled([...servers].map((server) => server.close()));
  await rm(work, { recursive: true, force: true });
}
