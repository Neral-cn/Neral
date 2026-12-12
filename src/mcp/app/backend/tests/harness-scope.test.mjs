import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startHost } from "../src/api/server.mjs";
import { writeTools } from "../src/mcp/contracts.mjs";

const identity = (name) => ({ display_name: name, handle: name.toLowerCase(), job_title: "设计" });

function cookies(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
}

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "neral-scope-"));
  const host = await startHost({ directory, port: 0 });
  t.after(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }); });
  const post = (path, input, credentials = {}) => fetch(host.origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...credentials }, body: JSON.stringify(input),
  });
  const claim = await post("/api/session/bootstrap", { setup: host.access.setup });
  const owner = { cookie: cookies(claim) };
  const command = async (operation, input, credentials = owner, envelope = {}) => {
    const response = await post("/api/commands/" + operation,
      { input, idempotency_key: randomUUID(), ...envelope }, credentials);
    return { status: response.status, data: await response.json(), cookie: cookies(response) };
  };
  const agentCall = (grant, operation, input, path = "/api/agent/commands/" + operation) => fetch(host.origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + grant.credential },
    body: JSON.stringify({ format: "mcp-v1", input: writeTools.has(operation)
      ? { ...input, operation_key: randomUUID() } : input }),
  });
  const issueAgent = async (hostLabel, scope) => {
    const response = await post("/api/agent-bindings", { action: "create", host: hostLabel, ...(scope ? { scope } : {}) }, owner);
    const body = await response.text();
    assert.equal(response.status, 201, body);
    return JSON.parse(body);
  };
  return { host, post, owner, command, agentCall, issueAgent, directory };
}

async function projectWithMember(context) {
  const { command } = context;
  const { data: project } = await command("create_project", {
    name: "范围项目", goal: "验证连接器范围", identity: identity("Owner"),
  });
  const key = { project_id: project.project_id };
  const { data: invite } = await command("create_invite", key);
  const joined = await command("redeem_invite", { identity: identity("Member") }, {},
    { invite: invite.invite_id + "." + invite.invite_secret });
  assert.equal(joined.status, 200);
  return { project, key, member: { ...joined.data, cookie: joined.cookie } };
}

test("a member-scoped connector reads its own project and is refused every plan, invite and project write", async (t) => {
  const context = await setup(t);
  const { host, command, agentCall, issueAgent } = context;
  const { project, key, member } = await projectWithMember(context);
  const other = (await command("create_project", { name: "另一个项目", goal: "隔离", identity: identity("Owner2") })).data;
  const scoped = await issueAgent("成员连接器", { project_id: project.project_id, member_id: member.member_id });

  const read = await agentCall(scoped, "get_project_context", key);
  assert.equal(read.status, 200);
  const context_ = await read.json();
  assert.equal(context_.project_id, project.project_id);
  assert.equal(context_.role, "member");
  assert.equal(context_.members.find((row) => row.member_id === member.member_id).project_role, "member");
  const progress = await agentCall(scoped, "get_project_progress", key);
  assert.equal(progress.status, 200);
  assert.equal((await progress.json()).project_id, project.project_id);

  for (const [operation, input] of [
    ["apply_task_plan", { ...key, base_plan_rev: 0, mode: "draft", tasks: [{ task_key: "a", title: "A",
      completion_condition: "完成", reason: "测试", points: 1 }] }],
    ["apply_task_plan", { ...key, base_plan_rev: 0, mode: "publish", tasks: [{ task_key: "a", title: "A",
      completion_condition: "完成", reason: "测试", points: 1 }] }],
    ["add_member_slots", { ...key, display_names: ["新占位"] }],
    ["create_invite", { ...key }],
    ["set_member_preferences", { ...key, member_id: member.member_id, preference: "只想做设计" }],
    ["create_project", { name: "越权建项", goal: "不应成功", owner_display_name: "Owner" }],
  ]) {
    const denied = await agentCall(scoped, operation, input);
    assert.equal(denied.status, 403, operation);
    assert.equal((await denied.json()).error.code, "AGENT_SCOPE_FORBIDDEN", operation);
  }
  assert.equal((await agentCall(scoped, "get_project_context", { project_id: other.project_id })).status, 404);

  // The receipt route of the same grant must not become a write path either.
  const receipt = await fetch(host.origin + "/api/agent/receipt", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + scoped.credential },
    body: JSON.stringify({ format: "mcp-v1", operation: "apply_task_plan",
      input: { ...key, base_plan_rev: 0, mode: "publish", tasks: [] } }),
  });
  assert.equal(receipt.status, 403);
  assert.equal((await receipt.json()).error.code, "AGENT_SCOPE_FORBIDDEN");

  const snapshot = await command("get_project_context", key);
  assert.equal(snapshot.data.tasks.length, 0);
  assert.equal(snapshot.data.project.plan_rev, 0);

  const bindings = await (await fetch(host.origin + "/api/connection", { headers: context.owner })).json();
  const listed = bindings.agent_bindings.find((row) => row.binding_id === scoped.binding_id);
  assert.equal(listed.project_id, project.project_id);
  assert.equal(listed.member_id, member.member_id);
  assert.equal(Object.hasOwn(listed, "credential"), false);

  const revoked = await context.post("/api/agent-bindings", { action: "revoke", binding_id: scoped.binding_id }, context.owner);
  assert.equal(revoked.status, 200);
  assert.equal((await agentCall(scoped, "get_project_context", key)).status, 401);
});

