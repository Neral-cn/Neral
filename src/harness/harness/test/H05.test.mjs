import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import { openSQLite } from "../src/store/run-store.mjs";
import { Worker } from "../src/worker.mjs";
import { Scheduler } from "../src/scheduler.mjs";
import { RunError } from "../src/domain/run.mjs";
import { fixturePort, own, readState, routes, seed, temp } from "./fixtures.mjs";

for (const phase of [
  "before_write:putArtifact", "after_remote_write:putArtifact",
  "after_version_confirmed:confirmVersion", "after_remote_write:submit",
]) {
  test("restarts an actual Worker process at " + phase, async t => {
    const dir = temp(t);
    seed(dir);
    const script = fileURLToPath(new URL("./crash-worker.mjs", import.meta.url));
    const run = (fault, timestamp) => spawnSync(process.execPath, [script, dir, fault, timestamp], {
      encoding: "utf8", timeout: 7000,
    });
    const crashed = run(phase, 1000);
    assert.equal(crashed.status, 71, crashed.stderr);
    const recovered = run("none", 1200);
    assert.equal(recovered.status, 0, recovered.stderr);
    const project = readState(dir).projects.bookstore;
    const task = project.tasks[1];
    assert.equal(task.status, "review");
    assert.equal(task.outputs.length, 1);
    assert.equal(project.files.length, 2);
    const remote = project.harnessData.t2[task.harnessDispatch];
    assert.equal(Object.values(remote.receipts).filter(call => call.name === "submit").length, 1);
    assert.equal(Object.values(remote.receipts).filter(call => call.name === "confirmVersion").length, 1);
    const store = await openSQLite(join(dir, "runs.sqlite"));
    try {
      assert.equal((await store.get(project.id, task.harnessRunId)).state, "succeeded");
      assert.equal((await store.metrics()).succeeded.total, 1);
    } finally {
      await store.close();
    }
  });
}

test("unknown non-repeatable submission stays in waiting_user after lookup; retry honors Retry-After", async t => {
  let now = 1000;
  const dir = temp(t);
  seed(dir);
  const { port } = fixturePort(dir, { clock: () => now });
  const store = await openSQLite(join(dir, "run.sqlite"), { clock: () => now });
  own(dir, () => store.close());
  let submits = 0;
  const project = {
    ...port, replaySafe: { submit: false },
    submit() {
      submits++;
      throw new RunError("provider_limited", 429, { retryAfterMs: 3000 });
    },
    lookupReceipt: (ctx, name) => name === "submit" ? { status: "unknown" } : port.lookupReceipt(ctx, name),
  };
  const routing = routes();
  await new Scheduler({ store, project, routes: routing }).scan();
  const worker = new Worker({ store, project, routes: routing, limits: { retryDelays: [10, 50] } });
  assert.equal(await worker.once(), true);
  const [retry] = await store.activeAfter("", 10);
  assert.equal(retry.state, "retry_wait");
  assert.equal(retry.next_attempt_at, 4000);
  now = 3999;
  assert.equal(await worker.once(), false);
  now = 4000;
  await worker.once();
  assert.equal((await store.get("bookstore", retry.id)).state, "waiting_user");
  assert.equal(submits, 1);
  assert.equal(readState(dir).projects.bookstore.tasks[1].outputs.length, 0);
});

test("stable operation keys reject a different payload and remote writes reject old project fences", async t => {
  const dir = temp(t);
  seed(dir);
  const { port } = fixturePort(dir);
  const [input] = port.listReady("bookstore", { limit: 1 }).items;
  const first = { runId: "r", input, workerFence: 1, operationKey: "claim-1", signature: "empty" };
  first.lease = port.claim(first);
  const upload = { name: "draft.md", size: 10, sha256: "tests-only" };
  const key = { ...first, operationKey: "upload", signature: "original" };
  assert.deepEqual(port.beginUpload(key, upload), port.beginUpload(key, upload));
  assert.throws(() => port.beginUpload({ ...key, signature: "changed" }, { ...upload, size: 99 }), { status: 409 });
  const second = { ...first, workerFence: 2, operationKey: "claim-2" };
  second.lease = port.claim(second);
  assert.throws(() => port.beginUpload({ ...key, operationKey: "new-from-stale" }, upload), { code: "project_lease_lost" });
  assert.equal(port.validate(second), undefined);
});
