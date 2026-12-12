import { setTimeout as delay } from "node:timers/promises";
import { Scheduler } from "./scheduler.mjs";
import { Worker } from "./worker.mjs";
import { RunService } from "./run-service.mjs";

export function startRuntime({ store, project, routes, slots = 2, pollMs = 2000, idleMs = 200,
  maxRunMs = 600_000, pageSize = 100, retentionMs = 7 * 86400_000, reconciliationMs = 30_000,
  onError = () => {}, onBlocked, onLog, limits, fault, refTimers = false }) {
  if (!Number.isSafeInteger(slots) || slots < 1) throw new TypeError("slots must be a positive integer");
  const scheduler = new Scheduler({ store, project, routes, maxRunMs, pageSize, onBlocked });
  const workers = Array.from({ length: slots }, () => new Worker({ store, project, routes, limits, fault, onLog }));
  const service = new RunService(store, (id, reason) => {
    for (const worker of workers) worker.interrupt(id, reason);
  });
  const stopping = new AbortController();
  let dispatchPaused = false;
  const interval = async (action, tickMs) => {
    while (!stopping.signal.aborted) {
      try {
        if (await action()) continue;
      } catch (error) {
        onError(error);
      }
      await delay(tickMs, undefined, { signal: stopping.signal, ref: refTimers }).catch(error => {
        if (error.name !== "AbortError") throw error;
      });
    }
  };
  const scheduled = [
    interval(() => scheduler.reconcile(), reconciliationMs),
    interval(async () => { if (!dispatchPaused) await scheduler.scan(); }, pollMs),
    interval(() => store.purgeCheckpoints(retentionMs), 3600_000),
  ];
  const running = workers.map(worker => interval(() => worker.once(), idleMs));
  return {
    service,
    pauseDispatch: () => { dispatchPaused = true; },
    resumeDispatch: () => { dispatchPaused = false; },
    drain: async () => {
      stopping.abort();
      await Promise.all([...scheduled, ...running]);
    },
  };
}
