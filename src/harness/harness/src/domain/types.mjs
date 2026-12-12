import crypto from 'node:crypto';

export const ALLOWED_V1_TOOLS = Object.freeze([
  'read_input',
  'write_draft',
  'ask_user',
  'finish',
]);

export const ALLOWED_V1_TOOL_SET = new Set(ALLOWED_V1_TOOLS);

export const ROUTE_POLICIES = Object.freeze(['internal_only', 'cloud_allowed']);

export const DEFAULT_LIMITS = Object.freeze({
  maxTurns: 12,
  callTimeoutMs: 60_000,
  totalDeadlineMs: 10 * 60_000,
  maxOutputBytes: 256 * 1024,
  maxInputReadBytes: 512 * 1024,
  maxDraftFiles: 16,
  defaultBudget: Object.freeze({
    max_input_tokens: 120_000,
    max_output_tokens: 32_000,
    max_output_tokens_per_turn: 8_192,
    max_cost_usd: null,
  }),
});

export const ERROR_CODES = Object.freeze({
  UNAUTHORIZED: { code: 'UNAUTHORIZED', status: 401 },
  FORBIDDEN: { code: 'FORBIDDEN', status: 403 },
  APPROVAL_DENIED: { code: 'APPROVAL_DENIED', status: 403 },
  APPROVAL_OUTCOME_UNKNOWN: { code: 'APPROVAL_OUTCOME_UNKNOWN', status: 409 },
  ROUTE_POLICY_VIOLATION: { code: 'ROUTE_POLICY_VIOLATION', status: 403 },
  NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  ALREADY_CLAIMED: { code: 'ALREADY_CLAIMED', status: 409 },
  STALE_REV: { code: 'STALE_REV', status: 409 },
  STALE_STEP: { code: 'STALE_STEP', status: 409 },
  KEY_REUSED: { code: 'KEY_REUSED', status: 409 },
  EDIT_CONFLICT: { code: 'EDIT_CONFLICT', status: 409 },
  CONFLICT: { code: 'CONFLICT', status: 409 },
  VALIDATION_ERROR: { code: 'VALIDATION_ERROR', status: 422 },
  CHECKSUM_MISMATCH: { code: 'CHECKSUM_MISMATCH', status: 422 },
  UNSUPPORTED_CAPABILITY: { code: 'UNSUPPORTED_CAPABILITY', status: 422 },
  BUDGET_EXCEEDED: { code: 'BUDGET_EXCEEDED', status: 422 },
  OUTPUT_TOO_LARGE: { code: 'OUTPUT_TOO_LARGE', status: 422 },
  RATE_LIMITED: { code: 'RATE_LIMITED', status: 429 },
  UPSTREAM_UNAVAILABLE: { code: 'UPSTREAM_UNAVAILABLE', status: 503 },
  TIMEOUT: { code: 'TIMEOUT', status: 504 },
  CANCELLED: { code: 'CANCELLED', status: 499 },
  INTERNAL_ERROR: { code: 'INTERNAL_ERROR', status: 500 },
});

export class HarnessError extends Error {
  constructor(codeOrSpec, message, options = {}) {
    const spec =
      typeof codeOrSpec === 'string'
        ? ERROR_CODES[codeOrSpec] || { code: codeOrSpec, status: options.status || 500 }
        : codeOrSpec || ERROR_CODES.INTERNAL_ERROR;
    super(message || spec.code);
    this.name = 'HarnessError';
    this.code = spec.code;
    this.status = options.status ?? spec.status ?? 500;
    this.details = options.details ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.retryable =
      options.retryable ?? (this.status === 429 || this.status === 503 || this.status === 504);
    this.requestId = options.requestId ?? null;
    if (options.cause) this.cause = options.cause;
  }

  toHttpPayload(requestId) {
    const payload = {
      code: this.code,
      message: this.message,
      request_id: requestId || this.requestId || crypto.randomUUID(),
    };
    if (this.details && typeof this.details === 'object') {
      payload.details = this.details;
    }
    return payload;
  }
}

