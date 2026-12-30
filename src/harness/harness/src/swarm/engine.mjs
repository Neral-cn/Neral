import { settle } from './billing.mjs';
const MAX_ATTEMPT_TOKENS = 1600;
const MAX_DIRECT_CHILDREN = 6;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const INTERRUPTION = 'Swarm 因服务重启中断';

function makeNode(rootId, number, parent, agentId, goal, now) {
  return {
    id: `${rootId}:${number}`,
    parent_id: parent?.id ?? null,
    agent_id: agentId,
    depth: parent ? parent.depth + 1 : 0,
    goal,
    state: 'queued',
    delegated: false,
    attempts: 0,
    attempt_id: null,
    reserved_tokens: 0,
    created_at: now,
    updated_at: now,
  };
}

export function createRoot({ id, project_id, owner_id, agent_id, agent_ids, goal, limits, now }) {
  for (const key of ['max_depth', 'max_calls', 'max_output_tokens']) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 0) {
      throw new RangeError(`${key} 必须为非负整数`);
    }
  }
  for (const key of ['max_parallel', 'max_nodes']) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) {
      throw new RangeError(`${key} 必须为正整数`);
    }
  }
  return {
    id,
    project_id,
    owner_id,
    agent_id,
    agent_ids: [...agent_ids],
    goal,
    limits: { ...limits },
    state: 'queued',
    nodes: [makeNode(id, 1, null, agent_id, goal, now)],
    created_at: now,
    updated_at: now,
    usage: { calls: 0, spent: 0, reserved: 0, unknown: 0 },
  };
}

function runningCount(root) {
  return root.nodes.filter(node => node.state === 'running').length;
}

function attemptBudget(root, node, pending) {
  // Every parent that yielded its slot will need one more call to synthesize.
  const protectedCalls = pending.synthesis - Number(node.delegated);
  if (root.usage.calls + protectedCalls >= root.limits.max_calls) {
    return { error: 'Swarm 调用次数已耗尽' };
  }

  const remaining = root.limits.max_output_tokens - root.usage.spent;
  if (remaining <= protectedCalls) {
    return { error: 'Swarm 输出 token 预算已耗尽' };
  }

  const available = remaining - root.usage.reserved;
  // Keep at least one token per other pending node when possible. Running
  // nodes already have reservations. The synthesis share still takes priority.
  const siblingCap = Math.max(1, available - (pending.count - 1));
  const maxTokens = Math.min(MAX_ATTEMPT_TOKENS, siblingCap, Math.floor(available / (protectedCalls + 1)));
  return maxTokens > 0 ? { maxTokens } : {};
}

function pendingWork(root) {
  const nodes = root.nodes.filter(node => node.state === 'waiting_children' || node.state === 'queued');
  return { count: nodes.length, synthesis: nodes.filter(node => node.delegated).length };
}

export function runnable(root) {
  if (TERMINAL.has(root.state)) return [];
  const slots = root.limits.max_parallel - runningCount(root);
  if (slots <= 0) return [];

  const pending = pendingWork(root);
  return root.nodes.filter(node => {
    if (node.state !== 'queued') return false;
    const { error, maxTokens } = attemptBudget(root, node, pending);
    return Boolean(error || maxTokens);
  }).slice(0, slots);
}

function markTerminal(node, state, now, { result, error } = {}) {
  node.state = state;
  node.finished_at = now;
  node.updated_at = now;
  if (result !== undefined) node.result = result;
  if (error !== undefined) node.error = error;
}

function settleNode(root, node, state, now, details) {
  markTerminal(node, state, now, details);
  root.updated_at = now;

  if (node.parent_id === null) {
    markTerminal(root, state, now, details);
    return;
  }

  const parent = root.nodes.find(candidate => candidate.id === node.parent_id);
  if (parent.state !== 'waiting_children') return;
  const children = root.nodes.filter(candidate => candidate.parent_id === parent.id);
  if (children.some(child => !TERMINAL.has(child.state))) return;

  const failed = children.find(child => child.state !== 'succeeded');
  if (failed) {
    const error = failed.error ? `子任务 ${failed.id} 失败：${failed.error}` : `子任务 ${failed.id} 未完成`;
    settleNode(root, parent, 'failed', now, { error });
    return;
  }

  parent.state = 'queued';
  parent.updated_at = now;
}

export function startNode(root, nodeId, now) {
  if (TERMINAL.has(root.state)) return null;
  const node = root.nodes.find(candidate => candidate.id === nodeId);
  if (node?.state !== 'queued' || runningCount(root) >= root.limits.max_parallel) return null;

  const { error, maxTokens } = attemptBudget(root, node, pendingWork(root));
  if (error) {
    settleNode(root, node, 'failed', now, { error });
    return null;
  }
  if (!maxTokens) return null;

  node.state = 'running';
  node.attempts += 1;
  node.attempt_id = `${node.id}:${node.attempts}`;
  node.reserved_tokens = maxTokens;
  node.started_at ??= now;
  node.updated_at = now;
  root.state = 'running';
  root.started_at ??= now;
  root.updated_at = now;
  root.usage.calls += 1;
  root.usage.reserved += maxTokens;
  return { attempt_id: node.attempt_id, max_tokens: maxTokens };
}

function releaseReservation(root, node, outputTokens, inputTokens) {
  const overInput = settle(root, node, inputTokens, outputTokens);
  const reserved = node.reserved_tokens;
  const usageKnown = Number.isSafeInteger(outputTokens) && outputTokens >= 0;
  root.usage.reserved -= reserved;
  root.usage.spent += usageKnown ? outputTokens : reserved;
  if (!usageKnown) root.usage.unknown += 1;
  node.attempt_id = null;
  node.reserved_tokens = 0;
  return overInput || (usageKnown && outputTokens > reserved);
}

