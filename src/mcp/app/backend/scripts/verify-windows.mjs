import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { secretFor } from "../src/domain/values.mjs";

assert.equal(process.platform, "win32");
const installer = resolve(process.argv[2] ?? "dist/NeralSetup-x64.exe");
const previousInstaller = process.argv[3] ? resolve(process.argv[3]) : installer;
const directory = mkdtempSync(join(tmpdir(), "neral-install-check-"));
const app = join(directory, "App");
const data = join(directory, "Data");
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((done) => probe.close(done));
const origin = "http://127.0.0.1:" + port;
const env = { ...process.env, NERAL_PORT: String(port), NERAL_DATA: data, NERAL_INTEGRATION: "" };
let invocation = 0;
async function at(binary, args, inputPath) {
  const id = ++invocation;
  const output = join(directory, "process-" + id + ".out");
  const diagnostics = join(directory, "process-" + id + ".err");
  const stdout = openSync(output, "wx");
  const stderr = openSync(diagnostics, "wx");
  const stdin = inputPath ? openSync(inputPath, "r") : "ignore";
  const controller = new AbortController();
  let child;
  try {
    // Detached hosts can live longer than the launcher. Use files so inherited pipe handles cannot delay exit verification.
    child = spawn(binary, args, { env, windowsHide: true, stdio: [stdin, stdout, stderr], signal: controller.signal });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
    if (inputPath) closeSync(stdin);
  }
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    const [code, signal] = await once(child, "exit");
    const errorOutput = readFileSync(diagnostics, "utf8").trim();
    if (code !== 0) throw new Error("Process exited " + (signal ?? code) + (errorOutput ? " · " + errorOutput : ""));
    return { stdout: readFileSync(output, "utf8") };
  } finally {
    clearTimeout(timeout);
  }
}

const install = (binary, ...args) => at(binary, ["--test-root", directory, "--quiet", ...args]);
const active = () => readFileSync(join(app, "active"), "utf8").trim();
const packagePath = () => join(app, "versions", active());
async function launch(operation) {
  const { stdout } = await at(join(packagePath(), "Neral.exe"),
    ["--test-root", directory, "--control", operation]);
  return JSON.parse(stdout);
}

async function verifyPackagedBackup(projectName, hostSecret) {
  // Use a disposable password and input file. The password is never a process argument.
  const input = join(directory, "backup-input.json");
  writeFileSync(input, JSON.stringify({ password: randomUUID() }), { flag: "wx" });
  const archive = join(directory, "installed-host.neralbackup");
  const restored = join(directory, "Restored");
  const node = join(packagePath(), "node.exe");
  const control = join(packagePath(), "scripts", "host-control.mjs");
  await at(node, [control, "backup", archive], input);
  assert.equal(existsSync(archive), true);
  await at(node, [control, "restore", archive, restored], input);
  assert.deepEqual(readFileSync(join(restored, "host.key")), hostSecret);
  const database = new DatabaseSync(join(restored, "neral.sqlite"), { readOnly: true });
  try {
    assert.equal(database.prepare("SELECT name FROM projects").get().name, projectName);
    assert.equal(database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    database.close();
  }
  console.log("PASS installed runtime hot backup, isolated restore and database integrity");
}

function get(path, cookie = "") {
  return fetch(origin + path, {
    headers: { Connection: "close", ...(cookie ? { cookie } : {}) },
    signal: AbortSignal.timeout(5000),
  });
}

async function post(path, body, cookie = "") {
  const response = await fetch(origin + path, {
    method: "POST", headers: { Connection: "close", "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return { result, cookie: response.headers.get("set-cookie")?.split(";", 1)[0] };
}

let phase = "first installation";
let verificationError;
try {
  await install(previousInstaller);
  console.log("PASS isolated Windows installation");
  phase = "first startup and project creation";
  const first = active();
  assert.equal((await launch("status")).state, "stopped");
  assert.equal((await launch("start")).state, "running");
  const { status, instance_id } = await get("/api/health").then((r) => r.json());
  assert.equal(status, "ready");
  assert.equal((await launch("start")).state, "running");
  assert.equal((await get("/api/health").then((r) => r.json())).instance_id, instance_id);
  const secret = readFileSync(join(data, "host.key"));
  const { cookie } = await post("/api/session/bootstrap", { setup: secretFor(secret, "owner", "bootstrap") });
  const projectName = "Windows 安装验证";
  await post("/api/commands/create_project", {
    input: { name: projectName, goal: "验证安装更新", identity: { display_name: "负责人", handle: "owner" } },
    idempotency_key: randomUUID(),
  }, cookie);
  phase = "stopping the initial host";
  assert.equal((await launch("stop")).state, "stopped");
  assert.equal((await launch("status")).state, "stopped");

  console.log("PASS Windows launch, duplicate start, project creation and stop");
  phase = "upgrade while the host is running";
  assert.equal((await launch("start")).state, "running");
  await install(installer);
  assert.equal((await launch("status")).state, "stopped");
  const upgraded = active();
  assert.notEqual(upgraded, first);
  assert.equal((await launch("start")).state, "running");
  const projects = await (await get("/api/projects", cookie)).json();
  assert.equal(projects.projects[0].name, projectName);
  console.log("PASS replacement while running and persisted project after restart");
  phase = "backup and isolated restore using the installed runtime";
  await verifyPackagedBackup(projectName, secret);
  phase = "uninstallation";
  await install(installer, "--uninstall");
  assert.equal(existsSync(app), false);
  assert.ok(existsSync(join(data, "neral.sqlite")));
  assert.deepEqual(readFileSync(join(data, "host.key")), secret);
  console.log("PASS Windows x64 installation, native launcher start/status/stop, idempotent start, update, uninstall and persisted data");
} catch (error) {
  verificationError = error;
  throw new Error("Windows verification failed during " + phase, { cause: error });
} finally {
  if (existsSync(join(app, "active"))) {
    await launch("stop").catch(() => {});
  }
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch (error) {
    if (!verificationError) throw error;
    console.error("The isolated verification directory could not be removed:", directory);
  }
}
