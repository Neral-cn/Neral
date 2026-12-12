import { availableParallelism, cpus, platform, totalmem } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Scheduler } from "../src/scheduler.mjs";
import { Worker } from "../src/worker.mjs";
import { openSQLite } from "../src/store/run-store.mjs";

function syntheticPort(projectCount, taskCount, memberCount) {
  const projects = Array.from({ length: projectCount }, (_, i) => "project-" + i);
  const operations = new Map();
  const submissions = new Map();
  return {
    submissions,
    replaySafe: { claim: true, beginUpload: true, putArtifact: true, confirmVersion: true, submit: true, revoke: true },
    listProjects: () => projects,
    listReady(projectId, { cursor = 0, limit }) {
      const end = Math.min(cursor + limit, taskCount);
      return {
        items: Array.from({ length: end - cursor }, (_, offset) => {
          const index = cursor + offset;
          return {
            project_id: projectId, task_id: "task-" + index, task_rev: 1,
            dispatch_key: "initial", owner_id: "member-" + (index % memberCount), agent_id: "agent-" + (index % memberCount),
            title: "合成调研任务", acceptance: "提交报告", input_manifest: [], executor: "harness", route_id: "synthetic",
            state: "ready", dependencies_satisfied: true, assignment_valid: true,
          };
        }),
        nextCursor: end < taskCount ? end : undefined,
      };
    },
    lookupReceipt: ({ operationKey }) => operations.has(operationKey)
      ? { status: "found", receipt: operations.get(operationKey) } : { status: "absent" },
    claim({ runId, workerFence, operationKey, input }) {
      const receipt = {
        lease_id: runId, task_rev: input.task_rev, fence: workerFence,
        expires_at: new Date(Date.now() + 30_000).toISOString(),
      };
      operations.set(operationKey, receipt);
      return receipt;
    },
    heartbeat: ({ lease }) => ({ ...lease, expires_at: new Date(Date.now() + 30_000).toISOString() }),
    validate() {},
    beginUpload: ctx => ({ upload_id: ctx.runId }),
    putArtifact: (_ctx, data) => ({ sha256: data.sha256 }),
    confirmVersion: ctx => ({ version_id: "v-" + ctx.runId }),
    submit(ctx, data) {
      const key = ctx.input.project_id + ":" + ctx.input.task_id;
      const receipt = submissions.get(key) ?? { submission_id: "s-" + ctx.runId, file_version_ids: data.file_version_ids };
      submissions.set(key, receipt);
      operations.set(ctx.operationKey, receipt);
      return receipt;
    },
    revoke: () => ({ revoked: true }),
  };
}

const p95 = values => [...values].sort((a, b) => a - b).at(Math.ceil(values.length * 0.95) - 1);

export async function pilotLoad({ projects = 20, tasks = 500, members = 50,
  slots = 2, sample = projects * tasks, filename = ":memory:" } = {}) {
  const store = await openSQLite(filename);
  try {
    const project = syntheticPort(projects, tasks, members);
    const queueWaitMs = [], readyWaitMs = [], modelMs = [];
    const routes = new Map([["synthetic", {
      allows: () => true,
      async run({ reserveRound, recordUsage }) {
        await reserveRound();
        const start = performance.now();
        await delay(1);
        modelMs.push(performance.now() - start);
        await recordUsage({ input_tokens: 5, output_tokens: 5 });
        return { summary: "合成交付", artifacts: [{ name: "result.md", bytes: "合成报告" }] };
      },
    }]]);
    const start = performance.now();
    const readyAt = Date.now();
    await new Scheduler({ store, project, routes, maxRunMs: 3600_000 }).scan();
    const discoveryMs = performance.now() - start;
    const queue = await store.metrics();
    const jobs = new Set();
    const observed = {
      ...project,
      async claim(ctx) {
        const run = await store.get(ctx.input.project_id, ctx.runId);
        if (!jobs.has(run.id)) {
          jobs.add(run.id);
          queueWaitMs.push(run.runtime.first_started_at - run.created_at);
          readyWaitMs.push(run.runtime.first_started_at - readyAt);
        }
        return project.claim(ctx);
      },
    };
    let remaining = sample;
    await Promise.all(Array.from({ length: slots }, async () => {
      const worker = new Worker({ store, project: observed, routes });
      while (remaining-- > 0 && await worker.once()) { /* Process the claimed task. */ }
    }));
    const final = await store.metrics();
    const events = await store.eventCounts();
    const byProject = Object.fromEntries(project.listProjects().map(id => [
      id, [...project.submissions.keys()].filter(key => key.startsWith(id + ":")).length,
    ]));
    return {
      members, projects, tasks_per_project: tasks, workers: slots, scheduled: queue.queued?.total ?? 0,
      sampled: jobs.size, submissions: project.submissions.size, submissions_by_project: byProject,
      queue_after: final.queued?.total ?? 0, waiting_user: final.waiting_user?.total ?? 0,
      expired_leases: final.executing?.expired ?? 0, failed: final.failed?.total ?? 0,
      taken_over_leases: events.lease_taken_over ?? 0, retry_429: events.retry_http_429 ?? 0,
      retry_503: events.retry_http_503 ?? 0,
      discovery_ms: Math.round(discoveryMs), ready_to_start_p95_ms: Math.round(p95(readyWaitMs)),
      queued_to_start_p95_ms: Math.round(p95(queueWaitMs)),
      simulated_model_p95_ms: Math.round(p95(modelMs)), total_ms: Math.round(performance.now() - start),
      host: { platform: platform(), cpu: cpus()[0]?.model, parallelism: availableParallelism(),
        memory_gib: Math.round(totalmem() / 2 ** 30) },
    };
  } finally {
    await store.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await pilotLoad();
  console.log(JSON.stringify(result, null, 2));
  if (result.submissions !== result.scheduled || result.failed || result.queue_after) process.exitCode = 1;
}
