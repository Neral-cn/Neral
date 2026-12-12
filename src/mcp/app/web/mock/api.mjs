// 内存模拟服务：按《项目协作核心接口.openapi.json》实现 /api/v1，另补前端需要的几个查询接口。
// 只用于前端本地演示，数据保存在内存里，进程重启后重置。真实环境把 /api/v1 交给共享项目服务与 Harness。
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const DAY = 86_400_000;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
const uid = (prefix) => prefix + '_' + randomUUID().replace(/-/g, '').slice(0, 12);
const clone = (value) => structuredClone(value);
const MIME = { md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', png: 'image/png', wav: 'audio/wav', torrent: 'application/x-bittorrent' };
const CATEGORIES = ['plan', 'input', 'code', 'report', 'other'];
const CATEGORY_MAX = 32;
const TASK_STATES = ['planned', 'ready', 'running', 'blocked', 'in_review', 'accepted', 'cancelled'];
const PIECE_LENGTH = 256 * 1024;
const FILE_LIMIT = 1024 ** 3;
const TORRENT_LIMIT = 256 * 1024;
const INFO_HASH = /^[0-9a-f]{40}$/i;
const DEMO_HOST = 'demo-host';

// 业务类别与 MIME/后缀无关：预设保持原值，自定义类别去首尾空格并限制长度。
// 前后端合同：category 是自由字符串（1–32 字）；只有预设值会被界面翻译，自定义名称原样保存。
function categoryOf(value) {
  if (typeof value !== 'string') fail(422, 'VALIDATION_ERROR', '文件类别无效');
  const name = value.normalize('NFKC').trim();
  if (!name || name.length > CATEGORY_MAX) fail(422, 'VALIDATION_ERROR', `文件类别需要 1–${CATEGORY_MAX} 个字`);
  if (/[\u0000-\u001f\u007f]/u.test(name)) fail(422, 'VALIDATION_ERROR', '文件类别不能包含控制字符');
  return name;
}

// ---------- 私有种子/磁力的最小 bencode 与校验 ----------
const bencode = (value) => {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from(bytes.length + ':'), bytes]);
  }
  if (typeof value === 'string') return bencode(Buffer.from(value, 'utf8'));
  if (typeof value === 'number' && Number.isSafeInteger(value)) return Buffer.from('i' + value + 'e');
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return Buffer.concat([Buffer.from('d'), ...keys.flatMap((key) => [bencode(key), bencode(value[key])]), Buffer.from('e')]);
  }
  throw new Error('无法编码种子元数据');
};
function bdecode(raw) {
  let offset = 0;
  const parse = () => {
    const marker = raw[offset];
    if (marker === 0x69) {
      const end = raw.indexOf(0x65, offset + 1);
      if (end < 0) throw new Error('bencode 整数不完整');
      const text = raw.subarray(offset + 1, end).toString('ascii');
      if (!/^-?(0|[1-9]\d*)$/.test(text) || text === '-0') throw new Error('bencode 整数不规范');
      offset = end + 1;
      return Number(text);
    }
    if (marker === 0x6c) {
      offset += 1;
      const items = [];
      while (raw[offset] !== 0x65) {
        if (offset >= raw.length) throw new Error('bencode 列表不完整');
        items.push(parse());
      }
      offset += 1;
      return items;
    }
    if (marker === 0x64) {
      offset += 1;
      const dict = {};
      let previous = null;
      while (raw[offset] !== 0x65) {
        if (offset >= raw.length) throw new Error('bencode 字典不完整');
        const key = parse();
        if (!Buffer.isBuffer(key)) throw new Error('bencode 键必须是字节串');
        const name = key.toString('utf8');
        if (previous !== null && Buffer.compare(previous, key) >= 0) throw new Error('bencode 键没有按字节序排列');
        previous = key;
        dict[name] = parse();
      }
      offset += 1;
      return dict;
    }
    const colon = raw.indexOf(0x3a, offset);
    if (colon < 0) throw new Error('bencode 字节串不完整');
    const length = Number(raw.subarray(offset, colon).toString('ascii'));
    if (!Number.isSafeInteger(length) || length < 0 || colon + 1 + length > raw.length || String(length) !== raw.subarray(offset, colon).toString('ascii')) {
      throw new Error('bencode 字节串长度无效');
    }
    const bytes = Buffer.from(raw.subarray(colon + 1, colon + 1 + length));
    offset = colon + 1 + length;
    return bytes;
  };
  const value = parse();
  if (offset !== raw.length) throw new Error('bencode 有多余内容');
  return value;
}
const textOf = (value) => (Buffer.isBuffer(value) ? value.toString('utf8') : null);
const validFileName = (name) => typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 255
  && !/[/\\\u0000-\u001f\u007f]/u.test(name) && name !== '.' && name !== '..';
const demoAnnounce = (projectId) => `neral://${DEMO_HOST}/${encodeURIComponent(projectId)}/announce`;
// 只接受 neral:// 私有 tracker；任何 http/udp/ws 公共 tracker 都被拒绝。
function privateTracker(value) {
  if (typeof value !== 'string' || value.length > 512) fail(422, 'VALIDATION_ERROR', '磁力/种子必须使用项目私有 neral:// tracker');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('tracker 地址无效');
  }
  if (url.protocol !== 'neral:' || !url.hostname || url.username || url.password || url.search || url.hash || url.port) {
    fail(422, 'VALIDATION_ERROR', '只允许项目私有的 neral:// tracker，不能使用公共 tracker');
  }
  return value;
}
function inspectTorrent(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > TORRENT_LIMIT) fail(422, 'VALIDATION_ERROR', '种子元数据大小无效');
  const raw = Buffer.from(bytes);
  let parsed;
  try {
    parsed = bdecode(raw);
    if (!Buffer.from(bencode(parsed)).equals(raw)) fail(422, 'VALIDATION_ERROR', '种子必须使用规范 bencode 编码');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    fail(422, 'VALIDATION_ERROR', '无法解析种子元数据：' + error.message);
  }
  const info = parsed.info;
  if (!info || typeof info !== 'object' || Array.isArray(info)) fail(422, 'VALIDATION_ERROR', '种子缺少 info');
  const announce = privateTracker(textOf(parsed.announce));
  const tiers = parsed['announce-list'];
  if ((tiers !== undefined && (!Array.isArray(tiers) || tiers.length !== 1 || !Array.isArray(tiers[0])
    || tiers[0].length !== 1 || textOf(tiers[0][0]) !== announce))
    || parsed.nodes !== undefined || parsed['url-list'] !== undefined || parsed.httpseeds !== undefined) {
    fail(422, 'VALIDATION_ERROR', '种子包含额外的 tracker 或 peer 来源');
  }
  const name = textOf(info.name);
  const length = info.length;
  const pieceLength = info['piece length'];
  const pieces = info.pieces;
  if (info.private !== 1 || info.files !== undefined || !validFileName(name)
    || !Number.isSafeInteger(length) || length < 1 || length > FILE_LIMIT
    || !Number.isSafeInteger(pieceLength) || pieceLength < 16 * 1024 || pieceLength > 1024 * 1024
    || !Buffer.isBuffer(pieces) || pieces.length !== Math.ceil(length / pieceLength) * 20) {
    fail(422, 'VALIDATION_ERROR', '只接受单文件、带 private 标志且分片完整的私有种子');
  }
  if (Buffer.byteLength(name) > 255) fail(422, 'VALIDATION_ERROR', '种子文件名过长');
  return { infoHash: createHash('sha1').update(bencode(info)).digest('hex'), announce, name, length, pieceLength, pieces: Buffer.from(pieces), info };
}
function decodeBase32(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let pending = 0;
  const bytes = [];
  for (const letter of value.toUpperCase()) {
    const index = alphabet.indexOf(letter);
    if (index < 0) throw new Error('base32 字符无效');
    pending = (pending << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(pending >> bits);
      pending &= (1 << bits) - 1;
    }
  }
  return Buffer.from(bytes).toString('hex');
}
// 磁力只接受一个 v1 info hash 和一个 neral:// tracker；拒绝 DHT、公共 tracker、xs/ws 等来源。
function inspectMagnet(value) {
  if (typeof value !== 'string' || !value.length || value.length > 2048) fail(422, 'VALIDATION_ERROR', '磁力链接长度无效');
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(422, 'VALIDATION_ERROR', '磁力链接格式无效');
  }
  if (url.protocol !== 'magnet:' || url.hostname || url.pathname || url.hash) fail(422, 'VALIDATION_ERROR', '只接受 v1 磁力链接');
  for (const key of url.searchParams.keys()) {
    if (!['xt', 'dn', 'tr'].includes(key)) fail(422, 'VALIDATION_ERROR', `磁力链接包含不支持的参数 ${key}；不能用 DHT 或公共来源`);
  }
  const trackers = url.searchParams.getAll('tr');
  if (trackers.length > 1) fail(422, 'VALIDATION_ERROR', '磁力链接只能包含一个项目私有 tracker');
  const announce = privateTracker(trackers[0] ?? demoAnnounce('unknown'));
  if (!trackers.length) fail(422, 'VALIDATION_ERROR', '磁力链接必须带项目私有 neral:// tracker');
  const identities = url.searchParams.getAll('xt');
  const match = identities.length === 1 && /^urn:btih:([0-9a-f]{40}|[A-Z2-7]{32})$/i.exec(identities[0]);
  if (!match) fail(422, 'VALIDATION_ERROR', '磁力链接必须包含一个 v1 info hash');
  const infoHash = match[1].length === 40 ? match[1].toLowerCase() : decodeBase32(match[1]);
  if (!INFO_HASH.test(infoHash)) fail(422, 'VALIDATION_ERROR', 'info hash 无效');
  const name = url.searchParams.getAll('dn')[0];
  if (name !== undefined && !validFileName(name)) fail(422, 'VALIDATION_ERROR', '磁力链接里的文件名无效');
  return { infoHash, announce, name: name ?? null };
}
function magnetFor(transfer) {
  return 'magnet:?' + new URLSearchParams({ xt: 'urn:btih:' + transfer.info_hash, dn: transfer.name, tr: transfer.announce }).toString();
}
function buildTorrent({ name, bytes, announce }) {
  const pieces = [];
  for (let offset = 0; offset < bytes.length; offset += PIECE_LENGTH) {
    pieces.push(createHash('sha1').update(bytes.subarray(offset, offset + PIECE_LENGTH)).digest());
  }
  const info = { length: bytes.length, name, 'piece length': PIECE_LENGTH, pieces: Buffer.concat(pieces), private: 1 };
  const torrent = Buffer.from(bencode({ announce, info }));
  return { torrent, infoHash: createHash('sha1').update(bencode(info)).digest('hex'), name, length: bytes.length };
}
const seedKey = (projectId, infoHash) => projectId + ':' + infoHash;
const KNOWN_TOOLS = new Set(['read_input', 'write_draft', 'ask_user', 'finish', 'code_check', 'cli__verify']);
// 修改这些字段会改变执行规格，需要生成新的任务修订。
const SPEC_FIELDS = ['acceptance', 'depends_on', 'input_version_ids', 'owner_id', 'agent_id', 'executor', 'required_tools'];

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const fail = (status, code, message, extra) => {
  throw new HttpError(status, code, message, extra);
};

