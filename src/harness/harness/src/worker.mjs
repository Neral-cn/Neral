import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { runResult, RunError, transition } from "./domain/run.mjs";
import { operationKey, writeOperation } from "./operations.mjs";
import { createSafeLogRecord, redactText } from "./security/redaction.mjs";

const defaults = {
  workerLeaseMs: 30_000, heartbeatMs: 10_000, modelTimeoutMs: 60_000,
  requestTimeoutMs: 15_000, maxRounds: 12, inputTokens: 50_000, outputTokens: 12_000,
  singleOutputTokens: 4_000, maxBytes: 4 * 1024 * 1024,
  retryDelays: [2000, 10_000, 60_000], maxRevokeAttempts: 5,
};
const codeOf = error => typeof error?.code === "string" && /^[a-z0-9_]{1,64}$/i.test(error.code)
  ? error.code : "execution_failed";
const retryable = error => {
  if (!error || error.retryable === false || error.definitive === true) return false;
  if (error.retryable === true) return true;
  return error.status === 429 || error.status >= 500 ||
    ["TIMEOUT", "RATE_LIMITED", "UPSTREAM_UNAVAILABLE", "request_timeout", "model_timeout",
      "ECONNRESET", "ETIMEDOUT", "EPIPE", "EBUSY", "EPERM"].includes(error.code);
};
const safeErrorDescriptions = {
  TIMEOUT: "Model or tool execution timed out",
  model_timeout: "Model call timed out",
  request_timeout: "Upstream request timed out",
  deadline_exceeded: "Run deadline exceeded",
  RATE_LIMITED: "Model endpoint rate limited",
  UPSTREAM_UNAVAILABLE: "Upstream service temporarily unavailable",
  NOT_FOUND: "Requested file version or resource was not found",
  version_not_found: "Requested file version was not found",
  FORBIDDEN: "Access denied",
  version_denied: "File version access denied",
  APPROVAL_DENIED: "User denied approval for operation",
  APPROVAL_OUTCOME_UNKNOWN: "已批准操作的结果待核对，请先确认操作是否已经执行。",
  UNAUTHORIZED: "Authentication failed",
  BUDGET_EXCEEDED: "Run token or turn budget exhausted",
  budget_exceeded: "Run token or turn budget exhausted",
  OUTPUT_TOO_LARGE: "Output exceeded configured byte limit",
  ROUTE_DENIED: "Model route denied by policy",
  ROUTE_POLICY_VIOLATION: "Model route violated route policy",
  UNSUPPORTED_CAPABILITY: "Model route lacks required capability",
  cancelled_by_user: "Cancelled by user",
  project_assignment_changed: "Task specification or assignment changed",
  project_lease_lost: "Project task lease was lost",
  receipt_unknown: "External project write receipt needs verification",
};
function errorDetailOf(error, code, canRetry) {
  const fallback = Object.hasOwn(safeErrorDescriptions, code) ? safeErrorDescriptions[code] : "Task execution failed";
  return {
    code,
    retryable: Boolean(canRetry),
    status: Number.isInteger(error?.status) ? error.status : null,
    message: redactText(fallback),
    ...(Number.isFinite(error?.retryAfterMs) ? { retry_after_ms: error.retryAfterMs } : {}),
  };
}
const permanentRevocation = error => error.definitive === true || [403, 404].includes(error.status) ||
  ["task_not_found", "project_not_found", "NOT_FOUND", "assignment_missing"].includes(error.code);
const uploadMissing = error => error.code === "upload_not_found" && (error.status === 404 || error.definitive === true);
const requireId = key => receipt => {
  if (typeof receipt?.[key] !== "string" || !receipt[key]) throw new RunError("invalid_receipt", 502);
};

function withAbort(signal, fn) {
  signal.throwIfAborted();
  const waiting = new AbortController();
  return Promise.race([
    Promise.resolve().then(() => { signal.throwIfAborted(); return fn(); }),
    once(signal, "abort", { signal: waiting.signal }).then(() => { throw signal.reason; }),
  ]).finally(() => waiting.abort());
}

