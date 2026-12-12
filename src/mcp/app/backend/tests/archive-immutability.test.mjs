import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startHost } from "../src/api/server.mjs";

const identity = (name) => ({ display_name: name, handle: name.toLowerCase(), job_title: "设计" });

function cookies(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
}

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "neral-archive-"));
  // Contract double only: it never serves content and never claims a real transfer.
  const integration = { files: { validateRegistration: (context) => ({
    name: "稿件-" + context.registration_proof + ".md", media_type: "文档", size_bytes: 42,
    info_hash: "c".repeat(40), seed_metadata_ref: "fixture:" + context.registration_proof, category: "设计稿",
  }) } };
  const host = await startHost({ directory, port: 0, integration });
  t.after(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }); });
  const post = (path, input, credentials = {}) => fetch(host.origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...credentials }, body: JSON.stringify(input),
  });
  const owner = { cookie: cookies(await post("/api/session/bootstrap", { setup: host.access.setup })) };
  const command = async (operation, input, credentials = owner, envelope = {}) => {
    const response = await post("/api/commands/" + operation,
      { input, idempotency_key: randomUUID(), ...envelope }, credentials);
    return { status: response.status, data: await response.json(), cookie: cookies(response) };
  };
  const agentCall = (grant, operation, input) => fetch(host.origin + "/api/agent/commands/" + operation, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + grant.credential },
    body: JSON.stringify({ format: "mcp-v1", input }),
  });
  return { directory, host, post, owner, command, agentCall };
}

