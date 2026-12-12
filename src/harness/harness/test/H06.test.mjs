import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { openSQLite } from "../src/store/run-store.mjs";
import { RunService } from "../src/run-service.mjs";
import { Scheduler } from "../src/scheduler.mjs";
import { Worker } from "../src/worker.mjs";
import { fixturePort, own, readState, routes, seed, temp } from "./fixtures.mjs";

const result = { summary: "合成结果", artifacts: [{ name: "result.md", bytes: "合成数据" }] };

async function prepare(t, model) {
  const dir = temp(t);
  seed(dir);
  const filename = join(dir, "runs.sqlite");
  const store = await openSQLite(filename);
  own(dir, () => store.close());
  const fixture = fixturePort(dir);
  const routing = routes(model);
  const scheduler = new Scheduler({ store, project: fixture.port, routes: routing });
  await scheduler.scan();
  return { ...fixture, dir, filename, store, routing, scheduler, run: (await store.activeAfter("", 1))[0] };
}

test("waiting survives a SQLite reopen, frees the slot and resumes one expected step atomically", async t => {
  const fixture = await prepare(t, async ({ checkpoint, answer, writeDraft, input }) => {
    if (input.task_id !== "t2") return result;
    if (answer === undefined) {
      await writeDraft("outline", { name: "draft.md", bytes: "合成草稿" });
      return { question: "选择目标读者", checkpoint: { middleware: "step-1" } };
    }
    await checkpoint({ middleware: "step-2", user: answer });
    return result;
  });
  const options = { store: fixture.store, project: fixture.port, routes: fixture.routing };
  await new Worker(options).once();
  const waiting = await fixture.store.get("bookstore", fixture.run.id);
  assert.equal(waiting.state, "waiting_user");
  assert.equal(waiting.lease_until, 0);
  const { projects } = fixture.state();
  projects.bookstore.tasks.push({ ...projects.bookstore.tasks[1],
    id: "independent", status: "todo", harnessDispatch: "independent", harnessRunId: undefined, outputs: [],
  });
  await fixture.scheduler.scan();
  await new Worker(options).once();
  assert.equal(projects.bookstore.tasks.at(-1).status, "review");
  const reopened = await openSQLite(fixture.filename);
  own(fixture.dir, () => reopened.close());
  const service = new RunService(reopened);
  assert.equal((await service.detail("bookstore", waiting.id)).question, "选择目标读者");
  await assert.rejects(service.get("wrong-project", waiting.id), { status: 404 });
  await assert.rejects(service.resume("bookstore", waiting.id, { expected_step: waiting.step - 1, answer: "过期" }),
    { status: 409 });
  const answer = { expected_step: waiting.step, answer: "附近居民" };
  const attempts = await Promise.allSettled([
    service.resume("bookstore", waiting.id, answer),
    new RunService(fixture.store).resume("bookstore", waiting.id, answer),
  ]);
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(attempts.find(r => r.status === "rejected").reason.status, 409);
  await new Worker({ ...options, store: reopened }).once();
  const finished = await service.detail("bookstore", waiting.id);
  assert.equal(finished.run.state, "succeeded");
  assert.deepEqual(Object.keys(finished.run).sort(), ["id", "route_id", "state", "step", "task_id", "task_rev"]);
  assert.equal(finished.artifacts.filter(a => a.kind === "draft").length, 1);
  assert.equal(finished.steps.filter(step => step.kind === "answer").length, 1);
});

test("cancel interrupts the model, revokes the project and ignores late output", async t => {
  const started = Promise.withResolvers();
  const output = Promise.withResolvers();
  const fixture = await prepare(t, ({ signal }) => {
    started.resolve(signal);
    return output.promise;
  });
  const worker = new Worker({ store: fixture.store, project: fixture.port, routes: fixture.routing });
  const service = new RunService(fixture.store, (id, reason) => worker.interrupt(id, reason));
  const working = worker.once();
  const signal = await started.promise;
  await service.cancel("bookstore", fixture.run.id);
  assert.equal(signal.aborted, true);
  await working;
  output.resolve(result);
  assert.equal((await service.get("bookstore", fixture.run.id)).state, "cancelled");
  assert.equal(readState(fixture.dir).projects.bookstore.files.length, 1);
});

test("the project receipt prevails when submission commits before a concurrent cancellation", async t => {
  const fixture = await prepare(t, async () => result);
  const service = new RunService(fixture.store);
  const worker = new Worker({
    store: fixture.store, project: fixture.port, routes: fixture.routing,
    fault: async (phase, { name }) => {
      if (phase === "after_remote_write" && name === "submit") await service.cancel("bookstore", fixture.run.id);
    },
  });
  await worker.once();
  const detail = await service.detail("bookstore", fixture.run.id);
  assert.equal(detail.run.state, "succeeded");
  assert.ok(detail.delivery.submission_id);
  assert.equal(readState(fixture.dir).projects.bookstore.tasks[1].status, "review");
});

test("a changed fixed input prevents a late model result from being published", async t => {
  const fixture = await prepare(t, async () => {
    const task = fixture.state().projects.bookstore.tasks[1];
    task.specRev = 2;
    task.inputVersionIds = ["different-version"];
    return result;
  });
  const worker = new Worker({ store: fixture.store, project: fixture.port, routes: fixture.routing });
  await worker.once();
  const detail = await new RunService(fixture.store).detail("bookstore", fixture.run.id);
  assert.equal(detail.run.state, "failed");
  assert.equal(detail.error, "project_assignment_changed");
  assert.equal(readState(fixture.dir).projects.bookstore.files.length, 1);
});

test("unreported model spend is charged to the budget and blocks future rounds", async t => {
  const fixture = await prepare(t, async ({ reserveRound }) => {
    await reserveRound({ inputTokens: 5 });
    await reserveRound({ inputTokens: 1 });
    return result;
  });
  const worker = new Worker({
    store: fixture.store, project: fixture.port, routes: fixture.routing, limits: { inputTokens: 5 },
  });
  await worker.once();
  const detail = await new RunService(fixture.store).detail("bookstore", fixture.run.id);
  assert.equal(detail.run.state, "failed");
  assert.equal(detail.error, "budget_exceeded");
  assert.equal(detail.usage.input_tokens, 5);
  assert.equal(detail.usage.unknown_rounds, 1);
  assert.equal(readState(fixture.dir).projects.bookstore.files.length, 1);
});