export class Worker {
  constructor({ store, project, routes, fault, limits = {}, jitter = Math.random, onLog }) {
    Object.assign(this, { store, project, routes, fault, jitter, onLog });
    this.limits = { ...defaults, ...limits };
    if (this.limits.heartbeatMs <= 0 || this.limits.workerLeaseMs <= this.limits.heartbeatMs) {
      throw new TypeError("workerLeaseMs must exceed heartbeatMs");
    }
    if (!Number.isSafeInteger(this.limits.maxRevokeAttempts) || this.limits.maxRevokeAttempts < 1) {
      throw new TypeError("maxRevokeAttempts must be a positive integer");
    }
    this.running = new Map();
  }

  interrupt(id, reason) {
    this.running.get(id)?.abort(reason);
  }

  async once() {
    const run = await this.store.leaseNext(this.limits.workerLeaseMs);
    if (!run) return false;
    const controller = new AbortController();
    this.running.set(run.id, controller);
    const execution = new Execution(this, run, controller);
    try {
      await execution.execute();
    } finally {
      this.running.delete(run.id);
    }
    return true;
  }
}

class Execution {
  constructor(worker, run, controller) {
    const { store, project, routes, fault, jitter, limits, onLog } = worker;
    Object.assign(this, { store, project, routes, fault, jitter, limits, onLog, run, controller });
    this.guard = { fence: run.worker_fence };
    this.lease = null;
    this.startedAt = performance.now();
  }

  log(stage, extra = {}) {
    if (!this.onLog) return;
    try {
      this.onLog(createSafeLogRecord({
        timestamp: new Date().toISOString(),
        run_id: this.run.id,
        project_id: this.run.project_id,
        task_id: this.run.task_id,
        route_id: this.run.route_id,
        stage,
        ...extra,
      }));
    } catch {
      // Structured logging must never disrupt run execution.
    }
  }

  mutate(fn, permitStop = false) {
    return this.store.mutate(this.run.id, { ...this.guard, permitStop }, fn);
  }

  context(cleanup = false) {
    const timeout = AbortSignal.timeout(this.limits.requestTimeoutMs);
    return {
      runId: this.run.id, input: structuredClone(this.run.input), workerFence: this.run.worker_fence,
      lease: this.lease && structuredClone(this.lease),
      signal: cleanup ? timeout : AbortSignal.any([timeout, this.controller.signal]),
    };
  }

  async remote(ctx, method, ...args) {
    try {
      return await withAbort(ctx.signal, () => this.project[method](ctx, ...args));
    } catch (error) {
      if (error.name === "TimeoutError") throw new RunError("request_timeout", 503);
      throw error;
    }
  }

  write(name, logicalKey, payload, { cleanup = false, validate, replaySafe, beforeSend } = {}) {
    return writeOperation({
      mutate: fn => this.mutate(fn, cleanup), run: this.run,
      project: { lookupReceipt: this.project.lookupReceipt && ((ctx, kind) => this.remote(ctx, "lookupReceipt", kind)) },
      context: () => this.context(cleanup), name, logicalKey, payload, fault: this.fault,
      validate, replaySafe: replaySafe ?? (this.project.replaySafe?.[name] === true), beforeSend,
      invoke: async (ctx, body) => {
        await this.mutate(() => {}, cleanup);
        return this.remote(ctx, name, body);
      },
    });
  }

  async renew() {
    const current = await this.mutate((run, tx) => { run.lease_until = tx.now + this.limits.workerLeaseMs; }, true);
    if (current.runtime.stop) this.controller.abort(new RunError("run_stopping"));
    if (current.deadline <= current.updated_at) this.controller.abort(new RunError("deadline_exceeded"));
    if (this.lease && !this.controller.signal.aborted) {
      this.renewals = (this.renewals ?? 0) + 1;
      const receipt = await this.write("heartbeat", "heartbeat:" + this.run.worker_fence + ":" + this.renewals, {}, {
        validate: value => {
          if (value?.lease_id !== this.lease.lease_id || value.fence !== this.lease.fence ||
              value.task_rev !== this.run.spec_rev || !Number.isFinite(Date.parse(value.expires_at))) {
            throw new RunError("invalid_project_lease", 502);
          }
        },
      });
      this.lease = receipt;
      await this.mutate(run => {
        run.runtime.project_lease = receipt;
        run.runtime.command_rev = receipt.command_rev ?? run.runtime.command_rev;
      });
    }
  }