export function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRunInput(input) {
  if (!input || typeof input !== 'object') {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'RunInput must be an object');
  }
  const requiredStrings = ['project_id', 'task_id', 'owner_id', 'agent_id', 'route_id'];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(input[field])) {
      throw new HarnessError(
        ERROR_CODES.VALIDATION_ERROR,
        `RunInput.${field} must be a non-empty string`,
        { details: { field } }
      );
    }
  }
  const specRev = Number(input.spec_rev);
  if (!Number.isInteger(specRev) || specRev < 1) {
    throw new HarnessError(
      ERROR_CODES.VALIDATION_ERROR,
      'RunInput.spec_rev must be a positive integer',
      { details: { field: 'spec_rev' } }
    );
  }
  if (!isNonEmptyString(input.acceptance_criteria)) {
    throw new HarnessError(
      ERROR_CODES.VALIDATION_ERROR,
      'RunInput.acceptance_criteria must be a non-empty string',
      { details: { field: 'acceptance_criteria' } }
    );
  }
  const manifest = Array.isArray(input.input_manifest) ? input.input_manifest : [];
  const normalizedManifest = manifest.map((item, idx) => {
    if (!item || typeof item !== 'object' || !isNonEmptyString(item.version_id)) {
      throw new HarnessError(
        ERROR_CODES.VALIDATION_ERROR,
        `RunInput.input_manifest[${idx}].version_id is required`,
        { details: { field: `input_manifest[${idx}].version_id` } }
      );
    }
    return Object.freeze({
      version_id: item.version_id.trim(),
      file_id: isNonEmptyString(item.file_id) ? item.file_id.trim() : null,
      project_id: isNonEmptyString(item.project_id)
        ? item.project_id.trim()
        : input.project_id.trim(),
      name: isNonEmptyString(item.name) ? item.name.trim() : item.version_id.trim(),
      version_no: Number.isInteger(item.version_no) ? item.version_no : null,
      category: isNonEmptyString(item.category) ? item.category.trim() : null,
      sha256: isNonEmptyString(item.sha256) ? item.sha256.trim() : null,
      size: Number.isInteger(item.size) && item.size >= 0 ? item.size : null,
    });
  });

  const routePolicy = input.route_policy || 'internal_only';
  if (!ROUTE_POLICIES.includes(routePolicy)) {
    throw new HarnessError(
      ERROR_CODES.VALIDATION_ERROR,
      `RunInput.route_policy must be one of: ${ROUTE_POLICIES.join(', ')}`,
      { details: { field: 'route_policy' } }
    );
  }

  const allowedTools = Array.isArray(input.allowed_tools)
    ? input.allowed_tools.map((t) => String(t).trim()).filter(Boolean)
    : [...ALLOWED_V1_TOOLS];

  const approvalMode = input.approval_mode ?? input.policy?.approval_mode ?? 'auto';
  if (!['auto', 'approve'].includes(approvalMode)) {
    throw new HarnessError(
      ERROR_CODES.VALIDATION_ERROR,
      'RunInput.approval_mode must be auto or approve',
      { details: { field: 'approval_mode' } }
    );
  }
  const rawApprovalTools = input.approval_required_tools ?? input.policy?.approval_required_tools;
  const approvalRequiredTools = Array.isArray(rawApprovalTools)
    ? [...new Set(rawApprovalTools.map((t) => String(t).trim()).filter(Boolean))]
    : [];

  const budget = {
    ...DEFAULT_LIMITS.defaultBudget,
    ...(input.budget && typeof input.budget === 'object' ? input.budget : {}),
  };

  return {
    run_id: isNonEmptyString(input.run_id) ? input.run_id.trim() : null,
    project_id: input.project_id.trim(),
    task_id: input.task_id.trim(),
    spec_rev: specRev,
    task_rev:
      Number.isInteger(input.task_rev) && input.task_rev >= 1 ? input.task_rev : specRev,
    owner_id: input.owner_id.trim(),
    agent_id: input.agent_id.trim(),
    route_id: input.route_id.trim(),
    route_policy: routePolicy,
    data_classification: isNonEmptyString(input.data_classification)
      ? input.data_classification.trim()
      : 'internal',
    title: isNonEmptyString(input.title) ? input.title.trim() : input.task_id.trim(),
    goal: typeof input.goal === 'string' ? input.goal.trim() : '',
    acceptance_criteria: input.acceptance_criteria.trim(),
    input_manifest: Object.freeze(normalizedManifest),
    allowed_tools: Object.freeze(allowedTools),
    approval_mode: approvalMode,
    approval_required_tools: Object.freeze(approvalRequiredTools),
    budget: Object.freeze(budget),
    deadline_at: input.deadline_at || null,
  };
}

export function validateRunResult(result) {
  if (!result || typeof result !== 'object') {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'RunResult must be an object');
  }
  if (!isNonEmptyString(result.summary)) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'RunResult.summary must be non-empty');
  }
  if (!Array.isArray(result.artifacts)) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'RunResult.artifacts must be an array');
  }
  const artifacts = result.artifacts.map((art, idx) => {
    if (!art || typeof art !== 'object' || !isNonEmptyString(art.filename)) {
      throw new HarnessError(
        ERROR_CODES.VALIDATION_ERROR,
        `RunResult.artifacts[${idx}].filename is required`
      );
    }
    const contentBuf = Buffer.isBuffer(art.content)
      ? art.content
      : Buffer.from(String(art.content ?? ''), 'utf8');
    return {
      logical_key: isNonEmptyString(art.logical_key)
        ? art.logical_key.trim()
        : `artifact-${idx + 1}`,
      filename: art.filename.trim(),
      mime_type: isNonEmptyString(art.mime_type) ? art.mime_type.trim() : 'text/markdown',
      category: isNonEmptyString(art.category) ? art.category.trim() : '任务交付',
      content: contentBuf,
      size: contentBuf.length,
      sha256: art.sha256 || sha256Hex(contentBuf),
    };
  });

  const usageObj = result.usage && typeof result.usage === 'object' ? result.usage : {};
  const inputTokens = Number.isFinite(usageObj.input_tokens) ? usageObj.input_tokens : 0;
  const outputTokens = Number.isFinite(usageObj.output_tokens) ? usageObj.output_tokens : 0;
  const costUsd =
    usageObj.cost_usd === null || usageObj.cost_usd === undefined
      ? null
      : Number.isFinite(usageObj.cost_usd)
        ? usageObj.cost_usd
        : null;

  const changes = Array.isArray(result.changes)
    ? result.changes.filter(isNonEmptyString).map((item) => item.trim()).slice(0, 32)
    : undefined;
  const checks = Array.isArray(result.checks)
    ? result.checks
      .filter((item) => item && typeof item === 'object' && isNonEmptyString(item.name) && typeof item.passed === 'boolean')
      .map((item) => ({
        name: item.name.trim(),
        passed: item.passed,
        ...(isNonEmptyString(item.details) ? { details: item.details.trim() } : {}),
      }))
      .slice(0, 32)
    : undefined;

  return {
    summary: result.summary.trim(),
    artifacts,
    ...(changes !== undefined ? { changes } : {}),
    ...(checks !== undefined ? { checks } : {}),
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens:
        Number.isFinite(usageObj.total_tokens)
          ? usageObj.total_tokens
          : inputTokens + outputTokens,
      cost_usd: costUsd,
      cost_status: costUsd === null ? 'unknown' : 'known',
    },
  };
}
