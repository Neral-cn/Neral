import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("Specify the approved administrator stdio connector command and its arguments.");
const fixture = JSON.parse(readFileSync(new URL("../contracts/fixtures/agent-tools.json", import.meta.url), "utf8"));
const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
child.stdin.on("error", () => {});
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let id = 0;
let fatal;

lines.on("line", (line) => {
  try {
    const response = JSON.parse(line);
    pending.get(response.id)?.(response);
  } catch {
    fatal = new Error("The connector emitted a non-JSON line on stdout");
  }
});

const send = (method, params, requestId) => child.stdin.write(JSON.stringify({
  jsonrpc: "2.0", method, params, ...(requestId === undefined ? {} : { id: requestId }),
}) + "\n");

async function rpc(method, params) {
  const requestId = ++id;
  const controller = new AbortController();
  try {
    const receive = new Promise((resolve) => pending.set(requestId, resolve));
    send(method, params, requestId);
    const message = await Promise.race([
      receive,
      delay(10000, null, { signal: controller.signal }).then(() => { throw fatal ?? new Error("Timed out waiting for " + method); }),
      closed.then(() => { throw new Error("The connector closed before answering " + method); }),
    ]);
    if (fatal) throw fatal;
    assert.ok(message.result && !message.error, method + " failed");
    return message.result;
  } finally {
    pending.delete(requestId);
    controller.abort();
  }
}

try {
  const version = process.env.NERAL_MCP_PROTOCOL ?? "2025-06-18";
  const server = await rpc("initialize", {
    protocolVersion: version, capabilities: {}, clientInfo: { name: "Neral conformance", version: "0.1.0" },
  });
  assert.equal(server.protocolVersion, version);
  send("notifications/initialized");
  const found = [];
  let cursor;
  const seen = new Set();
  do {
    const result = await rpc("tools/list", cursor ? { cursor } : {});
    found.push(...result.tools.map((tool) => tool.name));
    cursor = result.nextCursor;
    if (cursor) {
      assert.ok(!seen.has(cursor), "The server repeated a tools/list cursor");
      seen.add(cursor);
    }
  } while (cursor);
  for (const tool of fixture.operations) assert.ok(found.includes(tool), "Missing MCP tool " + tool);
  console.log("PASS administrator connector stdio initialization and 7 tool definitions");
} finally {
  lines.close();
  child.stdin.end();
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await closed.catch(() => {});
}
