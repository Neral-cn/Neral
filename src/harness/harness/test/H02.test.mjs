import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { join } from "node:path";
import { openSQLite } from "../src/store/run-store.mjs";
import { demo, readState, seed, temp, until, writeState } from "./fixtures.mjs";

test("SQLite upgrades a previously stored draft and applies the migration once", async t => {
  const filename = join(temp(t), "legacy.sqlite");
  const old = new DatabaseSync(filename);
  const bytes = Buffer.from("old offline draft").toString("base64");
  try {
    old.exec(readFileSync(new URL("../migrations/001-runtime.sql", import.meta.url), "utf8"));
    old.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1)");
    old.exec(`INSERT INTO runs (id, project_id, task_id, spec_rev, dispatch_key, owner_id, agent_id, route_id,
      state, next_attempt_at, deadline, created_at, updated_at, input, runtime)
      VALUES ('r','p','t',1,'d','o','a','local','queued',0,9000,0,0,'{}','{}')`);
    old.prepare("INSERT INTO artifacts VALUES (?,?,?)").run("r", "draft:one", JSON.stringify({ key: "draft:one", bytes }));
  } finally {
    old.close();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = await openSQLite(filename, { checkpointKey: "ab".repeat(32) });
    try {
      const [draft] = await store.mutate("r", {}, (_run, tx) => tx.artifacts());
      assert.equal(draft.bytes, bytes);
      assert.equal((await store.detail("p", "r")).artifacts[0].bytes, undefined);
    } finally {
      await store.close();
    }
  }
});

test("legacy runAt is migrated once across Demo restarts and a returned task keeps its spec revision", async t => {
  const dir = temp(t);
  const state = seed(dir);
  const project = state.projects.bookstore;
  project.automation = "harness";
  Object.assign(project.tasks[1], { status: "doing", runAt: Date.now() - 1000, rev: 2 });
  for (const [id, status, overrides] of [
    ["new", "todo", { specRev: 3 }], ["unversioned", "todo", {}], ["review", "review", {}],
    ["accepted", "done", {}], ["returned", "todo", { specRev: 1, harnessDispatch: "redispatch", outputs: ["outline"] }],
  ]) {
    project.tasks.push({ ...project.tasks[1], id, status, runAt: undefined, outputs: [], ...overrides });
  }
  writeState(dir, state);
  const round = async () => {
    const app = await demo(t, dir);
    const current = await until(async () => {
      const p = await app.project();
      return p.tasks.filter(t => t.status === "review").length === 5 && p;
    }, 12_000);
    const store = await openSQLite(join(dir, "harness.sqlite"));
    try {
      const completed = await until(async () => {
        const run = await store.get(current.id, current.tasks[1].harnessRunId);
        return run?.state === "succeeded" && run;
      });
      const detail = await store.detail(current.id, completed.id);
      assert.ok(detail.steps.some(step => step.kind === "submitted"));
      assert.equal(completed.spec_rev, 1);
      assert.equal(completed.runtime.command_rev, 3);
      assert.deepEqual(completed.input.input_manifest.map(v => v.version_id), ["outline"]);
      assert.equal(current.tasks[1].runAt, undefined);
      assert.equal(current.tasks[1].outputs.length, 1);
      assert.equal(current.tasks.find(t => t.id === "accepted").harnessRunId, undefined);
      return { app, current, completed };
    } finally {
      await store.close();
    }
  };
  const first = await round();
  await first.app.stop();
  const second = await round();
  assert.equal(first.completed.id, second.completed.id);
  assert.deepEqual(first.current.tasks[1].outputs, second.current.tasks[1].outputs);
  await second.app.request("/api/action", {
    op: "return", pid: "bookstore", tid: "t2", rev: second.current.tasks[1].rev,
  });
  const again = await until(async () => {
    const task = (await second.app.project()).tasks[1];
    return task.status === "review" && task.outputs.length === 2 && task;
  });
  assert.notEqual(again.harnessRunId, first.completed.id);
  assert.equal(again.specRev ?? 1, first.completed.spec_rev);
  assert.equal(readState(dir).projects.bookstore.files.find(v => v.id === again.outputs[1]).n, 2);
  await second.app.stop();
});
