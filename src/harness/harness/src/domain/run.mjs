import { createHash } from "node:crypto";

export const active = ["queued", "executing", "waiting_user", "retry_wait"];
const transitions = {
  queued: new Set(["executing"]),
  executing: new Set(["waiting_user", "retry_wait", "succeeded", "failed", "cancelled"]),
  waiting_user: new Set(["queued"]),
  retry_wait: new Set(["executing"]),
};

export class RunError extends Error {
  constructor(code, status = 409, options = {}) {
    super(code, options);
    this.code = code;
    this.status = status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function transition(run, state) {
  if (run.state === state) return;
  if (!transitions[run.state]?.has(state)) throw new RunError("invalid_transition");
  run.state = state;
  if (state !== "executing") run.lease_until = 0;
}

export function hash(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function fingerprint(input) {
  return hash(JSON.stringify(input, (_key, value) => {
    if (!value || Array.isArray(value) || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  }));
}

const hasText = value => typeof value === "string" && value.trim().length > 0;

/**
 * @typedef {object} RunInput
 * @property {string} project_id
 * @property {string} task_id
 * @property {number} task_rev
 * @property {string} dispatch_key
 * @property {string} owner_id
 * @property {string} agent_id
 * @property {string} title
 * @property {string} goal
 * @property {string} acceptance
 * @property {string} route_id
 * @property {Array<{project_id: string, version_id: string, name?: string, version?: number}>} input_manifest
 * @property {string[]} required_tools
 * @property {number} [command_rev]
 * @property {number} [deadline]
 * @property {object} [policy]
 * @property {object} [budget]
 */

/** @returns {RunInput} */
export function runInput(task, routeId) {
  const {
    project_id, task_id, task_rev, dispatch_key, owner_id, agent_id, title, acceptance,
    input_manifest, command_rev, goal = "", deadline, policy, budget, required_tools = [], code,
  } = task;
  if (![project_id, task_id, dispatch_key, owner_id, agent_id, title, acceptance, routeId].every(hasText) ||
      !Number.isSafeInteger(task_rev) || task_rev < 1 ||
      !Array.isArray(input_manifest) ||
      input_manifest.some(v => v?.project_id !== project_id || !hasText(v.version_id)) ||
      new Set(input_manifest.map(v => v.version_id)).size !== input_manifest.length ||
      !Array.isArray(required_tools) || !required_tools.every(hasText) ||
      (deadline != null && !Number.isSafeInteger(deadline)) ||
      (code != null && (typeof code.repository_id !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(code.repository_id) ||
        typeof code.base_commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(code.base_commit)))) {
    throw new RunError("invalid_run_input", 422);
  }
  return {
    project_id, task_id, task_rev, dispatch_key, owner_id, agent_id, title, acceptance,
    input_manifest: structuredClone(input_manifest), route_id: routeId, command_rev, goal, deadline,
    policy: structuredClone(policy), required_tools: [...required_tools],
    ...(budget !== undefined && { budget: structuredClone(budget) }),
    ...(code != null && { code: { repository_id: code.repository_id, base_commit: code.base_commit } }),
  };
}

/**
 * @typedef {object} RunResult
 * @property {string} summary
 * @property {Array<{name: string, bytes: string | Uint8Array}>} artifacts
 * @property {{rounds: number, input_tokens: number, output_tokens: number, unknown_rounds?: number}} [usage]
 */

/** @param {RunResult} result */
export function runResult(result, maxBytes) {
  if (!hasText(result?.summary) || result.summary.length > 2000 ||
      !Array.isArray(result.artifacts) || result.artifacts.length === 0 ||
      result.artifacts.length > 8) throw new RunError("invalid_result", 422);
  let total = 0;
  const artifacts = result.artifacts.map((artifact, index) => {
    const { name, bytes } = artifact ?? {};
    if (!hasText(name) || name.length > 125 || /[\x00-\x1f/\\]/.test(name) ||
        !(typeof bytes === "string" || bytes instanceof Uint8Array)) {
      throw new RunError("invalid_artifact", 422);
    }
    const buffer = Buffer.from(bytes);
    total += buffer.length;
    if (!buffer.length || total > maxBytes) throw new RunError("output_too_large", 422);
    return { key: String(index), name, size: buffer.length, sha256: hash(buffer), bytes: buffer.toString("base64") };
  });
  const changes = Array.isArray(result.changes)
    ? result.changes.filter(hasText).map(item => item.trim().slice(0, 400)).slice(0, 32)
    : undefined;
  const checks = Array.isArray(result.checks)
    ? result.checks
      .filter(item => item && typeof item === "object" && hasText(item.name) && typeof item.passed === "boolean")
      .map(item => ({
        name: item.name.trim().slice(0, 120),
        passed: item.passed,
        ...(hasText(item.details) ? { details: item.details.trim().slice(0, 400) } : {}),
      }))
      .slice(0, 32)
    : undefined;
  return {
    summary: result.summary, artifacts,
    ...(changes !== undefined ? { changes } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };
}