  async execute() {
    let renewing = false;
    const tick = setInterval(async () => {
      if (renewing) return;
      renewing = true;
      try {
        await this.renew();
      } catch (error) {
        this.controller.abort(error);
      } finally {
        renewing = false;
      }
    }, this.limits.heartbeatMs).unref();
    try {
      this.log("run_started", { step_no: this.run.step });
      if (this.run.runtime.stop) {
        await this.stop();
      } else {
        await this.perform();
      }
    } catch (error) {
      try {
        await this.handle(error);
      } catch (failure) {
        if (failure.code !== "worker_lease_lost") throw failure;
      }
    } finally {
      clearInterval(tick);
    }
  }

  async perform() {
    const recovered = await this.findSubmission();
    if (recovered) return this.succeed(recovered);
    const route = this.routes.get(this.run.route_id);
    if (!route || !await route.allows(this.run.input)) throw new RunError("route_denied");
    const claimKey = "claim:" + this.run.worker_fence;
    await this.reconcileClaim(claimKey);
    this.lease = await this.write("claim", claimKey, {}, { validate: receipt => this.validateClaim(receipt) });
    await this.mutate((run, tx) => {
      run.runtime.project_lease = this.lease;
      run.runtime.command_rev = this.lease.command_rev ?? run.input.command_rev;
      return tx.event("project_claimed", { fence: this.lease.fence });
    });
    if (!this.run.runtime.summary && !(await this.model(route.run))) return;
    await this.deliver();
  }

  validateClaim(receipt) {
    requireId("lease_id")(receipt);
    if (receipt.task_rev !== this.run.spec_rev || !Number.isSafeInteger(receipt.fence) || receipt.fence < 1 ||
        !Number.isFinite(Date.parse(receipt.expires_at))) throw new RunError("invalid_project_lease", 502);
  }

  async reconcileClaim(claimKey) {
    const priorKey = this.run.runtime.lastUncertainClaimKey;
    if (!this.project.lookupReceipt || !priorKey || priorKey === claimKey) return;
    const previous = await this.mutate((_run, tx) => tx.call(priorKey));
    if (!previous) throw new RunError("receipt_unknown");
    const lookup = await this.remote({
      ...this.context(), workerFence: Number(priorKey.slice("claim:".length)),
      operationKey: previous.operation_key, signature: previous.signature,
    }, "lookupReceipt", "claim");
    if (lookup.status === "found") this.validateClaim(lookup.receipt);
    else if (lookup.status !== "absent") throw new RunError("receipt_unknown");
    await this.mutate(async (run, tx) => {
      await tx.putCall({ ...previous, state: lookup.status === "found" ? "succeeded" : "failed", receipt: lookup.receipt });
      if (lookup.status === "found") run.runtime.project_lease = lookup.receipt;
      delete run.runtime.lastUncertainClaimKey;
    });
  }

  async findSubmission() {
    const previous = await this.mutate((_run, tx) => tx.call("submit"), true);
    if (!previous || previous.state === "intent" || previous.state === "failed") return null;
    if (previous.state === "succeeded") return previous.receipt;
    if (!this.project.lookupReceipt) return null;
    const lookup = await this.remote({
      ...this.context(true), operationKey: operationKey(this.run, "submit"), signature: previous.signature,
    }, "lookupReceipt", "submit");
    return lookup.status === "found" ? lookup.receipt : null;
  }

  async checkBoth() {
    await this.mutate(() => {});
    await this.remote(this.context(), "validate");
    this.controller.signal.throwIfAborted();
  }

