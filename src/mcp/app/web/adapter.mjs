// 同源适配层：把网页的 /api/v1 REST 合同翻译成正式后端 /api 的命令、事件与文件访问合同。
// 项目主机（Neral-backend-revision/neral 的 startHost）始终是唯一权威：
// 本层不保存任务/成员/文件等业务数据，只保存浏览器成员的私网设备会话状态与上传做种的暂存文件。
// 合同差异清单见 docs/host-integration.md。
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
// 注意：本文件后面有一个同名的成员身份解析函数 resolve；路径解析必须用别名，避免被函数提升遮蔽。
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const defaultBackend = resolvePath(join(here, '..', '..', 'Neral-backend-revision', 'neral'));
const uploadLimit = 1024 ** 3;
const torrentLimit = 256 * 1024;
const jsonType = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function localWebRequest(req) {
  if (!loopback.has(req.socket?.remoteAddress) ||
      req.headers.forwarded || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] ||
      req.headers['sec-fetch-site'] === 'cross-site') return false;
  try {
    const host = new URL('http://' + req.headers.host);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)) return false;
    return !req.headers.origin || new URL(req.headers.origin).host === host.host;
  } catch {
    return false;
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const nowIso = () => new Date().toISOString();

// 错误码 → 面向成员的中文说明；未列出的错误保留主机返回的原文码。
const messages = {
  OPERATOR_REQUIRED: '需要本机负责人授权。',
  SESSION_INVALID: '登录已失效，请重新进入项目。',
  PROJECT_NOT_FOUND: '项目不存在或无权访问。',
  PROJECT_NAME_MISMATCH: '项目名称不匹配，请核对后重试。',
  AGENT_BINDING_INVALID: '设备绑定已失效。',
  FORBIDDEN: '当前身份没有执行此操作的权限。',
  OWNER_REQUIRED: '只有项目负责人可以执行此操作。',
  ADMIN_REQUIRED: '只有项目所有者或额外管理员可以执行此操作。',
  MEMBER_ROLES_UNSUPPORTED: '这个项目主机版本不支持成员身份选择（缺少 owner/admin/member 能力）。请升级主机，或改选成员身份后重试；不会把管理员静默降为成员。',
  TASK_NOT_FOUND: '任务不存在或不属于当前成员。',
  TASK_NOT_ASSIGNED: '只有任务负责人可以操作这个任务。',
  TASK_NOT_OPEN: '任务当前不在进行中，不能标记完成。',
  TASK_NOT_COMPLETED: '只有已完成的任务可以重新打开。',
  VERSION_NOT_FOUND: '文件版本不存在。',
  VERSION_TASK_MISMATCH: '交付文件与任务关联不一致。',
  REVISION_CONFLICT: '数据已更新，请刷新后重试。',
  IDEMPOTENCY_CONFLICT: '同一次操作携带了不同的内容。',
  INVITE_NOT_FOUND: '邀请无效或已失效。',
  INVITE_EXPIRED: '邀请已过期，请让管理员重新发出。',
  INVITE_USED: '邀请已被使用。',
  INVITE_REVOKED: '邀请已被撤销。',
  INVITE_TARGET_UNAVAILABLE: '这份定向邀请已不可用。',
  SLOT_ALREADY_CLAIMED: '这个席位已被加入。',
  HANDLE_TAKEN: '这个代号已被项目内的其他成员使用。',
  MEMBER_REVOKED: '你已被移出该项目，请让管理员重新发出邀请。',
  MEMBER_NOT_FOUND: '成员不存在。',
  STALE_FILE_VERSION: '基线版本已经变化，请刷新后重新上传。',
  CLAIM_EXPIRED: '当前领取已失效，请刷新任务状态。',
  ALREADY_CLAIMED: '任务已有有效领取。',
  TASK_NOT_READY: '任务当前不能继续，请先完成前置任务或解除阻塞。',
  REVIEW_NOT_PENDING: '该交付没有待处理的验收。',
  INVALID_FILE_REFERENCE: '磁力或种子无效，须使用当前项目的私有 tracker。',
  FILE_REFERENCE_UNREGISTERED: '项目还没有登记这个种源，请让做种成员先登记原文件。',
  INVALID_FILE_PROOF: '文件登记证明无效。',
  FILE_PROVIDER_UNAVAILABLE: '这台主机没有启用私网文件登记。',
  LOCAL_HOST_REQUIRED: '项目服务只接受本机连接。',
  REMOTE_UNAVAILABLE: '项目主机的私网连接不可用。',
  INVALID_INVITE: '邀请链接格式无效。',
  JSON_REQUIRED: '请求格式无效。',
  REQUEST_TOO_LARGE: '请求体过大。',
  VALIDATION_ERROR: '请求内容不合法。',
  HOST_UNAVAILABLE: '无法连接本机项目主机，请先启动正式后端。',
  BRIDGE_MEMBER_STATE_MISSING: '本机没有这位成员的私网设备状态，无法以该成员身份登记或取回文件。',
  UPLOAD_SEED_LIMIT: '这位成员同时做种的文件已达上限，请先完成或取消其他上传。',
  NOT_SUPPORTED: '正式主机模式暂不提供这个接口。',
};
const messageFor = (code) => messages[code] ?? code;

export class WebProblem extends Error {
  constructor(status, code, message, extra = {}) {
    super(message ?? messageFor(code));
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function problem(res, error) {
  if (res.destroyed || res.writableEnded) return;
  const status = error instanceof WebProblem ? error.status : 500;
  const code = error instanceof WebProblem ? error.code : (error?.code ?? 'INTERNAL_ERROR');
  const message = error instanceof WebProblem ? error.message : messageFor(code);
  res.writeHead(status, jsonType);
  res.end(JSON.stringify({ code, message, request_id: 'web-' + randomUUID().slice(0, 8), ...(error?.extra ?? {}) }));
}

export function send(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, jsonType);
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function bearer(req) {
  return /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] ?? null;
}

export async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new WebProblem(413, 'REQUEST_TOO_LARGE');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object');
    return value;
  } catch {
    throw new WebProblem(422, 'VALIDATION_ERROR', '请求体必须是 JSON 对象');
  }
}

// 目录名里保留原文件名（做种元数据的 name 就是文件基名），只替换路径分隔符与控制字符。
const safeName = (name) => name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').slice(0, 200) || 'delivery.bin';
const magnetFor = ({ infoHash, name, announce }) =>
  `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(announce)}&dn=${encodeURIComponent(name)}`;

