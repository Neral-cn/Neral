import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Pool } from "pg";
import { openPostgres } from "../src/store/run-store.mjs";
import { Scheduler } from "../src/scheduler.mjs";
import { Worker } from "../src/worker.mjs";
import { fixturePort, own, readState, routes, seed, temp } from "./fixtures.mjs";

const connectionString = process.env.HARNESS_TEST_PG;

test("PostgreSQL conversations preserve private history and order across independent stores", { timeout: 15_000 }, async t => {
  assert.ok(connectionString, "Set HARNESS_TEST_PG to a disposable PostgreSQL test database");
  const dir = temp(t);
  const schema = "neral_test_" + randomBytes(6).toString("hex");
  const checkpointKey = randomBytes(32).toString("hex");
  const admin = new Pool({ connectionString });
  own(dir, () => admin.end());
  await admin.query("CREATE SCHEMA " + schema);
  own(dir, () => admin.query("DROP SCHEMA " + schema + " CASCADE"));
  const config = { connectionString, options: "-c search_path=" + schema };
  const [first, second] = await Promise.all([openPostgres(config, { checkpointKey }), openPostgres(config, { checkpointKey })]);
  own(dir, () => first.close());
  own(dir, () => second.close());
  const message = { role: "user", text: "PostgreSQL 私有会话夹具" };
  const [one, repeated, other] = await Promise.all([
    first.conversations.append("project", "alice", "same-key", message),
    second.conversations.append("project", "alice", "same-key", message),
    second.conversations.append("project", "alice", "different-key", { role: "assistant", text: "已保存" }),
  ]);
  assert.deepEqual(repeated, one);
  assert.deepEqual([one.sequence, other.sequence].sort(), [1, 2]);
  assert.deepEqual(await first.conversations.latest("project", "bob"), []);
  assert.deepEqual(await second.conversations.latest("another-project", "alice"), []);
  const reopened = await openPostgres(config, { checkpointKey });
  own(dir, () => reopened.close());
  assert.deepEqual((await reopened.conversations.latest("project", "alice")).map(item => item.sequence), [1, 2]);
  const { rows } = await admin.query(`SELECT payload FROM ${schema}.conversation_messages`);
  assert.ok(rows.every(row => !row.payload.includes("私有会话")));
});

for (const phase of ["before_write:putArtifact", "after_remote_write:putArtifact",
  "after_version_confirmed:confirmVersion", "after_remote_write:submit"]) {
  test("PostgreSQL database-clock lease and Worker takeover at " + phase, { timeout: 25_000 }, async t => {
    assert.ok(connectionString, "Set HARNESS_TEST_PG to a disposable PostgreSQL test database");
    const dir = temp(t);
    seed(dir);
    const { port: project } = fixturePort(dir);
    const schema = "neral_test_" + randomBytes(6).toString("hex");
    const checkpointKey = randomBytes(32).toString("hex");
    const admin = new Pool({ connectionString });
    own(dir, () => admin.end());
    await admin.query("CREATE SCHEMA " + schema);
    own(dir, () => admin.query("DROP SCHEMA " + schema + " CASCADE"));
    const config = { connectionString, options: "-c search_path=" + schema };
    const open = async () => {
      const store = await openPostgres(config, { checkpointKey });
      own(dir, () => store.close());
      return store;
    };
    const [first, second] = await Promise.all([open(), open()]);
    const routing = routes();
    const scheduler = store => new Scheduler({ store, project, routes: routing });
    await Promise.all([scheduler(first).scan(), scheduler(second).scan()]);
    const claims = await Promise.all([first.leaseNext(600), second.leaseNext(600)]);
    assert.equal(claims.filter(Boolean).length, 1);
    const initial = claims.find(Boolean);
    const serverNow = Number((await admin.query(
      "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms",
    )).rows[0].ms);
    assert.ok(initial.lease_until >= serverNow - 100 && initial.lease_until <= serverNow + 600);
    await first.mutate(initial.id, { fence: initial.worker_fence }, async (_run, tx) => {
      await tx.step("checkpoint", {}, { value: "confirm-encrypted-checkpoint" });
      assert.deepEqual(await tx.checkpoint(), { value: "confirm-encrypted-checkpoint" });
    });
    const encrypted = await admin.query("SELECT checkpoint FROM " + schema + ".steps WHERE run_id = $1", [initial.id]);
    assert.doesNotMatch(encrypted.rows[0].checkpoint, /confirm-encrypted-checkpoint/);
    await delay(650);
    assert.equal((await second.metrics()).executing.expired, 1);

    const child = spawnSync(process.execPath, [
      fileURLToPath(new URL("./crash-worker.mjs", import.meta.url)), dir, phase, "0",
    ], {
      env: { ...process.env, NERAL_PG_SCHEMA: schema, NERAL_PG_CHECKPOINT_KEY: checkpointKey },
      encoding: "utf8", timeout: 8000,
    });
    assert.equal(child.status, 71, child.stderr);
    const claimed = await first.get("bookstore", initial.id);
    assert.equal(claimed.worker_fence, initial.worker_fence + 1);
    await assert.rejects(second.mutate(initial.id, { fence: initial.worker_fence }, () => {}), {
      code: "worker_lease_lost",
    });
    await delay(500);
    const { port: recoveredProject } = fixturePort(dir);
    const run = store => new Worker({ store, project: recoveredProject, routes: routing }).once();
    const worked = await Promise.all([run(first), run(second)]);
    assert.equal(worked.filter(Boolean).length, 1);
    const detailed = await first.detail("bookstore", initial.id);
    const projectState = readState(dir).projects.bookstore;
    const task = projectState.tasks[1];
    assert.equal(task.outputs.length, 1);
    const remote = projectState.harnessData.t2[task.harnessDispatch];
    assert.equal(Object.values(remote.receipts).filter(call => call.name === "submit").length, 1);
    assert.equal(Object.values(remote.receipts).filter(call => call.name === "confirmVersion").length, 1);
    assert.equal(detailed.run.state, "succeeded");
    assert.deepEqual(detailed.run.runtime.delivery.file_version_ids, task.outputs);
    assert.equal(detailed.events.filter(event => event.kind === "lease_taken_over").length, 2);
  });
}
