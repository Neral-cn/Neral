import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startHost } from "../src/api/server.mjs";
import { createConnectorDelivery } from "../src/mcp/connector-delivery.mjs";
import { localToolSpecs } from "../src/mcp/contracts.mjs";
import { joinProject, openMember } from "../src/net/client.mjs";
import { createNetworkIntegration } from "../src/net/integration.mjs";
import { networkInvitation } from "../src/net/invitations.mjs";
import { trackerAddress } from "../src/net/project-host.mjs";
import { createSeed } from "../src/torrent/torrent.mjs";

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const root = fileURLToPath(new URL("../", import.meta.url));

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "neral-delivery-"));
  const outside = await mkdtemp(join(tmpdir(), "neral-delivery-outside-"));
  const connector = await mkdtemp(join(tmpdir(), "neral-connector-"));
  const endpoints = [];
  const deliveries = [];
  let host;
  t.after(async () => {
    try {
      await Promise.allSettled(endpoints.map((endpoint) => endpoint.close()));
      await Promise.allSettled(deliveries.map((delivery) => delivery.close()));
      await host?.stop();
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
      await rm(connector, { recursive: true, force: true });
    }
  });
  const integration = createNetworkIntegration({ relayUrl: "", bindAddress: "" });
  host = await startHost({ directory, port: 0, integration });
  const browser = host.access.issueBrowser();
  const owner = host.access.browser({ headers: { cookie: "neral_operator=" + browser.credential } });
  const execute = (operation, input) => host.core.execute(operation, owner, input, randomUUID());
  const newDelivery = (options) => {
    const delivery = createConnectorDelivery({ directory: connector, ...options });
    deliveries.push(delivery);
    return delivery;
  };
  return { directory, outside, connector, endpoints, integration, host, owner, execute, newDelivery };
}

async function joinedMember(context, projectId, name) {
  const { execute, host, integration, directory } = context;
  const invite = execute("create_invite", { project_id: projectId, kind: "ordinary" });
  const link = await integration.invitationLink({
    host_id: host.access.hostId, project_id: projectId,
    invite_code: invite.invite_id + "." + invite.invite_secret, expires_at: invite.expires_at,
  });
  const stateFile = join(directory, name + ".json");
  const identityFile = stateFile + ".key";
  const state = await joinProject(networkInvitation(link), { identityFile, profile: { name, alias: name } });
  await writeFile(stateFile, JSON.stringify(state, null, 2));
  const [sessionId, secret] = state.token.split(".");
  return { state, stateFile, identityFile, memberId: state.memberId, credential: { sessionId, secret } };
}

function memberCommand(context, member) {
  return (operation, input) => context.host.core.execute(operation, member.credential, input, randomUUID());
}

