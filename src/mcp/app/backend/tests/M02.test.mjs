import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { createCore } from "../src/domain/core.mjs";
import { openDatabase, transaction } from "../src/store/database.mjs";

const owner = { operatorId: "test-operator" };
const person = (handle) => ({ display_name: handle, handle, job_title: "项目经理" });
const credentialFor = (invite) => ({ inviteId: invite.invite_id, secret: invite.invite_secret });
const failure = (status, code) => (error) => error.status === status && error.code === code;

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "neral-m02-"));
  const path = join(root, "neral.sqlite");
  const key = randomBytes(32);
  const db = openDatabase(path);
  const core = createCore(db, { secretKey: key, ...options });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = (operation, input, credential = owner, requestKey = randomUUID()) =>
    core.execute(operation, credential, input, requestKey);
  const makeProject = () => run("create_project", { name: "例会", goal: "准备发布", identity: person("owner") });
  return { root, path, key, db, core, run, makeProject };
}

function invited(run, projectId, attrs = {}) {
  const invite = run("create_invite", { project_id: projectId, ...attrs });
  const joined = run("redeem_invite", { identity: person("member"), device_label: "电脑" }, credentialFor(invite));
  return { ...joined, credential: { sessionId: joined.session_id, secret: joined.session_secret } };
}

test("transactional, versioned migration initializes, upgrades, verifies applied files and rolls back DDL", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "data.sqlite");
  const stageOne = join(root, "first");
  mkdirSync(stageOne);
  cpSync(new URL("../src/store/migrations/001-projects.sql", import.meta.url), join(stageOne, "001-projects.sql"));
  const old = openDatabase(path, { migrationDirectory: pathToFileURL(stageOne + sep) });
  try {
    transaction(old, () => {
      old.exec(`INSERT INTO projects (project_id, name, goal, owner_member_id, owner_operator_id, created_at, updated_at)
        VALUES ('legacy', 'Existing', 'Keep', 'owner', 'local', '2026-01-01', '2026-01-01');
        INSERT INTO project_members (project_id, member_id, display_name, handle, job_title, role, membership_state, created_at)
        VALUES ('legacy','owner','Owner','owner','','owner','joined','2026-01-01');`);
    });
    assert.equal(old.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 1);
  } finally {
    old.close();
  }
  const upgraded = openDatabase(path);
  try {
    assert.deepEqual({ ...upgraded.prepare("SELECT name, deleted_at FROM projects").get() }, { name: "Existing", deleted_at: null });
    assert.equal(upgraded.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 9);
    assert.equal(upgraded.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(upgraded.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.equal(upgraded.prepare("PRAGMA busy_timeout").get().timeout, 5000);
  } finally {
    upgraded.close();
  }
  const bad = join(root, "bad");
  cpSync(new URL("../src/store/migrations/", import.meta.url), bad, { recursive: true });
  writeFileSync(join(bad, "010-bad.sql"), "CREATE TABLE incomplete(x); INSERT INTO missing VALUES (1);");
  assert.throws(() => openDatabase(path, { migrationDirectory: pathToFileURL(bad + sep) }), /no such table: missing/);
  const confirmed = openDatabase(path);
  try {
    assert.equal(confirmed.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 9);
    assert.equal(confirmed.prepare("SELECT name FROM sqlite_master WHERE name = 'incomplete'").get(), undefined);
  } finally {
    confirmed.close();
  }
});

test("whole-project deletion requires the matching owner and project name and revokes access atomically", (t) => {
  const { db, makeProject, run } = setup(t);
  const removed = makeProject().project_id;
  const keeps = makeProject().project_id;
  const member = invited(run, removed);
  const invite = run("create_invite", { project_id: removed });
  const input = { project_id: removed, confirmation_name: "例会" };
  assert.throws(() => run("delete_project", input, member.credential), failure(401, "OPERATOR_REQUIRED"));
  assert.throws(() => run("delete_project", input, { operatorId: "other" }), failure(404, "PROJECT_NOT_FOUND"));
  assert.throws(() => run("delete_project", { ...input, confirmation_name: "另一个项目" }), failure(422, "PROJECT_NAME_MISMATCH"));
  assert.equal(run("list_projects", {}).projects.length, 2);

  const key = randomUUID();
  const result = run("delete_project", input, owner, key);
  assert.deepEqual(run("delete_project", input, owner, key), result);
  assert.deepEqual(run("list_projects", {}).projects.map((project) => project.project_id), [keeps]);
  assert.throws(() => run("get_project_context", { project_id: removed }), failure(404, "PROJECT_NOT_FOUND"));
  assert.throws(() => run("get_project_context", { project_id: removed }, member.credential), failure(401, "SESSION_INVALID"));
  assert.throws(() => run("preview_invite", {}, credentialFor(invite)), failure(404, "INVITE_NOT_FOUND"));
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM project_members WHERE project_id = ?").get(removed).total, 2);
  assert.equal(run("get_project_context", { project_id: keeps }).project.project_id, keeps);
});

