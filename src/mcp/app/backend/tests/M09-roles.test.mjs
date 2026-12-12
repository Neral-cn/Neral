import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createCore } from "../src/domain/core.mjs";
import { openDatabase, transaction } from "../src/store/database.mjs";

const owner = { operatorId: "role-test-operator" };
const person = (handle) => ({ display_name: handle, handle, job_title: "成员" });
const credentialFor = (invite) => ({ inviteId: invite.invite_id, secret: invite.invite_secret });
const failure = (status, code) => (error) => error.status === status && error.code === code;

function storage(t) {
  const root = mkdtempSync(join(tmpdir(), "neral-roles-"));
  const path = join(root, "neral.sqlite");
  const key = randomBytes(32);
  const open = () => {
    const db = openDatabase(path);
    return { db, core: createCore(db, { secretKey: key }) };
  };
  const first = open();
  t.after(() => first.db.close());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (operation, input, credential = owner, requestKey = randomUUID()) =>
    first.core.execute(operation, credential, input, requestKey);
  return { root, path, key, open, ...first, run };
}

function redeem(run, projectId, invite, identity) {
  const joined = run("redeem_invite", { identity }, credentialFor(invite));
  return { ...joined, credential: { sessionId: joined.session_id, secret: joined.session_secret } };
}

