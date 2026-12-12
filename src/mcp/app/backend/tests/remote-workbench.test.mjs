import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHost } from "../src/api/server.mjs";
import { createNetworkIntegration } from "../src/net/integration.mjs";
import { backupHost, restoreHost } from "../src/store/backup.mjs";

test("a second workbench can preview, join, and read a remote SQLite project through Iroh", { timeout: 25000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "neral-two-hosts-"));
  const start = (name) => startHost({ directory: join(directory, name), port: 0, integration: createNetworkIntegration({ relayUrl: "" }) });
  const [host, guest] = await Promise.all([start("host"), start("guest")]);
  t.after(async () => {
    await Promise.all([host.stop(), guest.stop()]);
    await rm(directory, { force: true, recursive: true });
  });
  const login = host.access.issueBrowser();
  const request = (target, operation, options = {}) => fetch(target.origin + "/api/commands/" + operation, {
    method: "POST", headers: { "Content-Type": "application/json", cookie: options.cookie ?? "" },
    body: JSON.stringify({ input: options.input ?? {}, invite: options.invite, idempotency_key: options.key ?? randomUUID() }),
  });
  const operator = "neral_operator=" + login.credential;
  const project = await request(host, "create_project", { cookie: operator,
    input: { name: "远程项目", goal: "验证两台工作台", identity: { display_name: "负责人", handle: "owner" } },
  });
  const id = { project_id: (await project.json()).project_id };
  const invite = await request(host, "create_invite", { cookie: operator, input: id });
  const link = (await invite.json()).invite_url;
  const response = await request(guest, "preview_invite", { invite: link });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).project_name, "远程项目");
  const joined = await request(guest, "redeem_invite", {
    invite: link, input: { identity: { display_name: "远端成员", handle: "guest" } },
  });
  assert.equal(joined.status, 200);
  const session = joined.headers.getSetCookie()[0].split(";")[0];
  const member = await joined.json();
  const remote = await request(guest, "get_project_context", { cookie: session, input: id });
  assert.equal((await remote.json()).current_member_id, member.member_id);
  const projects = await fetch(guest.origin + "/api/projects", { headers: { cookie: session } });
  assert.equal((await projects.json()).projects[0].project_id, id.project_id);
  assert.equal((await request(guest, "get_project_context", { input: id })).status, 401);

  const key = randomUUID();
  const updated = await request(guest, "update_member", {
    cookie: session, key, input: { ...id, member_id: member.member_id, display_name: "远端成员改名" },
  });
  assert.equal(updated.status, 200);
  const lookup = (idempotencyKey) => fetch(guest.origin + "/api/receipt", {
    method: "POST", headers: { "Content-Type": "application/json", cookie: session },
    body: JSON.stringify({ ...id, operation: "update_member", idempotency_key: idempotencyKey }),
  });
  const receipt = await lookup(key);
  assert.equal(receipt.status, 200);
  assert.deepEqual((await receipt.json()).result, await updated.json());
  assert.equal((await lookup(randomUUID())).status, 404);

  const archive = join(directory, "host.neralbackup");
  const restored = join(directory, "restored");
  await backupHost(join(directory, "host"), archive, "test-backup-password");
  const report = await restoreHost(archive, restored, "test-backup-password");
  assert.equal(report.projects, 1);
  assert.deepEqual(await readFile(join(restored, "iroh.key")), await readFile(join(directory, "host", "iroh.key")));

  await request(host, "revoke_member", { cookie: operator, input: { ...id, member_id: member.member_id } });
  assert.equal((await request(guest, "get_project_context", { cookie: session, input: id })).status, 401);
  assert.equal((await lookup(key)).status, 401);
});
