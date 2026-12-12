import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { hash } from "../src/domain/run.mjs";
import { demoProjectPort } from "../src/project/demo-port.mjs";
import { templateProvider } from "../src/providers/template.mjs";

export const fixtureToken = "synthetic-demo-token";
const resources = new Map();

export function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "neral-test-"));
  resources.set(dir, []);
  t.after(async () => {
    try {
      for (const close of resources.get(dir).reverse()) await close();
    } finally {
      resources.delete(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  return dir;
}

export function own(dir, close) {
  resources.get(dir).push(close);
}

export function seed(dir) {
  mkdirSync(dir, { recursive: true });
  const bytes = Buffer.from("# 合成访谈提纲");
  const sha256 = hash(bytes);
  writeFileSync(join(dir, sha256 + ".blob"), bytes);
  const owner = { id: "owner", name: "合成管理员", role: "管理", model: "本地", skill: "管理" };
  const task = (id, overrides) => ({
    id, name: "合成任务 " + id, check: "交付可复核文档", skill: "研究", owner: "owner",
    deps: [], mode: "Harness", points: 3, status: "todo", rev: 1, outputs: [], ...overrides,
  });
  const project = {
    id: "bookstore", name: "独立书店", goal: "开展读者调研", manager: "owner", members: ["owner"],
    agents: [{ id: "agent", virtual: true, name: "合成 Agent", skill: "研究", role: "研究", model: "本地" }],
    rev: 1, events: [], files: [
      { id: "outline", group: "outline", name: "提纲.md", category: "任务交付", n: 1, hash: sha256, size: bytes.length },
    ],
    tasks: [
      task("t1", { mode: "MCP", status: "done", points: 2, outputs: ["outline"] }),
      task("t2", { deps: ["t1"] }),
      task("t3", { deps: ["t1", "t2"], points: 5 }),
    ],
  };
  const state = { users: { owner }, projects: { bookstore: project }, sessions: {}, invites: {},
    keys: { [hash(fixtureToken)]: { user: "owner" } } };
  writeState(dir, state);
  return state;
}

export function writeState(dir, state) {
  const filename = join(dir, "workspace.json");
  writeFileSync(filename + ".tmp", JSON.stringify(state));
  renameSync(filename + ".tmp", filename);
}

export function readState(dir) {
  return JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8"));
}

export function fixturePort(dir, { clock = Date.now } = {}) {
  let state = readState(dir);
  const port = demoProjectPort({
    clock, projects: () => state.projects,
    agentsFor: p => [...p.agents, ...p.members.map(id => state.users[id])],
    ready: (p, t) => t.deps.every(id => p.tasks.find(dep => dep.id === id)?.status === "done"),
    automatic: () => true,
    transaction: operation => {
      const before = structuredClone(state);
      try {
        const result = operation();
        writeState(dir, state);
        return result;
      } catch (error) {
        state = before;
        throw error;
      }
    },
    event: (p, text) => p.events.push(text),
    putBlob: (sha256, bytes) => writeFileSync(join(dir, sha256 + ".blob"), bytes),
    getBlob: sha256 => readFileSync(join(dir, sha256 + ".blob")),
    confirmedFile: (_p, _t, upload, index) => ({
      id: "version-" + index, group: "deliverable-" + index,
      name: upload.name, hash: upload.sha256, size: upload.size,
    }),
  });
  return { port, state: () => state };
}

export const routes = (model = templateProvider) => new Map([
  ["demo-template", { allows: () => true, run: model }],
]);

export async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await delay(35);
  }
  assert.fail("Timed out waiting for state");
}

export async function demo(_t, dir, env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../demo/server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", DEMO_DATA: dir, DEMO_HARNESS_AUTO: "", ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const stream = createInterface({ input: child.stdout });
  const lines = stream[Symbol.asyncIterator]();
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  own(dir, stop);
  const line = await Promise.race([
    lines.next(), exited.then(([code]) => { throw new Error("Demo exited: " + code); }),
  ]);
  stream.close();
  const url = line.value.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const request = async (path, data, status = 200) => {
    const response = await fetch(url + path, {
      method: data ? "POST" : "GET",
      headers: { authorization: "Bearer " + fixtureToken, ...(data && { "content-type": "application/json" }) },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(response.status, status);
    return response.headers.get("content-type").includes("json") ? response.json() : response.text();
  };
  return { url, stop, request, project: async () => (await request("/api/state")).projects[0] };
}