export function createAdapter({
  hostUrl, setup, dataDir, backendRoot = process.env.NERAL_BACKEND_ROOT,
  bridgeConfig = process.env.NERAL_BRIDGE_CONFIG, deviceDirectory, bridgeAvailable = () => false,
  ownerSession, expectedHostId,
} = {}) {
  const origin = new URL(hostUrl);
  const dataPath = dataDir ? resolvePath(dataDir) : null;
  const backend = resolvePath(backendRoot || defaultBackend);
  const deviceDir = resolvePath(deviceDirectory || (dataPath ? join(dataPath, 'web-devices') : join(tmpdir(), 'neral-web-devices-' + origin.port)));
  const uploadsDir = join(deviceDir, 'uploads');
  const secretsFile = join(deviceDir, 'web-secret');
  const devicesFile = join(deviceDir, 'devices.json');
  const linkFile = join(deviceDir, 'invite-links.json');

  let hostKey = null;
  const keyPath = dataPath ? join(dataPath, 'host.key') : null;
  if (keyPath && existsSync(keyPath)) {
    const value = readFileSync(keyPath);
    if (value.length !== 32) throw new Error('host.key 大小无效：' + keyPath);
    hostKey = value;
  }
  const setupSecret = setup ?? (hostKey ? createHmac('sha256', hostKey).update('owner:bootstrap').digest('base64url') : null);
  if (!setupSecret && !ownerSession) throw new Error('需要 NERAL_HOST_SETUP，或让 NERAL_HOST_DATA 指向后端的 NERAL_DATA 目录以派生负责人 setup');

  let operator = ownerSession ? { cookie: ownerSession } : null;
  let hostId = null;        // neral-XXXX
  let trackerPeer = null;
  let clientModule = null;  // 后端私网客户端（做种/加入用）
  let webSecret = null;     // 本机网页会话签名密钥（持久化在设备目录）
  let devices = new Map();  // 'pid/memberId' -> {stateFile, identityFile, state}
  const remoteDevices = new Map(); // exact project cookie -> device authenticated by its own project host
  let inviteLinks = new Map();
  const uploads = new Map();
  const members = new Map(); // device key file -> shared openMember promise
  const provisioning = new Map();
  const joins = new Set();
  const eventStreams = new Set();
  let deviceWrites = Promise.resolve();
  let closing = false;
  let closed;

  async function loadJson(path, fallback) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return fallback;
    }
  }

  function saveDevice(device, member) {
    const run = deviceWrites.then(async () => {
      const key = device.state.projectId + '/' + device.state.memberId;
      const previous = devices.get(key);
      const updated = new Map(devices).set(key, device);
      const value = Object.fromEntries([...updated].map(([id, { stateFile, identityFile }]) => [id, { stateFile, identityFile }]));
      const temporary = devicesFile + '.tmp';
      try {
        await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flush: true });
        await rename(temporary, devicesFile);
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
      devices = updated;
      members.set(device.identityFile, Promise.resolve(member));
      rememberRemoteDevice(device);
      if (previous) {
        remoteDevices.delete(deviceCookie(previous.state));
        const old = members.get(previous.identityFile);
        members.delete(previous.identityFile);
        if (old) await old.then(session => session.close()).catch(() => {});
      }
    });
    deviceWrites = run.catch(() => {});
    return run;
  }

  async function saveLinks() {
    await writeFile(linkFile, JSON.stringify([...inviteLinks])).catch(() => {});
  }

  // ---------- 主机 HTTP ----------
  async function hostFetch(path, { method = 'GET', cookie, body, signal } = {}) {
    const headers = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) };
    let response;
    try {
      response = await fetch(new URL(path, origin), {
        method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000), redirect: 'error',
      });
    } catch (cause) {
      throw new WebProblem(503, 'HOST_UNAVAILABLE', '无法连接项目主机：' + (cause?.cause?.code ?? cause.message));
    }
    const text = await response.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: response.status, headers: response.headers, data };
  }

  function hostProblem(result, fallbackStatus = 502) {
    const error = result.data?.error;
    const code = error?.code ?? (result.status === 404 ? 'NOT_FOUND' : 'HOST_FAILED');
    return new WebProblem(error?.status ?? result.status ?? fallbackStatus, code, error?.details?.message);
  }

  async function bootstrap() {
    if (operator) return operator;
    if (!setupSecret) throw new WebProblem(401, 'OPERATOR_REQUIRED', '请重新导入私有服务器的负责人链接。');
    const result = await hostFetch('/api/session/bootstrap', { method: 'POST', body: { setup: setupSecret } });
    if (result.status !== 200) throw hostProblem(result, 401);
    const cookies = result.headers.getSetCookie?.() ?? [];
    const raw = cookies.find((item) => item.startsWith('neral_operator='));
    if (!raw) throw new WebProblem(401, 'OPERATOR_REQUIRED', '主机没有下发负责人授权');
    operator = { cookie: raw.split(';')[0] };
    return operator;
  }

  async function ownerCookie({ fresh = false } = {}) {
    if (ownerSession) return ownerSession;
    if (fresh) operator = null;
    return (await bootstrap()).cookie;
  }

  async function command(operation, input, { cookie, key, signal } = {}) {
    const remoteDevice = remoteDevices.get(cookie);
    if (remoteDevice) return remoteCommand(remoteDevice, operation, input, key, signal);
    const result = await hostFetch('/api/commands/' + operation, {
      method: 'POST', cookie: cookie ?? (await ownerCookie()), signal,
      body: { input: { ...input }, ...(key ? { idempotency_key: key } : {}) },
    });
    if (result.status >= 400) {
      const error = result.data?.error;
      if (error?.code === 'OPERATOR_REQUIRED' && !cookie && !ownerSession) {
        // 主机重启后旧 operator 绑定可能失效：重新引导一次。
        const retry = await command(operation, input, { cookie: await ownerCookie({ fresh: true }), key });
        return retry;
      }
      throw hostProblem(result);
    }
    return result.data;
  }

  // 公开邀请命令走 body.invite（id.secret）；redeem 这类写命令还要带 input 与幂等键。
  async function publicCommand(operation, invite, input, key) {
    const result = await hostFetch('/api/commands/' + operation, {
      method: 'POST', body: { invite, input: input ?? {}, ...(key ? { idempotency_key: key } : {}) },
    });
    if (result.status >= 400) throw hostProblem(result);
    return result.data;
  }

  async function filesAccess(cookie, projectId, versionId, operation = 'download') {
    const remoteDevice = remoteDevices.get(cookie);
    if (remoteDevice) return remoteCommand(remoteDevice, 'file_access', { project_id: projectId, version_id: versionId, operation });
    const result = await hostFetch('/api/files/access', {
      method: 'POST', cookie, body: { project_id: projectId, version_id: versionId, operation },
    });
    if (result.status >= 400) return null;
    return result.data;
  }

  async function remoteCommand(device, operation, input, key, signal) {
    if (input.project_id !== device.state.projectId) throw new WebProblem(404, 'PROJECT_NOT_FOUND');
    try {
      const member = await memberSession(device);
      return await member.command(operation, input, key, { signal });
    } catch (error) {
      if (error instanceof WebProblem) throw error;
      if (error.code === 'PROJECT_ACCESS_DENIED') throw new WebProblem(401, 'SESSION_INVALID');
      if (error.status) throw new WebProblem(error.status, error.code);
      throw new WebProblem(503, 'REMOTE_UNAVAILABLE');
    }
  }

  const deviceCookie = (state) => `neral_p_${state.projectId}=${state.token}`;

  function rememberRemoteDevice(device) {
    const { state } = device;
    if (state.hostId !== trackerPeer) remoteDevices.set(deviceCookie(state), device);
  }

  async function memberSession(device) {
    if (closing) throw new WebProblem(503, 'HOST_UNAVAILABLE');
    const { identityFile, state } = device;
    const current = devices.get(state.projectId + '/' + state.memberId);
    if (current && current.identityFile !== identityFile) throw new WebProblem(401, 'SESSION_INVALID');
    let pending = members.get(identityFile);
    if (pending) {
      const member = await pending;
      if (!member.isClosed()) return member;
      await member.close();
      if (closing) throw new WebProblem(503, 'HOST_UNAVAILABLE');
      if (members.get(identityFile) !== pending) return memberSession(device);
    }
    pending = backendClient().then(({ openMember }) => openMember(state, { identityFile, multiSeed: true }));
    members.set(identityFile, pending);
    void pending.catch(() => { if (members.get(identityFile) === pending) members.delete(identityFile); });
    return pending;
  }

  async function backendClient() {
    clientModule ??= (async () => {
      const client = await import(pathToFileURL(join(backend, 'src', 'net', 'client.mjs')).href);
      const invitations = await import(pathToFileURL(join(backend, 'src', 'net', 'invitations.mjs')).href);
      if (!existsSync(join(backend, 'src', 'net', 'client.mjs'))) throw new WebProblem(503, 'HOST_UNAVAILABLE', '未找到 Neral 私网客户端');
      return { ...client, ...invitations };
    })().catch((cause) => {
      clientModule = null;
      throw cause instanceof WebProblem ? cause : new WebProblem(503, 'HOST_UNAVAILABLE', '私网客户端不可用：' + cause.message);
    });
    return clientModule;
  }

  // ---------- 令牌 ----------
  function ownerProof(projectId) {
    return createHmac('sha256', webSecret).update('web-owner:' + projectId).digest('base64url');
  }

  const ownerToken = (projectId) => `v1.${projectId}.owner.${ownerProof(projectId)}`;

  // 建项前还没有任何项目令牌：本机网页用一个主机级令牌证明自己是本机管理员。
  const hostTokenValue = () => 'v1.host.' + createHmac('sha256', webSecret).update('web-host').digest('base64url');

  function parseHostToken(token) {
    const expected = Buffer.from(hostTokenValue());
    const given = Buffer.from(String(token ?? ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  // 浏览器自动生成的幂等键长度必须落在后端 16–120 之内，否则换成随机值。
  function keyOf(req) {
    const raw = req.headers['idempotency-key'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && value.length >= 16 && value.length <= 120 ? value : randomUUID();
  }

  const sanitizeHandle = (value) => String(value ?? '').normalize('NFKC').trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

  function parseToken(token) {
    const parts = (token ?? '').split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const projectId = parts[1];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId)) return null;
    if (parts[2] === 'owner') {
      const expected = Buffer.from(ownerProof(projectId));
      const given = Buffer.from(parts[3]);
      return given.length === expected.length && timingSafeEqual(given, expected) ? { kind: 'owner', projectId } : null;
    }
    if (!/^[0-9a-f-]{36}$/i.test(parts[2]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[3])) return null;
    return { kind: 'member', projectId, sessionId: parts[2], secret: parts[3] };
  }

  async function resolve(req, projectId = null, signal) {
    const token = parseToken(bearer(req));
    if (!token) throw new WebProblem(401, 'SESSION_INVALID', '缺少有效的项目访问令牌');
    if (projectId && token.projectId !== projectId) throw new WebProblem(404, 'PROJECT_NOT_FOUND');
    const pid = token.projectId;
    if (token.kind === 'owner') {
      const cookie = await ownerCookie();
      const context = await command('get_project_context', { project_id: pid }, { cookie, signal });
      if (context.role !== 'owner') throw new WebProblem(403, 'OWNER_REQUIRED');
      return { token, projectId: pid, cookie, operator: true, memberId: context.current_member_id, role: 'owner', context };
    }
    const cookie = `neral_p_${pid}=${token.sessionId}.${token.secret}`;
    let context;
    try {
      context = await command('get_project_context', { project_id: pid }, { cookie, signal });
    } catch (error) {
      if (error instanceof WebProblem && [401, 403, 404].includes(error.status)) throw new WebProblem(401, 'SESSION_INVALID');
      throw error;
    }
    return { token, projectId: pid, cookie, operator: false, memberId: context.current_member_id, role: context.role, context };
  }

  // ---------- 设备状态（成员自己的 neral-m01-member-v1） ----------
  async function loadConfiguredMember(projectId, memberId) {
    if (!bridgeConfig) return null;
    try {
      const configFile = resolvePath(bridgeConfig);
      const config = JSON.parse(readFileSync(configFile, 'utf8'));
      const configDir = dirname(configFile);
      const project = config.projects?.[projectId];
      const member = project?.members?.[memberId];
      if (!member) return null;
      const stateFile = resolvePath(configDir, member.state_file);
      const identityFile = resolvePath(configDir, member.identity_file);
      if (!existsSync(stateFile) || !existsSync(identityFile)) return null;
      return { stateFile, identityFile, backendMemberId: member.backend_member_id ?? '' };
    } catch {
      return null;
    }
  }

  function deviceFor(projectId, memberId) {
    const entry = devices.get(projectId + '/' + memberId);
    return entry ?? null;
  }

  async function deviceState(projectId, memberId) {
    const found = deviceFor(projectId, memberId) ?? await loadConfiguredMember(projectId, memberId);
    if (!found) return null;
    const state = found.state ?? JSON.parse(await readFile(found.stateFile, 'utf8'));
    if (state?.format !== 'neral-m01-member-v1' || state.projectId !== projectId) {
      throw new WebProblem(403, 'BRIDGE_MEMBER_STATE_MISSING', '本机成员状态与项目不匹配');
    }
    if ((found.backendMemberId || memberId) !== state.memberId) {
      throw new WebProblem(403, 'BRIDGE_MEMBER_STATE_MISSING', '本机成员状态与配置的成员不匹配');
    }
    return { state, stateFile: found.stateFile, identityFile: found.identityFile };
  }

  function joinDevice(link, profile) {
    if (closing) throw new WebProblem(503, 'HOST_UNAVAILABLE');
    const pending = (async () => {
      const { joinMember, networkInvitation } = await backendClient();
      const invitation = networkInvitation(link);
      const stateFile = join(deviceDir, `device-${randomUUID()}.json`);
      const identityFile = stateFile + '.key';
      let joined;
      try {
        joined = await joinMember(invitation, { identityFile, profile, multiSeed: true });
        const device = { stateFile, identityFile, state: joined.state };
        await writeFile(stateFile, JSON.stringify(joined.state, null, 2), { mode: 0o600, flush: true });
        await saveDevice(device, joined.member);
        return device;
      } catch (error) {
        if (joined) await joined.member.close().catch(() => {});
        else await rm(identityFile, { force: true }).catch(() => {});
        throw error;
      }
    })();
    joins.add(pending);
    const forget = () => joins.delete(pending);
    void pending.then(forget, forget);
    return pending;
  }

  // 负责人浏览器的上传/做种需要以负责人自己的成员设备身份执行：
  // 由负责人（operator）签发一次性 device 邀请，再以本机设备私钥真实加入并保存状态。
  async function ensureDevice(identity) {
    const { projectId, memberId, operator: isOwner, context } = identity;
    const existing = await deviceState(projectId, memberId);
    if (existing) return existing;
    if (!isOwner || memberId !== context.project.owner_member_id) {
      throw new WebProblem(403, 'BRIDGE_MEMBER_STATE_MISSING');
    }
    const key = projectId + '/' + memberId;
    if (!provisioning.has(key)) {
      const pending = (async () => {
        const invite = await command('create_invite', {
          project_id: projectId, kind: 'device', target_member_id: memberId, expires_in_seconds: 600,
        }, { key: randomUUID() });
        const link = invite.invite_url;
        if (!link?.startsWith('neral:')) {
          throw new WebProblem(503, 'REMOTE_UNAVAILABLE', '后端没有返回私网邀请链接，无法为负责人设备创建会话');
        }
        const owner = context.members.find((row) => row.member_id === memberId);
        return joinDevice(link, { name: owner?.display_name ?? 'owner', alias: owner?.handle || undefined });
      })().finally(() => provisioning.delete(key));
      provisioning.set(key, pending);
    }
    return provisioning.get(key);
  }

  // ---------- 合同映射 ----------
  // tracker 里的主机 ID 是私网传输节点的真实身份（邀请链接里的 hostId），不是 /api/health 的
  // 管理主机 ID。成员设备状态保存了真实 hostId：磁力/announce 必须以它为准，桥接子进程会
  // 用成员状态重新计算 tracker 并校验，否则会拒绝“不属于当前私网项目”的种子。
  async function announceFor(identityContext, projectId) {
    for (const [key, entry] of devices) {
      if (!key.startsWith(projectId + '/')) continue;
      let state = entry.state;
      if (!state?.hostId) {
        try { state = JSON.parse(await readFile(entry.stateFile, 'utf8')); } catch { state = null; }
      }
      if (state?.hostId) return `neral://${state.hostId}/${encodeURIComponent(projectId)}/announce`;
    }
    if (!trackerPeer) trackerPeer = (await hostFetch('/api/connection')).data?.transport?.peer_id ?? null;
    if (!trackerPeer) throw new WebProblem(503, 'REMOTE_UNAVAILABLE', '项目私网 tracker 当前未启动');
    return `neral://${trackerPeer}/${encodeURIComponent(projectId)}/announce`;
  }

  function memberOf(row) {
    const mapping = {
      user_id: row.member_id, username: row.handle || row.display_name, position: row.job_title || '',
      skills: row.preferences?.skills ?? [], preferred_model: '', weekly_capacity_hours: 0,
      // 角色由项目主机持久化：owner（唯一所有者）、admin（额外管理员）、member。
      role: row.role,
    };
    if (row.membership_state === 'pending') mapping.pending = true;
    if (row.membership_state === 'revoked') {
      mapping.former = true;
      mapping.removed_at = row.revoked_at ?? null;
    }
    return mapping;
  }

  function summaryOf(project, role, progress) {
    return {
      id: project.project_id, name: project.name, data_policy: 'internal_only', default_executor: 'mcp',
      plan_rev: project.plan_rev, deadline: project.deadline ?? null,
      // 不再把 owner 改写成 manager：所有者和额外管理员的权限边界必须原样到达界面。
      role: role === 'manager' ? 'admin' : role,
      goal: project.goal ?? '', created_at: project.created_at,
      percent: progress?.percent ?? null, accepted_points: progress?.completed_weight ?? 0, total_points: progress?.total_weight ?? 0,
    };
  }

  function progressOf(context) {
    const progress = context.progress;
    const tasks = (context.schedule_tasks ?? context.tasks).map(taskOf);
    return {
      plan_rev: context.project.plan_rev,
      accepted_points: progress.completed_weight,
      total_points: progress.total_weight,
      percent: progress.percent,
      in_review: tasks.filter((task) => task.state === 'in_review').length,
      blocked: tasks.filter((task) => task.state === 'blocked').length,
      unassigned: progress.unassigned_tasks,
      event_cursor: context.cursor,
      running: tasks.filter((task) => task.state === 'running' && task.claim_active).length,
    };
  }

  function taskOf(row) {
    const completion = row.latest_completion;
    const state = row.state === 'completed'
      ? (completion?.is_delivery && completion.review_state === 'pending' ? 'in_review' : 'accepted')
      : row.state === 'archived' ? 'cancelled' : row.hold_reason ? 'blocked'
      : row.waiting_for_dependencies || !row.assignee_member_id ? 'planned'
      : row.claim_holder_id ? 'running' : 'ready';
    return {
      id: row.task_id, project_id: row.project_id, task_rev: row.task_rev, title: row.title,
      state, acceptance: row.acceptance ?? '', depends_on: row.dependencies ?? [], owner_id: row.assignee_member_id ?? null,
      agent_id: null, input_version_ids: [], points: row.weight, hold_reason: row.hold_reason || row.unassigned_reason || null,
      executor: 'mcp', effort_hours: row.effort_hours ?? 8, priority: 0, skills: [], required_tools: [],
      deadline: row.deadline ?? null, scheduled_start: row.scheduled_start ?? null, scheduled_end: row.scheduled_end ?? null,
      assignment_locked: false,
      completed_at: completion?.completed_at ?? null,
      completed_by: completion?.member_id ?? null,
      review_state: completion ? (completion.review_state === 'accept' ? 'accepted' : completion.review_state) : null,
      completion_kind: completion ? (completion.is_delivery ? 'delivery' : 'completion') : null,
      review_file_count: completion?.file_count ?? 0,
      claim_holder_id: row.claim_holder_id ?? null, claim_expires_at: row.claim_expires_at ?? null,
      claim_active: row.claim_active ?? false, claim_expired: row.claim_expired ?? false, claimed_at: row.claimed_at ?? null,
    };
  }

  // sha256 来自 network_versions：只有真正经成员设备发布/做种登记的版本才有网络记录，
  // 没有网络记录的登记版本显示为未登记，绝不伪造磁力。
  function versionOf(row, announce, availability, serverCopy = false) {
    const transfer = row.info_hash && row.sha256 ? {
      kind: 'torrent', info_hash: row.info_hash, announce,
      magnet: magnetFor({ infoHash: row.info_hash, name: row.name, announce }),
      size_bytes: row.size_bytes ?? null, sha256: row.sha256 ?? null,
      availability, seed_count: availability === 'seeding' && !serverCopy ? 1 : 0, has_torrent: true,
      ...(serverCopy ? { server_copy: true } : {}),
    } : null;
    return {
      version_id: row.version_id, file_id: row.file_id, version_no: row.version_number, name: row.name,
      category: row.category || 'other', mime: row.media_type || 'application/octet-stream',
      uploader_id: row.member_id, sha256: row.sha256 ?? '', created_at: row.created_at,
      is_conflict: false, parent_version_id: null, task_id: row.task_id ?? null,
      size_bytes: row.size_bytes ?? null, ...(transfer ? { transfer } : {}),
    };
  }

  async function versionsOf(context, cookie) {
    if (!context.files.some((row) => row.info_hash && row.sha256)) {
      return context.files.map((row) => versionOf(row, null, 'unregistered'));
    }
    const announce = await announceFor(context, context.project.project_id);
    return Promise.all(context.files.map(async (row) => {
      if (!row.info_hash || !row.sha256) return versionOf(row, announce, 'unregistered');
      const access = await filesAccess(cookie, context.project.project_id, row.version_id).catch(() => null);
      return versionOf(row, announce, access?.state === 'client_required' ? 'seeding' : 'waiting', access?.source === 'host');
    }));
  }

  function submissionOf(completion, currentId = completion.completion_id) {
    return {
      id: completion.completion_id, task_id: completion.task_id, task_rev: completion.task_rev,
      state: completion.review_decision === 'accept' ? 'accepted'
        : completion.review_decision === 'return' || completion.completion_id !== currentId ? 'rejected' : 'in_review',
      summary: completion.note ?? '', file_version_ids: completion.version_ids ?? (completion.version_id ? [completion.version_id] : []),
      created_at: completion.completed_at, note: completion.review_note ?? '', submitter_id: completion.member_id,
      reviewer_id: completion.reviewer_id ?? null,
      kind: completion.version_id ? 'delivery' : 'completion',
    };
  }

  function mapEvent(row) {
    return {
      seq: row.cursor ?? row.seq, type: row.type, at: row.occurred_at ?? row.at,
      actor_id: row.actor_member_id ?? null,
      member_id: row.details?.member_id ?? null,
      ...(row.details?.text ? { text: row.details.text } : {}),
      ...(row.details?.task_id ? { task_id: row.details.task_id } : {}),
      ...(row.details?.version_id ? { version_id: row.details.version_id } : {}),
    };
  }

  function profileOf(identity) {
    const me = identity.context.members.find((row) => row.member_id === identity.memberId);
    return {
      user_id: identity.memberId, username: me?.handle || me?.display_name || identity.memberId,
      position: me?.job_title || '', skills: me?.preferences?.skills ?? [], preferred_model: '', weekly_capacity_hours: 0,
    };
  }

  // ---------- 路由 ----------
  const routes = [];
  const route = (method, pattern, handler) => routes.push([method, pattern, handler]);

  route('GET', /^\/host\/status$/, async (req, res) => {
    const [health, connection] = await Promise.all([
      hostFetch('/api/health').catch(() => null),
      hostFetch('/api/connection').catch(() => null),
    ]);
    if (!health || health.status !== 200) throw new WebProblem(503, 'HOST_UNAVAILABLE');
    hostId = health.data?.host_id ?? hostId;
    send(res, 200, {
      mode: 'host', host_url: origin.origin, ready: true, host_id: hostId,
      bridge: Boolean(bridgeAvailable()), host_token: hostTokenValue(), project_deletion: health.data?.project_deletion === true,
      // 旧服务器没有 member_roles 字段；界面据 false/undefined 拒绝带角色的建项，避免静默降级。
      member_roles: health.data?.member_roles === true,
      capabilities: health.data?.capabilities ?? { member_roles: health.data?.member_roles === true },
      transport: connection?.data?.transport ?? { state: 'offline' },
      service: 'local',
    });
  });

  route('GET', /^\/host\/mcp-bindings$/, async (req, res) => {
    if (!parseHostToken(bearer(req))) throw new WebProblem(401, 'OPERATOR_REQUIRED');
    const result = await hostFetch('/api/connection', { cookie: await ownerCookie() });
    if (result.status !== 200) throw hostProblem(result);
    send(res, 200, { host_url: origin.origin, items: result.data?.agent_bindings ?? [] });
  });

  route('POST', /^\/host\/mcp-bindings$/, async (req, res) => {
    if (!parseHostToken(bearer(req))) throw new WebProblem(401, 'OPERATOR_REQUIRED');
    const body = await readJson(req);
    let request;
    if (body.action === 'create') request = { action: 'create', host: body.host };
    else if (body.action === 'revoke') request = { action: 'revoke', binding_id: body.binding_id };
    else throw new WebProblem(422, 'VALIDATION_ERROR');
    const result = await hostFetch('/api/agent-bindings', { method: 'POST', cookie: await ownerCookie(), body: request });
    if (result.status >= 400) throw hostProblem(result);
    send(res, result.status, body.action === 'create' ? { profile: result.data.profile } : { revoked: true });
  });

  route('POST', /^\/host\/sessions$/, async (req, res) => {
    const body = await readJson(req);
    if (typeof body.setup === 'string' && body.setup) {
      const expected = Buffer.from(setupSecret ?? '');
      const given = Buffer.from(body.setup);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new WebProblem(401, 'OPERATOR_REQUIRED', '负责人 setup 不正确');
      }
    }
    if (typeof body.project_id !== 'string') throw new WebProblem(422, 'VALIDATION_ERROR', '需要 project_id');
    const cookie = await ownerCookie({ fresh: Boolean(body.setup) });
    let context;
    try {
      context = await command('get_project_context', { project_id: body.project_id }, { cookie });
    } catch (error) {
      if (error instanceof WebProblem && error.status === 404) {
        throw new WebProblem(403, 'FORBIDDEN', '这个项目不属于本机负责人');
      }
      throw error;
    }
    const identity = { projectId: body.project_id, memberId: context.current_member_id, cookie, operator: true, role: 'owner', context };
    send(res, 200, {
      access_token: ownerToken(body.project_id), host_token: hostTokenValue(), profile: profileOf(identity),
      project: summaryOf(context.project, 'owner', context.progress),
    });
  });

  route('GET', /^\/host\/projects$/, async (req, res) => {
    const cookie = await ownerCookie();
    const result = await hostFetch('/api/projects', { cookie });
    if (result.status !== 200) throw hostProblem(result);
    const projects = result.data.projects ?? [];
    const items = await Promise.all(projects.slice(0, 20).map(async (project) => {
      const progress = await command('get_project_progress', { project_id: project.project_id }, { cookie }).catch(() => null);
      return summaryOf(project, 'owner', progress);
    }));
    send(res, 200, { items });
  });

  route('GET', /^\/host\/projects\/deletable$/, async (req, res) => {
    if (!parseHostToken(bearer(req))) throw new WebProblem(401, 'OPERATOR_REQUIRED');
    const result = await hostFetch('/api/projects', { cookie: await ownerCookie() });
    if (result.status !== 200) throw hostProblem(result);
    send(res, 200, { items: (result.data.projects ?? []).map((project) => ({
      id: project.project_id, name: project.name,
    })) });
  });

  route('DELETE', /^\/host\/projects\/([^/]+)$/, async (req, res, params) => {
    if (!parseHostToken(bearer(req))) throw new WebProblem(401, 'OPERATOR_REQUIRED');
    const body = await readJson(req);
    const deleted = await command('delete_project', {
      project_id: params[0], confirmation_name: body.confirmation_name,
    }, { cookie: await ownerCookie(), key: keyOf(req) });
    send(res, 200, deleted);
  });

  route('GET', /^\/me$/, async (req, res) => {
    send(res, 200, profileOf(await resolve(req)));
  });

  route('PUT', /^\/me\/profile$/, async (req, res) => {
    const identity = await resolve(req);
    const body = await readJson(req);
    const me = identity.context.members.find((row) => row.member_id === identity.memberId);
    // 正式后端的 handle 不能为空：沿用已有代号，缺失时从称呼派生。
    const handle = sanitizeHandle(me?.handle || me?.display_name) || 'member-' + String(identity.memberId).slice(0, 8);
    await command('update_member', {
      project_id: identity.projectId, member_id: identity.memberId,
      display_name: me?.display_name || handle, handle, job_title: String(body.position ?? '').slice(0, 80),
    }, { cookie: identity.cookie, key: randomUUID() });
    // 技能偏好属于项目管理：所有者与额外管理员可维护，普通成员只更新基本资料。
    if (identity.role === 'owner' || identity.role === 'admin') {
      const skills = Array.isArray(body.skills) ? body.skills.filter((item) => typeof item === 'string').slice(0, 20) : [];
      await command('set_member_preferences', { project_id: identity.projectId, member_id: identity.memberId, skills }, { cookie: identity.cookie, key: randomUUID() });
    }
    const refreshed = await command('get_project_context', { project_id: identity.projectId }, { cookie: identity.cookie });
    send(res, 200, profileOf({ ...identity, context: refreshed }));
  });

  route('GET', /^\/projects$/, async (req, res) => {
    const identity = await resolve(req);
    if (identity.operator) {
      const result = await hostFetch('/api/projects', { cookie: identity.cookie });
      if (result.status !== 200) throw hostProblem(result);
      const projects = result.data.projects ?? [];
      const items = await Promise.all(projects.slice(0, 20).map(async (project) => {
        const progress = await command('get_project_progress', { project_id: project.project_id }, { cookie: identity.cookie }).catch(() => null);
        return summaryOf(project, 'owner', progress);
      }));
      send(res, 200, { items });
      return;
    }
    send(res, 200, { items: [summaryOf(identity.context.project, identity.context.role, identity.context.progress)] });
  });

  route('POST', /^\/projects$/, async (req, res) => {
    // 建项发生在任何项目令牌存在之前：接受本机管理员主机令牌，或已有项目的负责人令牌。
    let cookie;
    if (parseHostToken(bearer(req))) {
      cookie = await ownerCookie();
    } else {
      const identity = await resolve(req);
      if (!identity.operator) throw new WebProblem(403, 'OWNER_REQUIRED');
      cookie = identity.cookie;
    }
    const body = await readJson(req);
    const name = String(body.name ?? '').trim();
    const goal = String(body.goal ?? '').trim();
    if (!name || name.length > 50) throw new WebProblem(422, 'VALIDATION_ERROR', '项目名称不能为空，且不超过 50 个字');
    if (goal.length > 12000) throw new WebProblem(422, 'VALIDATION_ERROR', '项目目标不能超过 12000 个字');
    const ownerName = String(body.owner_name ?? '').trim().slice(0, 50) || name;
    const handle = sanitizeHandle(body.handle || ownerName) || 'owner';
    const rawSlots = Array.isArray(body.slots) ? body.slots.slice(0, 100) : [];
    // 新合同：slots 项可带 role=admin|member；旧调用仍可传字符串（默认 member）。
    const slots = rawSlots.map((slot) => {
      const value = typeof slot === 'string' ? { display_name: slot, role: 'member' } : slot ?? {};
      const role = value.role ?? 'member';
      if (!['admin', 'member'].includes(role)) throw new WebProblem(422, 'VALIDATION_ERROR', '成员身份只能是 admin 或 member');
      return { display: String(value.display_name ?? value.handle ?? '').trim().slice(0, 50), providedHandle: String(value.handle ?? '').trim(), role };
    }).filter((slot) => slot.display || slot.providedHandle);
    if (slots.some((slot) => slot.role === 'admin')) {
      const health = await hostFetch('/api/health').catch(() => null);
      if (health?.data?.member_roles !== true) throw new WebProblem(501, 'MEMBER_ROLES_UNSUPPORTED');
    }
    const used = new Set([handle.toLowerCase()]);
    const initialSlots = slots.map((slot) => {
      const display = slot.display || slot.providedHandle;
      const base = sanitizeHandle(slot.providedHandle || display).toLowerCase() || 'slot';
      let slotHandle = base;
      for (let index = 2; used.has(slotHandle); index += 1) {
        const suffix = `-${index}`;
        slotHandle = base.slice(0, 48 - suffix.length) + suffix;
      }
      used.add(slotHandle);
      return { display_name: display, handle: slotHandle, role: slot.role };
    });
    const created = await command('create_project', {
      name, goal, deadline: body.deadline || null, identity: { display_name: ownerName, handle },
      ...(initialSlots.length ? { slots: initialSlots } : {}),
    }, { cookie, key: keyOf(req) });
    const context = await command('get_project_context', { project_id: created.project_id }, { cookie });
    send(res, 201, summaryOf(context.project, 'owner', context.progress));
  });

  route('GET', /^\/projects\/([^/]+)\/progress$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    send(res, 200, progressOf(identity.context));
  });

  route('GET', /^\/projects\/([^/]+)\/tasks$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    send(res, 200, { items: identity.context.tasks.map(taskOf), schedule: identity.context.schedule_tasks?.map(taskOf), next_cursor: null });
  });

  route('GET', /^\/projects\/([^/]+)\/tasks\/([^/]+)$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const task = await command('get_task', { project_id: identity.projectId, task_id: params[1] }, { cookie: identity.cookie });
    send(res, 200, taskOf(task));
  });

  route('GET', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/submissions$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const task = await command('get_task', { project_id: identity.projectId, task_id: params[1] }, { cookie: identity.cookie });
    send(res, 200, { items: (task.completions ?? []).map((completion) => submissionOf(completion, task.latest_completion?.id ?? null)) });
  });

  route('POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/complete$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const body = await readJson(req);
    const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 1000) : '';
    const result = await command('complete_task', {
      project_id: identity.projectId, task_id: params[1], task_rev: body.task_rev, require_ready: true,
      ...(body.lease_id ? { lease_id: body.lease_id, fence: body.fence } : {}),
      ...(summary ? { note: summary } : {}),
    }, { cookie: identity.cookie, key: keyOf(req) });
    const task = await command('get_task', { project_id: identity.projectId, task_id: params[1] }, { cookie: identity.cookie });
    const completion = (task.completions ?? []).find((row) => row.completion_id === result.completion_id);
    send(res, 201, completion ? submissionOf(completion) : {
      id: result.completion_id, task_id: params[1], task_rev: result.task.task_rev, state: 'accepted',
      summary, file_version_ids: result.version_id ? [result.version_id] : [], created_at: nowIso(), note: '', submitter_id: identity.memberId, reviewer_id: null,
      kind: result.version_id ? 'delivery' : 'completion',
    });
  });

  route('POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/submissions$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const body = await readJson(req);
    const ids = Array.isArray(body.file_version_ids) ? body.file_version_ids : [];
    if (!ids.length) throw new WebProblem(422, 'VALIDATION_ERROR', '请选择要提交的交付文件');
    const result = await command('complete_task', {
      project_id: identity.projectId, task_id: params[1], task_rev: body.task_rev, version_ids: ids,
      lease_id: body.lease_id ?? null, fence: body.fence ?? null, require_active_claim: true, require_ready: true,
      ...(typeof body.summary === 'string' && body.summary.trim() ? { note: body.summary.trim().slice(0, 1000) } : {}),
    }, { cookie: identity.cookie, key: keyOf(req) });
    const task = await command('get_task', { project_id: identity.projectId, task_id: params[1] }, { cookie: identity.cookie });
    const completion = (task.completions ?? []).find((row) => row.completion_id === result.completion_id);
    send(res, 201, completion ? submissionOf(completion) : {
      id: result.completion_id, task_id: params[1], task_rev: result.task.task_rev, state: 'accepted',
      summary: body.summary ?? '', file_version_ids: ids, created_at: nowIso(), note: '', submitter_id: identity.memberId, reviewer_id: null, kind: 'delivery',
    });
  });

  route('POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/reopen$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const body = await readJson(req);
    const result = await command('reopen_task', {
      project_id: identity.projectId, task_id: params[1], task_rev: body.task_rev,
    }, { cookie: identity.cookie, key: keyOf(req) });
    const task = await command('get_task', { project_id: identity.projectId, task_id: params[1] }, { cookie: identity.cookie });
    send(res, 200, taskOf(task ?? result.task));
  });

  const taskActions = { claims: 'claim_task', heartbeat: 'renew_task_claim', block: 'block_task', unblock: 'unblock_task', reviews: 'review_task' };
  route('POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/(claims|heartbeat|block|unblock|reviews)$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const body = await readJson(req);
    const result = await command(taskActions[params[2]], {
      ...body, project_id: identity.projectId, task_id: params[1],
    }, { cookie: identity.cookie, key: keyOf(req) });
    send(res, params[2] === 'claims' ? 201 : 200, params[2] === 'block' || params[2] === 'unblock' ? taskOf(result) : result);
  });

  route('GET', /^\/projects\/([^/]+)\/file-versions$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    send(res, 200, { items: await versionsOf(identity.context, identity.cookie), next_cursor: null });
  });

  route('GET', /^\/projects\/([^/]+)\/file-versions\/([^/]+)\/(content|torrent)$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    if (params[2] === 'content') throw new WebProblem(501, 'BRIDGE_UNAVAILABLE', '私网版本请通过本机桥接面板下载');
    const file = identity.context.files.find((row) => row.version_id === params[1]);
    if (!file) throw new WebProblem(404, 'VERSION_NOT_FOUND');
    const result = await filesAccess(identity.cookie, identity.projectId, file.version_id, 'torrent');
    if (!result?.torrent) throw new WebProblem(404, 'FILE_REFERENCE_UNREGISTERED');
    const bytes = Buffer.from(result.torrent, 'base64');
    res.writeHead(200, { 'Content-Type': 'application/x-bittorrent', 'Cache-Control': 'no-store', 'Content-Length': bytes.length });
    res.end(bytes);
  });

  route('GET', /^\/projects\/([^/]+)\/members$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    send(res, 200, { items: identity.context.members.map(memberOf), next_cursor: null });
  });

  route('GET', /^\/projects\/([^/]+)\/agents$/, async (req, res, params) => {
    await resolve(req, params[0]);
    send(res, 200, { items: [], next_cursor: null });
  });

  route('POST', /^\/projects\/([^/]+)\/invites$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    // 所有者和额外管理员都能管理邀请；管理员身份邀请只允许所有者发起。
    if (identity.role !== 'owner' && identity.role !== 'admin') throw new WebProblem(403, 'ADMIN_REQUIRED');
    const body = await readJson(req);
    const role = body.role === undefined ? 'member' : body.role;
    if (!['admin', 'member'].includes(role)) throw new WebProblem(422, 'VALIDATION_ERROR', '成员身份只能是 admin 或 member');
    if (role === 'admin' && identity.role !== 'owner') throw new WebProblem(403, 'OWNER_REQUIRED');
    const key = keyOf(req);
    let targetId = typeof body.member_id === 'string' && body.member_id ? body.member_id : null;
    const target = targetId && identity.context.members.find((row) => row.member_id === targetId);
    if (targetId && !target) throw new WebProblem(404, 'MEMBER_NOT_FOUND');
    const display = typeof body.handle === 'string' ? body.handle.normalize('NFKC').trim() : '';
    if (display) {
      const handle = sanitizeHandle(display).toLowerCase();
      if (targetId || !handle || display.length > 32) throw new WebProblem(422, 'VALIDATION_ERROR');
      const match = identity.context.members.find((row) => row.handle === handle && row.membership_state !== 'revoked');
      if (match && match.membership_state !== 'pending') throw new WebProblem(409, 'HANDLE_TAKEN');
      if (match) targetId = match.member_id;
      else {
        if (role === 'admin' && identity.role !== 'owner') throw new WebProblem(403, 'OWNER_REQUIRED');
        const created = await command('add_member_slots', {
          project_id: identity.projectId, slots: [{ display_name: display, handle, role }],
        }, { cookie: identity.cookie, key: sha256('invite-seat:' + key) });
        targetId = created.members[0].member_id;
      }
    }
    const ttl = Math.min(7 * 86400, Math.max(60, Number(body.ttl_minutes ?? 24 * 60) * 60));
    const invite = await command('create_invite', {
      project_id: identity.projectId, kind: targetId ? 'slot' : 'ordinary',
      ...(targetId ? { target_member_id: targetId } : {}), ...(targetId ? {} : { role }), expires_in_seconds: ttl,
    }, { cookie: identity.cookie, key });
    if (!invite.invite_secret) throw new WebProblem(409, 'INVITE_USED');
    const code = invite.invite_id + '.' + invite.invite_secret;
    const link = typeof invite.invite_url === 'string' && invite.invite_url.startsWith('neral:') ? invite.invite_url : code;
    inviteLinks.set(invite.invite_id, { link, projectId: identity.projectId, createdAt: nowIso() });
    await saveLinks();
    send(res, 201, {
      invite_url: link.startsWith('neral:') ? link : `http://${req.headers.host}/#/join?invite=` + encodeURIComponent(link),
      expires_at: invite.expires_at,
    });
  });

  route('DELETE', /^\/projects\/([^/]+)\/members\/([^/]+)$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    // 管理员可以移出普通成员；所有者不能被移出，额外管理员只能由所有者移出（由后端最终判定）。
    if (identity.role !== 'owner' && identity.role !== 'admin') throw new WebProblem(403, 'ADMIN_REQUIRED');
    const result = await command('revoke_member', { project_id: identity.projectId, member_id: params[1] }, {
      cookie: identity.cookie, key: keyOf(req),
    });
    send(res, 200, { user_id: result.member_id, removed_at: nowIso() });
  });

  route('POST', /^\/invites\/preview$/, async (req, res) => {
    const body = await readJson(req);
    const raw = String(body.invite ?? '').trim();
    if (!raw) throw new WebProblem(422, 'VALIDATION_ERROR', '需要邀请链接');
    const preview = await publicCommand('preview_invite', raw);
    send(res, 200, preview);
  });

  route('POST', /^\/invites\/redeem$/, async (req, res) => {
    const body = await readJson(req);
    const raw = String(body.invite ?? '').trim();
    if (!raw) throw new WebProblem(422, 'VALIDATION_ERROR', '需要邀请链接');
    let link = raw;
    if (!raw.startsWith('neral:')) {
      const inviteId = raw.split('.')[0];
      link = inviteLinks.get(inviteId)?.link;
      if (!link) {
        const preview = await publicCommand('preview_invite', raw).catch((error) => {
          throw error instanceof WebProblem && error.status === 404 ? new WebProblem(404, 'INVITE_NOT_FOUND') : error;
        });
        if (preview.state !== 'unused') {
          const code = { used: 'INVITE_USED', expired: 'INVITE_EXPIRED', revoked: 'INVITE_REVOKED', target_unavailable: 'INVITE_TARGET_UNAVAILABLE' }[preview.state];
          throw new WebProblem(code ? 409 : 404, code ?? 'INVITE_NOT_FOUND');
        }
        const copied = await command('copy_invite', {
          project_id: preview.project_id, invite_id: inviteId,
        }, { key: randomUUID() }).catch(() => null);
        link = copied?.invite_url;
        if (!link?.startsWith('neral:')) throw new WebProblem(409, 'INVITE_TARGET_UNAVAILABLE', '这份邀请缺少私网连接信息；请让管理员重新生成邀请链接');
        inviteLinks.set(inviteId, { link, projectId: preview.project_id, createdAt: nowIso() });
        await saveLinks();
      }
      const url = new URL(link);
      url.searchParams.set('code', raw);
      link = url.href;
    }
    const identity = body.identity ?? {};
    const profile = {
      name: String(identity.display_name ?? '').trim() || undefined,
      alias: String(identity.handle ?? '').trim() || undefined,
    };
    let device;
    try {
      device = await joinDevice(link, profile);
    } catch (cause) {
      const code = cause?.code ?? '';
      const map = { INVITE_USED: [409, 'INVITE_USED'], INVITE_EXPIRED: [409, 'INVITE_EXPIRED'], INVITE_REVOKED: [409, 'INVITE_REVOKED'], MEMBER_REVOKED: [403, 'MEMBER_REVOKED'], HANDLE_TAKEN: [409, 'HANDLE_TAKEN'], SLOT_ALREADY_CLAIMED: [409, 'SLOT_ALREADY_CLAIMED'], INVITE_INVALID: [422, 'INVALID_INVITE'], INVITE_TARGET_UNAVAILABLE: [409, 'INVITE_TARGET_UNAVAILABLE'] };
      const [status, mapped] = map[code] ?? [cause?.status ?? 502, cause?.status ? code : 'HOST_FAILED'];
      throw mapped === 'HOST_FAILED' ? new WebProblem(502, 'HOST_FAILED', String(cause?.message ?? cause)) : new WebProblem(status, mapped);
    }
    const { state } = device;
    const [sessionId, secret] = String(state.token).split('.');
    const token = `v1.${state.projectId}.${sessionId}.${secret}`;
    const getContext = () => remoteCommand(device, 'get_project_context', { project_id: state.projectId });
    const context = await getContext().catch(async (error) => {
      if (error.code !== 'REMOTE_UNAVAILABLE') throw error;
      await delay(250);
      return getContext();
    });
    const identityView = { projectId: state.projectId, memberId: state.memberId, cookie: '', operator: false, role: context.role, context };
    send(res, 200, {
      access_token: token, profile: profileOf(identityView),
      project: summaryOf(context.project, context.role, context.progress),
    });
  });

  route('GET', /^\/capabilities$/, async (req, res) => {
    // 能力协商必须来自真实主机：旧私有服务器没有 member_roles 字段时前端拒绝带角色建项。
    const health = await hostFetch('/api/health').catch(() => null);
    const memberRoles = health?.data?.member_roles === true;
    send(res, 200, {
      api_version: 2,
      member_roles: memberRoles,
      project_roles: memberRoles ? ['owner', 'admin', 'member'] : ['owner', 'member'],
      features: [
        'task.complete', 'task.reopen', 'task.claim-state', 'task.review', 'member.remove',
        'file.custom-category', 'file.transfer.magnet', 'file.transfer.torrent',
        ...(memberRoles ? ['member.roles', 'member.additional-admins'] : []),
      ],
      transfer: { bridge: Boolean(bridgeAvailable()), mode: bridgeAvailable() ? 'private_network' : 'none' },
    });
  });

  route('GET', /^\/limits$/, async (req, res) => {
    send(res, 200, { max_upload_bytes: uploadLimit, max_upload_source: 'private_torrent' });
  });

  // ---------- 上传：声明 → 写入字节 → 以成员设备做种登记 ----------
  route('POST', /^\/projects\/([^/]+)\/uploads$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const body = await readJson(req);
    const mode = body.mode ?? 'file';
    if (!['file', 'magnet', 'torrent'].includes(mode)) throw new WebProblem(422, 'VALIDATION_ERROR');
    const name = String(body.name ?? '').trim();
    if ((mode !== 'magnet' && !name) || name.length > 200 || (mode === 'magnet' && /[/\\\u0000-\u001f]/u.test(name))) {
      throw new WebProblem(422, 'VALIDATION_ERROR', '文件名无效');
    }
    const maxBytes = mode === 'torrent' ? torrentLimit : uploadLimit;
    const size = body.size_bytes;
    if (mode !== 'magnet' && (!Number.isSafeInteger(size) || size < 1 || size > maxBytes)) {
      throw new WebProblem(422, 'VALIDATION_ERROR', `单个文件必须在 1 字节到 ${maxBytes} 字节之间`);
    }
    const digest = typeof body.sha256 === 'string' ? body.sha256.toLowerCase() : '';
    if (mode !== 'magnet' && !/^[a-f0-9]{64}$/.test(digest)) throw new WebProblem(422, 'VALIDATION_ERROR', '需要提供 SHA-256');
    let magnet = null;
    if (mode === 'magnet') {
      try {
        magnet = typeof body.magnet === 'string' ? body.magnet.trim() : '';
        if (!magnet.length || magnet.length > 2048) throw new Error('magnet');
        const { referenceHash } = await import(pathToFileURL(join(backend, 'src', 'torrent', 'torrent.mjs')).href);
        referenceHash(magnet);
        if (new URL(magnet).searchParams.get('tr') !== await announceFor(identity, identity.projectId)) throw new Error('tracker');
      } catch {
        throw new WebProblem(422, 'INVALID_FILE_REFERENCE');
      }
    }
    const category = String(body.category ?? '').normalize('NFKC').trim();
    if (!category || category.length > 60) throw new WebProblem(422, 'VALIDATION_ERROR', '类别不能为空，且不超过 60 个字');
    let taskId = null;
    if (body.task_id) {
      const task = identity.context.tasks.find((row) => row.task_id === body.task_id);
      if (!task || task.assignee_member_id !== identity.memberId) throw new WebProblem(403, 'FORBIDDEN', '只能把文件绑定到自己负责的任务');
      if (task.state === 'archived') throw new WebProblem(409, 'TASK_ARCHIVED');
      taskId = task.task_id;
    }
    let baseId = null;
    if (body.base_version_id || body.file_id) {
      const base = identity.context.files.find((row) => row.version_id === body.base_version_id && row.file_id === body.file_id);
      if (!base) throw new WebProblem(422, 'VALIDATION_ERROR', '请提供当前项目中同一文件的基线版本');
      baseId = base.version_id;
    }
    const id = randomUUID();
    uploads.set(id, {
      id, projectId: identity.projectId, memberId: identity.memberId, mode, magnet, name, category, size, sha256: digest,
      taskId, baseId, fileId: baseId ? body.file_id : null, path: null, version: null, createdAt: Date.now(),
    });
    send(res, 201, { upload_id: id, expires_at: new Date(Date.now() + 3600_000).toISOString(), mode });
  });

  route('PUT', /^\/projects\/([^/]+)\/uploads\/([^/]+)\/content$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const upload = uploads.get(params[1]);
    if (!upload || upload.projectId !== identity.projectId) throw new WebProblem(404, 'NOT_FOUND', '上传不存在');
    if (upload.memberId !== identity.memberId) throw new WebProblem(403, 'FORBIDDEN', '只能写入自己创建的上传');
    if (upload.mode === 'magnet' || upload.path || upload.version || upload.writing) {
      throw new WebProblem(409, 'CONFLICT', '上传内容已经写入或正在写入');
    }
    upload.writing = true;
    const dir = join(uploadsDir, upload.id);
    const filePath = join(dir, safeName(upload.name));
    const hash = createHash('sha256');
    let size = 0;
    try {
      await mkdir(dir, { recursive: true });
      const verifier = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > upload.size) return callback(new WebProblem(413, 'REQUEST_TOO_LARGE', '收到的文件超过声明大小'));
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      // 让超限或坏哈希的请求保留可返回 JSON 错误的 HTTP socket。
      await pipeline(req.iterator({ destroyOnReturn: false }), verifier, createWriteStream(filePath, { flags: 'wx' }));
      if (size !== upload.size || hash.digest('hex') !== upload.sha256) {
        throw new WebProblem(422, 'CHECKSUM_MISMATCH', '收到的字节数与 SHA-256 和声明不一致');
      }
      upload.path = filePath;
    } catch (cause) {
      req.resume();
      await rm(filePath, { force: true }).catch(() => {});
      throw cause;
    } finally {
      upload.writing = false;
    }
    send(res, 204);
  });

  route('POST', /^\/projects\/([^/]+)\/uploads\/([^/]+)\/commit$/, async (req, res, params) => {
    const identity = await resolve(req, params[0]);
    const upload = uploads.get(params[1]);
    if (!upload || upload.projectId !== identity.projectId) throw new WebProblem(404, 'NOT_FOUND', '上传不存在');
    if (upload.memberId !== identity.memberId) throw new WebProblem(403, 'FORBIDDEN', '只能确认自己创建的上传');
    if (upload.version) {
      send(res, 201, upload.version);
      return;
    }
    if (upload.mode !== 'magnet' && !upload.path) throw new WebProblem(409, 'CONFLICT', '上传内容尚未写入');
    if (!upload.committing) {
      upload.committing = registerUpload(identity, upload).then((version) => (upload.version = version))
        .finally(() => { upload.committing = null; });
    }
    send(res, 201, await upload.committing);
  });

  async function registerUpload(identity, upload) {
    if (upload.mode !== 'file') {
      const saved = await command('register_file_reference', {
        project_id: identity.projectId, task_id: upload.taskId,
        base_version_id: upload.baseId, category: upload.category,
        ...(upload.mode === 'magnet' ? { magnet: upload.magnet, name: upload.name } : { torrent: (await readFile(upload.path)).toString('base64') }),
      }, { cookie: identity.cookie, key: upload.id });
      const files = await command('list_files', { project_id: identity.projectId }, { cookie: identity.cookie });
      const row = files.find((item) => item.version_id === saved.version_id);
      const access = await filesAccess(identity.cookie, identity.projectId, saved.version_id);
      if (upload.path) await rm(upload.path, { force: true }).catch(() => {});
      return versionOf(row, await announceFor(identity, identity.projectId), access?.state === 'client_required' ? 'seeding' : 'waiting');
    }
    const version = {
      operationKey: upload.id,
      category: upload.category,
      ...(upload.taskId ? { taskId: upload.taskId } : {}),
      ...(upload.baseId ? { baseVersionId: upload.baseId } : {}),
    };
    let seeded;
    try {
      const member = await memberSession(await ensureDevice(identity));
      seeded = await member.seed(upload.path, undefined, version);
    } catch (cause) {
      const mapped = cause?.code === 'SEED_ALREADY_OPEN' ? new WebProblem(409, 'UPLOAD_SEED_LIMIT') : cause;
      throw mapped instanceof WebProblem ? mapped : new WebProblem(502, 'HOST_FAILED', String(cause?.message ?? cause));
    }
    const found = seeded.version;
    if (!found) throw new WebProblem(502, 'HOST_FAILED', '主机没有返回登记的文件版本');
    if (found.sha256 !== upload.sha256) throw new WebProblem(502, 'CHECKSUM_MISMATCH', '登记版本的 SHA-256 与上传不一致');
    const announce = await announceFor(identity, identity.projectId);
    return versionOf({
      version_id: found.versionId, file_id: found.fileId, version_number: found.version, name: found.name,
      category: found.category, media_type: 'application/octet-stream', member_id: found.memberId,
      sha256: found.sha256, created_at: found.createdAt, task_id: found.taskId ?? null,
      size_bytes: found.length, info_hash: found.infoHash,
    }, announce, found.status === 'available' ? 'seeding' : 'waiting');
  }

  route('POST', /^\/projects\/([^/]+)\/seeds/, async () => {
    throw new WebProblem(501, 'NOT_SUPPORTED', '正式主机模式没有演示种源接口；由成员设备做种登记');
  });

  route('GET', /^\/projects\/([^/]+)\/runs(\/|$)/, async () => {
    throw new WebProblem(501, 'NOT_SUPPORTED', '正式主机模式没有内置运行记录');
  });

  // ---------- 事件 ----------
  route('GET', /^\/projects\/([^/]+)\/events$/, async (req, res, params, url) => {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    eventStreams.add(controller);
    res.once('close', onClose);
    try {
      await serveEvents(req, res, params[0], url, controller);
    } catch (error) {
      if (controller.signal.aborted && !res.headersSent && !res.destroyed) res.writeHead(503);
      if (!controller.signal.aborted && !res.headersSent) throw error;
    } finally {
      controller.abort();
      eventStreams.delete(controller);
      res.off('close', onClose);
      if (res.headersSent && !res.writableEnded) res.end();
    }
  });

  async function serveEvents(req, res, projectId, url, controller) {
    const { signal } = controller;
    const identity = await resolve(req, projectId, signal);
    signal.throwIfAborted();
    const after = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? 0) || 0;
    const first = await command('get_events', { project_id: identity.projectId, after }, { cookie: identity.cookie, signal });
    signal.throwIfAborted();
    if (first.reset) {
      send(res, 410, { code: 'CURSOR_EXPIRED', message: '事件游标已过期，请重新加载快照', request_id: 'web-' + randomUUID().slice(0, 8) });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no', Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    let cursor = after;
    const emit = async (rows) => {
      for (const row of rows) {
        if (row.cursor <= cursor) continue;
        cursor = row.cursor;
        if (!res.write('id: ' + row.cursor + '\nevent: message\ndata: ' + JSON.stringify(mapEvent(row)) + '\n\n')) {
          await once(res, 'drain', { signal });
        }
      }
    };
    await emit(first.events ?? []);
    const device = remoteDevices.get(identity.cookie);
    if (device) {
      // 有积压时按实际交付游标连续取页。断线只延迟本次订阅，不重置游标或重复拉取项目快照。
      let wait = cursor < first.head ? 0 : 1000;
      while (!signal.aborted) {
        if (wait) await delay(wait, undefined, { signal });
        if (remoteDevices.get(identity.cookie) !== device) break;
        let batch;
        try {
          batch = await remoteCommand(device, 'get_events', { project_id: projectId, after: cursor }, undefined, signal);
        } catch (error) {
          if (signal.aborted || error.code !== 'REMOTE_UNAVAILABLE') break;
          wait = Math.min(15_000, Math.max(1000, wait) * 2);
          continue;
        }
        if (signal.aborted || batch.reset) break;
        const before = cursor;
        await emit(batch.events);
        wait = cursor > before && cursor < batch.head ? 0 : 1000;
      }
      return;
    }
    const upstream = await fetch(new URL(`/api/events?project_id=${encodeURIComponent(identity.projectId)}&after=${cursor}`, origin), {
      headers: { Cookie: identity.cookie, Accept: 'text/event-stream' }, signal: controller.signal,
    }).catch(() => null);
    if (!upstream || !upstream.ok || !upstream.body) {
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    let buffer = '';
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || controller.signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const lines = frame.split('\n');
          let event = 'message';
          let data = '';
          for (const line of lines) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (event === 'change' && data) {
            let batch;
            try { batch = JSON.parse(data); } catch { continue; }
            await emit(batch.events ?? []);
          } else if (event === 'reset' || event === 'authorization_lost' || event === 'stream_error') {
            // 网页按每条 data 帧中的 seq 续订，发送空对象会破坏游标。EOF 让它按原游标重连。
            return;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  route('GET', /^\/auth\/(dev-users|dev-login)$/, async () => {
    throw new WebProblem(404, 'NOT_FOUND', '正式主机模式没有演示登录');
  });

  // ---------- 对外接口（桥接共享） ----------
  async function viewer(projectId, req) {
    const token = parseToken(bearer(req));
    if (!token) throw Object.assign(new Error('需要登录令牌'), { status: 401, code: 'UNAUTHORIZED' });
    if (token.projectId !== projectId) throw Object.assign(new Error('项目不存在或无权访问'), { status: 403, code: 'FORBIDDEN' });
    try {
      const identity = await resolve(req, projectId);
      return identity.memberId;
    } catch (error) {
      if (error instanceof WebProblem) throw Object.assign(new Error(error.message), { status: error.status, code: error.code });
      throw error;
    }
  }

  async function prepareDownload(projectId, versionId, req) {
    const identity = await resolve(req, projectId);
    const row = identity.context.files.find((item) => item.version_id === versionId);
    if (!row) throw new WebProblem(404, 'NOT_FOUND', '文件版本不存在');
    if (!row.info_hash) throw new WebProblem(409, 'BRIDGE_VERSION_UNREGISTERED', '这个版本没有私网登记，无法通过桥接下载');
    const access = await filesAccess(identity.cookie, projectId, versionId);
    if (!access?.state || access.state === 'waiting_for_seed') {
      throw new WebProblem(409, 'SEED_UNAVAILABLE', '种源当前未连接，等待做种', { state: 'waiting' });
    }
    const device = await ensureDevice(identity);
    const announce = await announceFor(identity, projectId);
    if (`neral://${device.state.hostId}/${encodeURIComponent(projectId)}/announce` !== announce) {
      throw new WebProblem(403, 'BRIDGE_MEMBER_MISMATCH', '该种子引用不属于当前私网项目');
    }
    const infoHash = row.info_hash.toLowerCase();
    async function findVersion(member, signal) {
      let cursor;
      do {
        const page = await member.files(cursor, { signal });
        const version = page.versions.find(item => item.versionId === versionId && item.infoHash === infoHash);
        if (version) {
          if (row.sha256 && version.sha256 !== row.sha256) throw new WebProblem(422, 'CHECKSUM_MISMATCH', '文件与登记的 SHA-256 不一致');
          return version;
        }
        cursor = page.nextCursor;
      } while (cursor);
      throw new WebProblem(409, 'BRIDGE_VERSION_UNREGISTERED', '这个版本没有私网登记，无法通过桥接下载');
    }
    const available = (member, version, signal) => version.status === 'available' || member.hostFileAvailable(versionId, { signal });
    const waiting = () => new WebProblem(409, 'SEED_UNAVAILABLE', '种源当前未连接，等待做种');
    return {
      memberId: identity.memberId, infoHash, sha256: row.sha256,
      async authorize(signal) {
        await findVersion(await memberSession(device), signal);
      },
      async download(output, { signal, onVersion, onProgress }) {
        signal.throwIfAborted();
        const member = await memberSession(device);
        const version = await findVersion(member, signal);
        if (!await available(member, version, signal)) throw waiting();
        onVersion(version);
        const source = row.sha256 && await member.seedPath(infoHash, row.sha256);
        if (source) {
          let size = 0;
          try {
            await pipeline(createReadStream(source), new Transform({
              transform(chunk, _encoding, callback) {
                size += chunk.length;
                onProgress(size, version.length);
                callback(null, chunk);
              },
            }), createWriteStream(output, { flags: 'wx' }), { signal });
            if (size === version.length) return version;
          } catch {
            signal.throwIfAborted();
          }
          await rm(output, { force: true });
        }
        try {
          return await member.downloadVersion(versionId, output, { signal, onProgress });
        } catch (error) {
          if (error.code === 'WAITING_FOR_SEED') throw waiting();
          if (signal.aborted || error.code === 'PROJECT_ACCESS_DENIED') throw error;
          await delay(2000, undefined, { signal });
          const fresh = await findVersion(member, signal);
          if (!await available(member, fresh, signal)) throw waiting();
          throw error;
        }
      },
    };
  }

  // ---------- 启动 ----------
  async function ready() {
    await mkdir(deviceDir, { recursive: true });
    if (!existsSync(secretsFile)) await writeFile(secretsFile, randomUUID() + randomUUID());
    webSecret = (await readFile(secretsFile, 'utf8')).trim();
    const stored = await loadJson(devicesFile, {});
    devices = new Map(Object.entries(stored));
    inviteLinks = new Map(await loadJson(linkFile, []));
    const health = await hostFetch('/api/health');
    if (health.status !== 200) throw new WebProblem(503, 'HOST_UNAVAILABLE', '项目主机未就绪：' + origin.origin);
    hostId = health.data?.host_id ?? null;
    if (expectedHostId && hostId !== expectedHostId) throw new WebProblem(409, 'HOST_ID_MISMATCH', '私有服务器身份已变化，请核对服务器。');
    if (hostKey) {
      const expected = 'neral-' + createHmac('sha256', hostKey).update('host:identity').digest('base64url');
      if (hostId !== expected) throw new WebProblem(503, 'HOST_UNAVAILABLE', '项目主机使用的数据目录与 NERAL_HOST_DATA 不一致');
    }
    await bootstrap();
    if (ownerSession) {
      const binding = await hostFetch('/api/connection', { cookie: ownerSession });
      if (binding.status !== 200 || !Array.isArray(binding.data?.agent_bindings)) {
        throw new WebProblem(401, 'OPERATOR_REQUIRED', '请重新导入私有服务器的负责人链接。');
      }
    }
    trackerPeer = (await hostFetch('/api/connection')).data?.transport?.peer_id ?? null;
    for (const [key, entry] of devices) {
      try {
        entry.state = JSON.parse(await readFile(entry.stateFile, 'utf8'));
        if (entry.state.format !== 'neral-m01-member-v1' || typeof entry.state.hostId !== 'string' ||
            typeof entry.state.token !== 'string' || key !== entry.state.projectId + '/' + entry.state.memberId) {
          throw new Error('Invalid saved member state');
        }
        rememberRemoteDevice(entry);
      } catch {
        devices.delete(key);
      }
    }
    return { hostId, deviceDir };
  }

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/v1')) return false;
    // 即使网页服务监听在非回环地址，适配层也拒绝远程请求，避免把本机负责人能力暴露出去。
    if (!localWebRequest(req)) {
      problem(res, new WebProblem(403, 'LOCAL_HOST_REQUIRED'));
      return true;
    }
    if (closing) {
      problem(res, new WebProblem(503, 'HOST_UNAVAILABLE', '适配层正在关闭'));
      return true;
    }
    const path = url.pathname.slice('/api/v1'.length) || '/';
    const match = routes.find(([method, pattern]) => method === req.method && pattern.test(path));
    if (!match) {
      problem(res, new WebProblem(404, 'NOT_FOUND', '接口不存在'));
      return true;
    }
    const params = match[1].exec(path).slice(1);
    try {
      await match[2](req, res, params, url);
    } catch (error) {
      if (error instanceof WebProblem) problem(res, error);
      else if (error?.code && typeof error.status === 'number') problem(res, new WebProblem(error.status, error.code, error.message));
      else {
        console.error('[adapter]', error);
        problem(res, new WebProblem(502, 'HOST_FAILED', String(error?.message ?? error)));
      }
    }
    return true;
  }

  function close() {
    closing = true;
    for (const controller of eventStreams) controller.abort();
    closed ??= (async () => {
      await Promise.allSettled(joins);
      await Promise.allSettled([...members.values()].map(async pending => (await pending).close()));
      members.clear();
    })();
    return closed;
  }

  return {
    handle, ready, viewer, prepareDownload,
    close, deviceDirectory: deviceDir, hostUrl: origin.origin,
  };
}