test("the merge migration preserves B's existing file delivery and completion history", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-migrate-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacy = join(root, "legacy");
  mkdirSync(legacy);
  for (const name of ["001-projects.sql", "002-plans.sql", "003-files-and-events.sql", "004-host-bindings.sql"]) {
    cpSync(new URL("../src/store/migrations/" + name, import.meta.url), join(legacy, name));
  }
  const path = join(root, "data.sqlite");
  const old = openDatabase(path, { migrationDirectory: pathToFileURL(legacy + sep) });
  try {
    transaction(old, () => old.exec(`
      INSERT INTO projects VALUES ('p', 'Existing', 'Preserve files', 'm', 'operator', 1, '2026-01-01', '2026-01-01');
      INSERT INTO project_members VALUES ('p', 'm', 'Owner', 'owner', '', 'owner', 'joined', '2026-01-01', '2026-01-01', NULL);
      INSERT INTO tasks VALUES ('p', 't', 'm', 'Legacy task', '', '', '', '', '', 'completed', 3, 2, '2026-01-01', '2026-01-01');
      INSERT INTO task_revisions VALUES ('p', 't', 2, 'm', '{}', '2026-01-01');
      INSERT INTO files VALUES ('p', 'f', 'm', '2026-01-01');
      INSERT INTO file_versions VALUES ('p', 'f', 'v', 1, 't', 'm', 'old.txt', 'text/plain', 3, 'legacy-hash', 'legacy-reference', '2026-01-01');
      INSERT INTO completion_records VALUES ('p', 'c', 't', 2, 'm', 'v', 'delivered', '2026-01-01');
    `));
  } finally {
    old.close();
  }
  const merged = openDatabase(path);
  try {
    assert.deepEqual(merged.prepare("PRAGMA foreign_key_check").all(), []);
    const history = merged.prepare(`SELECT v.name, v.task_id, c.note FROM file_versions v
      JOIN completion_records c USING (project_id, version_id)`).get();
    assert.equal(history.name, "old.txt");
    assert.equal(history.task_id, "t");
    assert.equal(history.note, "delivered");
  } finally {
    merged.close();
  }
});

test("project creation is empty, roles stay server-owned and access is project scoped", (t) => {
  const { run, makeProject } = setup(t);
  const project = makeProject(), other = makeProject();
  const id = { project_id: project.project_id };
  let snapshot = run("get_project_context", id);
  assert.equal(snapshot.members.length, 1);
  assert.deepEqual(snapshot.tasks, []);
  assert.equal(snapshot.progress.percent, null);
  assert.equal(snapshot.role, "owner");
  const joined = invited(run, project.project_id);
  snapshot = run("get_project_context", id, joined.credential);
  assert.equal(snapshot.role, "member");
  assert.equal(snapshot.members.find((m) => m.member_id === joined.member_id).job_title, "项目经理");
  assert.throws(() => run("get_project_context", { project_id: other.project_id }, joined.credential),
    failure(404, "PROJECT_NOT_FOUND"));
  assert.throws(() => run("create_invite", id, joined.credential), failure(403, "ADMIN_REQUIRED"));
  assert.throws(() => run("get_project_context", id, { operatorId: "different-operator" }),
    failure(404, "PROJECT_NOT_FOUND"));
  assert.throws(() => run("create_project", { name: "Denied" }, joined.credential), failure(401, "OPERATOR_REQUIRED"));
});

