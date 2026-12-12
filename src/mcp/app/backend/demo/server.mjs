import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  randomUUID,
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
} from "node:crypto";

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.DEMO_DATA || path.join(root, "data"));
fs.mkdirSync(dataDir, { recursive: true });
const stateFile = path.join(dataDir, "workspace.json");
let db = fs.existsSync(stateFile)
  ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
  : { users: {}, sessions: {}, projects: {}, invites: {}, keys: {} };
function save() {
  const tmp = stateFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}
const uid = () => randomUUID(),
  now = () => new Date().toISOString(),
  digest = (x) => createHash("sha256").update(x).digest("hex");
function fail(msg, status = 400) {
  throw Object.assign(new Error(msg), { status });
}
function str(v, max = 160) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
const smallid = (v) => typeof v === "string" && /^[a-z0-9-]{1,64}$/i.test(v);
const types = ["方案", "输入资料", "任务交付", "其他"];
const sampleGoal = "完成独立书店的读者调研，交付一份可执行的活动建议。";
const teamSeed = [
  ["林禾", "用户研究", "Claude", "研究"],
  ["周序", "数据分析", "Gemini", "分析"],
  ["陈墨", "内容策划", "Codex", "撰写"],
];
function human(u) {
  return {
    id: u.id,
    name: u.name,
    role: u.role,
    model: u.model,
    skill: u.skill,
    guest: !u.hash,
  };
}
function actor(dbid) {
  const u = db.users[dbid];
  return u && human(u);
}
function addEvent(p, txt, who) {
  p.events.unshift({ id: uid(), text: txt, by: who, at: now() });
  p.events = p.events.slice(0, 180);
}
function people(p) {
  return [...p.members.map(actor).filter(Boolean), ...p.agents];
}
function profileFor(text) {
  if (/游戏|关卡|玩法/.test(text))
    return [
      "游戏制作",
      [
        "梳理核心玩法与玩家目标",
        "制作可玩的关卡原型",
        "整合试玩反馈与交付说明",
      ],
    ];
  if (/软件|网站|系统|开发|应用|小程序/.test(text))
    return [
      "软件交付",
      ["确定需求与验收场景", "设计并验证核心功能", "整理集成报告与交付说明"],
    ];
  if (/品牌|发布|活动|宣传|展览/.test(text) && !/调研/.test(text))
    return [
      "活动策划",
      ["梳理受众与活动目标", "编制资源和执行排期", "完成活动提案与交付清单"],
    ];
  if (/调研|研究|调查|访谈/.test(text))
    return [
      "调研报告",
      [
        "确定调研范围与访谈提纲",
        "整理样本与观察记录",
        "撰写调研报告与行动建议",
      ],
    ];
  return [
    "项目交付",
    [
      "明确目标、范围与验收标准",
      "准备核心材料与验证记录",
      "整合成果与交付说明",
    ],
  ];
}
function match(p, skill, ignore) {
  const pool = people(p);
  const load = (id) =>
    p.tasks
      .filter((t) => t.id !== ignore && t.owner === id && t.status !== "done")
      .reduce((n, t) => n + t.points, 0);
  const roleTerms = {
    研究: /研究|调研|产品/,
    分析: /分析|工程|开发|数据/,
    撰写: /策划|撰写|编辑|内容/,
  };
  const score = (member) => {
    const skillFit = member.skill === skill ? 20 : 0;
    const roleFit = roleTerms[skill]?.test(member.role) ? 4 : 0;
    const modelFit = p.goal.toLowerCase().includes(member.model.toLowerCase()) ? 3 : 0;
    return skillFit + roleFit + modelFit - load(member.id) * 0.8;
  };
  return [...pool].sort(
    (a, b) => score(b) - score(a) || a.id.localeCompare(b.id),
  )[0].id;
}
function tasksFor(p) {
  const [, names] = profileFor(p.goal);
  const skills = ["研究", "分析", "撰写"];
  const modes = ["MCP", "Harness", "Harness"];
  const checks = [
    "列出工作范围、目标对象和可验收的结果。",
    "提供原始依据、处理步骤和一份可复核的结果。",
    "整合前序成果，给出结论与下一步建议。",
  ];
  const result = [];
  for (let i = 0; i < 3; i++) {
    const t = {
      id: uid(),
      name: names[i],
      check: checks[i],
      skill: skills[i],
      mode: modes[i],
      points: [2, 3, 5][i],
      deps: i === 2 ? result.map((x) => x.id) : [],
      status: "todo",
      rev: 1,
      outputs: [],
      owner: match(p, skills[i]),
      pinned: false,
    };
    result.push(t);
  }
  return result;
}
function newProject(u, goal, title) {
  const id = uid();
  const p = {
    id,
    name: title || goal.split(/[，。！？\n]/)[0].slice(0, 30),
    goal,
    manager: u.id,
    members: [u.id],
    agents: teamSeed.map(([name, role, model, skill]) => ({
      id: uid(),
      name,
      role,
      model,
      skill,
      virtual: true,
    })),
    tasks: [],
    files: [],
    events: [],
    rev: 1,
    created: now(),
  };
  p.tasks = tasksFor(p);
  db.projects[id] = p;
  addEvent(p, "发布计划 v1，已分配 3 项任务", u.name);
  return p;
}
function session(res, u) {
  const key = randomBytes(30).toString("hex");
  db.sessions[digest(key)] = { user: u.id, until: Date.now() + 30 * 86400000 };
  res.setHeader(
    "Set-Cookie",
    "paper_sid=" + key + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000",
  );
}
function userFor(req, res) {
  const token = (req.headers.cookie || "").match(
    /(?:^|; )paper_sid=([a-f0-9]+)/,
  )?.[1];
  const s = token && db.sessions[digest(token)];
  if (s && s.until > Date.now() && db.users[s.user]) return db.users[s.user];
  if (req.headers.authorization?.startsWith("Bearer ")) {
    const key = db.keys[digest(req.headers.authorization.slice(7))];
    if (!key || !db.users[key.user]) fail("接入令牌无效", 401);
    return db.users[key.user];
  }
  if (req.method !== "GET" || req.url.split("?")[0] !== "/api/state")
    fail("请刷新页面以建立演示会话", 401);
  const u = {
    id: uid(),
    name: "体验成员",
    role: "项目经理",
    model: "Codex",
    skill: "管理",
  };
  db.users[u.id] = u;
  session(res, u);
  const p = newProject(u, sampleGoal, "独立书店读者调研");
  const t = p.tasks[0];
  const v = file(
    p,
    "调研范围与访谈提纲.md",
    "任务交付",
    Buffer.from(
      "# 读者调研提纲\n\n目标：了解读者到店动机与活动偏好。\n\n1. 您通常如何发现书店活动？\n2. 哪种活动会让您再次到店？\n",
    ),
    p.agents[0].name,
  );
  t.outputs.push(v.id);
  t.status = "done";
  addEvent(p, "验收「" + t.name + "」，解锁已满足依赖的工作", "项目经理");
  save();
  return u;
}
function file(p, name, category, bytes, by, parent) {
  if (!bytes.length || bytes.length > 4 * 1024 * 1024)
    fail("文件大小须在 1 字节至 4 MiB 之间");
  if (!name || !types.includes(category)) fail("请选择文件名与分类");
  const hash = digest(bytes),
    fpath = path.join(dataDir, hash + ".blob");
  if (!fs.existsSync(fpath)) fs.writeFileSync(fpath, bytes);
  const old = parent && p.files.find((f) => f.id === parent);
  if (parent && !old) fail("原版本不存在", 404);
  const group = old ? old.group : uid();
  const vers = p.files.filter((f) => f.group === group);
  const v = {
    id: uid(),
    group,
    name: old ? old.name : str(name, 125),
    category: old ? old.category : category,
    n: vers.length + 1,
    base: old?.id || null,
    hash,
    size: bytes.length,
    by,
    at: now(),
  };
  p.files.unshift(v);
  return v;
}
function getProject(id, u) {
  const p = smallid(id) && db.projects[id];
  if (!p || !p.members.includes(u.id)) fail("项目不可访问", 404);
  return p;
}
function visible(u) {
  return {
    me: human(u),
    projects: Object.values(db.projects)
      .filter((p) => p.members.includes(u.id))
      .reverse()
      .map((p) => ({
        ...p,
        people: people(p),
        files: p.files.map(({ hash, ...v }) => v),
      })),
  };
}
function manager(p, u) {
  if (p.manager !== u.id) fail("此操作需要项目管理员权限", 403);
}
function ready(p, t) {
  return t.deps.every(
    (id) => p.tasks.find((x) => x.id === id)?.status === "done",
  );
}
function calc(p, t) {
  if (t.status !== "todo") return t.status;
  return ready(p, t) ? "ready" : "waiting";
}
function taskFor(p, b) {
  const t = p.tasks.find((t) => t.id === b.tid);
  if (!t) fail("任务不存在", 404);
  if (b.rev !== t.rev) fail("任务已更新，请刷新后再操作", 409);
  return t;
}
function canWork(p, u, t) {
  if (t.owner !== u.id && p.manager !== u.id)
    fail("该任务已分配给其他成员", 403);
}
function makeArtifact(p, t) {
  const inputs = t.deps
    .flatMap((id) => p.tasks.find((x) => x.id === id)?.outputs || [])
    .map((id) => p.files.find((f) => f.id === id))
    .filter(Boolean);
  const doc = [
    "# " + t.name,
    "",
    "项目目标：" + p.goal,
    "",
    "## 验收条件",
    t.check,
    "",
    "## 执行记录",
    "已读取项目目标及当前任务的验收条件。",
    "本文件由本地演示执行器按模板生成，供成员检查与补充。",
    "",
    "## 引用的交付版本",
    ...(inputs.length
      ? inputs.map((f) => "- " + f.name + " · v" + f.n)
      : ["无前置文件。"]),
  ].join("\n");
  return file(
    p,
    t.name + ".md",
    "任务交付",
    Buffer.from(doc),
    "本地 Harness",
    t.outputs.at(-1),
  );
}
function tick() {
  let dirty = false;
  for (const p of Object.values(db.projects))
    for (const t of p.tasks) {
      if (t.runAt && Date.now() >= t.runAt && t.status === "doing") {
        const f = makeArtifact(p, t);
        t.outputs.push(f.id);
        t.status = "review";
        t.rev++;
        delete t.runAt;
        addEvent(p, "提交「" + t.name + "」的交付文件", "本地 Harness");
        dirty = true;
      }
    }
  if (dirty) save();
}
function credentials(b) {
  const name = str(b.name, 32),
    pass = b.password;
  if (
    name.length < 2 ||
    typeof pass !== "string" ||
    pass.length < 6 ||
    pass.length > 128
  )
    fail("用户名至少 2 字，密码须为 6–128 位");
  return [name, pass];
}
function profile(u, b) {
  if (!str(b.role, 32) || !str(b.model, 64)) fail("岗位和模型不能为空");
  u.role = str(b.role, 32);
  u.model = str(b.model, 64);
  u.skill = ["研究", "分析", "撰写", "管理"].includes(b.skill)
    ? b.skill
    : "管理";
}
function action(u, b, res) {
  const op = b.op;
  if (op === "register") {
    if (u.hash) fail("当前账号已注册");
    const [name, pass] = credentials(b);
    if (Object.values(db.users).some((x) => x.hash && x.name === name))
      fail("用户名已占用", 409);
    profile(u, b);
    u.name = name;
    u.salt = randomBytes(16).toString("hex");
    u.hash = scryptSync(pass, u.salt, 32).toString("hex");
    session(res, u);
    return;
  }
  if (op === "login") {
    const [name, pass] = credentials(b);
    const v = Object.values(db.users).find((x) => x.hash && x.name === name);
    if (
      !v ||
      !timingSafeEqual(Buffer.from(v.hash, "hex"), scryptSync(pass, v.salt, 32))
    )
      fail("账号或密码有误", 401);
    session(res, v);
    return;
  }
  if (op === "logout") {
    return;
  }
  if (op === "profile") {
    profile(u, b);
    return;
  }
  if (op === "join") {
    const k = digest(str(b.code, 100)),
      inv = db.invites[k];
    if (!inv || inv.until < Date.now()) fail("邀请码无效或已过期");
    const p = db.projects[inv.pid];
    if (!p.members.includes(u.id)) {
      p.members.push(u.id);
      addEvent(p, u.name + " 加入项目", u.name);
    }
    delete db.invites[k];
    return { pid: p.id };
  }
  if (op === "new") {
    const goal = str(b.goal, 1600);
    if (!goal) fail("请填写项目目标");
    const p = newProject(u, goal, str(b.title, 50));
    if (b.source) {
      const bytes = Buffer.from(b.source.data || "", "base64");
      const f = file(p, b.source.name, "方案", bytes, u.name);
      if (/\.(md|txt)$/i.test(f.name)) {
        const names = profileFor(
          p.goal + " " + bytes.toString("utf8", 0, 1600),
        )[1];
        p.tasks.forEach((t, i) => (t.name = names[i]));
      }
      addEvent(p, "归档方案「" + f.name + "」", u.name);
    }
    return { pid: p.id };
  }
  if (op === "token") {
    const token = randomBytes(24).toString("hex");
    for (const [k, v] of Object.entries(db.keys))
      if (v.user === u.id) delete db.keys[k];
    db.keys[digest(token)] = { user: u.id };
    return {
      token,
      command: process.execPath,
      args: [path.join(root, "mcp.mjs")],
      url: "http://127.0.0.1:" + server.address().port,
    };
  }
  const p = getProject(b.pid, u);
  if (op === "invite") {
    manager(p, u);
    const code = randomBytes(8).toString("hex");
    db.invites[digest(code)] = { pid: p.id, until: Date.now() + 86400000 };
    return { code };
  }
  if (op === "upload") {
    const f = file(
      p,
      str(b.name, 125),
      str(b.category),
      Buffer.from(b.data || "", "base64"),
      u.name,
      b.parent,
    );
    addEvent(p, "归档「" + f.name + "」v" + f.n, u.name);
    return { fid: f.id };
  }
  if (op === "plan") {
    manager(p, u);
    if (b.planRev !== p.rev) fail("计划已更新，请重新打开", 409);
    if (!str(b.goal, 1600)) fail("目标不能为空");
    p.goal = str(b.goal, 1600);
    const names = profileFor(p.goal)[1];
    for (const [i, t] of p.tasks.entries())
      if (t.status === "todo" && !t.pinned) {
        if (i < 3) t.name = names[i];
        t.owner = match(p, t.skill, t.id);
        t.rev++;
      }
    p.rev++;
    addEvent(p, "更新目标，重新分配尚未开始的工作 · v" + p.rev, u.name);
    return;
  }
  if (op === "add") {
    manager(p, u);
    if (b.planRev !== p.rev) fail("计划已更新", 409);
    const points = Number(b.points);
    if (
      !str(b.name) ||
      !Number.isInteger(points) ||
      points < 1 ||
      points > 50 ||
      !["MCP", "Harness"].includes(b.mode)
    )
      fail("请检查名称、执行方式与权重（1–50）");
    if (b.dep && !p.tasks.some((t) => t.id === b.dep)) fail("前置任务不存在");
    const sk = ["研究", "分析", "撰写"].includes(b.skill) ? b.skill : "研究";
    p.tasks.push({
      id: uid(),
      name: str(b.name),
      check: str(b.check, 300) || "提交能说明完成情况的文件。",
      points,
      skill: sk,
      owner: match(p, sk),
      mode: b.mode,
      deps: b.dep ? [b.dep] : [],
      status: "todo",
      rev: 1,
      outputs: [],
      pinned: false,
    });
    p.rev++;
    addEvent(p, "新增任务「" + str(b.name) + "」 · v" + p.rev, u.name);
    return;
  }
  const t = taskFor(p, b);
  if (op === "edit") {
    manager(p, u);
    if (t.status === "done") fail("已验收任务请通过新增返工项修改范围");
    if (
      !str(b.name) ||
      !str(b.check, 300) ||
      !people(p).some((m) => m.id === b.owner) ||
      !["MCP", "Harness"].includes(b.mode) ||
      !Number.isInteger(b.points) ||
      b.points < 1 ||
      b.points > 50
    )
      fail("请检查任务字段");
    Object.assign(t, {
      name: str(b.name),
      check: str(b.check, 300),
      owner: b.owner,
      points: b.points,
      mode: b.mode,
      status: "todo",
      pinned: true,
    });
    delete t.runAt;
    p.rev++;
    addEvent(p, "修订「" + t.name + "」并锁定负责人 · v" + p.rev, u.name);
  } else if (op === "start") {
    canWork(p, u, t);
    if (calc(p, t) !== "ready") fail("任务尚未就绪或已被领取", 409);
    t.status = "doing";
    if (t.mode === "Harness") t.runAt = Date.now() + 2400;
    addEvent(
      p,
      (t.mode === "Harness" ? "启动本地执行器" : "领取任务") +
        "「" +
        t.name +
        "」",
      u.name,
    );
  } else if (op === "submit" || op === "deliverText") {
    canWork(p, u, t);
    if (t.status !== "doing" || t.runAt) fail("请先领取可提交的任务", 409);
    const f =
      op === "deliverText"
        ? file(
            p,
            str(b.name, 125),
            "任务交付",
            Buffer.from(typeof b.content === "string" ? b.content : ""),
            u.name,
          )
        : p.files.find((f) => f.id === b.fid);
    if (!f) fail("请选择已归档的交付文件");
    t.outputs.push(f.id);
    t.status = "review";
    addEvent(p, "提交「" + t.name + "」供验收", u.name);
    t.rev++;
    return { fid: f.id };
  } else if (op === "accept" || op === "return") {
    manager(p, u);
    if (t.status !== "review") fail("当前任务不在待验收状态", 409);
    t.status = op === "accept" ? "done" : "todo";
    addEvent(
      p,
      (op === "accept" ? "验收通过" : "退回修改") +
        "「" +
        t.name +
        "」" +
        (b.note ? " · " + str(b.note) : ""),
      u.name,
    );
  } else fail("未知操作", 404);
  t.rev++;
  return;
}
function json(res, v, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(v));
}
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 6 * 1024 * 1024) fail("文件过大", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail("无效的 JSON 请求");
  }
}
const port = Number(process.env.PORT || 4317);
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      if (
        req.method === "POST" &&
        req.headers.origin &&
        new URL(req.headers.origin).host !== req.headers.host
      )
        fail("来源不匹配", 403);
      const u = userFor(req, res);
      if (url.pathname === "/api/state" && req.method === "GET") {
        tick();
        return json(res, visible(u));
      }
      if (url.pathname === "/api/action" && req.method === "POST") {
        if (!req.headers["content-type"]?.startsWith("application/json"))
          fail("请使用 JSON", 415);
        const b = await body(req);
        if (!b || typeof b !== "object") fail("请求格式有误");
        const snapshot = structuredClone(db);
        try {
          let r = action(u, b, res) || {};
          if (b.op === "logout") {
            const key = (req.headers.cookie || "").match(
              /paper_sid=([a-f0-9]+)/,
            )?.[1];
            if (key) delete db.sessions[digest(key)];
            res.setHeader(
              "Set-Cookie",
              "paper_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict",
            );
          }
          save();
          return json(res, r);
        } catch (e) {
          db = snapshot;
          throw e;
        }
      }
      if (url.pathname === "/api/download" && req.method === "GET") {
        const p = getProject(url.searchParams.get("p"), u);
        const f = p.files.find((v) => v.id === url.searchParams.get("f"));
        if (!f) fail("文件不存在", 404);
        res.writeHead(200, {
          "Content-Disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(fs.readFileSync(path.join(dataDir, f.hash + ".blob")));
      }
      fail("接口不存在", 404);
    }
    const files = {
      "/": "index.html",
      "/style.css": "style.css",
      "/app.js": "app.js",
      "/paper.png": "paper.png",
    };
    const f = files[url.pathname];
    if (!f || req.method !== "GET") fail("资源不存在", 404);
    const mime = {
      html: "text/html",
      css: "text/css",
      js: "text/javascript",
      png: "image/png",
    }[f.split(".").at(-1)];
    res.writeHead(200, {
      "Content-Type": mime + (mime === "image/png" ? "" : "; charset=utf-8"),
      "X-Content-Type-Options": "nosniff",
    });
    res.end(fs.readFileSync(path.join(root, "public", f)));
  } catch (e) {
    if (!res.headersSent)
      json(
        res,
        { error: e.status ? e.message : "服务器处理失败" },
        e.status || 500,
      );
    else res.end();
    if (!e.status) console.error(e.message);
  }
});
setInterval(() => {
  try {
    tick();
  } catch (e) {
    console.error("执行器：" + e.message);
  }
}, 800).unref();
server.listen(port, process.env.HOST || "127.0.0.1", () =>
  console.log("Local: http://127.0.0.1:" + server.address().port),
);
