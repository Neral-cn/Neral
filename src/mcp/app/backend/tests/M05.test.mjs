import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHost } from "../src/api/server.mjs";

test("file adapter contract preserves immutable versions, authorization, transfer state and seeding state", async (t) => {
  // Explicit contract double. It never serves content or claims a real transfer.
  const root = mkdtempSync(join(tmpdir(), "neral-m05-"));
  let reportedPath = { state: "direct" };
  let availability = "available";
  let enterprise = "off";
  let registration;
  const requests = [];
  let bridge;
  let pendingCopy;
  const integration = {
    attachHost: (service) => { bridge = service; },
    connectionStatus: () => reportedPath,
    files: {
      validateRegistration(context) {
        registration = context;
        return { name: "交付示例.md", media_type: "文档", size_bytes: 25, info_hash: "a".repeat(40),
          seed_metadata_ref: "fixture:" + context.registration_proof };
      },
      access(context) {
        requests.push(context);
        if (context.operation === "copy") {
          const caught = pendingCopy;
          if (caught) {
            caught.enter(context);
            return caught.ready.then(() => ({ private_reference: "fixture-reference" }));
          }
          return { private_reference: "fixture-reference" };
        }
        if (context.operation === "download") return { state: "downloading", transfer_id: "fixture-transfer" };
        if (context.operation === "seed_enable") enterprise = "pulling";
        if (context.operation === "seed_disable") enterprise = "stopped";
        return { state: context.operation.startsWith("seed_") ? enterprise : availability };
      },
    },
  };
  const host = await startHost({ directory: root, port: 0, integration });
  t.after(async () => { await host.stop(); rmSync(root, { recursive: true, force: true }); });
  const post = async (path, payload, cookie) => {
    const response = await fetch(host.origin + path, { method: "POST", headers: {
      "Content-Type": "application/json", ...(cookie ? { cookie } : {}),
    }, body: JSON.stringify(payload) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie")?.split(";", 1)[0] };
  };
  const owner = (await post("/api/session/bootstrap", { setup: host.access.setup })).cookie;
  const command = (operation, input, cookie = owner, invite) => post("/api/commands/" + operation,
    { input, invite, idempotency_key: randomUUID() }, cookie);
  const { body: project } = await command("create_project", {
    name: "文件库夹具", goal: "验证边界", identity: { display_name: "负责人", handle: "owner" },
  });
  const key = { project_id: project.project_id };
  const { body: invite } = await command("create_invite", key);
  const member = await command("redeem_invite", { identity: { display_name: "编辑", handle: "editor" } },
    "", invite.invite_id + "." + invite.invite_secret);
  assert.equal(member.status, 200);
  const [sessionId, secret] = member.cookie.split("=")[1].split(".");
  assert.equal(bridge.authorizeDevice({ sessionId, secret }, key.project_id).member_id, member.body.member_id);
  assert.throws(() => bridge.authorizeDevice({ operatorId: "local-owner" }, key.project_id), { code: "SESSION_INVALID" });
  const { body: plan } = await command("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "交付", weight: 3, assignee_member_id: member.body.member_id },
  ] });
  const task = { ...key, task_id: plan.tasks[0].task_id, task_rev: 1 };
  const { body: finished } = await command("complete_task", { ...task, delivery: { registration_proof: "release-1" } }, member.cookie);
  assert.equal(finished.progress.percent, 100);
  assert.equal(registration.member_id, member.body.member_id);
  assert.equal(registration.task_id, task.task_id);
  const first = (await command("list_files", key, member.cookie)).body[0];
  const second = (await command("register_file", {
    ...task, delivery: { registration_proof: "release-2", file_id: first.file_id },
  }, member.cookie)).body;
  assert.equal(second.version_number, 2);
  assert.notEqual(second.version_id, first.version_id);
  const details = (await command("get_task", task, member.cookie)).body;
  assert.equal(details.completions[0].version_id, first.version_id);
  assert.ok((await command("list_files", key, member.cookie)).body.every((version) => !version.seed_metadata_ref));
  const access = (operation, cookie = member.cookie) => post("/api/files/access", {
    ...key, version_id: first.version_id, operation,
  }, cookie);

  assert.equal((await access("download", "")).status, 401);
  assert.equal(requests.length, 0);
  assert.equal((await access("seed_enable")).status, 403);
  assert.deepEqual((await access("copy")).body, { private_reference: "fixture-reference" });
  assert.equal((await access("download")).body.state, "downloading");
  assert.equal(requests.at(-1).version.version_id, first.version_id);
  assert.equal((await access("seed_enable", owner)).body.state, "pulling");
  enterprise = "verifying";
  assert.equal((await access("seed_status", owner)).body.state, "verifying");
  enterprise = "seeding";
  assert.equal((await access("seed_status", owner)).body.state, "seeding");
  assert.equal((await access("seed_disable", owner)).body.state, "stopped");
  availability = "waiting";
  assert.equal((await access("status")).body.state, "waiting");
  assert.equal((await command("get_project_progress", key, member.cookie)).body.percent, 100);
  availability = "available";
  assert.equal((await access("status")).body.state, "available");
  reportedPath = { state: "relay" };
  assert.equal((await (await fetch(host.origin + "/api/connection")).json()).transport.state, "relay");
  const ready = Promise.withResolvers();
  const entered = Promise.withResolvers();
  pendingCopy = { enter: entered.resolve, ready: ready.promise };
  const outstandingCopy = access("copy");
  try {
    const liveGrant = await entered.promise;
    assert.equal(liveGrant.confirmGrant().member_id, member.body.member_id);
    assert.equal((await command("revoke_member", { ...key, member_id: member.body.member_id })).status, 200);
    assert.throws(() => liveGrant.confirmGrant(), { code: "SESSION_INVALID" });
  } finally {
    ready.resolve();
  }
  const deniedCopy = await outstandingCopy;
  assert.equal(deniedCopy.status, 401);
  assert.equal(deniedCopy.body.private_reference, undefined);
  const reached = requests.length;
  assert.equal((await access("download")).status, 401);
  assert.equal(requests.length, reached);
  assert.throws(() => bridge.authorizeDevice({ sessionId, secret }, key.project_id), { code: "SESSION_INVALID" });
  const [revocation] = bridge.readRevocations(0);
  assert.equal(revocation.type, "member.revoked");
  assert.equal(revocation.details.member_id, member.body.member_id);
  assert.deepEqual(bridge.readRevocations(revocation.cursor), []);
});