test("an ordinary member browser session cannot save drafts, publish plans, reassign or invite", async (t) => {
  const context = await setup(t);
  const { command } = context;
  const { key, member } = await projectWithMember(context);
  const memberCredential = { cookie: member.cookie };
  const plan = { ...key, plan_rev: 0, mode: "publish", tasks: [{ title: "越权任务" }] };
  for (const [operation, input] of [
    ["apply_task_plan", plan],
    ["apply_task_plan", { ...plan, mode: "draft" }],
    ["update_task", { ...key, task_id: randomUUID(), task_rev: 1, title: "改派" }],
    ["archive_task", { ...key, task_id: randomUUID(), task_rev: 1 }],
    ["reopen_task", { ...key, task_id: randomUUID(), task_rev: 1 }],
    ["create_invite", key],
    ["add_member_slots", { ...key, slots: [{ display_name: "占位" }] }],
    ["set_member_preferences", { ...key, member_id: member.member_id, strengths: ["设计"] }],
    ["revoke_member", { ...key, member_id: member.member_id }],
  ]) {
    const denied = await command(operation, input, memberCredential);
    assert.equal(denied.status, 403, operation);
    assert.equal(denied.data.error.code, "ADMIN_REQUIRED", operation);
  }
  assert.equal((await command("get_project_context", key, memberCredential)).data.role, "member");
});

test("the administrator connector still saves a draft and publishes the same plan", async (t) => {
  const context = await setup(t);
  const { agentCall, issueAgent } = context;
  const { key } = await projectWithMember(context);
  const admin = await issueAgent("管理员连接器");
  const task = { task_key: "design", title: "设计稿", completion_condition: "通过评审", reason: "负责人指定", points: 3 };
  const draft = await agentCall(admin, "apply_task_plan", { ...key, base_plan_rev: 0, mode: "draft", tasks: [task] });
  assert.equal(draft.status, 200);
  assert.equal((await draft.json()).mode, "draft");
  assert.equal((await agentCall(admin, "get_project_context", key)).status, 200);
  const published = await agentCall(admin, "apply_task_plan", { ...key, base_plan_rev: 0, mode: "publish", tasks: [task] });
  assert.equal(published.status, 200);
  const body = await published.json();
  assert.equal(body.mode, "publish");
  assert.equal(body.plan_rev, 1);
  assert.equal(body.tasks[0].task_key, "design");
});

test("the packaged stdio connector only exposes the tools its grant is scoped to", { timeout: 20000 }, async (t) => {
  const context = await setup(t);
  const { host, issueAgent, directory } = context;
  const { project, member } = await projectWithMember(context);
  const scoped = await issueAgent("成员连接器", { project_id: project.project_id, member_id: member.member_id });
  writeFileSync(join(directory, "host-member.json"), JSON.stringify({
    origin: host.origin, host_id: host.access.hostId, device_id: scoped.binding_id, token: scoped.credential,
  }), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp/stdio.mjs", import.meta.url)), "member"], {
    env: { ...process.env, NERAL_MCP_CONFIG_DIR: directory }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
  });
  const closed = once(child, "exit");
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let id = 0;
  const send = (method, params, requestId) => child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method, params, ...(requestId === undefined ? {} : { id: requestId }),
  }) + "\n");
  const call = async (method, params) => {
    send(method, params, ++id);
    const response = JSON.parse((await reader.next()).value);
    assert.equal(response.id, id);
    assert.ok(response.result && !response.result.isError, JSON.stringify(response.result ?? response.error));
    return response.result;
  };
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  send("notifications/initialized");
  const listed = await call("tools/list", {});
  assert.deepEqual(listed.tools.map(({ name }) => name).sort(), ["get_project_context", "get_project_progress"]);
  const serialized = JSON.stringify(listed);
  assert.ok(!serialized.includes(scoped.credential), "the connector must never publish its own credential");
  const read = await call("tools/call", { name: "get_project_context", arguments: { project_id: project.project_id } });
  assert.equal(read.structuredContent.role, "member");
  assert.ok(!JSON.stringify(read).includes(scoped.credential));
});
