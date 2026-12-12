import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { secretFor } from "../src/domain/values.mjs";
import { joinProject, openMember } from "../src/net/client.mjs";
import { createNetworkIntegration } from "../src/net/integration.mjs";
import { networkInvitation } from "../src/net/invitations.mjs";
import { backupHost, restoreHost } from "../src/store/backup.mjs";
import { startHost } from "../src/api/server.mjs";

const identity = { display_name: "受测负责人", handle: "owner" };

test("encrypted hot backup preserves task history and immutable file references without reviving credentials", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-m07-"));
  const live = join(root, "live");
  const restored = join(root, "restored");
  const archive = join(root, "backup.neralbackup");
  const integration = { files: { validateRegistration: () => ({
    name: "fixture.txt", size_bytes: 12, media_type: "文档", info_hash: "b".repeat(40), seed_metadata_ref: "fixture:backup",
  }) } };
  const host = await startHost({ directory: live, port: 0, integration });
  t.after(async () => { await host.stop(); rmSync(root, { recursive: true, force: true }); });
  const credential = { operatorId: "local:" + host.access.hostId };
  const cmd = (operation, input, principal = credential) => host.core.execute(operation, principal, input, randomUUID());
  const project = cmd("create_project", { name: "恢复测试", goal: "验证重放权限", identity });
  const key = { project_id: project.project_id };
  const invite = cmd("create_invite", key);
  const unused = cmd("create_invite", key);
  const expired = cmd("create_invite", { ...key, expires_in_seconds: 1 });
  const member = cmd("redeem_invite", { identity: { display_name: "成员", handle: "editor" } },
    { inviteId: invite.invite_id, secret: invite.invite_secret });
  const session = { sessionId: member.session_id, secret: member.session_secret };
  const agent = host.access.issueAgent("Codex");
  const [task] = cmd("apply_task_plan", { ...key, plan_rev: 0, tasks: [
    { title: "校验", weight: 5, assignee_member_id: member.member_id },
  ] }).tasks;
  const done = cmd("complete_task", { ...key, task_id: task.task_id, task_rev: 1, delivery: { registration_proof: "fixture" } }, session);
  const password = "local-isolated-backup-passphrase";
  await delay(1050);
  const expiration = cmd("preview_invite", {}, { inviteId: expired.invite_id, secret: expired.invite_secret });
  assert.equal(expiration.state, "expired");
  await backupHost(live, archive, password);
  assert.ok(!readFileSync(archive).includes(Buffer.from("SQLite format 3")));
  await assert.rejects(restoreHost(archive, join(root, "wrong"), "different-backup-password"), /Incorrect backup password/);
  assert.equal(existsSync(join(root, "wrong")), false);
  cmd("revoke_member", { ...key, member_id: member.member_id });
  cmd("revoke_invite", { ...key, invite_id: unused.invite_id });
  host.access.revokeAgent(agent.binding_id);

  const result = await restoreHost(archive, restored, password);
  assert.equal(result.projects, 1);
  assert.equal(result.members, 2);
  assert.equal(result.file_versions, 1);
  assert.equal(result.completion_records, 1);
  const recovery = await startHost({ directory: restored, port: 0 });
  try {
    assert.equal(recovery.access.hostId, host.access.hostId);
    assert.equal(recovery.access.agent(agent.credential), null);
    assert.throws(() => recovery.core.execute("get_project_context", session, key), { code: "SESSION_INVALID" });
    const snapshot = recovery.core.execute("get_project_context", credential, key);
    assert.equal(snapshot.progress.percent, 100);
    assert.equal(snapshot.progress.completed_weight, 5);
    assert.equal(snapshot.files[0].version_id, done.version_id);
    const history = recovery.core.execute("get_task", credential, { ...key, task_id: task.task_id });
    assert.equal(history.completions[0].version_id, done.version_id);
    for (const invalid of [unused, expired]) {
      assert.throws(() => recovery.core.execute("redeem_invite", {
        inviteId: invalid.invite_id, secret: invalid.invite_secret,
      }, { identity }, randomUUID()), { status: 409, code: "INVITE_REVOKED" });
    }
  } finally {
    await recovery.stop();
  }
});

