import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import readline from "node:readline";
const dir = mkdtempSync(join(tmpdir(), "paper-demo-test-"));
const server = spawn(
  process.execPath,
  [fileURLToPath(new URL("./server.mjs", import.meta.url))],
  {
    env: { ...process.env, PORT: "0", DEMO_DATA: dir },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
let bridge;
try {
  const [line] = await once(server.stdout, "data");
  const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  function client() {
    let cookie = "";
    return async (path = "/api/state", b, expected = 200) => {
      const r = await fetch(url + path, {
        method: b ? "POST" : "GET",
        headers: {
          cookie,
          ...(b ? { "Content-Type": "application/json" } : {}),
        },
        ...(b ? { body: JSON.stringify(b) } : {}),
      });
      if (r.headers.has("set-cookie"))
        cookie = r.headers.get("set-cookie").split(";")[0];
      assert.equal(r.status, expected);
      return r.headers.get("content-type").includes("json")
        ? r.json()
        : r.text();
    };
  }
  const one = client(),
    two = client();
  const state = await one(),
    p = state.projects[0];
  assert.equal(p.tasks[0].status, "done");
  const a = (op, b = {}, code = 200) =>
    one("/api/action", { op, pid: p.id, ...b }, code);
  await a("register", {
    name: "演示管理员",
    password: "local-demo-pass",
    role: "主编",
    model: "本地模型",
    skill: "管理",
  });
  const { pid } = await a("new", { goal: "开发一个团队知识库" });
  const project = async () => (await one()).projects.find((x) => x.id === pid);
  let q = await project();
  const first = q.tasks[0],
    last = q.tasks[2];
  assert.match(first.name, /需求/);
  await a("start", { pid, tid: last.id, rev: last.rev }, 409);
  const { token } = await a("token");
  bridge = spawn(
    process.execPath,
    [fileURLToPath(new URL("./mcp.mjs", import.meta.url))],
    {
      env: { ...process.env, PAPER_URL: url, PAPER_TOKEN: token },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const replies = readline
    .createInterface({ input: bridge.stdout })
    [Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(method, params = {}) {
    bridge.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) + "\n",
    );
    return JSON.parse((await replies.next()).value).result;
  }
  const call = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  assert.equal(
    (await rpc("initialize", { protocolVersion: "2025-06-18" }))
      .protocolVersion,
    "2025-06-18",
  );
  assert.equal((await rpc("tools/list")).tools.length, 4);
  assert.ok((await call("list_my_tasks", {})).length >= 2);
  const args = { project_id: pid, task_id: first.id };
  assert.equal((await call("get_task_context", args)).rev, 1);
  const claim = await call("claim_task", { ...args, revision: 1 });
  assert.equal(claim.revision, 2);
  await a("start", { pid, tid: first.id, rev: 1 }, 409);
  const out = await call("submit_result", {
    ...args,
    revision: 2,
    filename: "验收.md",
    content: "# 真实交付",
  });
  assert.equal(
    await one("/api/download?p=" + pid + "&f=" + out.file_version_id),
    "# 真实交付",
  );
  await a("accept", { pid, tid: first.id, rev: 3 });
  const second = q.tasks[1];
  await a("start", { pid, tid: second.id, rev: 1 });
  const end = Date.now() + 8000;
  do {
    await new Promise((r) => setTimeout(r, 300));
    q = await project();
  } while (q.tasks[1].status === "doing" && Date.now() < end);
  assert.equal(q.tasks[1].status, "review");
  await a("accept", { pid, tid: second.id, rev: q.tasks[1].rev });
  q = await project();
  assert.equal(
    q.tasks
      .filter((t) => t.status === "done")
      .reduce((n, t) => n + t.points, 0),
    5,
  );
  await a("add", { pid, planRev: q.rev, name: "复核", points: 2, mode: "MCP" });
  q = await project();
  assert.equal(
    q.tasks.reduce((n, t) => n + t.points, 0),
    12,
  );
  const v = await a("upload", {
    pid,
    name: "验收.md",
    category: "任务交付",
    data: Buffer.from("v2").toString("base64"),
    parent: out.file_version_id,
  });
  q = await project();
  assert.equal(q.files.find((f) => f.id === v.fid).n, 2);
  const stranger = await two();
  assert.ok(!stranger.projects.some((x) => x.id === pid));
  await two("/api/download?p=" + pid + "&f=" + v.fid, null, 404);
  const { code } = await a("invite", { pid });
  await two("/api/action", { op: "join", code });
  await two("/api/action", { op: "join", code }, 400);
  await two(
    "/api/action",
    {
      op: "add",
      pid,
      planRev: q.rev,
      name: "unauthorized",
      points: 1,
      mode: "MCP",
    },
    403,
  );
  await a("plan", { pid, planRev: q.rev, goal: "为校园设计解谜游戏" });
  q = await project();
  assert.match(q.tasks[2].name, /试玩/);
  await a("logout");
  await one();
  await one("/api/action", {
    op: "login",
    name: "演示管理员",
    password: "local-demo-pass",
  });
  assert.ok((await one()).projects.some((x) => x.id === pid));
  console.log(
    "PASS registration, private project access, file versions, MCP stdio, Harness, dependency gating, weighted progress, plan revision, invitations and login.",
  );
} finally {
  if (bridge) {
    bridge.stdin.end();
    bridge.kill();
  }
  const ended = once(server, "exit");
  server.kill();
  await ended;
  rmSync(dir, { recursive: true, force: true });
}