test("the connector reads a local source file, seeds it privately, registers the version and a second member downloads it", { timeout: 120000 }, async (t) => {
  const context = await setup(t);
  const { directory, connector, execute, host, newDelivery } = context;
  const project = execute("create_project", {
    name: "真实交付", goal: "验证受控交付", identity: { display_name: "负责人", handle: "owner" },
  });
  const projectId = project.project_id;
  const key = { project_id: projectId };
  const deliverer = await joinedMember(context, projectId, "member");
  const plan = execute("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "设计稿", weight: 2, assignee_member_id: deliverer.memberId, client_key: "@design" },
  ] });
  const [task] = plan.tasks;
  await writeFile(join(connector, "delivery.json"), JSON.stringify({
    projects: { [projectId]: { member_state_file: deliverer.stateFile, allowed_roots: [directory] } },
  }));

  const source = join(directory, "交付样例.bin");
  const payload = randomBytes(300 * 1024);
  await writeFile(source, payload);

  const delivery = newDelivery({ seedLimit: 1 });
  const operationKey = randomUUID();
  const input = { project_id: projectId, task_id: task.task_id, file_path: source, category: "设计稿" };
  const [delivered, concurrentReplay] = await Promise.all([
    delivery.deliver(input, operationKey),
    delivery.deliver(input, operationKey),
  ]);
  assert.notEqual(delivered.replayed, concurrentReplay.replayed);
  assert.equal(concurrentReplay.version.version_id, delivered.version.version_id);
  assert.equal(concurrentReplay.seeding, true);
  assert.equal(delivered.file.sha256, sha256(payload));
  assert.equal(delivered.file.size_bytes, payload.length);
  assert.equal(delivered.read_back, "host_record");
  assert.equal(delivered.version.task_id, task.task_id);
  assert.equal(delivered.version.sha256, sha256(payload));
  assert.equal(delivered.member_id, deliverer.memberId);
  assert.equal(delivered.seeding, true);
  const magnet = decodeURIComponent(delivered.file.magnet);
  assert.ok(magnet.startsWith("magnet:?"), magnet);
  assert.ok(magnet.includes("urn:btih:" + delivered.file.info_hash), magnet);
  assert.ok(magnet.includes("tr=neral://"), magnet);

  // The host really holds the version, and attaching it never completes or accepts the task.
  const files = execute("list_files", key);
  assert.equal(files.length, 1);
  assert.equal(files[0].version_id, delivered.version.version_id);
  const before = execute("get_task", { ...key, task_id: task.task_id });
  assert.equal(before.state, "open");
  assert.deepEqual(before.completions, []);

  // The same key with the same parameters replays the original record without a second version.
  const replay = await delivery.deliver(input, operationKey);
  assert.equal(replay.replayed, true);
  assert.equal(replay.version.version_id, delivered.version.version_id);
  assert.equal(execute("list_files", key).length, 1);

  // A different parameter under the same key is refused.
  await assert.rejects(() => delivery.deliver({ ...input, category: "其他" }, operationKey),
    (error) => error.code === "DELIVERY_KEY_CONFLICT" && error.status === 409);

  // A second member retrieves the seeded bytes and the hash matches the delivered file.
  const reader = await joinedMember(context, projectId, "reader");
  const endpoint = await openMember(reader.state, { identityFile: reader.identityFile });
  const received = await endpoint.downloadVersion(delivered.version.version_id, join(directory, "received.bin"));
  assert.equal(received.sha256, sha256(payload));
  assert.deepEqual(await readFile(join(directory, "received.bin")), payload);
  await endpoint.close();

  // A restarted connector answers from the host archive instead of registering twice.
  await delivery.close();
  const restarted = newDelivery();
  const archived = await restarted.deliver(input, operationKey);
  assert.equal(archived.replayed, true);
  assert.equal(archived.version.version_id, delivered.version.version_id);
  assert.equal(archived.seeding, false);
  assert.equal(execute("list_files", key).length, 1);

  // The archive query is scoped to the member session that registered the version.
  const receipt = await restarted.receipt({ project_id: projectId, task_id: task.task_id, category: "设计稿" }, operationKey);
  assert.equal(receipt.found, true);
  assert.equal(receipt.result.version.version_id, delivered.version.version_id);
  await restarted.close();

  await writeFile(join(connector, "delivery.json"), JSON.stringify({
    projects: { [projectId]: { member_state_file: reader.stateFile, allowed_roots: [directory] } },
  }));
  const stranger = newDelivery();
  const denied = await stranger.receipt({ project_id: projectId }, operationKey);
  assert.equal(denied.found, false);

  // The removed HTTP action no longer accepts a server file path.
  const grant = host.access.issueAgent("交付连接器");
  const response = await fetch(host.origin + "/api/agent/commands/deliver_task_file", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + grant.credential },
    body: JSON.stringify({ format: "mcp-v1", input: { ...input, operation_key: randomUUID() } }),
  });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "OPERATION_NOT_FOUND");
  assert.equal(execute("list_files", key).length, 1);
});

