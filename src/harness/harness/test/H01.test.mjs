import assert from "node:assert/strict";
import test from "node:test";
import { demo, seed, temp, until } from "./fixtures.mjs";
import { templateProvider } from "../src/providers/template.mjs";

test("template reads the fixed versions and includes their references in the downloadable bytes", async () => {
  const read = [];
  const result = await templateProvider({
    input: { title: "合成任务", goal: "目标", acceptance: "检查", input_manifest: [
      { version_id: "version-x", name: "样本.md", version: 3 },
    ] },
    signal: new AbortController().signal, reserveRound() {}, recordUsage() {},
    readVersion: id => read.push(id),
  });
  assert.deepEqual(read, ["version-x"]);
  assert.match(result.artifacts[0].bytes, /样本.md · v3 · version-x/);
});

test("real Demo starts manually, submits one downloadable file and leaves progress at 20% until review", async t => {
  const dir = temp(t);
  seed(dir);
  const app = await demo(t, dir);
  const action = (op, tid, rev, fields) => app.request("/api/action", { op, tid, rev, pid: "bookstore", ...fields });
  const initial = await app.project();
  assert.equal(initial.tasks[1].rev, 1);
  await action("start", "t2", 1);
  const submitted = await until(async () => {
    const project = await app.project();
    return project.tasks[1].status === "review" && project;
  });
  const task = submitted.tasks[1];
  assert.equal(task.outputs.length, 1);
  assert.equal(submitted.files.length, 2);
  assert.match(await app.request("/api/download?p=bookstore&f=" + task.outputs[0]), /提纲.md · v1 · outline/);
  const progress = p => p.tasks.filter(t => t.status === "done").reduce((sum, t) => sum + t.points, 0) /
    p.tasks.reduce((sum, t) => sum + t.points, 0);
  assert.equal(progress(submitted), 0.2);
  await action("accept", task.id, task.rev);
  assert.equal(progress(await app.project()), 0.5);
  await action("add", undefined, undefined, { planRev: submitted.rev, name: "复核", points: 2, mode: "MCP" });
  assert.equal((progress(await app.project()) * 100).toFixed(1), "41.7");
  await app.stop();
});
