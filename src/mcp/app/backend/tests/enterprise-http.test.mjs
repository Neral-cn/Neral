import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHost } from "../src/api/server.mjs";

const exec = promisify(execFile);
const entry = fileURLToPath(new URL("../src/api/server.mjs", import.meta.url));

function exchange(origin, path, { headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const outbound = request(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode, headers: response.headers, data: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) {
          reject(error);
        }
      });
    });
    outbound.setTimeout(5000, () => outbound.destroy(new Error("Test HTTP request timed out")));
    outbound.on("error", reject);
    outbound.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test("enterprise owner links are issued on loopback, single use, and yield secure HTTPS MCP profiles", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "neral-enterprise-http-"));
  const publicOrigin = "https://neral.test:9443";
  const options = { directory, publicOrigin, port: 0 };
  let host = await startHost(options);
  t.after(async () => {
    await host.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  const outbound = (path, body, headers) => exchange(host.origin, path, {
    body, headers: { Host: new URL(publicOrigin).host, "X-Forwarded-Proto": "https", ...headers },
  });
  async function issue() {
    const { stdout } = await exec(process.execPath, [entry, "owner-link"], {
      env: { ...process.env, NERAL_DATA: directory, NERAL_PORT: new URL(host.origin).port, NERAL_PUBLIC_ORIGIN: publicOrigin },
    });
    const link = new URL(stdout.trim());
    assert.equal(link.origin, publicOrigin);
    return new URLSearchParams(link.hash.slice(1)).get("setup");
  }

  assert.equal((await outbound("/api/health")).status, 200);
  assert.equal((await exchange(host.origin, "/api/health")).status, 200);
  assert.equal((await outbound("/api/health", undefined, { "X-Forwarded-Proto": "http" })).status, 403);
  assert.equal((await outbound("/api/health", undefined, { Host: "other.test" })).status, 403);
  assert.equal((await outbound("/api/health", undefined, { Origin: "https://other.test" })).status, 403);
  assert.equal((await outbound("/api/control/owner-link", {})).status, 404);
  assert.equal((await outbound("/api/session/bootstrap", { setup: host.access.setup })).status, 401);
  assert.equal((await exchange(host.origin, "/api/session/bootstrap", { body: { setup: host.access.setup } })).status, 404);
  assert.equal((await exchange(host.origin, "/api/control/owner-link", { body: {} })).status, 401);

  const replaced = await issue();
  const setup = await issue();
  assert.equal((await outbound("/api/session/bootstrap", { setup: replaced })).status, 401);
  const claims = await Promise.all([
    outbound("/api/session/bootstrap", { setup }, { Origin: publicOrigin }),
    outbound("/api/session/bootstrap", { setup }, { Origin: publicOrigin }),
  ]);
  assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 401]);
  const [cookie] = claims.find(({ status }) => status === 200).headers["set-cookie"];
  assert.match(cookie, /; Secure(?:;|$)/);
  assert.match(cookie, /; HttpOnly(?:;|$)/);
  assert.match(cookie, /; SameSite=Strict(?:;|$)/);

  for (const label of ["Codex", "Claude Code", "OpenCode", "Qoder", "WorkBuddy", "Custom stdio client"]) {
    const binding = await outbound("/api/agent-bindings", { action: "create", host: label }, {
      Cookie: cookie.split(";")[0], Origin: publicOrigin,
    });
    assert.equal(binding.status, 201);
    assert.equal(binding.data.label, label);
    assert.equal(binding.data.profile.origin, publicOrigin);
    assert.equal(binding.data.api_base, publicOrigin + "/api/agent/commands/");
    const profile = binding.data.profile;
    const auth = { Authorization: "Bearer " + profile.token, "X-Neral-Host-Id": profile.host_id };
    assert.equal((await outbound("/api/agent/status", undefined, auth)).status, 200);
    if (label === "Claude Code") {
      const result = await outbound("/api/agent/commands/create_project", {
        format: "mcp-v1",
        input: {
          name: "Enterprise MCP test", goal: "Verify the canonical project URL",
          owner_display_name: "Owner", operation_key: "enterprise-create-project",
        },
      }, auth);
      assert.equal(result.status, 200);
      assert.equal(new URL(result.data.project_url).origin, publicOrigin);
    }
  }

  const outstanding = await issue();
  await host.stop();
  host = await startHost(options);
  assert.equal((await outbound("/api/session/bootstrap", { setup: outstanding })).status, 401);
  assert.equal((await outbound("/api/projects", undefined, { Cookie: cookie.split(";")[0] })).data.operator, true);
});

test("the personal loopback setup still opens the workspace without HTTPS", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "neral-personal-http-"));
  const host = await startHost({ directory, port: 0 });
  t.after(async () => {
    await host.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const response = await exchange(host.origin, "/api/session/bootstrap", { body: { setup: host.access.setup } });
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.headers["set-cookie"][0], /; Secure(?:;|$)/);
  assert.equal((await exchange(host.origin, "/api/control/owner-link", { body: {} })).status, 404);
});
