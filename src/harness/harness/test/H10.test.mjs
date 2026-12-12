import assert from "node:assert/strict";
import { copyFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { hash } from "../src/domain/run.mjs";
import { openSQLite } from "../src/store/run-store.mjs";
import { Scheduler } from "../src/scheduler.mjs";
import { startRuntime } from "../src/runtime.mjs";
import { Worker } from "../src/worker.mjs";
import { fixturePort, own, readState, routes, seed, temp, writeState } from "./fixtures.mjs";
import { pilotLoad } from "./pilot-load.mjs";

test("offline pilot runs two isolated projects with the same task IDs", async () => {
  const load = await pilotLoad({ projects: 2, tasks: 3, sample: 6, slots: 2 });
  assert.equal(load.scheduled, 6);
  assert.deepEqual(load.submissions_by_project, { "project-0": 3, "project-1": 3 });
  assert.equal(load.queue_after, 0);
  assert.equal(load.expired_leases, 0);
});

test("drain lets in-flight delivery finish and leaves new dispatches available after restart", async t => {
  const dir = temp(t);
  const state = seed(dir);
  state.projects.bookstore.tasks.push({ ...state.projects.bookstore.tasks[1], id: "z-later" });
  writeState(dir, state);
  const store = await openSQLite(join(dir, "runs.sqlite"));
  own(dir, () => store.close());
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const project = fixturePort(dir).port;
  const routing = routes(async () => {
    started.resolve();
    await complete.promise;
    return { summary: "completed while draining", artifacts: [{ name: "result.md", bytes: "result" }] };
  });
  await new Scheduler({ store, project, routes: routing }).scan();
  const runtime = startRuntime({ store, project, routes: routing, slots: 1, pollMs: 50, idleMs: 25 });
  own(dir, () => { complete.resolve(); return runtime.drain(); });
  await Promise.race([started.promise, new Promise((_resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Worker did not start")), 5000);
    started.promise.then(() => clearTimeout(timeout));
  })]);
  runtime.pauseDispatch();
  const drained = runtime.drain();
  complete.resolve();
  await drained;
  const metrics = await store.metrics();
  assert.equal(metrics.succeeded.total, 1);
  assert.equal(metrics.queued.total, 1);
  assert.equal(await new Worker({ store, project, routes: routing }).once(), true);
  assert.equal((await store.metrics()).succeeded.total, 2);
});

test("restoring a paired SQLite and Demo backup preserves published bytes and processes pending work once", async t => {
  const dir = temp(t);
  const recovery = temp(t);
  const state = seed(dir);
  const project = state.projects.bookstore;
  project.tasks.push({ ...project.tasks[1], id: "z-pending" });
  writeState(dir, state);
  const route = routes();
  const sql = join(dir, "runs.sqlite");
  const store = await openSQLite(sql);
  const tentative = fixturePort(dir).port;
  await new Scheduler({ store, project: tentative, routes: route }).scan();
  await new Worker({ store, project: tentative, routes: route }).once();
  const before = readState(dir).projects.bookstore;
  assert.equal(before.files.length, 2);
  assert.equal((await store.metrics()).queued.total, 1);
  await store.close();

  const snapshot = new DatabaseSync(sql, { readOnly: true });
  try {
    await backup(snapshot, join(recovery, "runs.sqlite"));
  } finally {
    snapshot.close();
  }
  for (const name of readdirSync(dir).filter(name => name === "workspace.json" || name.endsWith(".blob"))) {
    copyFileSync(join(dir, name), join(recovery, name));
  }
  const restored = await openSQLite(join(recovery, "runs.sqlite"));
  own(recovery, () => restored.close());
  const repaired = fixturePort(recovery).port;
  await new Scheduler({ store: restored, project: repaired, routes: route }).scan();
  const worker = new Worker({ store: restored, project: repaired, routes: route });
  assert.equal(await worker.once(), true);
  assert.equal(await worker.once(), false);
  assert.equal((await restored.metrics()).succeeded.total, 2);
  const recovered = readState(recovery).projects.bookstore;
  assert.equal(recovered.files.length, 3);
  assert.ok(before.files.every(file => recovered.files.some(restored =>
    restored.id === file.id && hash(readFileSync(join(recovery, restored.hash + ".blob"))) === file.hash)));
});