test("archived file records, versions, completions and revisions reject every edit and delete", async (t) => {
  const context = await setup(t);
  const { directory, host, command, agentCall } = context;
  const { data: project } = await command("create_project", {
    name: "归档保护", goal: "验证归档数据只读", identity: identity("Owner"),
  });
  const key = { project_id: project.project_id };
  const { data: invite } = await command("create_invite", key);
  const joined = await command("redeem_invite", { identity: identity("Member") }, {},
    { invite: invite.invite_id + "." + invite.invite_secret });
  const member = { cookie: joined.cookie };
  const memberId = joined.data.member_id;
  const { data: plan } = await command("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "A", weight: 2, assignee_member_id: memberId, client_key: "@a" },
    { title: "B", weight: 3, assignee_member_id: memberId, client_key: "@b", dependencies: ["@a"] },
  ] });
  const [a, b] = plan.tasks;
  const done = await command("complete_task", {
    ...key, task_id: a.task_id, task_rev: 1, delivery: { registration_proof: "release-1" },
  }, member);
  assert.equal(done.status, 200);
  const [first] = (await command("list_files", key)).data;
  const second = await command("register_file", {
    ...key, task_id: a.task_id, delivery: { registration_proof: "release-2", file_id: first.file_id },
  }, member);
  assert.equal(second.data.version_number, 2);

  // A plan change writes plans and tasks only; the archived file records stay untouched.
  const archivedColumns = (rows) => rows.map(({ version_id, version_number, name, category, task_id, member_id,
    size_bytes, info_hash, created_at }) => ({ version_id, version_number, name, category, task_id, member_id,
    size_bytes, info_hash, created_at }));
  const before = archivedColumns((await command("list_files", key)).data);
  const replan = await command("apply_task_plan", { ...key, plan_rev: plan.plan_rev, tasks: [
    { task_id: a.task_id, task_rev: done.data.task.task_rev, title: "A 改题", weight: 2, assignee_member_id: memberId },
  ] });
  assert.equal(replan.status, 200);
  assert.deepEqual(archivedColumns((await command("list_files", key)).data), before);

  // Archiving is a soft state that keeps every link.
  const archived = await command("archive_task", { ...key, task_id: b.task_id, task_rev: b.task_rev });
  assert.equal(archived.status, 200);
  assert.equal(archived.data.tasks[0].state, "archived");
  const archivedA = await command("archive_task", { ...key, task_id: a.task_id, task_rev: replan.data.tasks[0].task_rev });
  assert.equal(archivedA.status, 200);
  const history = (await command("get_task", { ...key, task_id: a.task_id })).data;
  assert.equal(history.state, "archived");
  assert.equal(history.completions[0].version_id, done.data.version_id);
  assert.equal(history.revisions.length >= 2, true);

  const ownerCredential = { cookie: context.owner.cookie };
  for (const [operation, input, credentials, expected] of [
    ["update_task", { ...key, task_id: a.task_id, task_rev: history.task_rev, title: "解除归档" }, ownerCredential, "TASK_ARCHIVED"],
    ["archive_task", { ...key, task_id: a.task_id, task_rev: history.task_rev }, ownerCredential, "TASK_ARCHIVED"],
    ["register_file", { ...key, task_id: a.task_id, delivery: { registration_proof: "late" } }, member, "TASK_ARCHIVED"],
  ]) {
    const refused = await command(operation, input, credentials);
    assert.equal(refused.status, 409, operation);
    assert.equal(refused.data.error.code, expected, operation);
  }

  // No connector, administrator included, reaches a tool that edits or deletes archived data.
  const admin = host.access.issueAgent("管理员连接器");
  for (const operation of ["register_file", "update_task", "archive_task", "reopen_task", "complete_task"]) {
    assert.equal((await agentCall(admin, operation, key)).status, 404, operation);
  }

  const raw = new DatabaseSync(join(directory, "neral.sqlite"));
  raw.exec("PRAGMA busy_timeout = 5000");
  try {
    const version = raw.prepare("SELECT * FROM file_versions WHERE version_id = ?").get(first.version_id);
    const completion = raw.prepare("SELECT * FROM completion_records WHERE project_id = ?").get(project.project_id);
    const revision = raw.prepare("SELECT * FROM task_revisions WHERE project_id = ? LIMIT 1").get(project.project_id);
    const planRow = raw.prepare("SELECT * FROM plans WHERE project_id = ? LIMIT 1").get(project.project_id);
    const event = raw.prepare("SELECT * FROM events WHERE project_id = ? LIMIT 1").get(project.project_id);
    const file = raw.prepare("SELECT * FROM files WHERE project_id = ? LIMIT 1").get(project.project_id);
    const task = raw.prepare("SELECT * FROM tasks WHERE project_id = ? AND task_id = ?").get(project.project_id, a.task_id);
    // Both archive states are real before any rejected statement is attempted.
    assert.equal(task.state, "archived");
    assert.equal(raw.prepare("SELECT state FROM tasks WHERE project_id = ? AND task_id = ?")
      .get(project.project_id, b.task_id).state, "archived");
    assert.equal(raw.prepare("SELECT COUNT(*) AS total FROM task_dependencies WHERE project_id = ? AND task_id = ?")
      .get(project.project_id, b.task_id).total, 1);

    const rejected = [
      ["UPDATE file_versions SET name = 'renamed' WHERE version_id = ?", [version.version_id], /IMMUTABLE_FILE_VERSION/],
      ["UPDATE file_versions SET category = 'x' WHERE version_id = ?", [version.version_id], /IMMUTABLE_FILE_VERSION/],
      ["UPDATE file_versions SET member_id = ? WHERE version_id = ?", [memberId, version.version_id], /IMMUTABLE_FILE_VERSION/],
      ["UPDATE file_versions SET task_id = NULL WHERE version_id = ?", [version.version_id], /IMMUTABLE_FILE_VERSION/],
      ["DELETE FROM file_versions WHERE version_id = ?", [version.version_id], /IMMUTABLE_FILE_VERSION/],
      ["UPDATE files SET owner_member_id = ? WHERE file_id = ?", [memberId, file.file_id], /IMMUTABLE_FILE_RECORD/],
      ["DELETE FROM files WHERE file_id = ?", [file.file_id], /IMMUTABLE_FILE_RECORD/],
      ["UPDATE completion_records SET version_id = NULL WHERE completion_id = ?", [completion.completion_id], /IMMUTABLE_COMPLETION/],
      ["DELETE FROM completion_records WHERE completion_id = ?", [completion.completion_id], /IMMUTABLE_COMPLETION/],
      ["UPDATE task_revisions SET snapshot = '{}' WHERE task_id = ? AND task_rev = ?",
        [revision.task_id, revision.task_rev], /IMMUTABLE_TASK_REVISION/],
      ["DELETE FROM task_revisions WHERE task_id = ? AND task_rev = ?",
        [revision.task_id, revision.task_rev], /IMMUTABLE_TASK_REVISION/],
      ["UPDATE plans SET content = '[]' WHERE plan_id = ?", [planRow.plan_id], /IMMUTABLE_PLAN/],
      ["DELETE FROM plans WHERE plan_id = ?", [planRow.plan_id], /IMMUTABLE_PLAN/],
      ["UPDATE events SET type = 'tampered' WHERE cursor = ?", [event.cursor], /IMMUTABLE_EVENT/],
      ["DELETE FROM events WHERE cursor = ?", [event.cursor], /IMMUTABLE_EVENT/],
      ["UPDATE tasks SET state = 'open' WHERE task_id = ?", [task.task_id], /ARCHIVED_TASK_IMMUTABLE/],
      ["UPDATE tasks SET title = 'renamed' WHERE task_id = ?", [task.task_id], /ARCHIVED_TASK_IMMUTABLE/],
      ["DELETE FROM tasks WHERE task_id = ?", [task.task_id], /TASK_DELETE_FORBIDDEN/],
      ["DELETE FROM task_dependencies WHERE task_id = ?", [b.task_id], /ARCHIVED_TASK_IMMUTABLE/],
      ["INSERT INTO task_dependencies VALUES (?, ?, ?)", [project.project_id, task.task_id, b.task_id], /ARCHIVED_TASK_IMMUTABLE/],
      [`INSERT INTO file_versions (project_id, file_id, version_id, version_number, task_id, member_id, name,
        media_type, size_bytes, info_hash, seed_metadata_ref, created_at, category)
        VALUES (?, ?, ?, ?, ?, ?, 'overwrite.md', '文档', 1, ?, 'x', '2026-01-01', '')`,
        [project.project_id, file.file_id, randomUUID(), 1, a.task_id, memberId, "d".repeat(40)], /VERSION_NOT_APPENDED/],
    ];
    for (const [sql, args, expected] of rejected) {
      assert.throws(() => raw.prepare(sql).run(...args), expected, sql);
    }

    assert.deepEqual(raw.prepare("SELECT task_id, depends_on_task_id FROM task_dependencies WHERE project_id = ?")
      .all(project.project_id).map((row) => ({ ...row })),
    [{ task_id: b.task_id, depends_on_task_id: a.task_id }]);

    // The links that history depends on are still exactly where they were.
    const preserved = raw.prepare(`SELECT v.version_id, v.name, v.category, v.task_id, v.member_id, c.version_id AS completion_version
      FROM file_versions v JOIN completion_records c USING (project_id, version_id) WHERE v.project_id = ?`)
      .all(project.project_id);
    assert.equal(preserved.length, 1);
    assert.equal(preserved[0].name, version.name);
    assert.equal(preserved[0].category, "设计稿");
    assert.equal(preserved[0].task_id, a.task_id);
    assert.equal(preserved[0].completion_version, done.data.version_id);
    assert.equal(raw.prepare("SELECT COUNT(*) AS total FROM file_versions WHERE project_id = ?")
      .get(project.project_id).total, 2);
  } finally {
    raw.close();
  }
});

