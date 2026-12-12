// 本机私网桥接：网页点击后，由演示服务代表已授权的当前成员调用 Neral 后端客户端的
// openMember(...).downloadVersion(versionId, outputPath)。下载、分片校验和 SHA-256 都由
// Neral-backend-revision 的客户端完成，网页只负责发起、状态、取消/重试和取得已校验文件。
//
// 两种成员来源：
// 1. 宿主模式（传 adapter）：成员身份与设备状态都由同源适配层按真实项目成员解析，
//    成员状态来自该成员自己经协议加入时保存的 neral-m01-member-v1 文件；不使用管理员或共享凭据。
// 2. 旧的静态配置（NERAL_BRIDGE_CONFIG 指向 JSON，演示 mock / API_UPSTREAM 模式）：
// {
//   "projects": {
//     "<demo/上游项目 ID>": {
//       "backend_project_id": "<后端项目 ID，与网页项目 ID 相同可省略>",
//       "members": {
//         "<当前登录用户 ID>": { "state_file": "...json", "identity_file": "...key", "backend_member_id": "<可选>" }
//       }
//     }
//   }
// }
import { execFile, spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const root = dirname(fileURLToPath(import.meta.url));
const keepAfterContent = 5 * 60_000;
const worker = join(root, 'bridge-download.mjs');
const execWorker = promisify(execFile);
const removeJobFiles = (dir) => rm(dir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});

function problem(res, status, code, message, extra = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ code, message, request_id: 'bridge-' + randomUUID().slice(0, 8), ...extra }));
}

function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function bearer(req) {
  return /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1] ?? null;
}

