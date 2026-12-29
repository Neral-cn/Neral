'use strict';
// 项目上下文：工作台主窗口交给本地智能体窗口的最小任务快照。
// 纯函数，不引用 Electron、不碰 IPC，也不读写文件，便于单测。
//
// 形状固定为 { id, name, tasks: [{ id, title, rev, state, acceptance }] } 或 null。
// 任何多余字段（尤其是 token 一类的凭据）都会让整份载荷被拒绝，而不是被悄悄裁掉。
// 文本字段按真实服务端的宽松方式处理：验收标准允许多行与制表符，超出上限只截断，
// 不让一条长文本或一个异常字符把整个项目挡在智能体窗口之外。

const MAX_TASKS = 500;
// 真实服务端限制：项目名称 50、任务标题 120、验收标准 2000（tasks.acceptance 为
// TEXT NOT NULL DEFAULT ''，空串合法、不会是 null）。这里留出余量，超过只截断、不拒绝。
const LIMITS = Object.freeze({ id: 128, name: 200, title: 300, acceptance: 2000 });
// 与 src/api/types.ts 的 TaskState 一致。
const TASK_STATES = Object.freeze([
  'planned', 'ready', 'running', 'blocked', 'in_review', 'accepted', 'cancelled',
]);
const CONTEXT_KEYS = Object.freeze(['id', 'name', 'tasks']);
const TASK_KEYS = Object.freeze(['id', 'title', 'rev', 'state', 'acceptance']);
// 除换行与制表符以外的控制字符：显示层直接去掉，避免一个空字节让整份快照失效。
// 带 g：replace 只替第一个匹配，一行里多个异常字符也要全部清掉。
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
// 单行文本里所有空白（含换行、制表符）折成一个空格；带 g 才能处理多处空白。
const SPACE_RUN = /[\s\u0000-\u001F\u007F]+/g;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactlyKeys(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && own.every(key => keys.includes(key));
}

// 单行文本：折空白、截断；空内容返回 null（调用方据此判断结构性缺失）。
function singleLine(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(SPACE_RUN, ' ').trim();
  return text ? text.slice(0, max) : null;
}

// 多行文本：保留换行与制表符，CRLF 统一成 LF，去掉其余控制字符，超出上限截断。
// null/undefined/空串都返回 ''：验收标准可以为空，这是正常任务，不是错误。
function multiline(value, max) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').replace(CONTROL, '').trim();
  return text ? text.slice(0, max) : '';
}

function id(value, max) {
  if (typeof value !== 'string' || !value || value.length > max) return null;
  return /^[\w.:@+-]+$/.test(value) ? value : null;
}

function fail(reason) {
  return { ok: false, value: null, reason };
}

function normalizeTask(raw) {
  if (!isPlainObject(raw) || !exactlyKeys(raw, TASK_KEYS)) return null;
  const taskId = id(raw.id, LIMITS.id);
  const title = singleLine(raw.title, LIMITS.title);
  const acceptance = multiline(raw.acceptance, LIMITS.acceptance);
  const state = typeof raw.state === 'string' && TASK_STATES.includes(raw.state) ? raw.state : null;
  // id、标题、状态、版本是结构性的，缺失就无法安全展示；验收标准不参与拒绝。
  if (taskId === null || title === null || state === null || acceptance === null) return null;
  if (!Number.isSafeInteger(raw.rev) || raw.rev < 0) return null;
  return Object.freeze({
    id: taskId,
    title,
    rev: raw.rev,
    state,
    acceptance,
  });
}

/**
 * 校验并重建上下文。
 * null/undefined 是合法的“清空”指令，返回 { ok: true, value: null }。
 * 其余输入要么得到全新冻结对象，要么得到明确的失败原因，调用方据此拒绝而不是猜测。
 */
function validateContext(value) {
  if (value === null || value === undefined) return { ok: true, value: null, reason: null };
  if (!isPlainObject(value)) return fail('context_not_object');
  if (!exactlyKeys(value, CONTEXT_KEYS)) return fail('context_unexpected_field');
  const projectId = id(value.id, LIMITS.id);
  if (projectId === null) return fail('context_id_invalid');
  const name = singleLine(value.name, LIMITS.name);
  if (name === null) return fail('context_name_invalid');
  if (!Array.isArray(value.tasks)) return fail('context_tasks_invalid');
  if (value.tasks.length > MAX_TASKS) return fail('context_tasks_too_many');

  const tasks = [];
  const seen = new Set();
  for (const raw of value.tasks) {
    const task = normalizeTask(raw);
    if (!task) return fail('context_task_invalid');
    if (seen.has(task.id)) return fail('context_task_duplicate');
    seen.add(task.id);
    tasks.push(task);
  }
  return {
    ok: true,
    value: Object.freeze({ id: projectId, name, tasks: Object.freeze(tasks) }),
    reason: null,
  };
}

// 从窗口地址里取当前项目 id：支持完整 URL 或纯 hash，路由形如 #/p/<id>/tasks。
function routeProjectId(value) {
  if (typeof value !== 'string' || !value) return null;
  const hashAt = value.indexOf('#');
  const hash = hashAt >= 0 ? value.slice(hashAt) : (/^#\//.test(value) ? value : null);
  if (!hash) return null;
  const match = /^#\/p\/([^/?#]+)/.exec(hash);
  if (!match) return null;
  try {
    const projectId = decodeURIComponent(match[1]);
    return /^[\w.:@+-]{1,128}$/.test(projectId) ? projectId : null;
  } catch {
    return null;
  }
}

module.exports = { TASK_STATES, LIMITS, MAX_TASKS, validateContext, routeProjectId };
