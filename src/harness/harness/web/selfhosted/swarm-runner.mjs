import { hold, affordable } from '../../src/swarm/billing.mjs';
import { randomUUID } from 'node:crypto';
import { createRoot, resumeRoot, runnable, startNode, finishNode, cancelRoot, interruptRoot } from '../../src/swarm/engine.mjs';
import { authorizeTree } from './swarm-runs.mjs';
import { delegationCapacity, prepareTurn, readDecision } from '../../src/swarm/tools.mjs';
import { tokenCounts } from './usage.mjs';

// One invocation consumes one reservation. Keep raw provider replies and errors
// out of the task tree, including when a response cannot be decoded.
async function execute(complete, owner, turn, attempt, signal) {
  let input_tokens, output_tokens;
  let partial = false, reportedTotal = 0;
  const usage = () => {
    if (!partial) return { input_tokens, output_tokens };
    // An unsplit total might all be on the more expensive side. Keep the
    // token reservations as estimates, and use the worst split for cost.
    const unsplit = Math.max(0, reportedTotal - (input_tokens ?? 0) - (output_tokens ?? 0));
    const worstInput = (input_tokens ?? 0) + (attempt.inputDearer ? unsplit : 0);
    const worstOutput = (output_tokens ?? 0) + (attempt.inputDearer ? 0 : unsplit);
    let input = Math.max(input_tokens ?? 0, attempt.input);
    let output = Math.max(output_tokens ?? 0, attempt.max_tokens);
    const extra = Math.max(0, reportedTotal - input - output);
    if (attempt.inputDearer) input += extra;
    else output += extra;
    return { input_tokens: input, output_tokens: output, estimated: true, worstInput, worstOutput };
  };
  try {
    const reply = await complete(owner, turn.messages, {
      system: turn.system, tools: turn.tools, maxTokens: attempt.max_tokens, signal,
      onUsage(provider, body) {
        const counts = tokenCounts(provider, body);
        reportedTotal += counts.total;
        partial ||= Boolean(counts.missing || counts.partial);
        input_tokens = (input_tokens ?? 0) + counts.input;
        output_tokens = (output_tokens ?? 0) + counts.output;
      },
    });
    return { decision: readDecision(reply, turn.tools), ...usage() };
  } catch (error) {
    return { ...usage(), error: error?.code === 'SWARM_INVALID_TOOL'
      ? '专家返回了无效的工具调用' : '专家调用失败' };
  }
}

function inputSize(complete, turn) {
  const input = typeof complete.countInput === 'function'
    ? complete.countInput(structuredClone(turn))
    : Buffer.byteLength(JSON.stringify(turn), 'utf8') + 256;
  if (!Number.isSafeInteger(input) || input < 1 || input > 100000000) throw Object.assign(new Error('输入用量无效'), { status: 409, code: 'SHARED_BUDGET' });
  return input;
}

// Internal entry only. The caller supplies the turn executor explicitly.
// No model fallback, HTTP launch route or shared memory.
export async function runSwarm(policy, request, { complete, signal } = {}, context = {}) {
  if (typeof complete !== 'function') throw new TypeError('需要指定 Swarm 执行器');
  const { project_id, owner_id, agent_id, agent_ids, goal, limits } = request;
  if (!Array.isArray(agent_ids) || !agent_ids.includes(agent_id) || typeof goal !== 'string' || !goal.trim()) {
    throw Object.assign(new Error('必须指定任务目标并选中接单专家'), { status: 422, code: 'VALIDATION_ERROR' });
  }
  const root = createRoot({ id: randomUUID(), project_id, owner_id, agent_id, agent_ids,
    goal: goal.trim(), limits, now: Date.now() });
  authorizeTree(policy, root);
  restrictLimits(policy, root);
  const scope = request.material_ids === undefined ? undefined :
    policy.materials.prepare(root, request.material_ids, context.save);
  if (scope) root.awaiting_materials = true;
  context.save?.(root);
  return drive(policy, root, complete, signal, context, scope);
}

export async function resumeSwarm(policy, request, { complete, signal } = {}, context) {
  if (typeof complete !== 'function') throw new TypeError('需要指定 Swarm 执行器');
  signal?.throwIfAborted();
  context.shutdown?.throwIfAborted();
  const keys = ['project_id', 'owner_id', 'run_id', 'node_ids'];
  if (!request || Object.keys(request).some(key => !keys.includes(key)) ||
      keys.slice(0, 3).some(key => typeof request[key] !== 'string' || !request[key]) ||
      !Array.isArray(request.node_ids) || !request.node_ids.length) {
    throw Object.assign(new Error('续跑仅接受项目、发起人、原运行和中断节点 ID'),
      { status: 422, code: 'VALIDATION_ERROR' });
  }
  const root = context.resume(request, (source, ids) => {
    restrictLimits(policy, source);
    const next = resumeRoot(source, randomUUID(), ids, Date.now());
    policy.shared?.checkResume(next, () => {
      const profiles = authorizeTree(policy, next);
      const memory = next.material_scope ? policy.materials.memory(next) : [];
      return runnable(next).map(node => inputSize(complete,
        prepareTurn(next, node, profiles, policy.canDelegate, memory)));
    });
    return next;
  });
  return drive(policy, root, complete, signal, context);
}

