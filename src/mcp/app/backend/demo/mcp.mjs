import readline from "node:readline";

const origin = process.env.PAPER_URL || "http://127.0.0.1:4317";
const token = process.env.PAPER_TOKEN;
const text = { type: "string", minLength: 1 };
const revision = { type: "integer", minimum: 1 };
const schema = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const tools = [
  {
    name: "list_my_tasks",
    description:
      "列出本人可操作的项目和任务。项目经理可以代操作演示成员的任务。",
    inputSchema: schema({}),
  },
  {
    name: "get_task_context",
    description: "读取任务修订、验收条件、前置状态和已验收的输入文件版本。",
    inputSchema: schema({ project_id: text, task_id: text }),
  },
  {
    name: "claim_task",
    description: "领取已就绪的 MCP 任务。使用当前 revision 避免重复领取。",
    inputSchema: schema({ project_id: text, task_id: text, revision }),
  },
  {
    name: "submit_result",
    description: "将文本保存为真实交付文件并将当前 MCP 任务提交给管理员验收。",
    inputSchema: schema({
      project_id: text,
      task_id: text,
      revision,
      filename: text,
      content: text,
    }),
  },
];
async function request(path, body) {
  if (!token) throw Error("请在网页的“连接 MCP”中生成配置。");
  const res = await fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || "请求失败");
  return data;
}
function status(p, t) {
  return t.status !== "todo"
    ? t.status
    : t.deps.every((id) => p.tasks.find((d) => d.id === id)?.status === "done")
      ? "ready"
      : "waiting";
}
async function call(name, args) {
  if (!tools.some((t) => t.name === name)) throw Error("未知工具");
  const s = await request("/api/state");
  if (name === "list_my_tasks")
    return s.projects.map((p) => ({
      project_id: p.id,
      project: p.name,
      tasks: p.tasks
        .filter((t) => p.manager === s.me.id || t.owner === s.me.id)
        .map((t) => ({
          task_id: t.id,
          title: t.name,
          revision: t.rev,
          state: status(p, t),
          executor: t.mode,
        })),
    }));
  const p = s.projects.find((p) => p.id === args.project_id),
    t = p?.tasks.find((t) => t.id === args.task_id);
  if (!t) throw Error("任务不存在或不可见");
  if (name === "get_task_context")
    return {
      ...t,
      state: status(p, t),
      goal: p.goal,
      inputs: t.deps
        .map((id) => p.tasks.find((d) => d.id === id))
        .filter(Boolean)
        .map((d) => ({
          title: d.name,
          state: status(p, d),
          file_versions: d.status === "done" ? d.outputs : [],
        })),
    };
  if (t.mode !== "MCP") throw Error("请在项目工作台启动 Harness 任务");
  if (p.manager !== s.me.id && t.owner !== s.me.id)
    throw Error("只能操作分配给自己的任务");
  if (args.revision !== t.rev) throw Error("任务修订已变化，请重新读取上下文");
  if (name === "claim_task") {
    await request("/api/action", {
      op: "start",
      pid: p.id,
      tid: t.id,
      rev: t.rev,
    });
    return { task_id: t.id, state: "doing", revision: t.rev + 1 };
  }
  if (
    t.status !== "doing" ||
    !args.filename?.trim() ||
    typeof args.content !== "string" ||
    !args.content.trim()
  )
    throw Error("请先领取任务，并提供文件名和非空内容");
  const r = await request("/api/action", {
    op: "deliverText",
    pid: p.id,
    tid: t.id,
    rev: t.rev,
    name: args.filename,
    content: args.content,
  });
  return {
    task_id: t.id,
    state: "review",
    revision: t.rev + 1,
    file_version_id: r.fid,
  };
}
const lines = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
const send = (id, result, error) =>
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      ...(error ? { error } : { result }),
    }) + "\n",
  );
for await (const line of lines) {
  if (!line.trim()) continue;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send(null, null, { code: -32700, message: "Parse error" });
    continue;
  }
  if (!msg || msg.jsonrpc !== "2.0" || !msg.method) {
    send(null, null, { code: -32600, message: "Invalid request" });
    continue;
  }
  if (msg.id === undefined) continue;
  switch (msg.method) {
    case "initialize":
      send(msg.id, {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "paper-project", version: "1.0.0" },
      });
      break;
    case "ping":
      send(msg.id, {});
      break;
    case "tools/list":
      send(msg.id, { tools });
      break;
    case "tools/call":
      try {
        const result = await call(
          msg.params?.name,
          msg.params?.arguments || {},
        );
        send(msg.id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        });
      } catch (e) {
        send(msg.id, {
          isError: true,
          content: [{ type: "text", text: e.message }],
        });
      }
      break;
    default:
      send(msg.id, null, { code: -32601, message: "Method not found" });
  }
}