test("device reauthorization preserves identity and revocation takes effect per device and member", (t) => {
  const { run, makeProject } = setup(t);
  const id = { project_id: makeProject().project_id };
  const first = invited(run, id.project_id);
  const second = invited(run, id.project_id, { kind: "device", target_member_id: first.member_id });
  assert.equal(first.member_id, second.member_id);
  run("revoke_session", { ...id, session_id: first.session_id });
  assert.throws(() => run("get_project_context", id, first.credential), failure(401, "SESSION_INVALID"));
  assert.equal(run("get_project_context", id, second.credential).current_member_id, first.member_id);
  const other = invited(run, id.project_id, { kind: "device", target_member_id: first.member_id });
  assert.throws(() => run("revoke_member", { ...id, member_id: first.member_id }, second.credential),
    failure(403, "ADMIN_REQUIRED"));
  run("revoke_member", { ...id, member_id: first.member_id });
  for (const member of [second, other]) {
    assert.throws(() => run("get_project_context", id, member.credential), failure(401, "SESSION_INVALID"));
  }
});

test("invitation preview, expiry and revocation follow persisted state", (t) => {
  let now = new Date("2026-12-07T00:00:00Z");
  const { run, makeProject, db } = setup(t, { now: () => now });
  const id = { project_id: makeProject().project_id };
  const short = run("create_invite", { ...id, expires_in_seconds: 1 });
  const disabled = run("create_invite", id);
  const empty = {};
  const use = { identity: person("someone") };
  assert.equal(run("preview_invite", empty, credentialFor(short)).state, "unused");
  run("revoke_invite", { ...id, invite_id: disabled.invite_id });
  assert.equal(run("preview_invite", empty, credentialFor(disabled)).state, "revoked");
  assert.throws(() => run("redeem_invite", use, credentialFor(disabled)), failure(409, "INVITE_REVOKED"));
  now = new Date("2026-12-07T00:00:01Z");
  assert.equal(run("preview_invite", empty, credentialFor(short)).state, "expired");
  assert.throws(() => run("redeem_invite", use, credentialFor(short)), failure(409, "INVITE_EXPIRED"));
  assert.ok(db.prepare("SELECT secret_hash FROM invitations").all().every((row) => row.secret_hash !== short.invite_secret));
  assert.ok(db.prepare("SELECT response FROM idempotency_records").all().every((row) => !row.response.includes(short.invite_secret)));
});

async function redeemConcurrently(t, state, invites) {
  const barrier = new SharedArrayBuffer(4);
  const view = new Int32Array(barrier);
  const workers = invites.map((invite, index) => new Worker(
    new URL("./fixtures/neral-redeem-worker.mjs", import.meta.url),
    { workerData: {
      path: state.path, key: state.key.toString("hex"), credential: credentialFor(invite),
      input: { identity: person("worker" + index) }, barrier, operationKey: randomUUID(),
    } },
  ));
  const ready = workers.map((worker) => once(worker, "message"));
  const exits = workers.map((worker) => once(worker, "exit"));
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  const readiness = await Promise.all(ready);
  assert.ok(readiness.every(([event]) => event.ready));
  const results = workers.map((worker) => once(worker, "message"));
  Atomics.store(view, 0, 1);
  Atomics.notify(view, 0);
  const joined = (await Promise.all(results)).map(([result]) => result);
  await Promise.all(exits);
  return joined;
}

test("20 concurrent ordinary redemptions through separate connections create one identity, session and event",
  { timeout: 45000 }, async (t) => {
    const state = setup(t);
    const id = { project_id: state.makeProject().project_id };
    const invite = state.run("create_invite", id);
    const results = await redeemConcurrently(t, state, Array(20).fill(invite));
    assert.equal(results.filter((row) => row.member_id).length, 1);
    assert.equal(results.filter((row) => row.code === "INVITE_USED").length, 19);
    assert.equal(state.db.prepare("SELECT COUNT(*) AS total FROM device_sessions").get().total, 1);
    assert.equal(state.db.prepare("SELECT COUNT(*) AS total FROM events WHERE type = 'member.joined'").get().total, 1);
  });

test("20 competing slot invites retain the existing member, preferences, assignment and history",
  { timeout: 45000 }, async (t) => {
    const state = setup(t);
    const { run, makeProject } = state;
    const id = { project_id: makeProject().project_id };
    const { members: [slot] } = run("add_member_slots", { ...id, slots: [{ display_name: "编辑" }] });
    run("set_member_preferences", { ...id, member_id: slot.member_id, strengths: ["审阅"] });
    run("apply_task_plan", { ...id, plan_rev: 0, tasks: [{ title: "编辑记录", assignee_member_id: slot.member_id }] });
    const invites = Array.from({ length: 20 }, () => run("create_invite", { ...id, kind: "slot", target_member_id: slot.member_id }));
    const results = await redeemConcurrently(t, state, invites);
    assert.deepEqual(results.filter((row) => row.member_id), [{ member_id: slot.member_id }]);
    assert.equal(results.filter((row) => row.code === "SLOT_ALREADY_CLAIMED").length, 19);
    const context = run("get_project_context", id);
    const member = context.members.find((row) => row.member_id === slot.member_id);
    assert.equal(member.membership_state, "joined");
    assert.deepEqual(member.preferences.strengths, ["审阅"]);
    assert.equal(context.tasks[0].assignee_member_id, slot.member_id);
    assert.ok(context.events.some((event) => event.type === "member.joined"));
  });