test("legacy encrypted backups still restore with or without a Tracker identity", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-backup-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = await startHost({ directory: root, port: 0 });
  const operator = { operatorId: "local:" + host.access.hostId };
  const project = host.core.execute("create_project", operator, { name: "历史备份", goal: "验证兼容性", identity }, randomUUID());
  await host.stop();
  const hostKey = readFileSync(join(root, "host.key"));
  const database = readFileSync(join(root, "neral.sqlite"));
  const trackerKey = randomBytes(32);
  const password = "local-legacy-backup-passphrase";
  for (const version of [1, 2]) {
    const archive = join(root, "version-" + version + ".neralbackup");
    const destination = join(root, "restored-" + version);
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const header = Buffer.concat([Buffer.from("NERAL"), Buffer.of(version), salt, nonce]);
    const key = scryptSync(password, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(header);
    const bytes = version === 1 ? Buffer.concat([hostKey, database]) : Buffer.concat([hostKey, trackerKey, database]);
    writeFileSync(archive, Buffer.concat([header, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]));
    const report = await restoreHost(archive, destination, password);
    assert.equal(report.projects, 1);
    assert.equal(report.seed_files, 0);
    assert.deepEqual(readFileSync(join(destination, "host.key")), hostKey);
    if (version === 2) assert.deepEqual(readFileSync(join(destination, "iroh.key")), trackerKey);
    else assert.equal(existsSync(join(destination, "iroh.key")), false);
    const restored = await startHost({ directory: destination, port: 0 });
    try {
      assert.equal(restored.core.execute("list_projects", operator, {}).projects[0].project_id, project.project_id);
    } finally {
      await restored.stop();
    }
  }
});