test("the connector refuses unconfigured projects, unapproved paths, other members' tasks and closed tasks", { timeout: 120000 }, async (t) => {
  const context = await setup(t);
  const { directory, outside, connector, execute, newDelivery } = context;
  const project = execute("create_project", {
    name: "交付边界", goal: "验证拒绝路径", identity: { display_name: "负责人", handle: "owner" },
  });
  const projectId = project.project_id;
  const key = { project_id: projectId };
  const deliverer = await joinedMember(context, projectId, "member");
  const other = await joinedMember(context, projectId, "other");
  const plan = execute("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "设计稿", assignee_member_id: deliverer.memberId, client_key: "@design" },
    { title: "别人的任务", assignee_member_id: other.memberId, client_key: "@other" },
    { title: "已完成的任务", assignee_member_id: deliverer.memberId, client_key: "@done" },
  ] });
  const [mine, theirs, finished] = plan.tasks;
  const otherProject = execute("create_project", {
    name: "另一个项目", goal: "跨项目边界", identity: { display_name: "负责人", handle: "owner" },
  });
  await writeFile(join(connector, "delivery.json"), JSON.stringify({
    projects: {
      [projectId]: { member_state_file: deliverer.stateFile, allowed_roots: [directory] },
      [otherProject.project_id]: { member_state_file: deliverer.stateFile, allowed_roots: [directory] },
    },
  }));
  const source = join(directory, "批准.bin");
  await writeFile(source, randomBytes(2048));
  const forbidden = join(outside, "越权.bin");
  await writeFile(forbidden, randomBytes(1024));

  const delivery = newDelivery();
  const deliver = (input) => delivery.deliver({ project_id: projectId, category: "设计稿", ...input }, randomUUID());

  // A member credential of another project never delivers into this one.
  await assert.rejects(() => delivery.deliver({
    project_id: otherProject.project_id, task_id: mine.task_id, file_path: source, category: "设计稿",
  }, randomUUID()), (error) => error.code === "DELIVERY_MEMBER_PROJECT_MISMATCH");

  await assert.rejects(() => deliver({ task_id: mine.task_id, file_path: forbidden }),
    (error) => error.code === "DELIVERY_PATH_FORBIDDEN" && error.status === 403);
  await assert.rejects(() => deliver({ task_id: mine.task_id, file_path: deliverer.stateFile }),
    (error) => error.code === "DELIVERY_PATH_FORBIDDEN" && error.status === 403);
  await assert.rejects(() => deliver({ task_id: mine.task_id, file_path: source, torrent_path: deliverer.identityFile }),
    (error) => error.code === "DELIVERY_PATH_FORBIDDEN" && error.status === 403);
  await assert.rejects(() => deliver({ task_id: mine.task_id, file_path: "交付样例.bin" }),
    (error) => error.code === "DELIVERY_PATH_FORBIDDEN");
  await assert.rejects(() => deliver({ task_id: mine.task_id, file_path: join(directory, "不存在.bin") }),
    (error) => error.code === "DELIVERY_SOURCE_MISSING" && error.status === 404);
  await assert.rejects(() => deliver({ task_id: theirs.task_id, file_path: source }),
    (error) => error.code === "TASK_NOT_ASSIGNED" && error.status === 403);

  // The member closes its own task; a later attachment is refused instead of completing anything.
  const closed = memberCommand(context, deliverer)("complete_task", {
    project_id: projectId, task_id: finished.task_id, task_rev: finished.task_rev, note: "已完成",
  });
  assert.equal(closed.task.state, "completed");
  await assert.rejects(() => deliver({ task_id: finished.task_id, file_path: source }),
    (error) => error.code === "TASK_NOT_OPEN" && error.status === 409);
  const directMember = await openMember(deliverer.state, { identityFile: deliverer.identityFile });
  context.endpoints.push(directMember);
  await assert.rejects(() => directMember.seed(source, () => {}, {
    operationKey: randomUUID(), category: "设计稿", taskId: finished.task_id, attachmentOnly: true,
  }), (error) => error.code === "TASK_NOT_OPEN" && error.status === 409);

  // The local tool schema rejects the actions this round does not allow.
  const parsed = localToolSpecs.deliver_task_file.inputSchema.safeParse({
    project_id: projectId, task_id: mine.task_id, file_path: source, category: "设计稿",
    operation_key: randomUUID(), complete_task: true,
  });
  assert.equal(parsed.success, false);
  const baseVersion = localToolSpecs.deliver_task_file.inputSchema.safeParse({
    project_id: projectId, task_id: mine.task_id, file_path: source, category: "设计稿",
    operation_key: randomUUID(), base_version_id: randomUUID(),
  });
  assert.equal(baseVersion.success, false);

  // Nothing above reached the project: no version and no extra completion were written.
  assert.equal(execute("list_files", key).length, 0);
  assert.equal(execute("get_task", { ...key, task_id: mine.task_id }).state, "open");
});

test("an existing private torrent is only seeded from a file that matches its tracker, hash and pieces", { timeout: 120000 }, async (t) => {
  const context = await setup(t);
  const { directory, connector, execute, newDelivery } = context;
  const project = execute("create_project", {
    name: "已有种子", goal: "验证种子与源文件一致", identity: { display_name: "负责人", handle: "owner" },
  });
  const projectId = project.project_id;
  const key = { project_id: projectId };
  const deliverer = await joinedMember(context, projectId, "member");
  const plan = execute("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "素材", assignee_member_id: deliverer.memberId, client_key: "@asset" },
  ] });
  const [task] = plan.tasks;
  await writeFile(join(connector, "delivery.json"), JSON.stringify({
    projects: { [projectId]: { member_state_file: deliverer.stateFile, allowed_roots: [directory] } },
  }));
  const source = join(directory, "素材.bin");
  const payload = randomBytes(600 * 1024);
  await writeFile(source, payload);

  const delivery = newDelivery();
  const first = await delivery.deliver({ project_id: projectId, task_id: task.task_id, file_path: source, category: "素材" }, randomUUID());
  assert.equal(first.read_back, "host_record");
  await delivery.close();

  // Export the private torrent of the same source and attach it to the same file.
  const exported = join(directory, "素材.torrent");
  const seed = await createSeed(source, { announce: trackerAddress(deliverer.state.hostId, projectId) });
  await writeFile(exported, seed.torrent);

  const reused = newDelivery();
  const second = await reused.deliver({
    project_id: projectId, task_id: task.task_id, file_path: source, category: "素材", torrent_path: exported,
  }, randomUUID());
  assert.equal(second.file.info_hash, first.file.info_hash);
  assert.equal(second.file.sha256, sha256(payload));
  assert.equal(second.read_back, "host_record");

  // A file that does not match the torrent pieces is refused before anything is registered.
  const other = join(directory, "其他.bin");
  await writeFile(other, randomBytes(600 * 1024));
  await assert.rejects(() => reused.deliver({
    project_id: projectId, task_id: task.task_id, file_path: other, category: "素材", torrent_path: exported,
  }, randomUUID()), (error) => error.code === "DELIVERY_FAILED" && /pieces/.test(error.details?.reason ?? ""));
  assert.equal(execute("list_files", key).length, 2);
});

