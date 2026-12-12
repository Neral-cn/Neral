import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHost } from "../src/api/server.mjs";

const contract = JSON.parse(readFileSync(new URL("../contracts/fixtures/agent-tools.json", import.meta.url), "utf8"));

test("the seven provisional MCP tools map to authorized core commands and shared receipts", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "neral-agent-"));
  const host = await startHost({ directory, port: 0 });
  t.after(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }); });
  const grant = host.access.issueAgent("Codex");
  const toolNames = new Set();
  const headers = { Authorization: "Bearer " + grant.credential, "Content-Type": "application/json" };
  const post = (path, json) => fetch(host.origin + path, { method: "POST", headers, body: JSON.stringify(json) });
  async function call(name, input, key = randomUUID()) {
    toolNames.add(name);
    const response = await post("/api/agent/commands/" + name, { input, idempotency_key: key });
    assert.equal(response.status, 200, name);
    return response.json();
  }
  const key = randomUUID();
  const project = await call("create_project", contract.create_project, key);
  const id = { project_id: project.project_id };
  const original = await post("/api/agent/receipt", { operation: "create_project", idempotency_key: key });
  assert.deepEqual((await original.json()).result, project);
  const empty = await call("get_project_context", id);
  assert.equal(empty.tasks.length, 0);
  const { members: [slot] } = await call("add_member_slots", { ...id, slots: [contract.slot] });
  const invite = await call("create_invite", { ...id, kind: "slot", target_member_id: slot.member_id });
  assert.equal(invite.target_member_id, slot.member_id);
  await call("set_member_preferences", { ...id, member_id: slot.member_id, strengths: contract.strengths });
  const plan = await call("apply_task_plan", { ...id, plan_rev: 0, tasks: [
    { ...contract.task, assignee_member_id: slot.member_id },
  ] });
  assert.equal(plan.tasks[0].assignee_member_id, slot.member_id);
  assert.equal(plan.plan_rev, 1);
  const progress = await call("get_project_progress", id);
  assert.equal(progress.pending_member_tasks, 1);
  assert.equal(progress.total_weight, contract.task.weight);
  assert.deepEqual([...toolNames], contract.operations);
});

test("the packaged stdio connector uses the imported host grant to create and read a real project", { timeout: 15000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "neral-agent-stdio-"));
  const host = await startHost({ directory, port: 0 });
  const grant = host.access.issueAgent("Codex");
  writeFileSync(join(directory, "host-local.json"), JSON.stringify({
    origin: host.origin, host_id: host.access.hostId, device_id: grant.binding_id, token: grant.credential,
  }), { mode: 0o600 });
  const entry = fileURLToPath(new URL("../src/mcp/stdio.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry, "local"], {
    env: { ...process.env, NERAL_MCP_CONFIG_DIR: directory }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
  });
  const closed = once(child, "exit");
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await host.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  let id = 0;
  const message = (method, params, requestId) => child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method, params, ...(requestId === undefined ? {} : { id: requestId }),
  }) + "\n");
  async function call(method, params) {
    message(method, params, ++id);
    const response = JSON.parse((await reader.next()).value);
    assert.equal(response.id, id);
    assert.ok(response.result && !response.result.isError, JSON.stringify(response.result ?? response.error));
    return response.result.structuredContent ?? response.result;
  }
  await call("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" },
  });
  message("notifications/initialized");
  const names = (await call("tools/list", {})).tools.map(({ name }) => name);
  assert.deepEqual(new Set(names), new Set(contract.operations));
  const project = await call("tools/call", { name: "create_project", arguments: {
    name: "Stdio project", goal: "Shared SQLite", owner_display_name: "Owner", operation_key: randomUUID(),
  } });
  const info = await call("tools/call", { name: "get_project_context", arguments: { project_id: project.project_id } });
  assert.equal(info.name, "Stdio project");
});
