import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHost } from "../src/api/server.mjs";

const identity = (name) => ({ display_name: name, handle: name.toLowerCase(), job_title: "设计" });
function cookies(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
}

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "neral-m04-"));
  const host = await startHost({ directory, port: 0 });
  t.after(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }); });
  const post = (path, input, credentials = {}) => fetch(host.origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...credentials }, body: JSON.stringify(input),
  });
  const claim = await post("/api/session/bootstrap", { setup: host.access.setup });
  assert.equal(claim.status, 200);
  const owner = { cookie: cookies(claim) };
  assert.match(claim.headers.get("set-cookie"), /HttpOnly.*SameSite=Strict/);
  const request = async (op, input, credentials = owner, envelope = {}) => {
    const response = await post("/api/commands/" + op, { input, idempotency_key: randomUUID(), ...envelope }, credentials);
    const data = await response.json();
    return { status: response.status, data, cookie: cookies(response) };
  };
  const create = async (name = "联调项目") => {
    const result = await request("create_project", { name, goal: "验证 Neral", identity: identity("Owner") });
    assert.equal(result.status, 200);
    return result.data;
  };
  return { host, post, owner, request, create };
}

async function readEvents(host, project, credential, after) {
  const response = await fetch(host.origin + "/api/events?" + new URLSearchParams({
    project_id: project, after,
  }), { headers: credential, signal: AbortSignal.timeout(8000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    close: () => reader.cancel().catch(() => {}),
    async next() {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += value;
      }
      const end = buffer.indexOf("\n\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = line.split("\n").find((item) => item.startsWith("event: "))?.slice(7);
      const payload = line.split("\n").find((item) => item.startsWith("data: "))?.slice(6);
      return { event, data: payload ? JSON.parse(payload) : null };
    },
  };
}

test("the actual host serves the application, fonts, texture and owner bootstrap boundaries", async (t) => {
  const { host, post } = await setup(t);
  const home = await fetch(host.origin);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<title>Neral<\/title>/);
  assert.match(home.headers.get("content-security-policy"), /script-src 'self'/);
  for (const [route, type] of [
    ["/app.js", "text/javascript"], ["/styles/neral.css", "text/css"],
    ["/assets/source-han-serif-sc.woff2", "font/woff2"], ["/assets/stone-texture.webp", "image/webp"],
  ]) {
    const resource = await fetch(host.origin + route, { method: "HEAD" });
    assert.equal(resource.status, 200, route);
    assert.ok(resource.headers.get("content-type").startsWith(type), route);
    assert.ok(Number(resource.headers.get("content-length")) > 100, route);
  }
  assert.equal((await post("/api/session/bootstrap", { setup: "wrong-setup" })).status, 401);
  assert.equal((await post("/api/session/bootstrap", { setup: host.access.setup }, { origin: "https://unrelated.test" })).status, 403);
});

test("real HTTP identity, invitations, placeholders and assignment hide other projects", async (t) => {
  const { host, request, owner, create } = await setup(t);
  const project = await create();
  const other = await create("另一项目");
  const project_id = project.project_id;
  const { data: slots } = await request("add_member_slots", { project_id, slots: [{ display_name: "设计占位" }] });
  const member_id = slots.members[0].member_id;
  await request("set_member_preferences", { project_id, member_id, strengths: ["交互设计"] });
  await request("apply_task_plan", { project_id, plan_rev: 0, tasks: [{ title: "负责项目设计", assignee_member_id: member_id }] });
  const { data: invite } = await request("create_invite", { project_id, kind: "slot", target_member_id: member_id });
  const invitation = { invite: invite.invite_id + "." + invite.invite_secret };
  const preview = await request("preview_invite", {}, {}, invitation);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.target_display_name, "设计占位");
  const joined = await request("redeem_invite", { identity: identity("Designer") }, {}, invitation);
  assert.equal(joined.status, 200);
  assert.equal(joined.data.member_id, member_id);
  assert.equal(Object.hasOwn(joined.data, "session_secret"), false);
  const member = { cookie: joined.cookie };
  const snap = await request("get_project_context", { project_id }, member);
  assert.deepEqual(snap.data.members.find((m) => m.member_id === member_id).preferences.strengths, ["交互设计"]);
  assert.equal(snap.data.tasks[0].title, "负责项目设计");
  assert.equal((await request("get_project_context", { project_id: other.project_id }, member)).status, 401);
  const bearer = { authorization: "Bearer " + joined.cookie.split("=")[1] };
  assert.equal((await request("get_project_context", { project_id: other.project_id }, bearer)).status, 404);
  assert.equal((await request("create_invite", { project_id }, member)).status, 403);
  assert.equal((await request("copy_invite", { project_id, invite_id: invite.invite_id })).status, 409);
  const personal = await (await fetch(host.origin + "/api/projects", { headers: member })).json();
  assert.deepEqual(personal.projects.map((p) => p.project_id), [project_id]);

  const ordinary = (await request("create_invite", { project_id }, owner)).data;
  const registered = await request("redeem_invite", { identity: identity("Another") }, {},
    { invite: ordinary.invite_id + "." + ordinary.invite_secret });
  assert.equal(registered.status, 200);
  assert.notEqual(registered.data.member_id, member_id);
});