export function createBridge({ configPath, api = null, upstream = null, adapter = null, backendRoot = process.env.NERAL_BACKEND_ROOT, bridgeDirectory = process.env.NERAL_BRIDGE_DIR } = {}) {
  const configFile = configPath ? resolve(configPath) : null;
  const config = configFile ? JSON.parse(readFileSync(configFile, 'utf8')) : { projects: {} };
  const configDir = configFile ? dirname(configFile) : root;
  const backend = resolve(backendRoot || join(root, '..', '..', 'Neral-backend-revision', 'neral'));
  // 每个服务进程用独立临时目录，避免并行回归或旧实例取消时互相清理文件。
  const directory = resolve(bridgeDirectory || join(tmpdir(), 'neral-web-bridge-' + process.pid + '-' + randomUUID().slice(0, 8)));
  const jobs = new Map();
  let timer;
  let closing = false;

  const resolvePath = (value) => (typeof value === 'string' && value ? resolve(configDir, value) : null);

  async function viewerFor(projectId, req) {
    const token = bearer(req);
    if (!token) throw Object.assign(new Error('需要登录令牌'), { status: 401, code: 'UNAUTHORIZED' });
    if (adapter) return adapter.viewer(projectId, req);
    if (api) {
      const userId = api.db.tokens[token];
      if (!userId) throw Object.assign(new Error('登录已失效'), { status: 401, code: 'UNAUTHORIZED' });
      const project = api.db.projects[projectId];
      if (!project || !project.members.some((member) => member.user_id === userId)) {
        throw Object.assign(new Error('项目不存在或无权访问'), { status: 403, code: 'FORBIDDEN' });
      }
      return userId;
    }
    if (!upstream) throw Object.assign(new Error('没有可校验的项目来源'), { status: 501, code: 'BRIDGE_UNAVAILABLE' });
    const options = { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) };
    const response = await fetch(new URL('/api/v1/projects', upstream), options);
    if (!response.ok) throw Object.assign(new Error('上游身份校验失败'), { status: response.status === 401 ? 401 : 403, code: 'FORBIDDEN' });
    const data = await response.json();
    if (!data.items?.some((item) => item.id === projectId)) throw Object.assign(new Error('项目不存在或无权访问'), { status: 403, code: 'FORBIDDEN' });
    const me = await fetch(new URL('/api/v1/me', upstream), options);
    if (!me.ok) throw Object.assign(new Error('无法读取上游成员身份'), { status: 403, code: 'FORBIDDEN' });
    return (await me.json()).user_id;
  }

  function memberConfig(projectId, userId) {
    const project = config.projects?.[projectId];
    const member = project?.members?.[userId];
    if (!member) return null;
    const stateFile = resolvePath(member.state_file);
    const identityFile = resolvePath(member.identity_file);
    if (!stateFile || !identityFile || !existsSync(stateFile) || !existsSync(identityFile)) return null;
    return { stateFile, identityFile, projectId: project.backend_project_id ?? projectId, memberId: member.backend_member_id ?? '' };
  }

  async function startJob(projectId, versionId, req, res) {
    if (closing) return problem(res, 503, 'BRIDGE_UNAVAILABLE', '桥接服务正在关闭');
    if (!existsSync(join(backend, 'src', 'net', 'client.mjs'))) {
      return problem(res, 501, 'BRIDGE_UNAVAILABLE', '未找到 Neral 后端客户端；无法进行真实私网下载');
    }
    let userId;
    let member;
    let transfer;
    try {
      if (adapter) {
        transfer = await adapter.prepareDownload(projectId, versionId, req);
        userId = transfer.memberId;
      } else {
        userId = await viewerFor(projectId, req);
        member = memberConfig(projectId, userId);
        if (!member) return problem(res, 403, 'BRIDGE_MEMBER_STATE_MISSING', '本机没有这位成员的私网成员状态，传输不可用');
      }
    } catch (error) {
      return problem(res, error.status ?? 403, error.code ?? 'FORBIDDEN', error.message, error.extra);
    }
    let infoHash = transfer?.infoHash ?? null;
    let expectedSha = transfer?.sha256 ?? null;
    let announce = null;
    if (api) {
      const version = api.db.files[versionId];
      if (!version || version._project_id !== projectId) return problem(res, 404, 'NOT_FOUND', '文件版本不存在');
      if (!version.transfer) return problem(res, 409, 'NOT_TRANSFER', '这个版本不是磁力/种子版本');
      infoHash = version.transfer.info_hash;
      expectedSha = version.transfer.sha256 ?? null;
      announce = version.transfer.announce;
    }
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      return problem(res, error.status ?? 400, 'VALIDATION_ERROR', '下载请求格式无效或过大');
    }
    if (body.info_hash && infoHash && String(body.info_hash).toLowerCase() !== infoHash) {
      return problem(res, 422, 'INFO_HASH_MISMATCH', '请求的 info hash 与项目登记不一致');
    }
    infoHash = infoHash || (typeof body.info_hash === 'string' ? body.info_hash.toLowerCase() : null);
    if (!infoHash || !/^[0-9a-f]{40}$/i.test(infoHash)) return problem(res, 422, 'VALIDATION_ERROR', '需要合法的 info hash');

    const id = randomUUID();
    const dir = join(directory, id);
    const output = join(dir, 'payload');
    await mkdir(dir, { recursive: true });
    if (closing) {
      await removeJobFiles(dir);
      return problem(res, 503, 'BRIDGE_UNAVAILABLE', '桥接服务正在关闭');
    }
    const env = transfer ? null : {
      ...process.env,
      NERAL_BACKEND_ROOT: backend,
      NERAL_MEMBER_STATE: member.stateFile,
      NERAL_MEMBER_IDENTITY: member.identityFile,
      NERAL_EXPECTED_PROJECT: member.projectId,
      NERAL_EXPECTED_MEMBER: member.memberId,
      NERAL_EXPECTED_VERSION: api ? '' : versionId,
      NERAL_EXPECTED_INFO_HASH: infoHash,
      NERAL_EXPECTED_SHA256: expectedSha ?? '',
      NERAL_EXPECTED_TRACKER: announce ?? '',
      NERAL_LOCAL_SEED: '',
      NERAL_OUTPUT: output,
      NERAL_BRIDGE_CHECK_ONLY: '',
    };
    const job = {
      id, projectId, versionId, userId, infoHash, expectedSha, state: 'downloading', name: body.name ?? null,
      received: 0, total: null, sha256: null, message: '', code: null, dir, output, env, transfer,
      controller: new AbortController(),
    };
    jobs.set(id, job);
    job.stopped = runJob(job);
    json(res, 202, { code: 'QUEUED', message: '桥接下载已开始', id, state: 'queued' });
  }

  async function runJob(job) {
    const { signal } = job.controller;
    try {
      if (job.transfer) {
        const result = await job.transfer.download(job.output, {
          signal,
          onVersion(version) {
            job.name = version.name;
            job.total = version.length;
            job.sha256 = version.sha256;
          },
          onProgress(received, total) {
            job.received = received;
            job.total = total;
          },
        });
        job.sha256 = result.sha256;
      } else {
        await runWorker(job);
      }
      const expected = (job.expectedSha || job.sha256 || '').toLowerCase();
      if (expected) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(job.output, { signal })) hash.update(chunk);
        const digest = hash.digest('hex');
        if (digest !== expected) {
          throw Object.assign(new Error('下载文件与登记的 SHA-256 不一致'), { code: 'CHECKSUM_MISMATCH' });
        }
        job.sha256 = digest;
      }
      signal.throwIfAborted();
      job.received = statSync(job.output).size;
      job.total = job.received;
      job.state = 'done';
    } catch (error) {
      if (job.state !== 'cancelled') {
        job.state = 'failed';
        job.code = error.code ?? 'BRIDGE_DOWNLOAD_FAILED';
        job.message = error.message;
        await removeJobFiles(job.dir);
      }
    } finally {
      job.finishedAt = Date.now();
    }
  }

  function runWorker(job) {
    return new Promise((resolveWorker, rejectWorker) => {
      const child = spawn(process.execPath, [worker], {
        env: job.env, signal: job.controller.signal, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      let buffer = '';
      let stderr = '';
      let failure;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line.startsWith('{')) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.event === 'version') {
            job.name = event.name ?? job.name;
            job.total = Number.isFinite(event.length) ? event.length : job.total;
            job.sha256 = event.sha256 ?? job.sha256;
          } else if (event.event === 'done') {
            job.sha256 = event.sha256 ?? job.sha256;
          } else if (event.event === 'error') {
            failure = Object.assign(new Error(event.message), { code: event.code });
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
      child.once('error', (error) => { failure = error; });
      child.once('close', (code) => {
        if (code === 0 && !failure) resolveWorker();
        else rejectWorker(failure ?? new Error(stderr.trim().split('\n').at(-1) || '私网下载失败'));
      });
    });
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= 8192) chunks.push(chunk);
    }
    if (size > 8192) throw Object.assign(new Error('Request too large'), { status: 413 });
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected a JSON object');
    return body;
  }

  function statusOf(job) {
    return {
      id: job.id, state: job.state, name: job.name, received: job.received, total: job.total,
      sha256: job.sha256, message: job.message, code: job.code, info_hash: job.infoHash,
    };
  }

  timer = setInterval(() => {
    for (const job of jobs.values()) {
      if (job.finishedAt && Date.now() - job.finishedAt > keepAfterContent) {
        jobs.delete(job.id);
        void removeJobFiles(job.dir);
        continue;
      }
      if (job.state !== 'downloading') continue;
      try {
        const size = statSync(job.output).size;
        if (size > 0) {
          job.received = size;
          if (!job.total) job.total = size;
        }
      } catch {
        // 文件尚未创建。
      }
    }
  }, 400);
  timer.unref?.();

  async function handle(req, res, url) {
    const match = /^\/api\/v1\/projects\/([^/]+)\/file-versions\/([^/]+)\/bridge-downloads(?:\/([^/]+))?(\/content)?$/.exec(url.pathname);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    const versionId = decodeURIComponent(match[2]);
    const jobId = match[3] ? decodeURIComponent(match[3]) : null;
    const content = Boolean(match[4]);
    try {
      if (req.method === 'POST' && !jobId) {
        await startJob(projectId, versionId, req, res);
        return true;
      }
      let userId;
      try {
        userId = await viewerFor(projectId, req);
      } catch (error) {
        problem(res, error.status ?? 403, error.code ?? 'FORBIDDEN', error.message);
        return true;
      }
      const job = jobId ? jobs.get(jobId) : null;
      if (!job || job.projectId !== projectId || job.versionId !== versionId) {
        problem(res, 404, 'NOT_FOUND', '桥接下载任务不存在');
        return true;
      }
      if (job.userId !== userId) {
        problem(res, 403, 'FORBIDDEN', '只能访问自己的桥接下载');
        return true;
      }
      if (req.method === 'GET' && content) {
        if (job.state !== 'done') {
          problem(res, 409, 'NOT_READY', '下载尚未完成');
          return true;
        }
        // 每次交付缓存文件前仍向真实项目主机核对当前成员权限，也适用于已完成后才被撤销的成员。
        try {
          if (job.transfer) {
            await job.transfer.authorize(AbortSignal.timeout(20_000));
          } else {
            const { stdout } = await execWorker(process.execPath, [worker], {
              env: { ...job.env, NERAL_BRIDGE_CHECK_ONLY: '1' }, timeout: 10_000, windowsHide: true,
            });
            if (!stdout.split('\n').some((line) => line.trim() === '{"event":"authorized"}')) throw new Error('Authorization not confirmed');
          }
        } catch {
          problem(res, 403, 'PROJECT_ACCESS_DENIED', '无法确认当前成员仍有下载权限');
          return true;
        }
        if (jobs.get(job.id) !== job || !existsSync(job.output)) {
          problem(res, 404, 'NOT_FOUND', '桥接下载任务已结束');
          return true;
        }
        const info = statSync(job.output);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-store',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.name || versionId)}`,
          'X-File-Sha256': job.sha256 ?? '',
        });
        await pipeline(createReadStream(job.output), res).catch((error) => {
          if (!res.destroyed) throw error;
        });
        return true;
      }
      if (req.method === 'GET') {
        json(res, 200, statusOf(job));
        return true;
      }
      if (req.method === 'DELETE') {
        jobs.delete(job.id);
        await cancelJob(job);
        problem(res, 200, 'CANCELLED', '已取消并清理临时文件', { id: job.id, state: 'cancelled' });
        return true;
      }
      problem(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法');
      return true;
    } catch (error) {
      problem(res, 500, 'BRIDGE_FAILED', error.message);
      return true;
    }
  }

  async function cancelJob(job) {
    if (job.state === 'downloading') {
      job.state = 'cancelled';
      job.controller.abort();
    }
    await job.stopped;
    await removeJobFiles(job.dir);
  }

  async function close() {
    closing = true;
    clearInterval(timer);
    await Promise.all([...jobs.values()].map(cancelJob));
    jobs.clear();
    if (!bridgeDirectory) await removeJobFiles(directory);
  }

  return { handle, close, backend, directory };
}