const TEMPLATES = {
  'research-report': {
    name: '调研报告',
    tasks: [
      { title: '需求摘要', acceptance: '列出调研目标、范围和可验收的结论。', points: 2, effort_hours: 16, skills: ['研究'], executor: 'mcp' },
      { title: '数据清洗', acceptance: '提供原始依据、处理步骤和一份可复核的结果。', points: 3, effort_hours: 24, skills: ['分析'], executor: 'mcp' },
      { title: '撰写报告', acceptance: '整合前序成果，给出结论与行动建议。', points: 5, effort_hours: 32, skills: ['撰写'], executor: 'mcp', depends_on: [0, 1] },
    ],
  },
  'software-delivery': {
    name: '软件交付',
    tasks: [
      { title: '确定需求与验收场景', acceptance: '列出功能范围、验收场景和边界。', points: 2, effort_hours: 16, skills: ['研究'], executor: 'mcp' },
      { title: '实现并验证核心功能', acceptance: '提供可运行的实现、测试记录和已知限制。', points: 5, effort_hours: 40, skills: ['分析', '工程'], executor: 'mcp' },
      { title: '整理集成报告与交付说明', acceptance: '给出部署步骤、回滚方式和验收清单。', points: 3, effort_hours: 16, skills: ['撰写'], executor: 'mcp', depends_on: [1] },
    ],
  },
  'activity-plan': {
    name: '活动策划',
    tasks: [
      { title: '梳理受众与活动目标', acceptance: '说明目标人群、核心信息和衡量方式。', points: 2, effort_hours: 16, skills: ['研究'], executor: 'mcp' },
      { title: '编制资源与执行排期', acceptance: '给出资源清单、里程碑和责任人。', points: 3, effort_hours: 24, skills: ['分析'], executor: 'mcp' },
      { title: '完成活动提案与交付清单', acceptance: '提交完整提案和可执行的交付清单。', points: 5, effort_hours: 32, skills: ['撰写'], executor: 'mcp', depends_on: [0, 1] },
    ],
  },
};

function seed(now) {
  const today = new Date(now());
  today.setUTCHours(0, 0, 0, 0);
  const base = today.getTime();
  const users = {
    u_admin: { id: 'u_admin', username: '管理员', position: '项目经理', skills: ['管理'], preferred_model: 'Codex', weekly_capacity_hours: 40 },
    u_lin: { id: 'u_lin', username: '林知夏', position: '用户研究', skills: ['研究', '访谈'], preferred_model: 'Claude', weekly_capacity_hours: 32 },
    u_zhou: { id: 'u_zhou', username: '周序', position: '数据分析', skills: ['分析', '工程'], preferred_model: 'Gemini', weekly_capacity_hours: 40 },
  };
  const agents = {
    a_lin_mcp: { id: 'a_lin_mcp', owner_id: 'u_lin', label: 'Claude Code', executor: 'mcp', runtime: 'claude-code 1.2', model_route: 'anthropic-messages', tools: ['read_input', 'write_draft', 'finish'], policy_status: 'eligible' },
    a_zhou_mcp: { id: 'a_zhou_mcp', owner_id: 'u_zhou', label: 'Codex CLI', executor: 'mcp', runtime: 'codex-cli 0.9', model_route: 'openai-responses', tools: ['read_input', 'write_draft', 'finish'], policy_status: 'eligible' },
  };
  const projects = {
    p_report: {
      id: 'p_report', name: '客户调研报告', data_policy: 'internal_only', default_executor: 'mcp', plan_rev: 1, edit_seq: 0,
      goal: '完成客户调研报告，交付一份可执行的行动建议。', created_at: iso(base), deadline: iso(base + 14 * DAY),
      members: [{ user_id: 'u_admin', role: 'manager' }, { user_id: 'u_lin', role: 'member' }, { user_id: 'u_zhou', role: 'member' }],
      former_members: {}, events: [], seq: 0, pending_job_id: null, pending_ops: null,
    },
    p_brand: {
      id: 'p_brand', name: '品牌活动策划', data_policy: 'cloud_allowed', default_executor: 'mcp', plan_rev: 1, edit_seq: 0,
      goal: '为新品牌发布策划一场面向存量客户的活动。', created_at: iso(base - 2 * DAY), deadline: iso(base + 21 * DAY),
      members: [{ user_id: 'u_lin', role: 'manager' }, { user_id: 'u_zhou', role: 'reviewer' }],
      former_members: {}, events: [], seq: 0, pending_job_id: null, pending_ops: null,
    },
  };
  const mk = (id, project_id, order, fields) => ({
    id, project_id, order, task_rev: 1, state: 'planned', acceptance: '', depends_on: [], owner_id: null, agent_id: null,
    input_version_ids: [], declared_inputs: [], points: 1, hold_reason: null, executor: 'mcp', effort_hours: 8, priority: 2,
    skills: [], required_tools: [], deadline: null, assignment_locked: false, lease: null, fence: 0, auto_dispatch: false,
    completed_at: null, completed_by: null, ...fields,
  });
  const tasks = {
    t_brief: mk('t_brief', 'p_report', 0, {
      title: '需求摘要', state: 'accepted', acceptance: '列出调研目标、范围和可验收的结论。', points: 2, effort_hours: 16, skills: ['研究'],
      executor: 'mcp', owner_id: 'u_lin', agent_id: 'a_lin_mcp', input_version_ids: ['v_plan'], declared_inputs: ['v_plan'],
      completed_at: iso(base - DAY), completed_by: 'u_lin',
    }),
    t_clean: mk('t_clean', 'p_report', 1, {
      title: '数据清洗', state: 'ready', acceptance: '提供原始依据、处理步骤和一份可复核的结果。', points: 3, effort_hours: 24, skills: ['分析'],
      executor: 'mcp', owner_id: 'u_zhou', agent_id: 'a_zhou_mcp', input_version_ids: ['v_plan', 'v_interview', 'v_brief'], declared_inputs: ['v_plan', 'v_interview'],
    }),
    t_write: mk('t_write', 'p_report', 2, {
      title: '撰写报告', acceptance: '整合前序成果，给出结论与行动建议。', points: 5, effort_hours: 32, skills: ['撰写'],
      executor: 'mcp', owner_id: 'u_lin', agent_id: 'a_lin_mcp', depends_on: ['t_brief', 't_clean'],
    }),
    t_audience: mk('t_audience', 'p_brand', 0, {
      title: '梳理受众与活动目标', state: 'ready', acceptance: '说明目标人群、核心信息和衡量方式。', points: 2, effort_hours: 16, skills: ['研究'],
      executor: 'mcp', owner_id: 'u_lin', agent_id: 'a_lin_mcp',
    }),
    t_resource: mk('t_resource', 'p_brand', 1, {
      title: '编制资源与执行排期', acceptance: '给出资源清单、里程碑和责任人。', points: 3, effort_hours: 24, skills: ['分析'],
      executor: 'mcp', owner_id: 'u_zhou', agent_id: 'a_zhou_mcp', depends_on: ['t_audience'],
    }),
  };
  const file = (version_id, file_id, version_no, name, category, uploader_id, text, createdAt, parent_version_id = null) => {
    const bytes = Buffer.from(text, 'utf8');
    return {
      version_id, file_id, version_no, name, category, mime: MIME[name.split('.').at(-1)] || 'application/octet-stream', uploader_id,
      sha256: sha256(bytes), size_bytes: bytes.length, created_at: iso(createdAt), is_conflict: false, parent_version_id, _bytes: bytes, _project_id: 'p_report',
    };
  };
  const files = {
    v_plan: file('v_plan', 'f_plan', 1, '调研方案.md', 'plan', 'u_admin', '# 客户调研方案\n\n目标：了解存量客户对续费与增购的真实想法。\n\n1. 访谈 12 位关键客户\n2. 清洗近半年的工单数据\n3. 输出结论与行动建议\n', base - 3 * DAY),
    v_interview: file('v_interview', 'f_interview', 1, '访谈记录.csv', 'input', 'u_lin', '客户,行业,访谈日期,要点\n甲公司,制造,2026-11-02,续费意愿强但预算收紧\n乙公司,零售,2026-11-05,希望增加培训\n', base - 2 * DAY),
    v_brief: file('v_brief', 'f_brief', 1, '需求摘要.md', 'report', 'u_lin', '# 需求摘要\n\n范围：存量客户续费与增购意愿。\n\n结论：预算收紧是主要阻力，培训与分期付款是可行方向。\n', base - DAY),
  };
  const submissions = {
    s_brief: { id: 's_brief', project_id: 'p_report', task_id: 't_brief', task_rev: 1, state: 'accepted', kind: 'delivery', submitter_id: 'u_lin', summary: '已整理访谈提纲与范围说明。', file_version_ids: ['v_brief'], created_at: iso(base - DAY), note: '范围清晰，验收通过。', reviewer_id: 'u_admin' },
  };
  return { users, agents, projects, tasks, files, submissions, seeds: {}, uploads: {}, jobs: {}, runs: {}, invites: {}, tokens: {}, idem: new Map(), timers: new Set() };
}