test("the stdio connector exposes the local delivery tool only when a delivery source is configured", { timeout: 120000 }, async (t) => {
  const context = await setup(t);
  const { directory, connector, execute } = context;
  const project = execute("create_project", {
    name: "连接器交付", goal: "验证 stdio 工具", identity: { display_name: "负责人", handle: "owner" },
  });
  const projectId = project.project_id;
  const key = { project_id: projectId };
  const deliverer = await joinedMember(context, projectId, "member");
  const plan = execute("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "设计稿", assignee_member_id: deliverer.memberId, client_key: "@design" },
  ] });
  const [task] = plan.tasks;
  const source = join(directory, "连接器.bin");
  const payload = randomBytes(128 * 1024);
  await writeFile(source, payload);

  const connect = async () => {
    const child = spawn(process.execPath, ["src/mcp/stdio.mjs", "local"], {
      cwd: root,
      env: { ...process.env, NERAL_MCP_CONFIG_DIR: connector, NERAL_DELIVERY_CONFIG: join(connector, "delivery.json") },
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    child.stdin.on("error", () => {});
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const pending = new Map();
    let id = 0;
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        pending.get(message.id)?.(message);
      } catch {
        // 非 JSON 行由协议层处理。
      }
    });
    const raw = async (method, params) => {
      const requestId = ++id;
      const answer = new Promise((resolve) => pending.set(requestId, resolve));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: requestId }) + "\n");
      const message = await Promise.race([answer, closed.then(() => { throw new Error("connector closed"); })]);
      pending.delete(requestId);
      return message;
    };
    const rpc = async (method, params) => {
      const message = await raw(method, params);
      assert.ok(message.result && !message.error, method + " failed: " + JSON.stringify(message.error));
      return message.result;
    };
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Neral delivery test", version: "0.1.0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return {
      raw, rpc,
      async stop() {
        child.stdin.end();
        const deadline = setTimeout(() => child.kill(), 4000);
        try {
          const [code] = await closed;
          assert.equal(code, 0, "connector shuts down after stdin closes");
        } finally {
          clearTimeout(deadline);
          lines.close();
        }
      },
    };
  };

  // Without a configured source the tool is not offered at all.
  const bare = await connect();
  try {
    const listed = await bare.raw("tools/list", {});
    const names = listed.result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(!names.includes("deliver_task_file"), JSON.stringify(names));
  } finally {
    await bare.stop();
  }

  await writeFile(join(connector, "delivery.json"), JSON.stringify({
    projects: { [projectId]: { member_state_file: deliverer.stateFile, allowed_roots: [directory] } },
  }));
  const session = await connect();
  try {
    const tools = (await session.rpc("tools/list", {})).tools.map((tool) => tool.name);
    assert.ok(tools.includes("deliver_task_file"), JSON.stringify(tools));
    const called = await session.rpc("tools/call", {
      name: "deliver_task_file",
      arguments: {
        project_id: projectId, task_id: task.task_id, file_path: source, category: "设计稿",
        operation_key: randomUUID(),
      },
    });
    const data = called.structuredContent ?? JSON.parse(called.content[0].text);
    assert.equal(data.file.sha256, sha256(payload));
    assert.equal(data.read_back, "host_record");
    assert.equal(execute("list_files", key).length, 1);

    const rejected = await session.rpc("tools/call", {
      name: "deliver_task_file",
      arguments: {
        project_id: projectId, task_id: task.task_id, file_path: source, category: "设计稿",
        operation_key: randomUUID(), complete_task: true,
      },
    });
    // 工具的严格入参校验在连接器内拒绝越界动作，不会到达主机。
    assert.equal(rejected.isError, true);
    assert.match((rejected.content?.[0]?.text ?? "") + JSON.stringify(rejected.structuredContent ?? {}),
      /validation|INVALID_MCP_ARGUMENTS/i);
    assert.equal(execute("list_files", key).length, 1);
    assert.equal(execute("get_task", { ...key, task_id: task.task_id }).state, "open");
  } finally {
    await session.stop();
  }
  const reader = await openMember(deliverer.state, { identityFile: deliverer.identityFile });
  context.endpoints.push(reader);
  const archive = await reader.files();
  assert.equal(archive.versions[0].status, "waiting_for_seed");
});
