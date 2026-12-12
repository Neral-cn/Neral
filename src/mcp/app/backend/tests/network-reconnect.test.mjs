import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { EndpointAddr, EndpointTicket } from "@number0/iroh";
import { startHost } from "../src/api/server.mjs";
import { createNetworkIntegration } from "../src/net/integration.mjs";
import { networkInvitation } from "../src/net/invitations.mjs";
import { readHeader, reply, request } from "../src/net/protocol.mjs";
import { defaultRelay, openTransport } from "../src/net/transport.mjs";

test("a remote workbench and a pending invite remain usable after the project host restarts", { timeout: 35000 }, async (t) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, "neral-reconnect-"));
  const start = (name) => startHost({
    directory: join(directory, name),
    port: 0,
    integration: createNetworkIntegration({ relayUrl: "", bindAddress: "" }),
  });
  let host;
  let guest;
  t.after(async () => {
    await Promise.all([host?.stop(), guest?.stop()]);
    const path = await realpath(directory);
    assert.equal(dirname(path), temp);
    assert.ok(basename(path).startsWith("neral-reconnect-"));
    await rm(path, { force: true, recursive: true });
  });
  host = await start("owner");
  guest = await start("member");
  async function command(target, name, input = {}, { cookie = "", invite } = {}) {
    const response = await fetch(target.origin + "/api/commands/" + name, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ input, invite, idempotency_key: randomUUID() }),
    });
    return { response, data: await response.json() };
  }
  const operator = { cookie: "neral_operator=" + host.access.issueBrowser().credential };
  const created = await command(host, "create_project", {
    name: "重启后可达", goal: "用原地址和真实设备会话重新连接",
    identity: { display_name: "负责人", handle: "owner" },
  }, operator);
  assert.equal(created.response.status, 200);
  const id = { project_id: created.data.project_id };
  const first = await command(host, "create_invite", id, operator);
  const pending = await command(host, "create_invite", id, operator);
  assert.equal(first.response.status, 200);
  assert.equal(pending.response.status, 200);
  const original = networkInvitation(pending.data.invite_url);
  assert.equal(original.relayUrl, undefined);
  const listeners = await readFile(join(directory, "owner", "iroh.key.listeners"), "utf8");

  const joined = await command(guest, "redeem_invite", {
    identity: { display_name: "成员", handle: "member" },
  }, { invite: first.data.invite_url });
  assert.equal(joined.response.status, 200);
  const session = { cookie: joined.response.headers.getSetCookie()[0].split(";")[0] };
  const before = await command(guest, "get_project_context", id, session);
  assert.equal(before.data.current_member_id, joined.data.member_id);
  await host.stop();
  host = null;
  const offline = await command(guest, "get_project_context", id, session);
  assert.equal(offline.response.status, 503);
  assert.equal(offline.data.error.code, "REMOTE_UNAVAILABLE");

  host = await start("owner");
  const restored = await readFile(join(directory, "owner", "iroh.key.listeners"), "utf8");
  assert.deepEqual(JSON.parse(restored).sort(), JSON.parse(listeners).sort());
  const refreshed = await command(host, "create_invite", id, {
    cookie: "neral_operator=" + host.access.issueBrowser().credential,
  });
  const replacement = networkInvitation(refreshed.data.invite_url);
  assert.equal(replacement.hostId, original.hostId);
  const after = await command(guest, "get_project_context", id, session);
  assert.equal(after.response.status, 200);
  assert.equal(after.data.current_member_id, joined.data.member_id);
  const oldInvite = await command(guest, "preview_invite", {}, { invite: pending.data.invite_url });
  assert.equal(oldInvite.response.status, 200);
  assert.equal(oldInvite.data.project_name, created.data.name ?? "重启后可达");
});

test("a direct-only device uses permitted direct addresses and refuses an unconfigured relay-only ticket", { timeout: 10000 }, async (t) => {
  const listener = await openTransport({
    async onStream({ stream }) {
      await readHeader(stream);
      await reply(stream, { ok: true, mode: "local" });
    },
  });
  const client = await openTransport({ relayUrl: "" });
  t.after(() => Promise.all([listener.close(), client.close()]));
  const endpoint = EndpointTicket.fromString(listener.ticket()).endpointAddr();
  const ticket = (hints) => EndpointTicket.fromAddr(
    new EndpointAddr(endpoint.id(), "http://127.0.0.1:1", hints),
  ).toString();
  assert.equal(client.status().state, "direct");
  await assert.rejects(client.dial(ticket([]), { expectedId: listener.id }), /unconfigured relay/);
  const response = await request(client, ticket(endpoint.directAddresses()), { op: "direct" }, listener.id);
  assert.equal(response.mode, "local");
  assert.equal(response.path, "direct");
});

test("the default personal listener supplies a same-device fallback usable without a relay", { timeout: 20000 }, async (t) => {
  const listener = await openTransport({
    relayUrl: defaultRelay,
    async onStream({ stream }) {
      await readHeader(stream);
      await reply(stream, { ok: true, mode: "personal" });
    },
  });
  const client = await openTransport({ relayUrl: "" });
  t.after(() => Promise.all([listener.close(), client.close()]));
  const endpoint = EndpointTicket.fromString(listener.ticket()).endpointAddr();
  const loopback = endpoint.directAddresses().filter(address => /^(?:127\.0\.0\.1|\[::1\]):/.test(address));
  assert.ok(loopback.length, "the default ticket has a loopback fallback");
  const ticket = EndpointTicket.fromAddr(new EndpointAddr(endpoint.id(), endpoint.relayUrl(), loopback)).toString();
  const response = await request(client, ticket, { op: "direct" }, listener.id);
  assert.equal(response.mode, "personal");
  assert.equal(response.path, "direct");
  assert.equal(response.stats.relayRxBytes, 0);
});
