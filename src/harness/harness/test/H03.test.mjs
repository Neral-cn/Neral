import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { openSQLite } from "../src/store/run-store.mjs";
import { Scheduler } from "../src/scheduler.mjs";
import { demo, own, readState, seed, temp, until, writeState, routes } from "./fixtures.mjs";

test("paginated scans and separate SQLite connections enforce one run per dispatch, eligibility and fences", async t => {
  let now = 1000;
  const options = { clock: () => now };
  const dir = temp(t);
  const path = join(dir, "run.sqlite");
  const first = await openSQLite(path, options);
  const second = await openSQLite(path, options);
  own(dir, () => first.close());
  own(dir, () => second.close());
  const base = {
    project_id: "bookstore", task_rev: 1, owner_id: "owner", agent_id: "agent", title: "测试",
    acceptance: "文件", executor: "harness", route_id: "demo-template", dispatch_key: "d1", state: "ready",
    dependencies_satisfied: true, assignment_valid: true, input_manifest: [],
  };
  const candidates = [
    ["a", {}], ["b", {}], ["c", { dependencies_satisfied: false }],
    ["d", { assignment_valid: false }], ["e", { executor: "mcp" }],
    ["f", { input_manifest: [{ project_id: "other", version_id: "x" }] }],
    ["g", { route_id: "unapproved" }],
  ].map(([task_id, values]) => ({ ...base, task_id, ...values }));
  const project = {
    listProjects: () => ["bookstore"],
    listReady: (_project, { cursor = 0, limit }) => ({
      items: candidates.slice(cursor, cursor + limit),
      nextCursor: cursor + limit < candidates.length ? cursor + limit : undefined,
    }),
  };
  const scan = store => new Scheduler({ store, project, routes: routes(), pageSize: 2 }).scan();
  await Promise.all([scan(first), scan(second)]);
  const [a, b, extra] = await Promise.all([first.leaseNext(50), second.leaseNext(80), first.leaseNext(100)]);
  assert.deepEqual(new Set([a.task_id, b.task_id]), new Set(["a", "b"]));
  assert.equal(extra, null);
  now += 51;
  const acquired = await second.leaseNext(60);
  assert.equal(acquired.id, a.id);
  assert.equal(acquired.worker_fence, a.worker_fence + 1);
  await assert.rejects(first.mutate(a.id, { fence: a.worker_fence }, () => {}), { code: "worker_lease_lost" });
  const active = await first.metrics();
  assert.equal(active.executing.total, 2);
  assert.ok((await first.detail("bookstore", a.id)).events.some(event => event.kind === "lease_taken_over"));
});

test("automatic Demo project submits without a browser or an API state read", async t => {
  const dir = temp(t);
  const state = seed(dir);
  state.projects.bookstore.automation = "harness";
  writeState(dir, state);
  const app = await demo(t, dir);
  const current = await until(() => {
    const p = readState(dir).projects.bookstore;
    return p.tasks[1].status === "review" && p;
  });
  assert.equal(current.tasks[2].status, "todo");
  assert.equal(current.tasks[1].outputs.length, 1);
  await app.stop();
});