test("a new task attachment is still appended after archiving, and history stays append-only", async (t) => {
  const context = await setup(t);
  const { command } = context;
  const { data: project } = await command("create_project", {
    name: "追加版本", goal: "验证只追加", identity: identity("Owner"),
  });
  const key = { project_id: project.project_id };
  const { data: invite } = await command("create_invite", key);
  const joined = await command("redeem_invite", { identity: identity("Member") }, {},
    { invite: invite.invite_id + "." + invite.invite_secret });
  const member = { cookie: joined.cookie };
  const { data: plan } = await command("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "A", assignee_member_id: joined.data.member_id },
  ] });
  const [a] = plan.tasks;
  const first = await command("register_file", { ...key, task_id: a.task_id, delivery: { registration_proof: "one" } }, member);
  const second = await command("register_file", {
    ...key, task_id: a.task_id, delivery: { registration_proof: "two", file_id: first.data.file_id },
  }, member);
  assert.equal(second.data.version_number, 2);
  const third = await command("register_file", {
    ...key, task_id: a.task_id, delivery: { registration_proof: "three", file_id: first.data.file_id },
  }, member);
  assert.equal(third.data.version_number, 3);
  const versions = (await command("list_files", key)).data;
  assert.deepEqual(versions.map((row) => row.version_number), [3, 2, 1]);
  assert.equal(new Set(versions.map((row) => row.name)).size, 3);
  // Attaching a file never completes or accepts the task on its own.
  const task = (await command("get_task", { ...key, task_id: a.task_id })).data;
  assert.equal(task.state, "open");
  assert.deepEqual(task.completions, []);
});