// Remember the strictest limit observed during this run, including on resume.
function restrictLimits(policy, root) {
  const budget = policy.budget?.(root.project_id, root.owner_id);
  if (budget) {
    for (const key of ['max_calls', 'max_output_tokens']) {
      root.limits[key] = Math.min(root.limits[key], budget[key]);
    }
  }
  const cap = Math.min(root.discussion_cap ?? Infinity,
    policy.discussionCap?.(root.project_id, root.owner_id) ?? Infinity);
  if (Number.isFinite(cap)) root.discussion_cap = cap;
  return cap;
}

export function discussionAllocation(cap, used, requested) {
  const allowed = Math.min(requested, Math.max(0, cap - used));
  return { allowed, pending: requested - allowed };
}

async function drive(policy, root, complete, signal, { save, shutdown }, scope) {
  if (shutdown) signal = signal ? AbortSignal.any([signal, shutdown]) : shutdown;
  const active = new Map();
  const controller = new AbortController();
  const stopped = new Promise(resolve => {
    if (signal?.aborted) resolve(null);
    else controller.signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });

  try {
    while (root.finished_at === undefined) {
      for (const node of runnable(root)) {
        // An executor can synchronously stop the run or revoke a grant
        // before the next sibling starts, even within this batch.
        const profiles = authorizeTree(policy, root);
        restrictLimits(policy, root);
        if (signal?.aborted) break;
        // runnable() gives candidates. A sibling may already have reserved
        // the remaining tokens by the time we try to start this one.
        let memory = [];
        let turn;
        const start = (left, rates) => {
          if ((scope || root.material_scope) && root.usage.calls < root.limits.max_calls &&
              root.usage.spent < root.limits.max_output_tokens) {
            // Bind and validate inside the same transaction as the first paid attempt.
            const scoped = scope ? { ...root, material_scope: scope } : root;
            if (scope) policy.materials.access(scoped, true);
            memory = policy.materials.memory(scoped);
            if (scope) {
              root.material_scope = scope;
              delete root.awaiting_materials;
            }
          }
          turn = prepareTurn(root, node, profiles, policy.canDelegate, memory);
          const input = inputSize(complete, turn);
          const deny = message => { throw Object.assign(new Error(message), { status: 409, code: 'SHARED_BUDGET' }); };
          if (left && input > left.input) deny('共享输入 Token 不足');
          if (left && Number.isFinite(left.cost)) {
            if (!rates) deny('请先配置项目单价');
            const available = affordable(input, left.cost, rates);
            if (!available) deny('共享金额不足');
            root.limits.max_output_tokens = Math.min(root.limits.max_output_tokens,
              root.usage.spent + root.usage.reserved + available);
          }
          const attempt = startNode(root, node.id, Date.now());
          if (attempt) {
            hold(root, node, input, rates);
            attempt.input = input;
            attempt.inputDearer = rates && rates.input_rate > rates.output_rate;
          }
          return attempt;
        };
        let attempt;
        try { attempt = policy.shared ? policy.shared.reserve(root, save, start) : start(); }
        catch (error) {
          if (active.size && error.code === 'SHARED_BUDGET') break;
          throw error;
        }
        if (!policy.shared && (attempt || node.state === 'failed')) save?.(root);
        if (!attempt) continue;

        const result = execute(complete, root.owner_id, turn, attempt, controller.signal);
        active.set(node.id, result.then(outcome => ({ node, attempt, profiles, outcome })));
      }
      if (root.finished_at !== undefined || signal?.aborted) break;
      if (!active.size) throw new Error('Swarm 缺少可执行的节点');
      const settled = await Promise.race([stopped, ...active.values()]);
      if (!settled || signal?.aborted) break;
      const { node, attempt, outcome } = settled;
      active.delete(node.id);
      if (outcome.estimated) {
        root.billing.estimated++;
        node.billing_hold.uncertain = [outcome.worstInput, outcome.worstOutput];
      }
      let current;
      try { current = authorizeTree(policy, root); }
      catch (error) {
        finishNode(root, node.id, attempt.attempt_id, { input_tokens: outcome.input_tokens,
          output_tokens: outcome.output_tokens, error: '授权已撤销' }, Date.now());
        save?.(root);
        throw error;
      }
      const cap = restrictLimits(policy, root);
      if (outcome.decision?.type === 'delegate') {
        const tasks = outcome.decision.tasks;
        // Tool availability alone does not authorize the model's target IDs.
        // Reject the entire batch before adding any child to the tree.
        if (tasks.some(task => !policy.canDelegate(settled.profiles, node.agent_id, task.agent_id)
          || !policy.canDelegate(current, node.agent_id, task.agent_id))) {
          outcome.error = '子任务未获得委托授权';
        } else if (tasks.length > delegationCapacity(root, node)) {
          outcome.error = '委托超出剩余节点或调用预算';
        } else {
          // Never enlarge a running discussion after a later policy change.
          const used = root.nodes.length - 1;
          const { allowed, pending } = discussionAllocation(cap, used, tasks.length);
          if (pending) {
            (root.expansion_requests ??= []).push({
              id: randomUUID(), node_id: node.id, status: 'pending', scope: 'assistants',
              current_limit: cap, requested_limit: used + tasks.length,
              tasks: tasks.slice(allowed), created_at: Date.now(),
            });
            if (allowed) outcome.decision.tasks = tasks.slice(0, allowed);
            else outcome.error = '讨论人数已达上限，已记录扩权申请';
          }
        }
      }
      finishNode(root, node.id, attempt.attempt_id, outcome, Date.now());
      save?.(root);
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    if (root.finished_at === undefined) {
      stop();
      if (shutdown?.aborted) interruptRoot(root, Date.now());
      else cancelRoot(root, Date.now());
      save?.(root);
    }
  }
  return root;
}