test("enterprise hot backup restores the only retained seed after the original publisher disconnects", { timeout: 35000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-backup-seeds-"));
  const live = join(root, "live");
  const destination = join(root, "restored");
  const archive = join(root, "host.neralbackup");
  const endpoints = [];
  const hosts = [];
  const password = "local-enterprise-backup-passphrase";
  t.after(async () => {
    await Promise.allSettled(endpoints.map((endpoint) => endpoint.close()));
    await Promise.allSettled(hosts.map((host) => host.stop()));
    rmSync(root, { recursive: true, force: true });
  });
  const integration = () => createNetworkIntegration({
    enterprise: true, relayUrl: "", bindAddress: "127.0.0.1:0", seedBindAddress: "127.0.0.1:0",
  });
  const net = integration();
  const host = await startHost({ directory: live, port: 0, integration: net });
  hosts.push(host);
  const operator = { operatorId: "local:" + host.access.hostId };
  const project = host.core.execute("create_project", operator, { name: "企业灾备", goal: "恢复唯一企业种源", identity }, randomUUID());
  const reference = { project_id: project.project_id };
  async function inviteMember(target, targetNetwork, handle) {
    const invite = target.core.execute("create_invite", operator, reference, randomUUID());
    const url = await targetNetwork.invitationLink({
      ...reference, host_id: target.access.hostId,
      invite_code: invite.invite_id + "." + invite.invite_secret, expires_at: invite.expires_at,
    });
    const identityFile = join(root, handle + ".key");
    const state = await joinProject(networkInvitation(url), { identityFile, profile: { name: handle, alias: handle } });
    const endpoint = await openMember(state, { identityFile });
    endpoints.push(endpoint);
    return endpoint;
  }
  async function waitForSeed(target, version) {
    for (let attempts = 0; attempts < 60; attempts++) {
      if ((await target.core.fileAccess(operator, version, "seed_status")).state === "active") return;
      await delay(150);
    }
    assert.fail("enterprise seed was not advertised");
  }
  const publisher = await inviteMember(host, net, "source");
  const original = randomBytes(320 * 1024 + 31);
  const source = join(root, "original.bin");
  writeFileSync(source, original);
  const { version, sha256 } = await publisher.seed(source, () => {}, { operationKey: randomUUID(), category: "企业交付" });
  const file = { ...reference, version_id: version.versionId };
  await host.core.fileAccess(operator, file, "seed_enable");
  await waitForSeed(host, file);
  await publisher.close();
  endpoints.pop();

  const retained = join(live, "enterprise-seeds", version.versionId + ".bin");
  const notReady = retained + ".unavailable";
  renameSync(retained, notReady);
  try {
    const report = await backupHost(live, join(root, "incomplete.neralbackup"), password);
    assert.equal(report.includes_files, false);
    assert.equal(report.missing_seed_files, 1);
  } finally {
    renameSync(notReady, retained);
  }
  const corrupt = Buffer.from(original);
  corrupt[0] ^= 1;
  writeFileSync(retained, corrupt);
  try {
    await assert.rejects(backupHost(live, archive, password), /Enterprise seed verification failed/);
    assert.equal(existsSync(archive), false);
  } finally {
    writeFileSync(retained, original);
  }

  const snapshot = await backupHost(live, archive, password);
  assert.equal(snapshot.includes_files, true);
  assert.equal(snapshot.seed_files, 1);
  assert.equal(snapshot.missing_seed_files, 0);
  await host.core.fileAccess(operator, file, "seed_disable");
  const disabled = await backupHost(live, join(root, "disabled.neralbackup"), password);
  assert.equal(disabled.includes_files, false);
  assert.equal(disabled.missing_seed_files, 0);
  await host.stop();
  const restored = await restoreHost(archive, destination, password);
  assert.equal(restored.seed_files, 1);
  assert.equal(restored.file_versions, 1);
  assert.deepEqual(readdirSync(join(destination, "enterprise-seeds")).sort(), [".iroh-key", version.versionId + ".bin"]);
  for (const path of ["host.key", "iroh.key", "enterprise-seeds/.iroh-key"]) {
    assert.deepEqual(readFileSync(join(destination, path)), readFileSync(join(live, path)));
  }
  const restoredNetwork = integration();
  const restoredHost = await startHost({ directory: destination, port: 0, integration: restoredNetwork });
  hosts.push(restoredHost);
  assert.equal(restoredHost.access.hostId, host.access.hostId);
  await waitForSeed(restoredHost, file);
  const reader = await inviteMember(restoredHost, restoredNetwork, "reader");
  const output = join(root, "received.bin");
  const received = await reader.downloadVersion(version.versionId, output);
  assert.equal(received.sha256, sha256);
  assert.deepEqual(readFileSync(output), original);
});

test("host data and operation receipt survive a forced process exit", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "neral-unclean-"));
  const binary = fileURLToPath(new URL("../src/api/server.mjs", import.meta.url));
  const child = spawn(process.execPath, [binary], {
    env: { ...process.env, NERAL_DATA: root, NERAL_PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    rmSync(root, { recursive: true, force: true });
  });
  const [stdout] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const address = String(stdout).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const host = await fetch(address + "/api/health").then((r) => r.json());
  const operator = { operatorId: "local:" + host.host_id };
  const key = randomUUID();
  const input = { name: "重启演练", goal: "确认 SQLite 提交恢复", identity };
  const secret = readFileSync(join(root, "host.key"));
  const setup = await fetch(address + "/api/session/bootstrap", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setup: secretFor(secret, "owner", "bootstrap") }),
  });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get("set-cookie").split(";", 1)[0];
  const committedResponse = await fetch(address + "/api/commands/create_project", {
    method: "POST", headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ input, idempotency_key: key }),
  });
  assert.equal(committedResponse.status, 200);
  await committedResponse.body.cancel();
  child.kill("SIGKILL");
  await closed;
  const restarted = await startHost({ directory: root, port: 0 });
  try {
    assert.equal(restarted.access.hostId, host.host_id);
    const committed = restarted.core.receipt("create_project", operator, {}, key).result;
    assert.deepEqual(restarted.core.execute("create_project", operator, input, key), committed);
    assert.equal(restarted.core.execute("list_projects", operator, {}).projects.length, 1);
  } finally {
    await restarted.stop();
  }
});
