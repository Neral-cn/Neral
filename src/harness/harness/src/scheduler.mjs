import { active, runInput, RunError, transition } from "./domain/run.mjs";

export class Scheduler {
  constructor({ store, project, routes, maxRunMs = 600_000, pageSize = 100, onBlocked = () => {} }) {
    Object.assign(this, { store, project, routes, maxRunMs, pageSize, onBlocked });
  }

  async scan() {
    const projects = await this.project.listProjects();
    for (const projectId of projects) {
      try {
        await this.scanProject(projectId);
      } catch (error) {
        this.onBlocked({ project_id: projectId, code: error.code ?? "scan_failed" });
      }
    }
  }

  async scanProject(projectId) {
    let cursor;
    const seen = new Set();
    do {
      const page = await this.project.listReady(projectId, { cursor, limit: this.pageSize });
      for (const task of page.items) {
        if (task.state !== "ready" || task.executor !== "harness") continue;
        try {
          if (task.project_id !== projectId || task.dependencies_satisfied !== true ||
              task.assignment_valid !== true) throw new RunError("ineligible_assignment");
          const route = this.routes.get(task.route_id);
          const snapshot = route?.attach?.(task) ?? task;
          if (!route || !await route.allows(snapshot)) throw new RunError("route_denied");
          await this.store.enqueue(runInput(snapshot, task.route_id), this.maxRunMs);
        } catch (error) {
          if (!(error instanceof RunError)) throw error;
          this.onBlocked({ project_id: projectId, task_id: task.task_id, code: error.code });
        }
      }
      cursor = page.nextCursor;
      if (cursor != null && seen.has(cursor)) throw new RunError("pagination_stalled");
      seen.add(cursor);
    } while (cursor != null);
  }

  async reconcile() {
    if (!this.project.inspect) return;
    let cursor = "";
    while (true) {
      const batch = await this.store.activeAfter(cursor, this.pageSize);
      if (!batch.length) return;
      for (const run of batch) {
        if (run.runtime.stop) continue;
        try {
          await this.project.inspect({
            runId: run.id, input: run.input, signal: AbortSignal.timeout(5000),
          });
        } catch (error) {
          if (!["project_assignment_changed", "project_not_found", "task_not_found"].includes(error.code) &&
              !(error.code === "NOT_FOUND" && error.definitive === true)) continue;
          await this.store.mutate(run.id, {}, async (current, tx) => {
            if (!active.includes(current.state) || current.runtime.stop) return;
            current.runtime.stop = { state: "failed", code: error.code };
            if (current.state === "waiting_user") transition(current, "queued");
            current.next_attempt_at = tx.now;
            await tx.event("assignment_invalidated", { code: error.code });
          });
        }
      }
      cursor = batch.at(-1).id;
    }
  }
}