test("versioned task plans preserve drafts, reject cycles and stale edits, and support reassignment", (t) => {
  const { run, makeProject } = setup(t);
  const id = { project_id: makeProject().project_id };
  const member = invited(run, id.project_id);
  const { plan_id: draft } = run("apply_task_plan", { ...id, plan_rev: 0, mode: "draft", tasks: [
    { title: "A", client_key: "@a", assignee_member_id: member.member_id },
    { title: "B", dependencies: ["@a"] },
  ] });
  assert.deepEqual(run("get_project_context", id).tasks, []);
  const published = run("apply_task_plan", { ...id, plan_rev: 0, draft_id: draft });
  const [a, b] = published.tasks;
  assert.deepEqual(b.dependencies, [a.task_id]);
  assert.throws(() => run("apply_task_plan", { ...id, plan_rev: 0, tasks: [{ title: "Stale" }] }),
    failure(409, "REVISION_CONFLICT"));
  assert.throws(() => run("update_task", { ...id, task_id: a.task_id, task_rev: 1, dependencies: [b.task_id] }),
    failure(422, "DEPENDENCY_CYCLE"));
  assert.throws(() => run("update_task", { ...id, task_id: a.task_id, task_rev: 1, dependencies: [a.task_id] }),
    failure(422, "DEPENDENCY_CYCLE"));
  assert.throws(() => run("update_task", { ...id, task_id: a.task_id, task_rev: 1, dependencies: ["missing"] }),
    failure(422, "DEPENDENCY_UNAVAILABLE"));
  const otherId = { project_id: makeProject().project_id };
  const [foreign] = run("apply_task_plan", { ...otherId, plan_rev: 0, tasks: [{ title: "Foreign" }] }).tasks;
  assert.throws(() => run("update_task", { ...id, task_id: a.task_id, task_rev: 1, dependencies: [foreign.task_id] }),
    failure(422, "DEPENDENCY_UNAVAILABLE"));
  const update = run("update_task", { ...id, task_id: a.task_id, task_rev: 1, assignee_member_id: null });
  assert.equal(update.plan_rev, 2);
  assert.equal(update.tasks[0].assignee_member_id, null);
  assert.throws(() => run("update_task", { ...id, task_id: a.task_id, task_rev: 1, title: "Stale" }),
    failure(409, "REVISION_CONFLICT"));
  assert.throws(() => run("get_task", { ...id, task_id: a.task_id }, member.credential), failure(404, "TASK_NOT_FOUND"));
});

test("receipts and events commit once and remain scoped when the first reply is lost", (t) => {
  const { run, core, db } = setup(t);
  const key = randomUUID();
  const input = { name: "Release", goal: "Ship", identity: person("owner") };
  run("create_project", input, owner, key);
  const retried = run("create_project", { identity: input.identity, goal: "Ship", name: "Release" }, owner, key);
  const receipt = core.receipt("create_project", owner, {}, key);
  assert.deepEqual(receipt.result, retried);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM projects").get().total, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM events").get().total, 1);
  assert.throws(() => run("create_project", { ...input, goal: "Change" }, owner, key), failure(409, "IDEMPOTENCY_CONFLICT"));
  assert.throws(() => core.receipt("create_project", { operatorId: "different" }, {}, key), failure(404, "RECEIPT_NOT_FOUND"));
});

