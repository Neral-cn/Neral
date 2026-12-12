import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const bin = process.env.HARNESS_PG_BIN;
if (!bin) throw new Error("Set HARNESS_PG_BIN to the bin directory of a PostgreSQL installation");

const version = process.platform === "win32" ? ".exe" : "";
const pg = command => join(bin, command + version);
const dir = mkdtempSync(join(process.env.HARNESS_PG_TMP ?? tmpdir(), "neral-pg-"));
const data = join(dir, "cluster");
const password = randomBytes(24).toString("hex");
const passwordFile = join(dir, "cluster-password");
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const connectionString = "postgres://postgres:" + password + "@127.0.0.1:" + port + "/postgres";
let server;
let exited;
try {
  writeFileSync(passwordFile, password, { mode: 0o600 });
  const init = spawnSync(pg("initdb"), ["-D", data, "-U", "postgres", "-A", "scram-sha-256",
    "--pwfile=" + passwordFile, "--encoding=UTF8", "--no-locale"], { encoding: "utf8", timeout: 90_000, windowsHide: true });
  if (init.status !== 0) throw init.error ?? new Error(init.stderr || init.stdout);
  const args = ["-D", data, "-h", "127.0.0.1", "-p", String(port)];
  if (process.platform !== "win32") args.push("-k", dir);
  server = spawn(pg("postgres"), args, { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  exited = once(server, "exit");
  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline && server.exitCode === null) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 500 });
    try {
      await client.connect();
      ready = true;
      break;
    } catch {
      await delay(100);
    } finally {
      await client.end();
    }
  }
  if (!ready) throw new Error("Temporary PostgreSQL instance did not become ready");
  const files = process.argv.slice(2);
  const testFile = name => fileURLToPath(new URL(name, import.meta.url));
  const test = spawn(process.execPath, ["--test", ...(files.length ? files : [testFile("./H09.test.mjs")])], {
    env: { ...process.env, HARNESS_TEST_PG: connectionString }, stdio: "inherit",
  });
  const [status] = await once(test, "exit");
  process.exitCode = status ?? 1;
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const stopped = spawnSync(pg("pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"], {
      windowsHide: true, stdio: "ignore", timeout: 8000,
    });
    if (stopped.status !== 0) server.kill();
    await exited;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
}
