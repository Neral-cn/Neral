'use strict';
// 项目上下文：工作台主窗口交给本地智能体窗口的最小任务快照。
// 纯函数，不引用 Electron、不碰 IPC，也不读写文件，便于单测。
//
// 形状固定为 { id, name, tasks: [{ id, title, rev, state, acceptance }] } 或 null。
// 任何多余字段（尤其是 token 一类的凭据）都会让整份载荷被拒绝，而不是被悄悄裁掉。

const MAX_TASKS = 500;
const LIMITS = Object.freeze({ id: 128, name: 200, title: 300, acceptance: 2000 });
// 与 src/api/types.ts 的 TaskState 一致。
const TASK_STATES = Object.freeze([
  'planned', 'ready', 'running', 'blocked', 'in_review', 'accepted', 'cancelled',
]);
const CONTEXT_KEYS = Object.freeze(['id', 'name', 'tasks']);
const TASK_KEYS = Object.freeze(['id', 'title', 'rev', 'state', 'acceptance']);
// 含控制字符的文本一律视为异常：换行会污染智能体窗口的列表渲染。
const CONTROL = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactlyKeys(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && own.every(key => keys.includes(key));
}

function text(value, max) {
  if (typeof value !== 'string' || !value || value.length > max || CONTROL.test(value)) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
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
  const title = text(raw.title, LIMITS.title);
  const state = typeof raw.state === 'string' && TASK_STATES.includes(raw.state) ? raw.state : null;
  if (taskId === null || title === null || state === null) return null;
  if (!Number.isSafeInteger(raw.rev) || raw.rev < 0) return null;
  if (typeof raw.acceptance !== 'string' || raw.acceptance.length > LIMITS.acceptance ||
      CONTROL.test(raw.acceptance)) return null;
  return Object.freeze({
    id: taskId,
    title,
    rev: raw.rev,
    state,
    acceptance: raw.acceptance,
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
  const name = text(value.name, LIMITS.name);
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