test("SSE carries actual completion, reopening, cursor replay and online authorization loss", async (t) => {
  const { host, request, owner, create } = await setup(t);
  const { project_id, member_id } = await create();
  const { data: plan } = await request("apply_task_plan", {
    project_id, plan_rev: 0, tasks: [{ title: "运行检查", weight: 2, assignee_member_id: member_id }],
  });
  const task = plan.tasks[0];
  const { data: before } = await request("get_project_context", { project_id });
  const stream = await readEvents(host, project_id, owner, before.cursor);
  assert.equal((await stream.next()).event, "ready");
  const input = { project_id, task_id: task.task_id, task_rev: 1 };
  const completed = await request("complete_task", input);
  assert.equal(completed.data.progress.percent, 100);
  const change = await stream.next();
  assert.ok(change.data.events.some((event) => event.type === "task.completed"));
  assert.equal((await request("complete_task", input)).data.error.code, "REVISION_CONFLICT");
  await stream.close();

  const reopened = await request("reopen_task", { ...input, task_rev: completed.data.task.task_rev });
  assert.equal(reopened.data.progress.percent, 0);
  const replay = await readEvents(host, project_id, owner, change.data.cursor);
  assert.equal((await replay.next()).event, "ready");
  assert.ok((await replay.next()).data.events.some((event) => event.type === "task.reopened"));
  await replay.close();
  const invalid = await readEvents(host, project_id, owner, Number.MAX_SAFE_INTEGER);
  assert.equal((await invalid.next()).event, "ready");
  assert.equal((await invalid.next()).event, "reset");
  await invalid.close();

  const invite = (await request("create_invite", { project_id })).data;
  const joined = await request("redeem_invite", { identity: identity("Reviewer") }, {},
    { invite: invite.invite_id + "." + invite.invite_secret });
  const member = { cookie: joined.cookie };
  const snapshot = await request("get_project_context", { project_id }, member);
  const memberStream = await readEvents(host, project_id, member, snapshot.data.cursor);
  assert.equal((await memberStream.next()).event, "ready");
  await request("revoke_session", { project_id, session_id: joined.data.session_id });
  assert.equal((await memberStream.next()).event, "authorization_lost");
  assert.equal((await request("get_project_context", { project_id }, member)).status, 401);
  await memberStream.close();
});

test("administrator connector boundary rejects member credentials, records successful calls and revokes bindings", async (t) => {
  const { host, post, owner } = await setup(t);
  const created = await post("/api/agent-bindings", { action: "create", host: "Codex" }, owner);
  assert.equal(created.status, 201);
  const grant = await created.json();
  const authorization = { authorization: "Bearer " + grant.credential };
  const payload = { input: { name: "Agent 建项", goal: "验证真实核心接口", identity: identity("Owner") }, idempotency_key: randomUUID() };
  const command = "/api/agent/commands/create_project";
  assert.equal((await post(command, payload, owner)).status, 401);
  const response = await post(command, payload, authorization);
  assert.equal(response.status, 200);
  const project = await response.json();
  assert.ok(project.project_id);
  const statuses = await (await fetch(host.origin + "/api/connection", { headers: owner })).json();
  assert.ok(statuses.agent_bindings[0].last_used_at);
  assert.equal(Object.hasOwn(statuses.agent_bindings[0], "credential"), false);
  assert.equal((await post("/api/agent/commands/archive_task", payload, authorization)).status, 404);
  assert.equal((await post("/api/agent-bindings", { action: "revoke", binding_id: grant.binding_id }, owner)).status, 200);
  assert.equal((await post(command, payload, authorization)).status, 401);
});
