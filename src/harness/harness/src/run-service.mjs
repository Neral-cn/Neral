import { active, fingerprint, RunError, transition } from "./domain/run.mjs";

export function projectRun(run) {
  return {
    id: run.id, task_id: run.task_id, task_rev: run.spec_rev,
    state: run.state, step: run.step, route_id: run.route_id,
  };
}

export class RunService {
  constructor(store, interrupt = () => {}) {
    this.store = store;
    this.interrupt = interrupt;
  }

  async get(projectId, id) {
    const run = await this.store.get(projectId, id);
    if (!run) throw new RunError("run_not_found", 404);
    return projectRun(run);
  }

  async list(projectId, taskId) {
    return (await this.store.list(projectId, taskId)).map(projectRun);
  }

  async listMeta(projectId, taskId) {
    return (await this.store.list(projectId, taskId)).map(run => ({
      run: projectRun(run), owner_id: run.owner_id, agent_id: run.agent_id,
    }));
  }

  async detail(projectId, id) {
    const detail = await this.store.detail(projectId, id);
    if (!detail) throw new RunError("run_not_found", 404);
    const { run, steps, events, artifacts } = detail;
    const { question, pending_approval, error, error_detail, stop, delivery, usage } = run.runtime;
    return {
      run: projectRun(run), owner_id: run.owner_id, agent_id: run.agent_id,
      question,
      ...(pending_approval ? { pending_approval } : {}),
      error,
      ...(error_detail ? { error_detail } : {}),
      cancellation_pending: stop?.state === "cancelled" && active.includes(run.state),
      delivery, usage, steps, events, artifacts,
    };
  }

  async command(projectId, id, operation, payload, { actorId, idempotencyKey }, change) {
    let result;
    const key = idempotencyKey && 'api:' + fingerprint([actorId, operation, idempotencyKey]);
    const signature = fingerprint(payload);
    const run = await this.store.mutate(id, { projectId, skipUnchanged: true }, async (current, tx) => {
      const previous = key && await tx.call(key);
      if (previous) {
        if (previous.signature !== signature) throw new RunError('idempotency_conflict');
        result = previous.receipt;
        return;
      }
      await change(current, tx);
      if (key) await tx.putCall({
        logical_key: key, operation_key: fingerprint([id, key]), signature,
        state: 'succeeded', receipt: projectRun(current),
      });
    });
    return result ?? projectRun(run);
  }

  async resume(projectId, id, { expected_step, answer, ...command }) {
    if (!Number.isSafeInteger(expected_step) || expected_step < 0 ||
        typeof answer !== "string" || !answer.trim() || answer.length > 20_000) {
      throw new RunError("invalid_resume", 422);
    }
    return this.command(projectId, id, 'resume', { expected_step, answer }, command, async (current, tx) => {
      if (current.state !== "waiting_user" || current.step !== expected_step ||
          current.runtime.stop || current.deadline <= tx.now) {
        throw new RunError("step_conflict");
      }
      await tx.step("answer", {}, answer);
      delete current.runtime.question;
      delete current.runtime.pending_approval;
      current.next_attempt_at = tx.now;
      transition(current, "queued");
      await tx.event("resumed");
    });
  }

  async cancel(projectId, id, command = {}) {
    const run = await this.command(projectId, id, 'cancel', {}, command, async (current, tx) => {
      if (!active.includes(current.state) || current.runtime.stop?.state === "cancelled") return;
      current.runtime.stop = { state: "cancelled", code: "cancelled_by_user" };
      if (current.state === "waiting_user") transition(current, "queued");
      current.next_attempt_at = tx.now;
      await tx.event("cancel_requested");
    });
    if (active.includes(run.state)) this.interrupt(id, new RunError("run_stopping"));
    return run;
  }
}