test("direct completion, immutable fixture versions, reopen and weighted progress participate in the same transactions", (t) => {
  // This adapter is only injected by this test. Its evidence does not authorize real transport.
  const fileAdapter = { validateRegistration: ({ registration_proof }) => ({
    info_hash: "a".repeat(40), name: "稿件.md", media_type: "文档", size_bytes: 123,
    seed_metadata_ref: "fixture:" + registration_proof,
  }) };
  const { run, makeProject, db } = setup(t, { fileAdapter });
  const id = { project_id: makeProject().project_id };
  const joined = invited(run, id.project_id);
  const assignment = { assignee_member_id: joined.member_id };
  const [a, b] = run("apply_task_plan", { ...id, plan_rev: 0, tasks: [
    { title: "A", weight: 2, ...assignment }, { title: "B", weight: 3, ...assignment }, { title: "C", weight: 5 },
  ] }).tasks;
  const first = run("complete_task", { ...id, task_id: a.task_id, task_rev: 1, note: "完成" }, joined.credential);
  assert.equal(first.progress.percent, 20);
  const delivery = { ...id, task_id: b.task_id, task_rev: 1, delivery: { registration_proof: "first" } };
  const cursor = run("get_project_context", id).cursor;
  assert.throws(() => run("complete_task", { ...delivery, note: "x".repeat(4001) }, joined.credential),
    failure(422, "INVALID_INPUT"));
  assert.deepEqual(run("list_files", id), []);
  assert.deepEqual(run("get_events", { ...id, after: cursor }).events, []);
  const second = run("complete_task", delivery, joined.credential);
  assert.equal(second.progress.percent, 50);
  assert.throws(() => run("complete_task", { ...delivery, task_rev: 2 }, joined.credential), failure(409, "TASK_NOT_OPEN"));
  const [version] = run("list_files", id);
  const latest = run("register_file", {
    ...id, task_id: b.task_id, delivery: { registration_proof: "second", file_id: version.file_id },
  }, joined.credential);
  assert.equal(latest.version_number, 2);
  assert.notEqual(latest.version_id, second.version_id);
  const expanded = run("apply_task_plan", { ...id, plan_rev: 1, tasks: [{ title: "D", weight: 2 }] });
  assert.equal(expanded.progress.percent, 41.7);
  const reopened = run("reopen_task", { ...id, task_id: b.task_id, task_rev: second.task.task_rev });
  assert.equal(reopened.progress.percent, 16.7);
  const history = run("get_task", { ...id, task_id: b.task_id }, joined.credential);
  assert.equal(history.completions[0].version_id, second.version_id);
  assert.equal(history.revisions.length, 3);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("claim expiry, multi-file review and return preserve progress and original submissions", (t) => {
  let clock = Date.parse("2026-12-07T01:00:00Z");
  const fileAdapter = { validateRegistration: () => ({
    info_hash: "a".repeat(40), name: "稿件.md", media_type: "text/markdown", size_bytes: 123, seed_metadata_ref: "fixture",
  }) };
  const { run, makeProject } = setup(t, { now: () => new Date(clock), fileAdapter });
  const projectId = makeProject().project_id;
  const { credential, member_id } = invited(run, projectId);
  const [task] = run("apply_task_plan", {
    project_id: projectId, plan_rev: 0, tasks: [{ title: "交付", assignee_member_id: member_id, weight: 2 }],
  }).tasks;
  const input = { project_id: projectId, task_id: task.task_id, task_rev: task.task_rev };
  const first = run("claim_task", input, credential);
  assert.throws(() => run("claim_task", input, credential), failure(409, "ALREADY_CLAIMED"));
  clock = Date.parse(first.expires_at);
  assert.equal(run("get_task", input, credential).claim_expired, true);
  assert.throws(() => run("renew_task_claim", { ...input, lease_id: first.lease_id, fence: first.fence }, credential), failure(409, "CLAIM_EXPIRED"));
  const current = run("claim_task", input, credential);
  const files = ["one", "two"].map((proof) => run("register_file", {
    project_id: projectId, task_id: task.task_id, delivery: { registration_proof: proof },
  }, credential).version_id);
  const complete = run("complete_task", {
    ...input, lease_id: current.lease_id, fence: current.fence, version_ids: files,
  }, credential);
  const review = { ...input, task_rev: complete.task.task_rev, submission_id: complete.completion_id, decision: "return", note: "需补充" };
  assert.equal(complete.progress.completed_weight, 2);
  assert.throws(() => run("review_task", review, credential), failure(403, "ADMIN_REQUIRED"));
  assert.equal(run("review_task", review).state, "open");
  assert.equal(run("get_project_progress", input).completed_weight, 0);
  const [history] = run("get_task", input, credential).completions;
  assert.deepEqual(history.version_ids, files);
  assert.equal(history.review_note, "需补充");
  assert.equal(run("list_files", input, credential).length, 2);
});