  async model(runModel) {
    const { limits, controller } = this;
    const modelStarted = performance.now();
    const { deadline, updated_at } = await this.mutate(() => {});
    const modelAbort = new AbortController();
    let callTimer;
    const signal = AbortSignal.any([
      controller.signal, modelAbort.signal, AbortSignal.timeout(Math.max(1, deadline - updated_at)),
    ]);
    const initial = await this.mutate(async (_run, tx) => ({
      savedCheckpoint: await tx.checkpoint(), answer: await tx.answer(),
    }));
    const conversationHistory = !initial.savedCheckpoint && this.store.conversations
      ? await this.store.conversations.latest(this.run.project_id, this.run.owner_id)
      : undefined;
    const checkpoint = value => this.mutate(async (_run, tx) => {
      signal.throwIfAborted();
      if (JSON.stringify(value)?.length > 512 * 1024) throw new RunError("checkpoint_too_large", 422);
      await tx.step("checkpoint", {}, value);
      await tx.clearAnswer();
    });
    const reserveBudget = ({ inputTokens } = {}) => this.mutate(async (run, tx) => {
      signal.throwIfAborted();
      const usage = run.runtime.usage ??= { rounds: 0, input_tokens: 0, output_tokens: 0 };
      const output = Math.min(limits.singleOutputTokens, limits.outputTokens - usage.output_tokens);
      const remaining = limits.inputTokens - usage.input_tokens;
      const input = inputTokens ?? Math.min(8192, remaining);
      if (usage.rounds >= limits.maxRounds || !Number.isSafeInteger(input) ||
          input <= 0 || input > remaining || output <= 0) throw new RunError("budget_exceeded");
      if (run.runtime.reservation) usage.unknown_rounds = (usage.unknown_rounds ?? 0) + 1;
      usage.rounds++;
      usage.input_tokens += input;
      usage.output_tokens += output;
      run.runtime.reservation = { input, output };
      await tx.event("round_reserved", { round: usage.rounds });
      return { inputTokens: input, outputTokens: output };
    });
    const reserveRound = async options => {
      const budget = await reserveBudget(options);
      clearTimeout(callTimer);
      signal.throwIfAborted();
      callTimer = setTimeout(() => modelAbort.abort(new RunError("model_timeout", 503)), limits.modelTimeoutMs).unref();
      return budget;
    };
    const settleBudget = ({ input_tokens, output_tokens }) => this.mutate(async (run, tx) => {
      signal.throwIfAborted();
      const { usage, reservation } = run.runtime;
      if (!reservation || ![input_tokens, output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new RunError("invalid_usage", 422);
      }
      if (input_tokens > reservation.input || output_tokens > reservation.output) throw new RunError("budget_exceeded");
      usage.input_tokens += input_tokens - reservation.input;
      usage.output_tokens += output_tokens - reservation.output;
      delete run.runtime.reservation;
      await tx.event("usage", { input_tokens, output_tokens });
    });
    const recordUsage = async usage => {
      await settleBudget(usage);
      clearTimeout(callTimer);
    };
    const closeUnreportedRound = async () => {
      await this.mutate(run => this.finishReservation(run));
      clearTimeout(callTimer);
    };
    let result;
    try {
      result = await withAbort(signal, () => runModel({
        input: structuredClone(this.run.input), signal, ...initial, conversationHistory,
        checkpoint, reserveRound, recordUsage, closeUnreportedRound,
        validateAccess: () => this.checkBoth(),
        recordPluginCall: (name, status) => this.mutate((_run, tx) => tx.event("plugin_tool", { name, status })),
        recordCodingTool: (name, status) => this.mutate((_run, tx) => tx.event("coding_tool", { name, status })),
        recordApproval: (name, status) => {
          this.log("approval_" + status, { event: name });
          return this.mutate((_run, tx) => tx.event("approval", { name, status }));
        },
        recordToolCall: record => {
          this.log("tool_call", {
            step_no: record.step_no, event: record.name,
            ...(record.is_error ? { error_code: record.result?.code ?? "TOOL_ERROR", retryable: record.result?.retryable === true } : { status: 200 }),
          });
        },
        writeDraft: async (key, artifact) => {
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) throw new RunError("invalid_draft_key", 422);
          signal.throwIfAborted();
          await this.checkBoth();
          const draft = runResult({ summary: "draft", artifacts: [artifact] }, limits.maxBytes).artifacts[0];
          return this.mutate(async (_run, tx) => {
            signal.throwIfAborted();
            const drafts = (await tx.artifacts(false)).filter(artifact => artifact.kind === "draft" && artifact.key !== "draft:" + key);
            if (drafts.length >= 8 || drafts.reduce((sum, artifact) => sum + artifact.size, draft.size) > limits.maxBytes) {
              throw new RunError("draft_budget_exceeded", 422);
            }
            await tx.artifact({ ...draft, key: "draft:" + key, kind: "draft" });
            return { key, sha256: draft.sha256 };
          });
        },
        readVersion: async versionId => {
          if (!this.run.input.input_manifest.some(v => v.version_id === versionId)) {
            throw new RunError("version_denied", 403);
          }
          signal.throwIfAborted();
          await this.checkBoth();
          const ctx = this.context();
          ctx.signal = AbortSignal.any([ctx.signal, signal]);
          const started = performance.now();
          const version = await this.remote(ctx, "readVersion", versionId);
          await this.mutate((_run, tx) => tx.event("input_read", { elapsed_ms: Math.round(performance.now() - started) }));
          return version;
        },
      }));
    } catch (error) {
      if (error.name === "TimeoutError") throw new RunError("deadline_exceeded");
      throw error;
    } finally {
      modelAbort.abort(new RunError("model_finished"));
      clearTimeout(callTimer);
    }
    if (result?.question !== undefined) {
      if (typeof result.question !== "string" || !result.question.trim() || result.question.length > 8000) {
        throw new RunError("invalid_question", 422);
      }
      await this.waitForUser(result.question, result.checkpoint, result.approval);
      return false;
    }
    const output = runResult(result, limits.maxBytes);
    await this.checkBoth();
    await this.mutate(async (run, tx) => {
      for (const artifact of output.artifacts) await tx.artifact(artifact);
      run.runtime.summary = output.summary;
      if (output.changes || output.checks) {
        run.runtime.delivery_meta = {
          ...(output.changes ? { changes: output.changes } : {}),
          ...(output.checks ? { checks: output.checks } : {}),
        };
      }
      delete run.runtime.pending_approval;
      this.finishReservation(run);
      await tx.step("model_finished", {
        artifacts: output.artifacts.length,
        ...(output.changes ? { changes: output.changes.length } : {}),
        ...(output.checks ? { checks: output.checks.length } : {}),
      });
      await tx.clearAnswer();
      await tx.event("model_finished", {
        elapsed_ms: Math.round(performance.now() - modelStarted), rounds: run.runtime.usage?.rounds ?? 0,
      });
    });
    return true;
  }