test("migration 009 upgrades an 8-version database, preserves members and allows admin roles", (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-roles-migrate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = join(root, "v8");
  mkdirSync(stage);
  const migrations = new URL("../src/store/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter((name) => /^00[1-8]-/.test(name))) {
    cpSync(new URL(name, migrations), join(stage, name));
  }
  const path = join(root, "data.sqlite");
  const old = openDatabase(path, { migrationDirectory: pathToFileURL(stage + sep) });
  try {
    transaction(old, () => old.exec(`
      INSERT INTO projects (project_id, name, goal, owner_member_id, owner_operator_id, created_at, updated_at)
        VALUES ('p', 'Legacy', 'Preserve', 'owner', 'operator', '2026-01-01', '2026-01-01');
      INSERT INTO project_members (project_id, member_id, display_name, handle, job_title, role, membership_state, created_at, joined_at)
        VALUES ('p','owner','Owner','owner','','owner','joined','2026-01-01','2026-01-01');
      INSERT INTO project_members (project_id, member_id, display_name, handle, job_title, role, membership_state, created_at, joined_at)
        VALUES ('p','member','Member','member','','member','joined','2026-01-02','2026-01-02');
      INSERT INTO invitations (invite_id, project_id, kind, target_member_id, created_by, secret_hash, created_at, expires_at)
        VALUES ('i','p','ordinary',NULL,'owner','hash','2026-01-01','2030-01-01');
    `));
  } finally {
    old.close();
  }
  const upgraded = openDatabase(path);
  try {
    assert.equal(upgraded.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 9);
    assert.deepEqual(upgraded.prepare("SELECT member_id, role FROM project_members ORDER BY member_id").all()
      .map((row) => ({ ...row })), [{ member_id: "member", role: "member" }, { member_id: "owner", role: "owner" }]);
    assert.equal(upgraded.prepare("SELECT invite_role FROM invitations WHERE invite_id = 'i'").get().invite_role, "member");
    transaction(upgraded, () => upgraded.exec(`
      INSERT INTO project_members (project_id, member_id, display_name, handle, job_title, role, membership_state, created_at, joined_at)
        VALUES ('p','admin','Admin','admin','','admin','joined','2026-01-03','2026-01-03');
    `));
    assert.equal(upgraded.prepare("SELECT role FROM project_members WHERE member_id = 'admin'").get().role, "admin");
    assert.throws(() => upgraded.exec(`INSERT INTO project_members
      (project_id, member_id, display_name, handle, job_title, role, membership_state, created_at)
      VALUES ('p','bad','Bad','bad','','manager','joined','2026-01-04')`), /CHECK constraint failed/);
    assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(upgraded.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  } finally {
    upgraded.close();
  }
});

test("mixed-role creation, slot/ordinary invites, restart persistence and admin/member authorization differ", (t) => {
  const state = storage(t);
  const { run, db } = state;
  const created = run("create_project", {
    name: "混合角色", goal: "验证管理员与成员", identity: person("owner"),
    slots: [{ display_name: "Admin", handle: "admin", role: "admin" }, { display_name: "Member", handle: "member", role: "member" }],
  });
  const id = { project_id: created.project_id };
  let context = run("get_project_context", id);
  const adminSlot = context.members.find((member) => member.handle === "admin");
  const memberSlot = context.members.find((member) => member.handle === "member");
  assert.equal(adminSlot.role, "admin");
  assert.equal(memberSlot.role, "member");
  assert.equal(adminSlot.membership_state, "pending");
  assert.match(adminSlot.member_id, /^[0-9a-f-]{36}$/);
  assert.equal(context.capabilities.owner, true);
  assert.equal(context.capabilities.admin, true);
  assert.equal(context.capabilities.delete_project, false);

  // 定向邀请沿用占位角色，兑换后仍是 admin。
  const adminInvite = run("create_invite", { ...id, kind: "slot", target_member_id: adminSlot.member_id });
  assert.equal(run("preview_invite", {}, credentialFor(adminInvite)).role, "admin");
  const admin = redeem(run, id.project_id, adminInvite, { display_name: "Admin", handle: "admin" });
  const adminContext = run("get_project_context", id, admin.credential);
  assert.equal(adminContext.role, "admin");
  assert.equal(adminContext.capabilities.owner, false);
  assert.equal(adminContext.capabilities.admin, true);
  assert.equal(adminContext.capabilities.manage_members, true);
  assert.equal(adminContext.capabilities.manage_host, false);
  assert.equal(adminContext.capabilities.delete_project, false);

  const memberInvite = run("create_invite", { ...id, kind: "slot", target_member_id: memberSlot.member_id });
  const member = redeem(run, id.project_id, memberInvite, { display_name: "Member", handle: "member" });
  const memberContext = run("get_project_context", id, member.credential);
  assert.equal(memberContext.role, "member");
  assert.equal(memberContext.capabilities.admin, false);

  // 普通邀请可以预先指定 admin；兑换后生效。
  const ordinary = run("create_invite", { ...id, role: "admin" });
  const ownerDevice = run("create_invite", { ...id, kind: "device", target_member_id: context.project.owner_member_id });
  assert.throws(() => run("create_invite", { ...id, kind: "device", target_member_id: context.project.owner_member_id }, admin.credential), failure(403, "OWNER_REQUIRED"));
  for (const invitation of [ordinary, ownerDevice]) {
    for (const action of ["copy_invite", "revoke_invite"]) {
      assert.throws(() => run(action, { ...id, invite_id: invitation.invite_id }, admin.credential), failure(403, "OWNER_REQUIRED"));
    }
  }
  assert.equal(run("preview_invite", {}, credentialFor(ordinary)).role, "admin");
  const extraAdmin = redeem(run, id.project_id, ordinary, { display_name: "Extra", handle: "extra" });
  assert.equal(run("get_project_context", id, extraAdmin.credential).role, "admin");

  // 管理员可做项目管理；成员不能。
  const planned = run("apply_task_plan", { ...id, plan_rev: 0, tasks: [
    { title: "管理员发布", assignee_member_id: member.member_id },
    { title: "管理员自己", assignee_member_id: admin.member_id },
  ] }, admin.credential).tasks;
  const task = planned.find((row) => row.title === "管理员发布");
  assert.ok(task);
  const adminTask = planned.find((row) => row.title === "管理员自己");
  assert.equal(run("get_project_context", id, admin.credential).tasks.length, 2);
  assert.equal(run("get_project_context", id, member.credential).tasks.length, 1);
  assert.equal(run("get_task", { ...id, task_id: adminTask.task_id }, admin.credential).task_id, adminTask.task_id);
  assert.throws(() => run("get_task", { ...id, task_id: adminTask.task_id }, member.credential), failure(404, "TASK_NOT_FOUND"));
  run("set_member_preferences", { ...id, member_id: member.member_id, strengths: ["测试"] }, admin.credential);
  run("update_task", { ...id, task_id: task.task_id, task_rev: 1, title: "管理员改名" }, admin.credential);
  const inviteByAdmin = run("create_invite", { ...id, role: "member" }, admin.credential);
  assert.equal(inviteByAdmin.kind, "ordinary");
  // 额外管理员不能自行扩大管理员集合：任命管理员只属于所有者。
  assert.throws(() => run("create_invite", { ...id, role: "admin" }, admin.credential), failure(403, "OWNER_REQUIRED"));
  assert.throws(() => run("add_member_slots", { ...id, slots: [{ display_name: "Sneaky", role: "admin" }] }, admin.credential),
    failure(403, "OWNER_REQUIRED"));
  const adminSlotByOwner = run("add_member_slots", { ...id, slots: [{ display_name: "Second admin", role: "admin" }] });
  assert.equal(adminSlotByOwner.members[0].role, "admin");

  for (const operation of ["create_invite", "add_member_slots", "set_member_preferences", "apply_task_plan", "reopen_task"]) {
    const input = operation === "add_member_slots" ? { ...id, slots: [{ display_name: "x", handle: "x" }] }
      : operation === "set_member_preferences" ? { ...id, member_id: member.member_id, strengths: [] }
      : operation === "apply_task_plan" ? { ...id, plan_rev: 99, tasks: [{ title: "x" }] }
      : operation === "reopen_task" ? { ...id, task_id: task.task_id, task_rev: 99 }
      : { ...id };
    assert.throws(() => run(operation, input, member.credential), failure(403, "ADMIN_REQUIRED"), operation);
  }

  // owner 专属边界：管理员不能删除项目、不能移出所有者或其他管理员。
  assert.throws(() => run("delete_project", { ...id, confirmation_name: "混合角色" }, admin.credential), failure(401, "OPERATOR_REQUIRED"));
  assert.throws(() => run("revoke_member", { ...id, member_id: context.project.owner_member_id }, admin.credential),
    failure(403, "OWNER_REQUIRED"));
  assert.throws(() => run("revoke_member", { ...id, member_id: extraAdmin.member_id }, admin.credential),
    failure(403, "OWNER_REQUIRED"));
  // 管理员可以移出普通成员。
  run("revoke_member", { ...id, member_id: member.member_id }, admin.credential);
  assert.throws(() => run("get_project_context", id, member.credential), failure(401, "SESSION_INVALID"));

  // 重启：角色、归属、邀请和会话保持；节点身份由 host.key 决定，不在本测试重复。
  const rolesBefore = db.prepare("SELECT member_id, role FROM project_members WHERE project_id = ? ORDER BY member_id").all(id.project_id);
  const invitationsBefore = db.prepare("SELECT invite_id, invite_role FROM invitations WHERE project_id = ? ORDER BY invite_id").all(id.project_id);
  const restarted = state.open();
  try {
    const after = restarted.core.execute("get_project_context", admin.credential, id);
    assert.equal(after.role, "admin");
    assert.equal(after.project.owner_member_id, created.member_id);
    assert.deepEqual(restarted.db.prepare("SELECT member_id, role FROM project_members WHERE project_id = ? ORDER BY member_id").all(id.project_id)
      .map((row) => ({ ...row })), rolesBefore.map((row) => ({ ...row })));
    assert.deepEqual(restarted.db.prepare("SELECT invite_id, invite_role FROM invitations WHERE project_id = ? ORDER BY invite_id").all(id.project_id)
      .map((row) => ({ ...row })), invitationsBefore.map((row) => ({ ...row })));
  } finally {
    restarted.db.close();
  }
});

test("old string slots stay member, repeated/expired/misused invitations are rejected", (t) => {
  let now = new Date("2026-12-08T00:00:00Z");
  const root = mkdtempSync(join(tmpdir(), "neral-invite-roles-"));
  const db = openDatabase(join(root, "neral.sqlite"));
  t.after(() => db.close());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const core = createCore(db, { secretKey: randomBytes(32), now: () => now });
  const run = (operation, input, credential = owner, key = randomUUID()) => core.execute(operation, credential, input, key);

  // 旧 slots 字符串仍然创建默认 member 占位，不报错也不被丢弃。
  const project = run("create_project", { name: "旧调用", goal: "兼容", identity: person("owner"), slots: ["Alice", "Bob"] });
  const id = { project_id: project.project_id };
  const context = run("get_project_context", id);
  assert.deepEqual(context.members.filter((member) => member.role !== "owner").map((member) => member.role), ["member", "member"]);

  const invite = run("create_invite", { ...id, role: "admin", expires_in_seconds: 10 });
  const first = redeem(run, id.project_id, invite, { display_name: "Once", handle: "once" });
  assert.equal(run("get_project_context", id, first.credential).role, "admin");
  // 同一邀请第二次兑换被拒绝，且没有产生第二个成员。
  assert.throws(() => run("redeem_invite", { identity: person("twice") }, credentialFor(invite)), failure(409, "INVITE_USED"));
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM project_members WHERE project_id = ? AND handle = 'twice'").get(id.project_id).total, 0);
  // 错误 secret 不能兑换。
  assert.throws(() => run("redeem_invite", { identity: person("bad") }, { inviteId: invite.invite_id, secret: "x".repeat(43) }),
    failure(404, "INVITE_NOT_FOUND"));
  // 过期邀请不能预览为 unused，也不能兑换。
  const short = run("create_invite", { ...id, expires_in_seconds: 1 });
  now = new Date("2026-12-08T00:00:11Z");
  assert.equal(run("preview_invite", {}, credentialFor(short)).state, "expired");
  assert.throws(() => run("redeem_invite", { identity: person("late") }, credentialFor(short)), failure(409, "INVITE_EXPIRED"));
  // 撤销后的邀请不可兑换。
  const revoked = run("create_invite", { ...id });
  run("revoke_invite", { ...id, invite_id: revoked.invite_id });
  assert.throws(() => run("redeem_invite", { identity: person("revoked") }, credentialFor(revoked)), failure(409, "INVITE_REVOKED"));
  // 其它项目的邀请绑定其自身项目：兑换只会进入邀请所属项目，不会写入当前项目。
  const other = run("create_project", { name: "另一个", goal: "隔离", identity: person("owner2") });
  const foreign = run("create_invite", { project_id: other.project_id });
  const foreignJoin = run("redeem_invite", { project_id: id.project_id, identity: person("cross") }, credentialFor(foreign));
  assert.equal(foreignJoin.project_id, other.project_id);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM project_members WHERE project_id = ? AND handle = 'cross'").get(id.project_id).total, 0);
});
