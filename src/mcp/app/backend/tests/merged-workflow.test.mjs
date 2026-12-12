import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHost } from "../src/api/server.mjs";
import { callHostTool } from "../src/mcp/connection.mjs";
import { joinProject, openMember } from "../src/net/client.mjs";
import { createNetworkIntegration } from "../src/net/integration.mjs";
import { networkInvitation } from "../src/net/invitations.mjs";

const fixture = JSON.parse(await readFile(new URL("../contracts/fixtures/shared-workflow.v1.json", import.meta.url)));

test("one MCP and Iroh workflow persists members, task history, file versions and progress in SQLite", { timeout: 40000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "neral-merged-"));
  const endpoints = [];
  let host;
  t.after(async () => {
    try {
      await Promise.allSettled(endpoints.map((endpoint) => endpoint.close()));
      await host?.stop();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
  host = await startHost({ directory, port: 0, integration: createNetworkIntegration({ enterprise: true }) });
  const binding = host.access.issueAgent("Codex");
  const browser = host.access.issueBrowser();
  const owner = host.access.browser({ headers: { cookie: "neral_operator=" + browser.credential } });
  const profile = { origin: host.origin, host_id: host.access.hostId, device_id: binding.binding_id, token: binding.credential };
  const call = (operation, args) => callHostTool(profile, operation, args);
  const write = (operation, args) => call(operation, { ...args, operation_key: randomUUID() });
  const project = await call("create_project", fixture.project);
  assert.equal((await call("create_project", fixture.project)).project_id, project.project_id);
  const id = { project_id: project.project_id };
  const progress = () => call("get_project_progress", id);
  const context = () => call("get_project_context", id);
  async function member(key, identity, memberId) {
    let invite;
    if (key === "owner") {
      const response = await fetch(host.origin + "/api/commands/create_invite", {
        method: "POST", headers: { "Content-Type": "application/json", cookie: "neral_operator=" + browser.credential },
        body: JSON.stringify({ input: { ...id, kind: "device", target_member_id: project.member_id }, idempotency_key: randomUUID() }),
      });
      assert.equal(response.status, 200);
      invite = await response.json();
    } else invite = await write("create_invite", { ...id, member_id: memberId });
    const identityFile = join(directory, key + ".key");
    const state = await joinProject(networkInvitation(invite.invite_url), { identityFile, profile: identity });
    const endpoint = await openMember(state, { identityFile });
    endpoints.push(endpoint);
    return { endpoint, id: state.memberId };
  }

  assert.equal((await context()).plan_summary, fixture.project.plan_summary);
  const { members: [slot] } = await write("add_member_slots", { ...id, display_names: [fixture.member.slotName] });
  assert.equal(slot.join_state, "pending");
  await write("set_member_preferences", { ...id, member_id: slot.member_id, preference: fixture.member.preference });
  const tasks = fixture.tasks.map((task, i) => ({ ...task, owner_id: i ? project.member_id : slot.member_id }));
  const draft = await write("apply_task_plan", { ...id, base_plan_rev: 0, tasks, mode: "draft" });
  assert.equal(draft.plan_rev, 0);
  assert.equal((await context()).tasks.length, 0);
  const request = { ...id, base_plan_rev: 0, tasks, mode: "publish", operation_key: randomUUID() };
  const plan = await call("apply_task_plan", request);
  assert.equal(plan.plan_rev, 1);
  assert.deepEqual(plan.tasks[1].dependencies, ["design"]);
  const { task_id: taskId } = plan.tasks[0];
  assert.equal((await call("apply_task_plan", request)).tasks[0].task_id, taskId);
  assert.equal((await progress()).pending_member_task_count, 1);
  const service = plan.tasks[1];
  const beforeDependencies = host.core.execute("complete_task", owner, {
    ...id, task_id: service.task_id, task_rev: service.task_rev,
  }, randomUUID());
  assert.equal(beforeDependencies.task.state, "completed");
  host.core.execute("reopen_task", owner, { ...id, task_id: service.task_id, task_rev: beforeDependencies.task.task_rev }, randomUUID());

  const source = await member("source", fixture.member, slot.member_id);
  assert.equal(source.id, slot.member_id);
  assert.equal((await progress()).pending_member_task_count, 0);
  const file = join(directory, fixture.file.name);
  await writeFile(file, fixture.file.content);
  const revise = host.core.execute("update_task", owner, {
    ...id, task_id: taskId, task_rev: plan.tasks[0].task_rev, title: "更新界面交付要求",
  }, randomUUID());
  const revision = revise.tasks[0].task_rev;
  const versionInput = {
    operationKey: fixture.file.operationKey, category: fixture.file.category, taskId, completeTask: true,
  };
  await assert.rejects(source.endpoint.seed(file, () => {}, versionInput), {
    code: "INVALID_INPUT", details: { field: "task_rev" },
  });
  await assert.rejects(source.endpoint.seed(file, () => {}, {
    ...versionInput, taskRev: plan.tasks[0].task_rev,
  }), { code: "REVISION_CONFLICT", status: 409 });
  assert.equal((await progress()).completed_points, 0);
  assert.equal((await context()).files.length, 0);
  const delivery = await source.endpoint.seed(file, () => {}, {
    ...versionInput, taskRev: revision,
  });
  assert.equal(delivery.version.version, fixture.expected.versionAfterDelivery);
  const delivered = await progress();
  assert.equal(delivered.total_points, fixture.expected.totalPoints);
  assert.equal(delivered.completed_points, fixture.expected.pointsAfterDelivery);
  assert.equal(delivered.progress_percent, fixture.expected.percentAfterDelivery);

  const reader = await member("reader", { name: "读者", alias: "reader" });
  const output = join(directory, "received.txt");
  const received = await reader.endpoint.downloadVersion(delivery.version.versionId, output);
  assert.equal(received.sha256, delivery.sha256);
  assert.equal(await readFile(output, "utf8"), fixture.file.content);
  const version = { ...id, version_id: delivery.version.versionId };
  const access = (operation) => host.core.fileAccess(owner, version, operation);
  assert.match((await access("copy")).private_reference, /^magnet:/);
  await access("seed_enable");
  let state;
  for (let tries = 0; tries < 40; tries++) {
    state = (await access("seed_status")).state;
    if (state === "active") break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(state, "active");

  const completed = (await context()).tasks.find((task) => task.task_id === taskId);
  const execute = (operation, input) => host.core.execute(operation, owner, { ...id, task_id: taskId, ...input }, randomUUID());
  const edited = execute("update_task", { task_rev: completed.task_rev, title: "校对界面草稿" });
  assert.equal(edited.tasks[0].state, "completed");
  const history = execute("get_task", {});
  assert.equal(history.completions.length, 1);
  assert.ok(history.revisions.some(({ snapshot }) => snapshot.title === completed.title));
  const reopened = execute("reopen_task", { task_rev: edited.tasks[0].task_rev });
  assert.equal((await progress()).completed_points, fixture.expected.pointsAfterReopen);

  await source.endpoint.close();
  endpoints.shift();
  const enterpriseOutput = join(directory, "enterprise.txt");
  await reader.endpoint.downloadVersion(delivery.version.versionId, enterpriseOutput);
  assert.equal(await readFile(enterpriseOutput, "utf8"), fixture.file.content);
  const general = await reader.endpoint.seed(file, () => {}, { operationKey: randomUUID(), category: "项目资料" });
  assert.equal(general.version.taskId, null);
  assert.equal((await context()).files.find((f) => f.version_id === general.version.versionId).category, "项目资料");
  const manager = await member("owner");
  assert.equal(manager.id, project.member_id);
  const updatedFile = join(directory, "updated.txt");
  await writeFile(updatedFile, fixture.file.content + "Revision 2.\n");
  const delegated = await manager.endpoint.seed(updatedFile, () => {}, {
    operationKey: randomUUID(), category: fixture.file.category, baseVersionId: delivery.version.versionId, completeTask: true,
    taskRev: reopened.task.task_rev,
  });
  assert.equal(delegated.version.fileId, delivery.version.fileId);
  assert.equal(delegated.version.version, 2);
  assert.equal(delegated.version.memberId, project.member_id);
  assert.equal(execute("get_task", {}).completions.length, 2);
  execute("revoke_member", { member_id: reader.id });
  await assert.rejects(reader.endpoint.project(), { code: "PROJECT_ACCESS_DENIED" });
});