function delegationError(root, node, tasks) {
  if (node.agent_id === null) return '临时成员不能委派子任务';
  if (node.delegated) return '每个节点只能委派一次';
  if (node.depth >= root.limits.max_depth) return 'Swarm 已达到委派深度上限';
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > MAX_DIRECT_CHILDREN) {
    return `每次委派须包含 1 到 ${MAX_DIRECT_CHILDREN} 个子任务`;
  }
  if (root.nodes.length + tasks.length > root.limits.max_nodes) return 'Swarm 已达到任务节点上限';

  const ancestors = new Set();
  for (let ancestor = node; ancestor; ancestor = root.nodes.find(candidate => candidate.id === ancestor.parent_id)) {
    ancestors.add(ancestor.agent_id);
  }

  for (const task of tasks) {
    if (typeof task?.goal !== 'string' || task.goal.trim().length === 0) return '子任务目标不能为空';
    if (task.agent_id === null) continue;
    if (!root.agent_ids.includes(task.agent_id)) return '子任务指定的成员未获本次 Swarm 授权';
    if (ancestors.has(task.agent_id)) return '子任务不能委派给当前成员或其上级成员';
  }
  return null;
}

export function finishNode(root, nodeId, attemptId, { decision, input_tokens, output_tokens, error } = {}, now) {
  if (TERMINAL.has(root.state)) return;
  const node = root.nodes.find(candidate => candidate.id === nodeId);
  if (node?.state !== 'running' || node.attempt_id !== attemptId) return;

  const exceededReservation = releaseReservation(root, node, output_tokens, input_tokens);
  if (exceededReservation || error) {
    settleNode(root, node, 'failed', now, { error: error || '本次调用超出了预留的 token 预算' });
    return;
  }
  if (decision?.type === 'finish' && typeof decision.result === 'string') {
    settleNode(root, node, 'succeeded', now, { result: decision.result });
    return;
  }
  if (decision?.type !== 'delegate') {
    settleNode(root, node, 'failed', now, { error: '成员未返回有效的任务决定' });
    return;
  }

  const invalid = delegationError(root, node, decision.tasks);
  if (invalid) {
    settleNode(root, node, 'failed', now, { error: invalid });
    return;
  }

  const firstNumber = root.nodes.length + 1;
  const children = decision.tasks.map((task, index) => makeNode(root.id, firstNumber + index, node, task.agent_id, task.goal, now));
  root.nodes.push(...children);
  node.delegated = true;
  node.state = 'waiting_children';
  node.updated_at = now;
  root.updated_at = now;
}

function stopRoot(root, now, state, error) {
  if (TERMINAL.has(root.state)) return;
  for (const node of root.nodes) {
    if (TERMINAL.has(node.state)) continue;
    if (root.interrupted) node.interrupted_from = node.state;
    if (node.state === 'running') releaseReservation(root, node);
    markTerminal(node, state, now, { error });
  }
  markTerminal(root, state, now, { error });
}

export function cancelRoot(root, now) {
  stopRoot(root, now, 'cancelled', 'Swarm 已取消');
}

export function interruptRoot(root, now) {
  if (TERMINAL.has(root.state)) return;
  root.interrupted = true;
  stopRoot(root, now, 'failed', INTERRUPTION);
}

// A continuation is a separate run. Keep logical node IDs and attempt counters
// stable across the chain, so a stale reply cannot match the next attempt.
export function resumeRoot(source, id, nodeIds, now) {
  function conflict(message) {
    throw Object.assign(new Error(message), { status: 409, code: 'SWARM_NOT_RESUMABLE' });
  }
  if (!source.interrupted || source.state !== 'failed' || source.finished_at === undefined ||
      source.usage.reserved !== 0 || source.id === id) {
    conflict('只能续跑已结算的服务中断记录');
  }
  const root = structuredClone(source);
  const pending = root.nodes.filter(node => node.state !== 'succeeded');
  // Older snapshots only recorded the engine's fixed interruption message.
  const legacy = !root.nodes.some(node => node.interrupted_from);
  const waiting = new Set(pending.map(node => node.parent_id));
  const ready = pending.filter(node => !waiting.has(node.id));
  for (const node of pending) {
    if (node.state !== 'failed' || node.reserved_tokens || node.attempt_id ||
        !(legacy ? node.error === INTERRUPTION : node.interrupted_from)) {
      conflict('运行包含非中断失败，无法续跑');
    }
  }
  // All sibling reports are mandatory. Never silently replay an unselected
  // sibling, skip its result, or repeat a parent's delegation.
  const selected = new Set(Array.isArray(nodeIds) ? nodeIds : []);
  if (!ready.length || selected.size !== ready.length || selected.size !== nodeIds.length ||
      ready.some(node => !selected.has(node.id))) {
    conflict('请指定全部可直接续跑的中断节点');
  }
  // Each unfinished node needs at least one call, including parent synthesis.
  if (root.limits.max_calls - root.usage.calls < pending.length ||
      root.limits.max_output_tokens - root.usage.spent < pending.length) {
    conflict('剩余调用次数或输出 token 预算不足以续跑');
  }
  for (const node of pending) {
    delete node.interrupted_from;
    delete node.finished_at;
    delete node.error;
    delete node.started_at;
    node.state = waiting.has(node.id) ? 'waiting_children' : 'queued';
    node.updated_at = now;
  }
  delete root.finished_at;
  delete root.started_at;
  delete root.error;
  delete root.interrupted;
  return { ...root, id, resumed_from: source.id, resumed_nodes: [...selected],
    state: 'queued', created_at: now, updated_at: now };
}
