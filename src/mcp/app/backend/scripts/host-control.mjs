import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { configuredPort, dataDirectory } from "../src/api/server.mjs";
import { decodeCredential } from "../src/api/host-access.mjs";
import { secretFor } from "../src/domain/values.mjs";
import { backupHost, restoreHost } from "../src/store/backup.mjs";

const data = dataDirectory();
const launchPath = join(data, "host-state.json");
const keyPath = join(data, "host.key");
const port = configuredPort();
const origin = "http://127.0.0.1:" + port;

function readState() {
  try { return JSON.parse(readFileSync(launchPath, "utf8")); }
  catch { return {}; }
}

function writeState(phase, pid = 0) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const temporary = launchPath + "." + process.pid;
  writeFileSync(temporary, JSON.stringify({ phase, pid, at: Date.now() }), { mode: 0o600 });
  renameSync(temporary, launchPath);
}

function identity(label, value) {
  return secretFor(readFileSync(keyPath), label, value);
}

function isProcessPresent(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function isListening() {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolveProbe(true); });
    socket.once("timeout", () => { socket.destroy(); resolveProbe(true); });
    socket.once("error", (error) => resolveProbe(error.code !== "ECONNREFUSED"));
  });
}

async function health() {
  const state = readState();
  try {
    const response = await fetch(origin + "/api/health", { headers: { Connection: "close" }, signal: AbortSignal.timeout(1200) });
    const health = await response.json();
    if (!existsSync(keyPath) || health.service !== "neral" || health.host_id !== "neral-" + identity("host", "identity")) {
      return { state: "port_occupied", port };
    }
    if (health.status === "starting") return { state: "starting", origin, port };
    if (!response.ok || health.status !== "ready") return { state: "port_occupied", port };
    return { state: state.phase === "stopping" ? "stopping" : "running", origin, port };
  } catch (error) {
    if (error.cause?.code !== "ECONNREFUSED" && await isListening()) {
      return { state: state.phase === "stopping" && Date.now() - state.at < 10000 ? "stopping" : "port_occupied", port };
    }
    const fresh = Date.now() - state.at < 18000;
    if (state.phase === "starting") return { state: fresh && isProcessPresent(state.pid) ? "starting" : "failed", port };
    if (state.phase === "running") return { state: "exited", port };
    if (state.phase === "failed") return { state: "failed", port };
    return { state: "stopped", port };
  }
}

async function waitFor(predicate, maxAttempts = 60) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await health();
    if (predicate(current)) return current;
    await delay(180);
  }
  return health();
}

async function start() {
  if (port === 0) throw new Error("The launcher requires a fixed TCP port.");
  const before = await health();
  if (before.state === "starting") return waitFor((item) => item.state !== "starting");
  if (before.state === "stopping" || before.state === "running" || before.state === "port_occupied") return before;
  const logs = join(data, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const output = openSync(join(logs, "host.log"), "a", 0o600);
  let proc;
  try {
    proc = spawn(process.execPath, [fileURLToPath(new URL("../src/api/server.mjs", import.meta.url))], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, NERAL_DATA: data, NERAL_PORT: String(port) },
      stdio: ["ignore", output, output],
      windowsHide: true,
      detached: true,
    });
    await new Promise((resolveSpawn, rejectSpawn) => {
      proc.once("spawn", resolveSpawn);
      proc.once("error", rejectSpawn);
    });
    writeState("starting", proc.pid);
    proc.unref();
  } finally {
    closeSync(output);
  }
  const state = await waitFor((item) => item.state !== "starting");
  if (state.state === "running") writeState("running", proc.pid);
  else if (state.state !== "port_occupied") writeState("failed", proc.pid);
  return state.state === "starting" ? { state: "failed", port } : state;
}

async function stop() {
  const before = await health();
  if (before.state === "stopping") return waitFor((item) => item.state !== "stopping");
  if (before.state !== "running") return before;
  const token = identity("owner", "control");
  writeState("stopping", readState().pid);
  try {
    const response = await fetch(origin + "/api/control/stop", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, Connection: "close" },
      body: "{}", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !(await response.json()).stopping) throw new Error("Host did not accept the stop request.");
  } catch (error) {
    writeState("running", readState().pid);
    throw error;
  }
  const after = await waitFor((item) => item.state !== "stopping");
  if (after.state === "stopped") writeState("stopped");
  return after;
}

async function browser(url) {
  const [command, ...args] = process.platform === "win32"
    ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : [process.platform === "darwin" ? "open" : "xdg-open", url];
  const proc = spawn(command, args, { stdio: "ignore", windowsHide: true, detached: true });
  await new Promise((resolveSpawn, rejectSpawn) => {
    proc.once("spawn", resolveSpawn);
    proc.once("error", rejectSpawn);
  });
  proc.unref();
}

async function password() {
  let chunks = "";
  for await (const chunk of process.stdin) {
    chunks += chunk;
    if (chunks.length > 4096) throw new Error("Backup password input is too long.");
  }
  return JSON.parse(chunks).password;
}

async function run(command, argument, destination) {
  switch (command) {
    case "status": return health();
    case "start": return start();
    case "stop": return stop();
    case "open": {
      const active = await start();
      if (active.state !== "running") return active;
      await browser(origin + "/#setup=" + identity("owner", "bootstrap"));
      return active;
    }
    case "invite": {
      const intent = new URL(argument);
      const code = decodeCredential(intent.searchParams.get("code"));
      if (intent.protocol !== "neral:" || intent.hostname !== "invite" || !code) throw new Error("Invalid Neral invitation link.");
      const active = await start();
      if (active.state !== "running") return active;
      const target = intent.searchParams.get("host");
      if (target && target !== "neral-" + identity("host", "identity")) {
        if (intent.searchParams.has("transport") && process.env.NERAL_NETWORK !== "0") {
          const { networkInvitation } = await import("../src/net/invitations.mjs");
          networkInvitation(argument);
          await browser(origin + "/#join?" + new URLSearchParams({ invite: argument }));
          return active;
        }
        const integrationPath = process.env.NERAL_INTEGRATION;
        if (!integrationPath) return { state: "remote_unavailable", origin };
        const { pathToFileURL } = await import("node:url");
        const adapter = (await import(pathToFileURL(resolve(integrationPath)).href)).default;
        if (!adapter?.openInvitation) return { state: "remote_unavailable", origin };
        await adapter.openInvitation({ host_id: target, invite_code: code.id + "." + code.secret, local_origin: origin });
        return { state: "invitation_handed_off" };
      }
      await browser(origin + "/#join?" + new URLSearchParams({ invite: code.id + "." + code.secret }));
      return active;
    }
    case "backup":
      if (!argument) throw new Error("Choose a destination for the backup archive.");
      return backupHost(data, resolve(argument), await password());
    case "restore":
      if (!argument || !destination) throw new Error("Select an archive and a new restore directory.");
      return restoreHost(resolve(argument), resolve(destination), await password());
    default: throw new Error("Unknown host control command.");
  }
}

try {
  const result = await run(...process.argv.slice(2));
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ state: "error", message: error.message }));
  process.exitCode = 1;
}