  async deliver() {
    const { summary, artifacts } = await this.mutate(async (run, tx) => ({
      summary: run.runtime.summary, artifacts: (await tx.artifacts()).filter(artifact => artifact.kind !== "draft"),
    }));
    const versions = [];
    for (const artifact of artifacts) {
      versions.push(artifact.version_id ?? await this.deliverArtifact(artifact));
    }
    await this.checkBoth();
    const receipt = await this.write("submit", "submit", { summary, file_version_ids: versions }, {
      validate: requireId("submission_id"),
    });
    return this.succeed(receipt);
  }

  async deliverArtifact(artifact) {
    const { key, name, size, sha256, bytes } = artifact;
    let generation = await this.mutate(run => run.runtime.upload_gen?.[key] ?? 1);
    while (true) {
      const prefix = generation === 1 ? key : key + ":upload:" + generation;
      const confirmKey = prefix + ":confirm";
      await this.checkBoth();
      const { upload_id, expires_at } = await this.write("beginUpload", prefix + ":begin", { name, size, sha256 }, {
        validate: requireId("upload_id"),
      });
      const checkExpiry = async lookupStatus => {
        // A replay-safe write with an unknown receipt can still recover a committed response.
        if (lookupStatus === "unknown") return;
        const now = await this.mutate((_run, tx) => tx.now);
        if (Date.parse(expires_at) <= now) {
          throw Object.assign(new RunError("upload_not_found", 404), { definitive: true });
        }
      };
      try {
        const confirmation = await this.mutate((_run, tx) => tx.call(confirmKey));
        if (!confirmation || !["sent", "unknown", "succeeded"].includes(confirmation.state)) {
          await this.checkBoth();
          await this.write("putArtifact", prefix + ":put", { upload_id, bytes, sha256 }, {
            beforeSend: checkExpiry,
            validate: receipt => { if (receipt?.sha256 !== sha256) throw new RunError("invalid_upload_receipt", 502); },
          });
        }
        await this.checkBoth();
        const { version_id } = await this.write("confirmVersion", confirmKey, { upload_id, sha256 }, {
          beforeSend: checkExpiry, validate: requireId("version_id"),
        });
        await this.fault?.("after_version_confirmed", { name: "confirmVersion" });
        await this.mutate((_run, tx) => tx.artifact({ ...artifact, upload_id, version_id }));
        return version_id;
      } catch (error) {
        if (!uploadMissing(error) || generation >= 3) throw error;
        generation = await this.mutate(run => {
          run.runtime.upload_gen ??= {};
          return run.runtime.upload_gen[key] = generation + 1;
        });
      }
    }
  }