export function createMockApi({
  now = () => Date.now(), baseUrl = 'http://127.0.0.1:5173', uploadDirectory = tmpdir(),
  uploadLimit = process.env.NERAL_MAX_UPLOAD_BYTES, bridgeAvailable = false,
} = {}) {
  const bridgeOn = () => Boolean(typeof bridgeAvailable === 'function' ? bridgeAvailable() : bridgeAvailable);
  const db = seed(now);
  const subscribers = new Map();
  const later = (ms, fn) => {
    const timer = setTimeout(() => {
      db.timers.delete(timer);
      try {
        fn();
      } catch (error) {
        console.error('[mock]', error.message);
      }
    }, ms);
    db.timers.add(timer);
    return timer;
  };

  // ---------- 通用 ----------
  // 对外统一用 OpenAPI 的 Profile 字段名（user_id），内部仍用 id 关联。
  const profileOf = (user) => ({
    user_id: user.id, username: user.username, position: user.position, skills: user.skills,
    preferred_model: user.preferred_model, weekly_capacity_hours: user.weekly_capacity_hours,
  });
  // 部署上限来自环境变量；未设置时用默认上限，接口把真实数值交给前端展示。
  const configuredLimit = Number(uploadLimit);
  const hasConfiguredLimit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0;
  const maxUploadBytes = hasConfiguredLimit ? configuredLimit : 1024 ** 3;
  const formatBytes = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 ? 2 : 0)} GiB`
    : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(bytes % 1024 ** 2 ? 1 : 0)} MiB` : `${bytes} B`);
  let staging;
  let closing;
  const diskOperations = new Set();
  const trackDisk = async (operation) => {
    diskOperations.add(operation);
    try {
      return await operation;
    } finally {
      diskOperations.delete(operation);
    }
  };
  const stagingDirectory = () => (staging ??= mkdtemp(join(uploadDirectory, 'neral-demo-uploads-')));
  const send = (res, status, body, headers = {}) => {
    if (res.destroyed || res.writableEnded) return;
    if (res._idem && status >= 200 && status < 300) db.idem.set(res._idem.scope, { bodyHash: res._idem.bodyHash, status, body });
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Neral-Api-Version': '2', ...headers });
    res.end(data);
  };
  const sendProblem = (res, error) => {
    const { status, code, message, extra } = error;
    send(res, status, { code, message, request_id: uid('req'), ...extra });
  };
  const readRaw = async (req, max = 6 * 1024 * 1024) => {
    if (req._raw) return req._raw;
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) fail(413, 'VALIDATION_ERROR', '请求体过大');
      chunks.push(chunk);
    }
    req._raw = Buffer.concat(chunks);
    return req._raw;
  };
  // 上传字节直接落盘：边写边算 SHA-256。每个请求写入自己的临时文件，成功后原子改名，
  // 失败、取消、超限或哈希不符只删除自己的临时文件，不会影响同一上传的其它请求。
  const stageUpload = async (req, upload) => {
    const directory = await stagingDirectory();
    const target = join(directory, upload.upload_id);
    const temporary = join(directory, `${upload.upload_id}.${randomUUID()}.part`);
    const hash = createHash('sha256');
    let size = 0;
    const file = await open(temporary, 'wx');
    try {
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > upload.size_bytes || size > maxUploadBytes) {
            throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `上传内容超过声明大小或部署上限 ${formatBytes(maxUploadBytes)}`);
          }
          hash.update(chunk);
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      const digest = hash.digest('hex');
      if (size !== upload.size_bytes || digest !== upload.sha256) {
        throw new HttpError(422, 'CHECKSUM_MISMATCH', '上传内容与声明的大小或 SHA-256 不一致');
      }
      await rename(temporary, target);
      return target;
    } catch (error) {
      if (!req.destroyed) req.resume();
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  };
  const readJson = async (req, max) => {
    const raw = await readRaw(req, max);
    if (!raw.length) return {};
    try {
      const value = JSON.parse(raw.toString('utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // 与字段校验失败返回同一个错误码。
    }
    fail(400, 'VALIDATION_ERROR', '请求体必须是 JSON 对象');
  };
  const requireString = (value, name, max = 200) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) fail(422, 'VALIDATION_ERROR', `${name} 不能为空，且不超过 ${max} 字`);
    return value.trim();
  };
  const requireNumber = (value, name, min = 0) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) fail(422, 'VALIDATION_ERROR', `${name} 必须是不小于 ${min} 的数字`);
    return value;
  };
  const requireStrings = (value, name) => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) fail(422, 'VALIDATION_ERROR', `${name} 必须是字符串数组`);
    return value;
  };
  const authenticate = (req) => {
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
    const userId = token && db.tokens[token];
    if (!userId) fail(401, 'UNAUTHORIZED', '登录已失效，请重新登录');
    return db.users[userId];
  };
  const projectFor = (user, projectId) => {
    const project = db.projects[projectId];
    const member = project?.members.find((m) => m.user_id === user.id);
    if (!member) fail(404, 'NOT_FOUND', '项目不存在或无权访问');
    return { project, member };
  };
  const taskFor = (project, taskId) => {
    const task = db.tasks[taskId];
    if (!task || task.project_id !== project.id) fail(404, 'NOT_FOUND', '任务不存在');
    return task;
  };
  const tasksOf = (projectId) => Object.values(db.tasks).filter((t) => t.project_id === projectId).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const roleOf = (user, project) => project.members.find((m) => m.user_id === user.id)?.role;
  const isManager = (user, project) => roleOf(user, project) === 'manager';

  // ---------- 事件 ----------
  const emit = (project, type, data = {}) => {
    const event = { seq: ++project.seq, type, at: iso(now()), ...data };
    project.events.push(event);
    if (project.events.length > 500) project.events.splice(0, project.events.length - 500);
    for (const subscriber of subscribers.get(project.id) || []) subscriber(event);
    return event;
  };

  // ---------- 任务 ----------
  const submissionsOf = (task) => Object.values(db.submissions)
    .filter((s) => s.project_id === task.project_id && s.task_id === task.id)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const latestSubmission = (task) => submissionsOf(task).at(-1);
  const latestOutputs = (task) => {
    // 前置任务提交并完成后即可把交付版本作为下游输入；被退回/重开而作废的提交不再提供文件。
    const latest = submissionsOf(task).findLast((s) => s.task_rev === task.task_rev && s.state !== 'rejected');
    return latest ? latest.file_version_ids : [];
  };
  // 任务完成的口径：成员带文件提交（in_review）或无文件直接完成（accepted）都计完成一次。
  const isCompleted = (task) => task.state === 'in_review' || task.state === 'accepted';
  const taskView = (task) => {
    const { lease, order, declared_inputs, fence, auto_dispatch, ...view } = task;
    const latest = latestSubmission(task);
    const reviewState = latest ? (latest.state === 'in_review' ? 'pending' : latest.state === 'accepted' ? 'accepted' : 'returned') : null;
    // 领取状态只暴露持有人和到期时间；lease_id/fence 仍是服务端凭据，绝不下发。
    const active = Boolean(task.state === 'running' && lease && Date.parse(lease.expires_at) > now());
    return clone({
      ...view,
      completed_at: task.completed_at ?? null,
      completed_by: task.completed_by ?? null,
      review_state: reviewState,
      completion_kind: latest?.kind ?? null,
      review_file_count: latest?.file_version_ids.length ?? 0,
      claim_holder_id: lease?.user_id ?? null,
      claim_expires_at: lease?.expires_at ?? null,
      claim_active: task.state === 'running' ? active : false,
      claim_expired: Boolean(task.state === 'running' && lease && !active),
    });
  };
  const progressOf = (project) => {
    const tasks = tasksOf(project.id).filter((t) => t.state !== 'cancelled');
    const total = tasks.reduce((sum, t) => sum + t.points, 0);
    // 完成即计入进度；管理员验收只登记结论，不再次加分。
    const completed = tasks.reduce((sum, t) => sum + (isCompleted(t) ? t.points : 0), 0);
    const count = (state) => tasks.filter((t) => t.state === state).length;
    return {
      plan_rev: project.plan_rev, accepted_points: completed, total_points: total, percent: total ? +((completed * 100) / total).toFixed(1) : null,
      in_review: count('in_review'), blocked: count('blocked'), unassigned: tasks.filter((t) => !t.owner_id && !isCompleted(t)).length,
      event_cursor: project.seq, running: count('running'),
    };
  };
  // 重新判定就绪：前置任务完成后即可领取；负责人就绪即可，不再依赖 Agent 或托管调度。
  const recompute = (project) => {
    for (const task of tasksOf(project.id)) {
      if (task.state !== 'planned' && task.state !== 'ready') continue;
      const depsOk = task.depends_on.every((id) => {
        const dependency = db.tasks[id];
        return dependency && isCompleted(dependency);
      });
      const assigned = Boolean(task.owner_id);
      if (depsOk && assigned) {
        if (task.state === 'planned') {
          task.state = 'ready';
          task.input_version_ids = [...new Set([...task.declared_inputs, ...task.depends_on.flatMap((id) => latestOutputs(db.tasks[id]))])];
          emit(project, 'task.ready', { task_id: task.id, text: `「${task.title}」已就绪，可以领取` });
        }
      } else if (task.state === 'ready') {
        task.state = 'planned';
        task.lease = null;
      }
    }
  };

  // ---------- 托管运行（模拟 Harness 的调度与执行） ----------
  const runView = (run) => ({ id: run.id, task_id: run.task_id, task_rev: run.task_rev, state: run.state, step: run.step, route_id: run.route_id });
  const addStep = (project, run, kind, name, status, summary) => {
    const step = { step: run.steps.length, kind, name, status, summary, at: iso(now()) };
    run.steps.push(step);
    emit(project, 'run.step', { run_id: run.id, task_id: run.task_id, text: `运行 ${run.id.slice(0, 8)} · ${name}：${summary}` });
  };
  const setRunState = (project, run, state, text) => {
    run.state = state;
    run.updated_at = iso(now());
    emit(project, 'run.state', { run_id: run.id, task_id: run.task_id, state, text });
  };
  function dispatchHarness(project, task) {
    if (Object.values(db.runs).some((r) => r.task_id === task.id && ['queued', 'executing', 'waiting_user', 'retry_wait'].includes(r.state))) return;
    const run = {
      id: uid('run'), project_id: project.id, task_id: task.id, task_rev: task.task_rev, state: 'queued', step: 0,
      route_id: db.agents[task.agent_id]?.model_route || 'demo-template', question: null, steps: [], artifacts: [], usage: null, error: null,
      created_at: iso(now()), updated_at: iso(now()), timers: [],
    };
    db.runs[run.id] = run;
    task.state = 'running';
    task.fence += 1;
    task.lease = { lease_id: uid('L'), fence: task.fence, expires_at: iso(now() + 60_000), user_id: task.owner_id };
    emit(project, 'run.queued', { run_id: run.id, task_id: task.id, text: `兼容执行已排队：「${task.title}」` });
    const at = (ms, fn) => run.timers.push(later(ms, () => run.state !== 'cancelled' && fn()));
    at(900, () => {
      setRunState(project, run, 'executing', `兼容执行开始：「${task.title}」`);
      addStep(project, run, 'model', '读取任务与固定输入', 'ok', `已锁定 ${task.input_version_ids.length} 份输入版本`);
      run.step = 1;
    });
    at(2000, () => {
      addStep(project, run, 'tool', 'read_input', 'ok', '输入内容已载入上下文');
      run.step = 2;
      run.question = { step: 2, prompt: '这份交付的读者是管理层还是执行团队？有没有必须写进结论的要点？', asked_at: iso(now()) };
      setRunState(project, run, 'waiting_user', `「${task.title}」等待人工回答`);
    });
  }
  function resumeRun(project, run, answer, expectedStep) {
    if (run.state !== 'waiting_user') fail(409, 'CONFLICT', '运行当前不等待人工回答');
    if (expectedStep !== run.step) fail(409, 'STALE_STEP', '运行已前进到新的步骤，请刷新后重试', { current_rev: run.step });
    run.question = null;
    addStep(project, run, 'checkpoint', '人工回答', 'ok', answer);
    run.step += 1;
    setRunState(project, run, 'executing', '已收到回答，继续执行');
    const task = db.tasks[run.task_id];
    const at = (ms, fn) => run.timers.push(later(ms, () => run.state !== 'cancelled' && fn()));
    at(1000, () => {
      addStep(project, run, 'model', '撰写交付草稿', 'ok', '已生成 Markdown 草稿');
      run.step += 1;
    });
    at(2100, () => {
      addStep(project, run, 'tool', 'write_draft', 'ok', '草稿已保存到运行目录');
      run.step += 1;
    });
    at(3300, () => {
      const bytes = Buffer.from(`# ${task.title}\n\n${answer}\n\n## 结论\n\n- 预算收紧是主要阻力\n- 培训与分期付款是可行方向\n`, 'utf8');
      const version = {
        version_id: uid('v'), file_id: uid('f'), version_no: 1, name: `${task.title}.md`, category: 'report', mime: 'text/markdown',
        uploader_id: task.owner_id, sha256: sha256(bytes), created_at: iso(now()), is_conflict: false, parent_version_id: null, _bytes: bytes, _project_id: project.id,
      };
      db.files[version.version_id] = version;
      const submission = { id: uid('s'), project_id: project.id, task_id: task.id, task_rev: task.task_rev, state: 'in_review', summary: '兼容执行已提交交付。', file_version_ids: [version.version_id], created_at: iso(now()), note: '', reviewer_id: null };
      db.submissions[submission.id] = submission;
      task.state = 'in_review';
      task.lease = null;
      run.artifacts = [version.version_id];
      run.usage = { input_tokens: 4120, output_tokens: 980, rounds: 4 };
      addStep(project, run, 'submit', '提交交付', 'ok', `已提交 ${version.name}，任务进入待验收`);
      run.step += 1;
      setRunState(project, run, 'succeeded', `「${task.title}」交付已提交，等待验收`);
    });
  }
  function cancelRun(project, run) {
    if (['succeeded', 'failed', 'cancelled'].includes(run.state)) fail(409, 'CONFLICT', '运行已经结束');
    for (const timer of run.timers) {
      clearTimeout(timer);
      db.timers.delete(timer);
    }
    run.timers = [];
    run.question = null;
    const task = db.tasks[run.task_id];
    if (task.state === 'running' && task.lease) {
      task.lease = null;
      task.state = 'ready';
    }
    task.auto_dispatch = false;
    setRunState(project, run, 'cancelled', `「${task.title}」的运行已取消`);
  }

  // ---------- 计划 ----------
  const jobView = (job) => ({ id: job.id, state: job.state, base_plan_rev: job.base_plan_rev, published_rev: job.published_rev ?? null, problem: job.problem ?? null, edit_seq: job.edit_seq });
  const hasCycle = (tasks) => {
    const visiting = new Set();
    const seen = new Set();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const walk = (id) => {
      if (visiting.has(id)) return true;
      if (seen.has(id)) return false;
      visiting.add(id);
      seen.add(id);
      const hit = (byId.get(id)?.depends_on || []).some(walk);
      visiting.delete(id);
      return hit;
    };
    return tasks.some((task) => walk(task.id));
  };
  const applyFields = (task, fields, project, has = (id) => Boolean(db.tasks[id])) => {
    const changed = [];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      if (key === 'depends_on') {
        const ids = requireStrings(value, 'depends_on');
        if (ids.some((id) => id === task.id || !has(id))) fail(422, 'VALIDATION_ERROR', '依赖的任务不存在');
        task.depends_on = ids;
      } else if (key === 'input_version_ids') {
        task.declared_inputs = requireStrings(value, 'input_version_ids');
        task.input_version_ids = task.declared_inputs;
      } else if (key === 'skills' || key === 'required_tools') {
        task[key] = requireStrings(value, key);
      } else if (key === 'title' || key === 'acceptance') {
        task[key] = requireString(value, key, key === 'acceptance' ? 2000 : 120);
      } else if (key === 'points' || key === 'effort_hours') {
        task[key] = requireNumber(value, key, 0.5);
      } else if (key === 'priority') {
        task.priority = requireNumber(value, 'priority', 0);
      } else if (key === 'owner_id' || key === 'agent_id') {
        task[key] = value === null ? null : requireString(value, key, 64);
      } else if (key === 'assignment_locked') {
        task.assignment_locked = Boolean(value);
      } else if (key === 'executor') {
        if (!['mcp', 'harness'].includes(value)) fail(422, 'VALIDATION_ERROR', '执行方式只能是 mcp 或 harness');
        task.executor = value;
      } else if (key === 'deadline') {
        task.deadline = value === null ? null : requireString(value, 'deadline', 40);
      } else {
        fail(422, 'VALIDATION_ERROR', `未知字段 ${key}`);
      }
      changed.push(key);
    }
    return changed;
  };
  // 计划变更先在草稿上全部校验通过，再一次性写入；任何一步失败都保留原计划。
  const publishPatch = (project, job) => {
    const draft = new Map(tasksOf(project.id).map((task) => [task.id, clone(task)]));
    const has = (id) => Boolean(db.tasks[id]) || draft.has(id);
    const reopened = new Set();
    for (const op of job.payload.ops) {
      if (op.op === 'add') {
        const id = op.task_id || uid('t');
        if (has(id)) fail(422, 'VALIDATION_ERROR', '任务编号已存在');
        const task = {
          id, project_id: project.id, order: Math.max(0, ...[...draft.values()].map((t) => t.order)) + 1, task_rev: 1, state: 'planned', acceptance: '',
          depends_on: [], owner_id: null, agent_id: null, input_version_ids: [], declared_inputs: [], points: 1, hold_reason: null, executor: project.default_executor,
          effort_hours: 8, priority: 2, skills: [], required_tools: [], deadline: null, assignment_locked: false, lease: null, fence: 0, auto_dispatch: false,
          completed_at: null, completed_by: null,
        };
        draft.set(id, task);
        applyFields(task, op.fields, project, has);
      } else if (op.op === 'edit') {
        const task = draft.get(op.task_id);
        if (!task) fail(422, 'VALIDATION_ERROR', '任务不存在');
        const changed = applyFields(task, op.fields, project, has);
        const specChanged = changed.some((key) => SPEC_FIELDS.includes(key));
        if (task.state === 'accepted' && specChanged) fail(422, 'VALIDATION_ERROR', '已验收的任务不能修改执行规格，请新增返工任务');
        if (specChanged) {
          task.task_rev += 1;
          if (['running', 'in_review'].includes(task.state)) reopened.add(task.id);
        }
      } else if (op.op === 'remove') {
        const task = draft.get(op.task_id);
        if (!task) fail(422, 'VALIDATION_ERROR', '任务不存在');
        if (task.state === 'accepted') fail(422, 'VALIDATION_ERROR', '已验收的任务不能删除');
        if (['running', 'in_review'].includes(task.state)) reopened.add(task.id);
        task.state = 'cancelled';
      } else {
        fail(422, 'VALIDATION_ERROR', '未知的操作类型');
      }
    }
    if (hasCycle([...draft.values()].filter((t) => t.state !== 'cancelled'))) fail(422, 'VALIDATION_ERROR', '任务依赖成环，已保留原计划');
    for (const run of Object.values(db.runs)) {
      if (reopened.has(run.task_id) && !['succeeded', 'failed', 'cancelled'].includes(run.state)) cancelRun(project, run);
    }
    for (const id of reopened) {
      for (const submission of Object.values(db.submissions)) {
        if (submission.task_id === id && submission.state === 'in_review') {
          submission.state = 'rejected';
          submission.note = '任务规格已变更，交付作废。';
        }
      }
    }
    for (const [id, task] of draft) {
      if (reopened.has(id)) {
        task.state = task.state === 'cancelled' ? 'cancelled' : 'planned';
        task.lease = null;
        task.completed_at = null;
        task.completed_by = null;
      }
      if (JSON.stringify(task) !== JSON.stringify(db.tasks[id])) db.tasks[id] = task;
    }
    project.plan_rev += 1;
    project.pending_job_id = null;
    project.pending_ops = null;
    recompute(project);
    emit(project, 'plan.published', { plan_rev: project.plan_rev, text: `计划 v${project.plan_rev} 已发布` });
  };
  const publishGenerated = (project, job) => {
    const template = TEMPLATES[job.payload.template_id];
    const ids = [];
    const first = Math.max(0, ...tasksOf(project.id).map((t) => t.order)) + 1;
    template.tasks.forEach((spec, index) => {
      const id = uid('t');
      ids.push(id);
      const skill = spec.skills[0];
      const candidate = project.members.map((m) => db.users[m.user_id]).find((u) => u.skills.includes(skill));
      const agent = Object.values(db.agents).find((a) => a.owner_id === candidate?.id && a.executor === spec.executor);
      db.tasks[id] = {
        id, project_id: project.id, order: first + index, task_rev: 1, state: 'planned', title: spec.title, acceptance: spec.acceptance, points: spec.points,
        effort_hours: spec.effort_hours, priority: 2, skills: spec.skills, required_tools: [], depends_on: (spec.depends_on || []).map((i) => ids[i]),
        owner_id: candidate?.id || null, agent_id: agent?.id || null, input_version_ids: job.payload.source_version_ids, declared_inputs: job.payload.source_version_ids,
        hold_reason: null, executor: spec.executor, deadline: job.payload.deadline || null, assignment_locked: false, lease: null, fence: 0, auto_dispatch: false,
        completed_at: null, completed_by: null,
      };
    });
    project.plan_rev += 1;
    project.pending_job_id = null;
    project.pending_ops = null;
    recompute(project);
    emit(project, 'plan.published', { plan_rev: project.plan_rev, text: `规划完成，计划 v${project.plan_rev} 已发布，新增 ${ids.length} 项任务` });
  };
  function enqueueJob(project, kind, payload) {
    project.edit_seq += 1;
    const job = { id: uid('job'), project_id: project.id, kind, state: 'queued', base_plan_rev: project.plan_rev, published_rev: null, problem: null, edit_seq: project.edit_seq, payload };
    db.jobs[job.id] = job;
    project.pending_job_id = job.id;
    project.pending_ops = kind === 'patch' ? payload.ops : null;
    const delay = payload.method === 'llm' ? 1800 : 600;
    later(delay, () => {
      job.state = 'running';
    });
    later(delay + 900, () => {
      try {
        if (kind === 'patch') publishPatch(project, job);
        else publishGenerated(project, job);
        job.state = 'published';
        job.published_rev = project.plan_rev;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        job.state = 'failed';
        job.problem = { code: error.code, message: error.message, request_id: uid('req') };
        project.pending_job_id = null;
        project.pending_ops = null;
        emit(project, 'plan.failed', { text: `计划作业失败：${error.message}` });
      }
    });
    return job;
  }

  // ---------- 文件 ----------
  // 对外只返回公开版本字段：暂存路径、字节和项目归属都不出现在响应里。
  const PUBLIC_VERSION_FIELDS = [
    'version_id', 'file_id', 'version_no', 'name', 'category', 'mime', 'uploader_id',
    'sha256', 'created_at', 'is_conflict', 'parent_version_id', 'task_id', 'size_bytes',
  ];
  const seedOf = (projectId, infoHash) => db.seeds[seedKey(projectId, infoHash)];
  const transferSeed = (projectId, transfer) => {
    const seed = seedOf(projectId, transfer.info_hash);
    return seed?.announce === transfer.announce ? seed : null;
  };
  const transferView = (version) => {
    if (!version.transfer) return null;
    const seed = transferSeed(version._project_id, version.transfer);
    const active = Boolean(seed?.active);
    return clone({
      ...version.transfer,
      availability: active ? 'seeding' : 'waiting',
      seed_count: active ? 1 : 0,
      size_bytes: seed?.size_bytes ?? version.transfer.size_bytes ?? null,
      sha256: seed?.sha256 ?? version.transfer.sha256 ?? null,
    });
  };
  const versionView = (version) => clone({
    ...Object.fromEntries(PUBLIC_VERSION_FIELDS.filter((field) => field in version).map((field) => [field, version[field]])),
    ...(version._bytes || version._path ? { size_bytes: version.size_bytes ?? version._bytes?.length ?? null } : {}),
    ...(version.transfer ? { transfer: transferView(version) } : {}),
  });
  const versionsOfFile = (fileId) => Object.values(db.files).filter((v) => v.file_id === fileId).sort((a, b) => a.version_no - b.version_no);
  const listVersions = (project, query) => {
    let items = Object.values(db.files).filter((v) => v._project_id === project.id);
    for (const key of ['uploader_id', 'category', 'file_id', 'mime']) if (query.get(key)) items = items.filter((v) => v[key] === query.get(key));
    if (query.get('version_no')) items = items.filter((v) => v.version_no === Number(query.get('version_no')));
    items.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.version_no - a.version_no);
    return items;
  };
  const paginate = (items, query, key = 'id') => {
    const limit = Math.min(100, Math.max(1, Number(query.get('limit')) || 50));
    const start = query.get('cursor') ? items.findIndex((item) => item[key] === query.get('cursor')) + 1 : 0;
    const page = items.slice(start, start + limit);
    return { items: page, next_cursor: start + limit < items.length ? page.at(-1)?.[key] ?? null : null };
  };

  // ---------- 路由 ----------
  const routes = [
    ['POST', /^\/auth\/dev-login$/, async (req, res) => {
      const body = await readJson(req);
      const user = Object.values(db.users).find((u) => u.username === body.username);
      if (!user) fail(404, 'NOT_FOUND', '没有这个成员');
      const token = uid('tok') + randomUUID().replace(/-/g, '');
      db.tokens[token] = user.id;
      send(res, 200, { access_token: token, profile: profileOf(user) });
    }],
    ['GET', /^\/auth\/dev-users$/, async (req, res) => {
      send(res, 200, { items: Object.values(db.users).map((u) => ({ user_id: u.id, username: u.username, position: u.position })) });
    }],
    ['GET', /^\/limits$/, async (req, res) => send(res, 200, {
      max_upload_bytes: maxUploadBytes, max_upload_source: hasConfiguredLimit ? 'deployment' : 'default',
    })],
    // 能力握手：新版演示服务声明命令与字段；旧驻留实例没有该接口，前端不能只凭 isMock 猜版本。
    ['GET', /^\/capabilities$/, async (req, res) => send(res, 200, {
      api_version: 2,
      features: [
        'task.complete', 'task.reopen', 'task.claim-state', 'member.remove',
        'file.custom-category', 'file.transfer.magnet', 'file.transfer.torrent', 'file.transfer.seed',
      ],
      transfer: { bridge: bridgeOn(), mode: bridgeOn() ? 'private_network' : 'demo' },
    })],
    ['GET', /^\/me$/, async (req, res, { user }) => send(res, 200, profileOf(user))],
    ['PUT', /^\/me\/profile$/, async (req, res, { user }) => {
      const body = await readJson(req);
      user.position = requireString(body.position, '岗位', 32);
      user.skills = requireStrings(body.skills, '技能');
      user.preferred_model = requireString(body.preferred_model, '常用模型', 64);
      user.weekly_capacity_hours = requireNumber(body.weekly_capacity_hours, '每周工时', 0);
      send(res, 200, profileOf(user));
    }],
    ['GET', /^\/projects$/, async (req, res, { user }) => {
      const items = Object.values(db.projects).filter((p) => p.members.some((m) => m.user_id === user.id)).map((p) => {
        const progress = progressOf(p);
        return { id: p.id, name: p.name, data_policy: p.data_policy, default_executor: p.default_executor, plan_rev: p.plan_rev, role: roleOf(user, p), goal: p.goal, created_at: p.created_at, percent: progress.percent, accepted_points: progress.accepted_points, total_points: progress.total_points };
      });
      send(res, 200, { items });
    }],
    ['POST', /^\/projects$/, async (req, res, { user }) => {
      const body = await readJson(req);
      if (!['internal_only', 'cloud_allowed'].includes(body.data_policy)) fail(422, 'VALIDATION_ERROR', '数据策略无效');
      if (!['mcp', 'harness'].includes(body.default_executor)) fail(422, 'VALIDATION_ERROR', '默认执行方式无效');
      const project = {
        id: uid('p'), name: requireString(body.name, '项目名称', 50), data_policy: body.data_policy, default_executor: body.default_executor,
        plan_rev: 0, edit_seq: 0, goal: '', created_at: iso(now()), deadline: null, members: [{ user_id: user.id, role: 'manager' }], former_members: {},
        events: [], seq: 0, pending_job_id: null, pending_ops: null,
      };
      db.projects[project.id] = project;
      emit(project, 'project.created', { text: `项目「${project.name}」已创建` });
      send(res, 201, { id: project.id, name: project.name, data_policy: project.data_policy, default_executor: project.default_executor, plan_rev: project.plan_rev });
    }],
    ['POST', /^\/projects\/([^/]+)\/invites$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      if (!isManager(user, project)) fail(403, 'FORBIDDEN', '只有项目管理员可以邀请成员');
      const body = await readJson(req);
      if (!['manager', 'member', 'reviewer'].includes(body.project_role)) fail(422, 'VALIDATION_ERROR', '项目角色无效');
      const ttl = requireNumber(body.ttl_minutes ?? 1440, '有效期', 1);
      const token = randomUUID().replace(/-/g, '');
      db.invites[token] = { project_id: project.id, role: body.project_role, expires_at: now() + ttl * 60_000, created_at: now(), used_by: null };
      send(res, 201, { invite_url: `${baseUrl}/#/join?token=${token}`, expires_at: iso(now() + ttl * 60_000) });
    }],
    ['POST', /^\/invites\/redeem$/, async (req, res, { user }) => {
      const body = await readJson(req);
      const invite = db.invites[requireString(body.invite_token, '邀请令牌', 200)];
      if (!invite) fail(404, 'NOT_FOUND', '邀请无效');
      if (invite.used_by) fail(409, 'CONFLICT', '邀请已被使用');
      if (invite.expires_at <= now()) fail(409, 'CONFLICT', '邀请已过期');
      const project = db.projects[invite.project_id];
      // 移出时已存在的旧邀请失效；移出后由管理员重新发出的邀请可以再次加入。
      const removed = project.former_members?.[user.id];
      if (removed && (invite.created_at ?? 0) <= removed.removed_at) fail(403, 'MEMBERSHIP_REVOKED', '你已被移出该项目，请让管理员重新发出邀请');
      invite.used_by = user.id;
      delete project.former_members?.[user.id];
      if (!project.members.some((m) => m.user_id === user.id)) project.members.push({ user_id: user.id, role: invite.role });
      emit(project, 'member.joined', { text: `${user.username} 加入项目` });
      send(res, 200, { project_id: project.id, user_id: user.id, role: invite.role });
    }],
    ['GET', /^\/agents$/, async (req, res, { user }) => {
      send(res, 200, { items: Object.values(db.agents).filter((a) => a.owner_id === user.id) });
    }],
    ['POST', /^\/agents$/, async (req, res, { user }) => {
      const body = await readJson(req);
      if (!['mcp', 'harness'].includes(body.executor)) fail(422, 'VALIDATION_ERROR', '执行方式只能是 mcp 或 harness');
      const tools = requireStrings(body.tools, '工具');
      const agent = {
        id: uid('a'), owner_id: user.id, label: requireString(body.label, '名称', 40), executor: body.executor, runtime: requireString(body.runtime, '运行环境', 80),
        model_route: requireString(body.model_route, '模型路由', 80), tools, policy_status: tools.every((tool) => KNOWN_TOOLS.has(tool)) ? 'eligible' : 'pending',
      };
      db.agents[agent.id] = agent;
      send(res, 201, agent);
    }],
    ['GET', /^\/projects\/([^/]+)\/members$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      // 已移出成员只作为历史身份投影返回（former=true），用于历史任务/提交/验收/文件引用显示名字；
      // 当前名册和授权不包含他们，旧会话也无法再通过 projectFor 进入项目。
      const former = Object.entries(project.former_members ?? {}).map(([id, projection]) => ({
        ...profileOf(db.users[id]), role: projection.role ?? 'member', former: true, removed_at: iso(projection.removed_at),
      }));
      const items = project.members.map((m) => ({ ...profileOf(db.users[m.user_id]), role: m.role }));
      send(res, 200, { items: [...items, ...former] });
    }],
    // 管理员移出成员：立即撤销当前授权、使旧邀请失效，并保留历史身份投影。
    ['DELETE', /^\/projects\/([^/]+)\/members\/([^/]+)$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      if (!isManager(user, project)) fail(403, 'FORBIDDEN', '只有项目管理员可以移出成员');
      const targetId = params[1];
      if (targetId === user.id) fail(409, 'CONFLICT', '不能移出自己');
      const target = project.members.find((m) => m.user_id === targetId);
      if (!target) fail(404, 'NOT_FOUND', '这位成员已不在项目中');
      if (target.role === 'manager' && project.members.filter((m) => m.role === 'manager').length <= 1) {
        fail(409, 'CONFLICT', '项目至少需要一名管理员');
      }
      project.members = project.members.filter((m) => m.user_id !== targetId);
      project.former_members ??= {};
      project.former_members[targetId] = { removed_at: now(), role: target.role };
      // 历史任务、提交、文件版本保持原样；未完成任务按现有契约留给负责人或管理员在领取过期后处理。
      emit(project, 'member.removed', { text: `${db.users[targetId]?.username ?? targetId} 已被移出项目` });
      send(res, 200, { user_id: targetId, removed_at: iso(project.former_members[targetId].removed_at) });
    }],
    ['GET', /^\/projects\/([^/]+)\/plan$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      send(res, 200, { active_plan_rev: project.plan_rev, edit_seq: project.edit_seq, pending_job_id: project.pending_job_id, pending_ops: project.pending_ops });
    }],
    ['PATCH', /^\/projects\/([^/]+)\/plan$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      if (!isManager(user, project)) fail(403, 'FORBIDDEN', '只有项目管理员可以修改计划');
      const body = await readJson(req);
      if (body.base_plan_rev !== project.plan_rev) fail(409, 'STALE_REV', '计划已发布新版本，请刷新后重试', { current_rev: project.plan_rev });
      const ops = Array.isArray(body.ops) ? body.ops : fail(422, 'VALIDATION_ERROR', 'ops 必须是数组');
      if (!ops.length) fail(422, 'VALIDATION_ERROR', '没有需要提交的修改');
      for (const op of ops) {
        if (!['add', 'edit', 'remove'].includes(op.op)) fail(422, 'VALIDATION_ERROR', '未知的操作类型');
        if (op.op !== 'add' && !db.tasks[op.task_id]) fail(422, 'VALIDATION_ERROR', '任务不存在');
        if (op.op !== 'remove' && (!op.fields || typeof op.fields !== 'object')) fail(422, 'VALIDATION_ERROR', '缺少任务字段');
      }
      if (body.base_edit_seq !== project.edit_seq) {
        const touched = new Set(ops.map((op) => op.task_id));
        const overlap = (project.pending_ops || []).some((op) => touched.has(op.task_id));
        if (overlap) fail(409, 'EDIT_CONFLICT', '同一任务有尚未发布的修改，请等待发布或刷新后重试', { current_rev: project.edit_seq });
      }
      const job = enqueueJob(project, 'patch', { ops, reason: requireString(body.reason, '修改原因', 200) });
      send(res, 202, jobView(job));
    }],
    ['POST', /^\/projects\/([^/]+)\/plan-jobs$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      if (!isManager(user, project)) fail(403, 'FORBIDDEN', '只有项目管理员可以发起规划');
      const body = await readJson(req);
      if (!['template', 'llm'].includes(body.method)) fail(422, 'VALIDATION_ERROR', '规划方式只能是 template 或 llm');
      if (body.base_plan_rev !== project.plan_rev) fail(409, 'STALE_REV', '计划已发布新版本，请刷新后重试', { current_rev: project.plan_rev });
      const sources = requireStrings(body.source_version_ids, '方案文件');
      if (!sources.length || sources.some((id) => db.files[id]?._project_id !== project.id)) fail(422, 'VALIDATION_ERROR', '请选择已上传的方案文件');
      const goal = requireString(body.goal, '目标', 1600);
      const templateId = body.method === 'template' ? requireString(body.template_id, '模板', 40) : (/软件|系统|网站|开发/.test(goal) ? 'software-delivery' : /活动|品牌|发布/.test(goal) ? 'activity-plan' : 'research-report');
      if (!TEMPLATES[templateId]) fail(422, 'VALIDATION_ERROR', '没有这个模板');
      if (project.pending_job_id) fail(409, 'CONFLICT', '已有规划作业在排队');
      const job = enqueueJob(project, 'generate', { source_version_ids: sources, goal, method: body.method, template_id: templateId, deadline: body.deadline || null });
      send(res, 202, jobView(job));
    }],
    ['GET', /^\/projects\/([^/]+)\/plan-jobs\/([^/]+)$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const job = db.jobs[params[1]];
      if (!job || job.project_id !== project.id) fail(404, 'NOT_FOUND', '作业不存在');
      send(res, 200, jobView(job));
    }],
    ['GET', /^\/projects\/([^/]+)\/templates$/, async (req, res, { user, params }) => {
      projectFor(user, params[0]);
      send(res, 200, { items: Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, tasks: t.tasks.map((task) => task.title) })) });
    }],
    ['GET', /^\/projects\/([^/]+)\/agents$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const owners = new Set(project.members.map((m) => m.user_id));
      send(res, 200, { items: Object.values(db.agents).filter((agent) => owners.has(agent.owner_id)) });
    }],
    ['GET', /^\/projects\/([^/]+)\/tasks$/, async (req, res, { user, params, query }) => {
      const { project } = projectFor(user, params[0]);
      let items = tasksOf(project.id);
      if (query.get('mine') === 'true') items = items.filter((t) => t.owner_id === user.id);
      if (query.get('state')) {
        if (!TASK_STATES.includes(query.get('state'))) fail(422, 'VALIDATION_ERROR', '状态筛选无效');
        items = items.filter((t) => t.state === query.get('state'));
      }
      const page = paginate(items, query);
      send(res, 200, { items: page.items.map(taskView), next_cursor: page.next_cursor });
    }],
    ['GET', /^\/projects\/([^/]+)\/tasks\/([^/]+)$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      send(res, 200, taskView(taskFor(project, params[1])));
    }],
    ['GET', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/submissions$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const items = submissionsOf(task).map(({ project_id, ...view }) => clone(view));
      send(res, 200, { items });
    }],
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/claims$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      if (body.task_rev !== task.task_rev) fail(409, 'STALE_REV', '任务已更新，请刷新后重试', { current_rev: task.task_rev });
      if (task.owner_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只能领取自己负责的任务');
      if (task.state === 'running') {
        // 同一成员重领视为续期；其他成员只有在上一次领取实际过期后才能接手。
        const active = task.lease && Date.parse(task.lease.expires_at) > now();
        if (active && task.lease.user_id !== user.id) fail(409, 'ALREADY_CLAIMED', '任务已被领取');
      } else if (task.state !== 'ready') {
        fail(409, 'CONFLICT', '任务当前不可领取');
      }
      task.fence += 1;
      task.lease = { lease_id: uid('L'), fence: task.fence, expires_at: iso(now() + 120_000), user_id: user.id };
      task.state = 'running';
      emit(project, 'task.claimed', { task_id: task.id, text: `${user.username} 领取了「${task.title}」` });
      send(res, 201, { task_id: task.id, task_rev: task.task_rev, lease_id: task.lease.lease_id, fence: task.fence, expires_at: task.lease.expires_at });
    }],
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/heartbeat$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      const lease = requireLease(task, body, user, project);
      lease.expires_at = iso(now() + 120_000);
      send(res, 200, { task_id: task.id, task_rev: task.task_rev, lease_id: lease.lease_id, fence: lease.fence, expires_at: lease.expires_at });
    }],
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/block$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      requireLease(task, body, user, project);
      task.hold_reason = requireString(body.reason, '阻塞原因', 500);
      task.state = 'blocked';
      task.lease = null;
      emit(project, 'task.blocked', { task_id: task.id, text: `「${task.title}」被标记为阻塞：${task.hold_reason}` });
      send(res, 200, taskView(task));
    }],
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/unblock$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      if (body.task_rev !== task.task_rev) fail(409, 'STALE_REV', '任务已更新，请刷新后重试', { current_rev: task.task_rev });
      if (task.state !== 'blocked') fail(409, 'CONFLICT', '任务当前不处于阻塞状态');
      if (task.owner_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只有负责人或项目管理员可以解除阻塞');
      const resolution = requireString(body.resolution, '解决说明', 500);
      task.state = 'planned';
      task.hold_reason = null;
      recompute(project);
      emit(project, 'task.unblocked', { task_id: task.id, text: `「${task.title}」已解除阻塞：${resolution}` });
      send(res, 200, taskView(task));
    }],
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/submissions$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      if (task.owner_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只有任务负责人或项目管理员可以提交交付');
      requireLease(task, body, user, project);
      const ids = requireStrings(body.file_version_ids, '交付文件');
      if (!ids.length || ids.some((id) => db.files[id]?._project_id !== project.id)) fail(422, 'VALIDATION_ERROR', '交付文件必须属于本项目');
      const submission = {
        id: uid('s'), project_id: project.id, task_id: task.id, task_rev: task.task_rev, state: 'in_review', kind: 'delivery', submitter_id: user.id,
        summary: requireString(body.summary, '交付说明', 1000), file_version_ids: ids, created_at: iso(now()), note: '', reviewer_id: null,
      };
      db.submissions[submission.id] = submission;
      task.state = 'in_review';
      task.completed_at = iso(now());
      task.completed_by = user.id;
      task.lease = null;
      emit(project, 'task.submitted', { task_id: task.id, text: `${user.username} 提交了「${task.title}」的交付并标记完成` });
      recompute(project);
      send(res, 201, { id: submission.id, task_id: submission.task_id, task_rev: submission.task_rev, state: submission.state });
    }],
    // 成员可直接标记完成，不必先上传文件。完成立即计入进度，验收记录随后由管理员单独登记。
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/complete$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      if (body.task_rev !== task.task_rev) fail(409, 'STALE_REV', '任务已更新，请刷新后重试', { current_rev: task.task_rev });
      if (!['ready', 'running'].includes(task.state)) fail(409, 'CONFLICT', '任务当前不能标记完成');
      if (task.owner_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只有任务负责人或项目管理员可以标记完成');
      if (task.state === 'running') requireLease(task, body, user, project);
      const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 1000) : '';
      const submission = {
        id: uid('s'), project_id: project.id, task_id: task.id, task_rev: task.task_rev, state: 'in_review', kind: 'completion', submitter_id: user.id,
        summary, file_version_ids: [], created_at: iso(now()), note: '', reviewer_id: null,
      };
      db.submissions[submission.id] = submission;
      task.state = 'accepted';
      task.completed_at = iso(now());
      task.completed_by = user.id;
      task.lease = null;
      task.hold_reason = null;
      emit(project, 'task.completed', { task_id: task.id, text: `${user.username} 标记「${task.title}」已完成` });
      recompute(project);
      send(res, 201, { id: submission.id, task_id: submission.task_id, task_rev: submission.task_rev, state: submission.state });
    }],
    // 负责人重新打开已完成任务：进度立即回落；提交、验收和文件版本历史只追加不改写。
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/reopen$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      if (!isManager(user, project)) fail(403, 'FORBIDDEN', '只有项目管理员可以重新打开任务');
      if (body.task_rev !== task.task_rev) fail(409, 'STALE_REV', '任务已更新，请刷新后重试', { current_rev: task.task_rev });
      if (!isCompleted(task)) fail(409, 'CONFLICT', '只有已完成的任务可以重新打开');
      for (const submission of submissionsOf(task)) {
        if (submission.state === 'in_review') {
          submission.state = 'rejected';
          submission.reviewer_id = user.id;
          submission.note = submission.note || '任务由管理员重新打开，交付未验收。';
        }
      }
      task.state = 'planned';
      task.task_rev += 1;
      task.completed_at = null;
      task.completed_by = null;
      task.lease = null;
      emit(project, 'task.reopened', { task_id: task.id, text: `${user.username} 重新打开了「${task.title}」` });
      recompute(project);
      send(res, 200, taskView(task));
    }],
    ['POST', /^\/projects\/([^/]+)\/tasks\/([^/]+)\/reviews$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const task = taskFor(project, params[1]);
      const body = await readJson(req);
      // 管理员和历史上已授予 reviewer 角色的成员都可以登记验收。
      if (!isManager(user, project) && roleOf(user, project) !== 'reviewer') fail(403, 'FORBIDDEN', '只有管理员或验收人可以验收');
      if (body.task_rev !== task.task_rev) fail(409, 'STALE_REV', '任务已更新，请刷新后重试', { current_rev: task.task_rev });
      const submission = db.submissions[body.submission_id];
      if (!submission || submission.task_id !== task.id || submission.task_rev !== task.task_rev || submission.state !== 'in_review') fail(409, 'CONFLICT', '没有待处理的交付');
      if (!['accept', 'return'].includes(body.decision)) fail(422, 'VALIDATION_ERROR', '验收结论只能是 accept 或 return');
      const note = typeof body.note === 'string' ? body.note.slice(0, 500) : '';
      submission.note = note;
      submission.reviewer_id = user.id;
      submission.state = body.decision === 'accept' ? 'accepted' : 'rejected';
      if (body.decision === 'accept') {
        // 完成分已在成员完成时计入，验收只更新状态与验收历史。
        task.state = 'accepted';
        task.completed_at ??= iso(now());
        task.completed_by ??= submission.submitter_id ?? task.owner_id;
        emit(project, 'task.accepted', { task_id: task.id, text: `${user.username} 验收通过「${task.title}」` });
        recompute(project);
      } else {
        task.state = 'planned';
        task.task_rev += 1;
        task.completed_at = null;
        task.completed_by = null;
        task.lease = null;
        emit(project, 'task.returned', { task_id: task.id, text: `${user.username} 退回「${task.title}」：${note || '需要修改'}` });
        recompute(project);
      }
      send(res, 200, { id: submission.id, task_id: submission.task_id, task_rev: submission.task_rev, state: submission.state });
    }],
    ['GET', /^\/projects\/([^/]+)\/progress$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      send(res, 200, progressOf(project));
    }],
    ['GET', /^\/projects\/([^/]+)\/events$/, async (req, res, { user, params, query }) => {
      const { project } = projectFor(user, params[0]);
      const after = Number(req.headers['last-event-id'] ?? query.get('after') ?? 0) || 0;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.flushHeaders?.();
      const write = (event) => res.write(`id: ${event.seq}\nevent: message\ndata: ${JSON.stringify(event)}\n\n`);
      for (const event of project.events) if (event.seq > after) write(event);
      const set = subscribers.get(project.id) || new Set();
      subscribers.set(project.id, set);
      set.add(write);
      const timer = setInterval(() => res.write(': keepalive\n\n'), 15_000);
      res.once('close', () => {
        clearInterval(timer);
        set.delete(write);
      });
    }],
    // 声明上传：普通文件/种子写入字节后提交；磁力登记只记录私有 info hash 与项目 tracker。
    ['POST', /^\/projects\/([^/]+)\/uploads$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const body = await readJson(req);
      const mode = ['file', 'torrent', 'magnet'].includes(body.mode) ? body.mode : 'file';
      if (body.mode !== undefined && !['file', 'torrent', 'magnet'].includes(body.mode)) fail(422, 'VALIDATION_ERROR', '上传方式无效');
      const category = categoryOf(body.category);
      let taskId = null;
      if (body.task_id !== undefined && body.task_id !== null && body.task_id !== '') {
        const task = taskFor(project, requireString(body.task_id, '任务', 64));
        if (task.owner_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只能把附件绑定到自己负责的任务');
        taskId = task.id;
      }
      if (body.file_id || body.base_version_id) {
        const base = db.files[body.base_version_id];
        if (!base || base._project_id !== project.id || base.file_id !== body.file_id) {
          fail(422, 'VALIDATION_ERROR', '请提供当前项目中同一文件的基线版本');
        }
      }
      let upload;
      if (mode === 'magnet') {
        const magnet = requireString(body.magnet, '磁力链接', 2048);
        const parsed = inspectMagnet(magnet);
        const name = body.name ? requireString(body.name, '文件名', 200) : parsed.name;
        if (!name) fail(422, 'VALIDATION_ERROR', '磁力链接缺少 dn 文件名，请填写原文件名');
        if (!validFileName(name)) fail(422, 'VALIDATION_ERROR', '原文件名无效');
        const seed = transferSeed(project.id, { info_hash: parsed.infoHash, announce: parsed.announce });
        upload = {
          upload_id: uid('up'), project_id: project.id, uploader_id: user.id, mode, name, category,
          size_bytes: null, sha256: seed?.sha256 ?? null, file_id: body.file_id || null, base_version_id: body.base_version_id || null,
          task_id: taskId, magnet, transfer: {
            kind: 'magnet', info_hash: parsed.infoHash, announce: parsed.announce,
            magnet: magnetFor({ info_hash: parsed.infoHash, name, announce: parsed.announce }), size_bytes: null, sha256: null,
          },
          path: null, version: null, expires_at: iso(now() + 3600_000),
        };
      } else {
        const size = body.size_bytes;
        if (!Number.isSafeInteger(size) || size < 1) fail(422, 'VALIDATION_ERROR', '文件大小必须为正整数字节数');
        if (size > maxUploadBytes) fail(422, 'VALIDATION_ERROR', `单个文件不能超过部署上限 ${formatBytes(maxUploadBytes)}`);
        if (typeof body.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(body.sha256)) fail(422, 'VALIDATION_ERROR', '需要提供 SHA-256');
        upload = {
          upload_id: uid('up'), project_id: project.id, uploader_id: user.id, mode, name: requireString(body.name, '文件名', 200), category,
          size_bytes: size, sha256: body.sha256.toLowerCase(), file_id: body.file_id || null, base_version_id: body.base_version_id || null,
          task_id: taskId, magnet: null, transfer: null, path: null, version: null, expires_at: iso(now() + 3600_000),
        };
      }
      db.uploads[upload.upload_id] = upload;
      send(res, 201, { upload_id: upload.upload_id, expires_at: upload.expires_at, mode });
    }],
    ['PUT', /^\/projects\/([^/]+)\/uploads\/([^/]+)\/content$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const upload = db.uploads[params[1]];
      if (!upload || upload.project_id !== project.id) fail(404, 'NOT_FOUND', '上传不存在');
      if (upload.mode === 'magnet') fail(409, 'CONFLICT', '磁力登记不需要写入文件内容');
      if (upload.uploader_id !== user.id) fail(403, 'FORBIDDEN', '只能写入自己创建的上传');
      if (!upload.version && Date.parse(upload.expires_at) <= now()) fail(404, 'NOT_FOUND', '上传已过期');
      // 同一上传同时只允许一个写入者，避免并发请求互相清理对方的文件。
      if (upload.writing || upload.path) fail(409, 'CONFLICT', '上传内容正在写入或已经写入');
      upload.writing = true;
      try {
        upload.path = await trackDisk(stageUpload(req, upload));
      } finally {
        upload.writing = false;
      }
      send(res, 204);
    }],
    ['POST', /^\/projects\/([^/]+)\/uploads\/([^/]+)\/commit$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const upload = db.uploads[params[1]];
      if (!upload || upload.project_id !== project.id) fail(404, 'NOT_FOUND', '上传不存在');
      if (upload.uploader_id !== user.id) fail(403, 'FORBIDDEN', '只能确认自己创建的上传');
      if (!upload.version && Date.parse(upload.expires_at) <= now()) fail(404, 'NOT_FOUND', '上传已过期');
      if (upload.mode !== 'magnet' && !upload.path) fail(409, 'CONFLICT', '上传内容尚未写入');
      if (!upload.version) {
        const versions = upload.file_id ? versionsOfFile(upload.file_id) : [];
        const head = versions.findLast((version) => !version.is_conflict);
        const conflict = Boolean(head && upload.base_version_id !== head.version_id);
        const common = {
          version_id: uid('v'), file_id: upload.file_id || uid('f'), version_no: (versions.at(-1)?.version_no ?? 0) + 1,
          category: upload.category, uploader_id: user.id, created_at: iso(now()), is_conflict: conflict,
          parent_version_id: upload.base_version_id ?? null, _project_id: project.id, task_id: upload.task_id ?? null,
        };
        let version;
        if (upload.mode === 'magnet') {
          const seed = transferSeed(project.id, upload.transfer);
          version = {
            ...common, name: upload.name, mime: MIME[upload.name.split('.').at(-1)] || 'application/octet-stream',
            sha256: seed?.sha256 ?? '', size_bytes: seed?.size_bytes ?? null, _bytes: seed?.active ? seed.bytes : undefined,
            transfer: { ...upload.transfer, sha256: seed?.sha256 ?? null, size_bytes: seed?.size_bytes ?? null },
          };
        } else if (upload.mode === 'torrent') {
          const bytes = await readFile(upload.path);
          const meta = inspectTorrent(bytes);
          const seed = transferSeed(project.id, { info_hash: meta.infoHash, announce: meta.announce });
          version = {
            ...common, name: meta.name, mime: MIME[meta.name.split('.').at(-1)] || 'application/octet-stream',
            sha256: seed?.sha256 ?? '', size_bytes: meta.length, _torrent: bytes,
            transfer: {
              kind: 'torrent', info_hash: meta.infoHash, announce: meta.announce,
              magnet: magnetFor({ info_hash: meta.infoHash, name: meta.name, announce: meta.announce }),
              size_bytes: meta.length, sha256: seed?.sha256 ?? null,
            },
          };
          await rm(upload.path, { force: true }).catch(() => {});
          upload.path = null;
        } else {
          version = {
            ...common, name: upload.name, mime: MIME[upload.name.split('.').at(-1)] || 'application/octet-stream',
            sha256: upload.sha256, size_bytes: upload.size_bytes, _path: upload.path,
          };
        }
        db.files[version.version_id] = version;
        upload.version = version;
        emit(project, 'file.committed', { version_id: version.version_id, text: `${user.username} 上传了「${version.name}」v${version.version_no}${conflict ? '（基线已过期，保留为冲突分支）' : ''}` });
      }
      send(res, 201, versionView(upload.version));
    }],
    // 网页直接从登记的磁力/种子版本取回原文件；没有在线种源时明确返回等待做种。
    ['GET', /^\/projects\/([^/]+)\/file-versions\/([^/]+)\/torrent$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const version = db.files[params[1]];
      if (!version || version._project_id !== project.id) fail(404, 'NOT_FOUND', '文件版本不存在');
      const headers = {
        'Content-Type': 'application/x-bittorrent', 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(version.name + '.torrent')}`,
      };
      let torrent = version._torrent;
      if (!torrent && version.transfer) {
        const seed = transferSeed(project.id, version.transfer);
        if (seed?.active) {
          const built = buildTorrent({ name: seed.name, bytes: seed.bytes, announce: version.transfer.announce });
          if (built.infoHash === version.transfer.info_hash) torrent = built.torrent;
        }
      }
      if (!torrent) fail(409, 'TORRENT_UNAVAILABLE', '种源尚未提供可验证的 .torrent 元数据');
      res.writeHead(200, { ...headers, 'Content-Length': torrent.length });
      res.end(torrent);
    }],
    // 演示用的私有做种登记：只在本项目内按 info hash 关联，不接公共 tracker/DHT。
    // 真实环境由连接器/正式后端登记；这个端点用于演示端到端与本地回归。
    ['GET', /^\/projects\/([^/]+)\/seeds$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      send(res, 200, { items: Object.values(db.seeds).filter((seed) => seed.project_id === project.id)
        .map(({ bytes, project_id, ...seed }) => ({ ...seed })) });
    }],
    ['POST', /^\/projects\/([^/]+)\/seeds$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const body = await readJson(req, 64 * 1024 * 1024);
      const encoded = requireString(body.content_base64, '文件内容', 96 * 1024 * 1024);
      const content = Buffer.from(encoded, 'base64');
      if (!content.length || content.length > FILE_LIMIT) fail(422, 'VALIDATION_ERROR', '做种文件大小无效');
      if (content.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) fail(422, 'VALIDATION_ERROR', '文件内容必须是 base64');
      const digest = sha256(content);
      const claimed = typeof body.sha256 === 'string' ? body.sha256.toLowerCase() : null;
      if (claimed && claimed !== digest) fail(422, 'CHECKSUM_MISMATCH', '做种内容与声明的 SHA-256 不一致');
      let infoHash = typeof body.info_hash === 'string' ? body.info_hash.toLowerCase() : null;
      let announce = typeof body.announce === 'string' ? privateTracker(body.announce) : null;
      let name = body.name ? requireString(body.name, '文件名', 200) : null;
      if (body.magnet) {
        const parsed = inspectMagnet(requireString(body.magnet, '磁力链接', 2048));
        infoHash ??= parsed.infoHash;
        announce ??= parsed.announce;
        name ??= parsed.name;
      }
      if (!infoHash || !INFO_HASH.test(infoHash)) fail(422, 'VALIDATION_ERROR', '需要提供合法的 info hash');
      if (!name || !validFileName(name)) fail(422, 'VALIDATION_ERROR', '需要提供合法的原文件名');
      announce ??= demoAnnounce(project.id);
      if (announce !== demoAnnounce(project.id)) fail(422, 'VALIDATION_ERROR', '演示种源须使用当前项目 tracker');
      if (buildTorrent({ name, bytes: content, announce }).infoHash !== infoHash) {
        fail(422, 'CHECKSUM_MISMATCH', '做种内容与登记的 info hash 不一致');
      }
      const key = seedKey(project.id, infoHash);
      const existing = db.seeds[key];
      if (existing && existing.uploader_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只能更新自己的种源登记');
      db.seeds[key] = {
        project_id: project.id, info_hash: infoHash, name, size_bytes: content.length, sha256: digest, bytes: content,
        announce, active: true, uploader_id: existing?.uploader_id ?? user.id,
        created_at: existing?.created_at ?? iso(now()), updated_at: iso(now()),
      };
      emit(project, 'file.seeding', { version_id: null, text: `${user.username} 开始为「${name}」做种` });
      send(res, 201, { info_hash: infoHash, name, size_bytes: content.length, sha256: digest, availability: 'seeding' });
    }],
    ['POST', /^\/projects\/([^/]+)\/seeds\/([^/]+)\/status$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const seed = seedOf(project.id, params[1].toLowerCase());
      if (!seed) fail(404, 'NOT_FOUND', '本项目没有这个种源登记');
      if (seed.uploader_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只有种源登记人或管理员可以切换做种状态');
      const body = await readJson(req);
      if (typeof body.active !== 'boolean') fail(422, 'VALIDATION_ERROR', 'active 必须是布尔值');
      seed.active = body.active;
      seed.updated_at = iso(now());
      emit(project, 'file.seeding', { version_id: null, text: `${user.username} ${body.active ? '恢复' : '停止'}了「${seed.name}」的做种` });
      send(res, 200, { info_hash: seed.info_hash, active: seed.active, availability: seed.active ? 'seeding' : 'waiting' });
    }],
    ['DELETE', /^\/projects\/([^/]+)\/seeds\/([^/]+)$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const seed = seedOf(project.id, params[1].toLowerCase());
      if (!seed) fail(404, 'NOT_FOUND', '本项目没有这个种源登记');
      if (seed.uploader_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只有种源登记人或管理员可以停止做种');
      seed.active = false;
      seed.updated_at = iso(now());
      emit(project, 'file.seeding', { version_id: null, text: `${user.username} 停止了「${seed.name}」的做种` });
      send(res, 200, { info_hash: seed.info_hash, active: false, availability: 'waiting' });
    }],
    ['GET', /^\/projects\/([^/]+)\/file-versions$/, async (req, res, { user, params, query }) => {
      const { project } = projectFor(user, params[0]);
      const page = paginate(listVersions(project, query), query, 'version_id');
      send(res, 200, { items: page.items.map(versionView), next_cursor: page.next_cursor });
    }],
    ['GET', /^\/projects\/([^/]+)\/file-versions\/([^/]+)\/content$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const version = db.files[params[1]];
      if (!version || version._project_id !== project.id) fail(404, 'NOT_FOUND', '文件版本不存在');
      const headers = {
        'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(version.name)}`,
        'X-File-Name': encodeURIComponent(version.name), 'X-File-Version-Id': version.version_id,
      };
      // 传输版本只从当前项目的在线种源取回；种源停掉时明确等待，不返回缓存的旧字节。
      if (version.transfer) {
        const seed = transferSeed(project.id, version.transfer);
        if (!seed?.active) {
          fail(503, 'SEED_UNAVAILABLE', '种源当前未连接，等待做种', { state: 'waiting', info_hash: version.transfer.info_hash });
        }
        res.writeHead(200, { ...headers, 'X-File-Sha256': seed.sha256, 'Content-Length': seed.size_bytes });
        res.end(seed.bytes);
        return;
      }
      headers['X-File-Sha256'] = version.sha256;
      if (version._path) {
        await trackDisk((async () => {
          const info = await stat(version._path);
          res.writeHead(200, { ...headers, 'Content-Length': info.size });
          await pipeline(createReadStream(version._path), res);
        })());
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Length': version._bytes.length });
      res.end(version._bytes);
    }],
    ['GET', /^\/projects\/([^/]+)\/runs$/, async (req, res, { user, params, query }) => {
      const { project } = projectFor(user, params[0]);
      const taskId = query.get('task_id');
      if (!taskId) fail(422, 'VALIDATION_ERROR', '需要提供 task_id');
      const items = Object.values(db.runs).filter((r) => r.project_id === project.id && r.task_id === taskId).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(runView);
      send(res, 200, { items });
    }],
    ['GET', /^\/projects\/([^/]+)\/runs\/([^/]+)$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      send(res, 200, runView(runFor(project, user, params[1])));
    }],
    ['GET', /^\/projects\/([^/]+)\/runs\/([^/]+)\/detail$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const run = runFor(project, user, params[1]);
      const { timers, project_id, ...rest } = run;
      send(res, 200, { ...clone(rest), run: runView(run), artifacts: run.artifacts.map((id) => versionView(db.files[id])) });
    }],
    ['POST', /^\/projects\/([^/]+)\/runs\/([^/]+)\/resume$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const run = runFor(project, user, params[1]);
      const body = await readJson(req);
      if (!Number.isSafeInteger(body.expected_step) || typeof body.answer !== 'string' || !body.answer.trim()) fail(422, 'VALIDATION_ERROR', '需要提供 expected_step 和回答');
      resumeRun(project, run, body.answer.trim().slice(0, 2000), body.expected_step);
      send(res, 200, runView(run));
    }],
    ['POST', /^\/projects\/([^/]+)\/runs\/([^/]+)\/cancel$/, async (req, res, { user, params }) => {
      const { project } = projectFor(user, params[0]);
      const run = runFor(project, user, params[1]);
      cancelRun(project, run);
      send(res, 202, runView(run));
    }],
  ];

  function requireLease(task, body, user, project) {
    if (body.task_rev !== task.task_rev) fail(409, 'STALE_REV', '任务已更新，请刷新后重试', { current_rev: task.task_rev });
    const lease = task.lease;
    if (task.state !== 'running' || !lease || lease.lease_id !== body.lease_id || lease.fence !== body.fence || Date.parse(lease.expires_at) <= now()) {
      fail(409, 'CONFLICT', '领取已过期，请重新领取');
    }
    if (lease.user_id !== user.id && !isManager(user, project)) fail(403, 'FORBIDDEN', '只能操作自己领取的任务');
    return lease;
  }
  function runFor(project, user, runId) {
    const run = db.runs[runId];
    if (!run || run.project_id !== project.id) fail(404, 'NOT_FOUND', '运行不存在');
    if (!isManager(user, project) && db.tasks[run.task_id]?.owner_id !== user.id) fail(403, 'FORBIDDEN', '只有任务负责人或项目管理员可以查看运行');
    return run;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/v1')) return false;
    if (closing) {
      sendProblem(res, new HttpError(503, 'SERVICE_UNAVAILABLE', '演示服务正在关闭'));
      return true;
    }
    const path = url.pathname.slice('/api/v1'.length) || '/';
    const match = routes.find(([method, pattern]) => method === req.method && pattern.test(path));
    if (!match) {
      sendProblem(res, new HttpError(404, 'NOT_FOUND', '接口不存在'));
      return true;
    }
    try {
      const params = match[1].exec(path).slice(1).map(decodeURIComponent);
      const query = url.searchParams;
      const publicRoute = path.startsWith('/auth/');
      const user = publicRoute ? null : authenticate(req);
      const key = req.headers['idempotency-key'];
      const needsKey = ['POST', 'PATCH', 'PUT'].includes(req.method) && !publicRoute && !path.endsWith('/content');
      let bodyHash = '';
      const scope = `${user?.id} ${req.method} ${path} ${key}`;
      if (needsKey) {
        if (typeof key !== 'string' || !key.trim()) fail(400, 'VALIDATION_ERROR', '写请求必须携带 Idempotency-Key');
        bodyHash = sha256(await readRaw(req));
        const seen = db.idem.get(scope);
        if (seen) {
          if (seen.bodyHash !== bodyHash) fail(409, 'KEY_REUSED', '同一个 Idempotency-Key 不能用于不同的请求');
          send(res, seen.status, seen.body);
          return true;
        }
        res._idem = { scope, bodyHash };
      }
      if (closing) fail(503, 'SERVICE_UNAVAILABLE', '演示服务正在关闭');
      await match[2](req, res, { user, params, query });
    } catch (error) {
      if (error instanceof HttpError) sendProblem(res, error);
      else if (!res.destroyed) {
        console.error('[mock]', error);
        sendProblem(res, new HttpError(500, 'INTERNAL_ERROR', '模拟服务内部错误'));
      }
    }
    return true;
  }

  // 未确认的上传到期后删除暂存文件，避免磁盘堆积；中断留下的临时文件同样按期清理。
  const sweepUploads = () => {
    if (closing) return;
    return trackDisk(sweepExpired());
  };
  const sweepExpired = async () => {
    for (const [id, upload] of Object.entries(db.uploads)) {
      if (upload.version || upload.writing || Date.parse(upload.expires_at) > now()) continue;
      delete db.uploads[id];
      if (upload.path) await rm(upload.path, { force: true }).catch(() => {});
    }
    if (!staging) return;
    const directory = await staging;
    const cutoff = now() - 3_600_000;
    for (const name of await readdir(directory).catch(() => [])) {
      if (!name.endsWith('.part')) continue;
      const path = join(directory, name);
      const info = await stat(path).catch(() => null);
      if (info && info.mtimeMs > cutoff) continue;
      if (db.uploads[name.split('.')[0]]?.writing) continue;
      await rm(path, { force: true }).catch(() => {});
    }
  };
  const sweepTimer = setInterval(() => {
    sweepUploads()?.catch((error) => console.error('[mock] 清理过期上传失败：' + error.message));
  }, 60_000);
  sweepTimer.unref?.();

  // 正常停机时清掉定时器和暂存目录，不在系统临时目录留下 neral-demo-uploads-*。
  const close = () => {
    if (closing) return closing;
    clearInterval(sweepTimer);
    for (const timer of db.timers) clearTimeout(timer);
    db.timers.clear();
    subscribers.clear();
    closing = (async () => {
      await Promise.allSettled(diskOperations);
      if (staging) {
        const directory = await staging.catch(() => null);
        if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      }
    })();
    return closing;
  };

  // 启动时补几条历史事件，并把示例项目推到可领取的稳态。
  const report = db.projects.p_report;
  emit(report, 'plan.published', { plan_rev: 1, text: '计划 v1 已发布，分配 3 项任务' });
  emit(report, 'file.committed', { version_id: 'v_brief', text: '林知夏 上传了「需求摘要.md」v1' });
  emit(report, 'task.accepted', { task_id: 't_brief', text: '管理员 验收通过「需求摘要」' });
  for (const project of Object.values(db.projects)) recompute(project);
  return { handle, db, dispatchHarness, close, sweepUploads };
}