  succeed(receipt) {
    requireId("submission_id")(receipt);
    return this.mutate(async (run, tx) => {
      const artifacts = await tx.artifacts();
      const delivery = artifacts.filter(artifact => artifact.kind !== "draft");
      const versionIds = receipt.file_version_ids ?? delivery.map(artifact => artifact.version_id);
      if (!Array.isArray(versionIds) || !versionIds.length ||
          versionIds.length !== delivery.length ||
          versionIds.some((id, index) => !id || id !== delivery[index].version_id)) {
        throw new RunError("invalid_submission_versions", 502);
      }
      run.runtime.delivery = {
        submission_id: receipt.submission_id,
        file_version_ids: versionIds,
        ...(run.runtime.summary ? { summary: run.runtime.summary } : {}),
        ...(run.runtime.delivery_meta ?? {}),
      };
      for (const { bytes, ...artifact } of artifacts) await tx.artifact(artifact);
      delete run.runtime.question;
      delete run.runtime.pending_approval;
      delete run.runtime.error;
      delete run.runtime.error_detail;
      delete run.runtime.summary;
      delete run.runtime.delivery_meta;
      await tx.step("submitted");
      transition(run, "succeeded");
      await tx.event("submitted", run.runtime.delivery);
      this.log("run_succeeded", {
        step_no: run.step, latency_ms: Math.round(performance.now() - this.startedAt),
        usage: run.runtime.usage, status: 200,
      });
    }, true);
  }

  waitForUser(question, checkpoint, approval) {
    return this.mutate(async (run, tx) => {
      if (JSON.stringify(checkpoint)?.length > 512 * 1024) throw new RunError("checkpoint_too_large", 422);
      run.runtime.question = question;
      if (approval) run.runtime.pending_approval = approval;
      else delete run.runtime.pending_approval;
      this.finishReservation(run);
      await tx.step("question", approval ? { approval } : {}, checkpoint);
      await tx.clearAnswer();
      transition(run, "waiting_user");
      await tx.event("waiting_user", approval ? { approval_tool: approval.name } : {});
      this.log("waiting_user", {
        step_no: run.step, event: approval ? "approval_required" : "ask_user",
        latency_ms: Math.round(performance.now() - this.startedAt),
      });
    });
  }

  finishReservation(run) {
    if (!run.runtime.reservation) return;
    run.runtime.usage.unknown_rounds = (run.runtime.usage.unknown_rounds ?? 0) + 1;
    delete run.runtime.reservation;
  }

  async handle(error) {
    if (error.code === "worker_lease_lost") return;
    const current = await this.mutate(() => {}, true);
    if (current.runtime.stop) return this.stop();

    const remaining = current.deadline - current.updated_at;
    if (remaining > 0 && error.code === "receipt_unknown") {
      return this.waitForUser("外部写入回执待核对。确认项目服务已可以查询后再恢复。");
    }
    const canRetry = retryable(error);
    if (canRetry) {
      const attempt = current.runtime.retries ?? 0;
      const backoff = this.backoff(attempt, error);
      if (attempt < this.limits.retryDelays.length && backoff < remaining) {
        return this.scheduleRetry(error, false, backoff);
      }
    }
    const finalCode = remaining <= 0 ? "deadline_exceeded" : codeOf(error);
    const detail = errorDetailOf(error, finalCode, canRetry && remaining > 0);
    await this.mutate(run => {
      run.runtime.stop ??= { state: "failed", code: finalCode, detail };
    }, true);
    await this.stop();
  }

  backoff(attempt, error) {
    const base = this.limits.retryDelays[Math.min(attempt, this.limits.retryDelays.length - 1)] ?? 1000;
    return Math.max(base + Math.floor(base * 0.2 * this.jitter()), Number(error.retryAfterMs) || 0);
  }

  scheduleRetry(error, stopping, backoff) {
    return this.mutate(async (run, tx) => {
      const attempt = stopping ? run.runtime.revoke_attempts - 1 : run.runtime.retries ?? 0;
      if (!stopping) run.runtime.retries = attempt + 1;
      const code = codeOf(error);
      run.runtime.error = code;
      run.runtime.error_detail = errorDetailOf(error, code, true);
      run.next_attempt_at = tx.now + (backoff ?? Math.max(1000, this.backoff(attempt, error)));
      if (stopping) run.next_attempt_at = Math.min(run.next_attempt_at, run.deadline);
      transition(run, "retry_wait");
      await tx.event(stopping ? "reconciliation_pending" : "retry_scheduled", {
        code: run.runtime.error, retryable: true, next_attempt_at: run.next_attempt_at,
        ...(Number.isFinite(error.retryAfterMs) ? { retry_after_ms: error.retryAfterMs } : {}),
      });
      if (error.status === 429 || error.status === 503) await tx.event("retry_http_" + error.status);
      this.log(stopping ? "reconciliation_pending" : "retry_scheduled", {
        step_no: run.step, error_code: code, retryable: true,
        status: Number.isInteger(error?.status) ? error.status : null,
        latency_ms: Math.round(performance.now() - this.startedAt),
      });
    }, true);
  }

  async stop() {
    const current = await this.mutate(run => {
      run.runtime.revoke_attempts = (run.runtime.revoke_attempts ?? 0) + 1;
    }, true);
    let receipt;
    if (current.runtime.revoke_attempts <= this.limits.maxRevokeAttempts) {
      try {
        // Revocation serializes with submission even when a claim never returned.
        receipt = await this.write("revoke", "revoke", {}, {
          cleanup: true, validate: value => {
            if (value?.revoked !== true) throw new RunError("invalid_revocation_receipt", 502);
          },
        });
      } catch (error) {
        if (error.code === "worker_lease_lost") throw error;
        const now = await this.mutate((_run, tx) => tx.now, true);
        if (!permanentRevocation(error) && now < current.deadline &&
            current.runtime.revoke_attempts < this.limits.maxRevokeAttempts) {
          return this.scheduleRetry(error, true);
        }
        await this.mutate((_run, tx) => tx.event("revocation_unconfirmed", { code: codeOf(error) }), true);
      }
    }
    const submission = receipt ? receipt.submission : await this.findSubmission().catch(error => {
      if (error.code === "worker_lease_lost") throw error;
      return null;
    });
    if (submission) return this.succeed(submission);

    if (current.runtime.stop.state === "failed" && this.project.reportBlocked) {
      const submit = await this.mutate((_run, tx) => tx.call("submit"), true);
      if (receipt || !submit || ["intent", "failed"].includes(submit.state)) {
        this.lease ??= current.runtime.project_lease;
        const code = current.runtime.stop.code;
        try {
          await this.write("reportBlocked", "reportBlocked", { reason: "Harness execution failed", code }, { cleanup: true });
        } catch (error) {
          if (error.code === "worker_lease_lost") throw error;
          await this.mutate((_run, tx) => tx.event("blocked_report_failed", { code: codeOf(error) }), true);
        }
      }
    }
    return this.mutate(async (run, tx) => {
      run.runtime.error = run.runtime.stop.code;
      run.runtime.error_detail = run.runtime.stop.detail ?? errorDetailOf(null, run.runtime.stop.code, false);
      delete run.runtime.question;
      delete run.runtime.pending_approval;
      this.finishReservation(run);
      for (const artifact of await tx.artifacts()) {
        await tx.artifact({ ...artifact, sealed: true });
      }
      await tx.clearAnswer();
      transition(run, run.runtime.stop.state);
      await tx.event(run.state, {
        code: run.runtime.error,
        retryable: run.runtime.error_detail.retryable,
      });
      this.log("run_" + run.state, {
        step_no: run.step, error_code: run.runtime.error,
        retryable: run.runtime.error_detail.retryable,
        status: run.runtime.error_detail.status,
        usage: run.runtime.usage,
        latency_ms: Math.round(performance.now() - this.startedAt),
      });
    }, true);
  }
}

export async function runWorkerLoop(worker, signal, idleMs = 200) {
  while (!signal.aborted) {
    if (!await worker.once()) {
      await delay(idleMs, undefined, { signal }).catch(error => {
        if (error.name !== "AbortError") throw error;
      });
    }
  }
}
