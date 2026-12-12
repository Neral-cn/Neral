"use strict";
const $ = (s) => document.querySelector(s);
const main = $("#main"),
  dlg = $("#dialog"),
  dlgBody = $("#dlgbody");
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const options = (a, v) =>
  a
    .map((item) => {
      const [key, label] = Array.isArray(item) ? item : [item, item];
      return (
        '<option value="' +
        esc(key) +
        '"' +
        (key === v ? " selected" : "") +
        ">" +
        esc(label) +
        "</option>"
      );
    })
    .join("");
const btn = (label, act, attrs = "", cls = "quiet") =>
  '<button type="button" class="' +
  cls +
  '" data-act="' +
  act +
  '" ' +
  attrs +
  ">" +
  esc(label) +
  "</button>";
const ID = (id) => 'data-id="' + esc(id) + '"';
const field = (label, name, value = "", extra = "") =>
  "<label>" +
  esc(label) +
  '<input name="' +
  name +
  '" value="' +
  esc(value) +
  '" ' +
  extra +
  "></label>";
const area = (label, name, value = "", extra = "") =>
  "<label>" +
  esc(label) +
  '<textarea class="field" name="' +
  name +
  '" ' +
  extra +
  ">" +
  esc(value) +
  "</textarea></label>";
const sel = (label, name, list, v) =>
  "<label>" +
  esc(label) +
  '<select name="' +
  name +
  '">' +
  options(list, v) +
  "</select></label>";
const fileInput = (label, required = false) =>
  "<label>" +
  esc(label) +
  '<input type="file" name="attachment" ' +
  (required ? "required" : "") +
  "></label>";
const form = (name, content, submit) =>
  '<form data-form="' +
  name +
  '">' +
  content +
  '<div class="err" role="alert"></div><div class="formfoot">' +
  btn("取消", "close") +
  '<button class="solid" type="submit">' +
  submit +
  "</button></div></form>";
let state = { me: null, projects: [] },
  detailId = "",
  editRev = 0,
  editPlanRev = 0,
  uploadParent = "",
  filters = { category: "", by: "" },
  loading = false,
  toastTime,
  renderStamp = "";
const example = "完成独立书店的读者调研，交付一份可执行的活动建议。";
const samples = [
  "为校园社团制作一款解谜游戏，完成可玩的首关。",
  "开发一个团队知识库，支持资料录入与检索。",
  example,
];
const statusNames = {
  ready: "可领取",
  waiting: "等待前置",
  doing: "执行中",
  review: "待验收",
  done: "已验收",
};
const kind = (t) =>
  t.status !== "todo"
    ? t.status
    : project()
          .tasks.filter((x) => t.deps.includes(x.id))
          .every((x) => x.status === "done")
      ? "ready"
      : "waiting";
const route = () =>
  location.hash
    .slice(1)
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return "";
      }
    });
const project = () => state.projects.find((p) => p.id === route()[1]);
const task = () => project()?.tasks.find((t) => t.id === detailId);
const person = (p, id) =>
  p.people.find((m) => m.id === id) || {
    name: "未分配",
    model: "—",
    role: "—",
  };
const clock = (s) =>
  new Date(s).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
function say(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTime);
  toastTime = setTimeout(() => t.classList.remove("show"), 3200);
}
async function api(path, init) {
  const r = await fetch(path, init);
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "请求失败");
  return d;
}
async function sync() {
  state = await api("/api/state");
  $("#account").textContent = state.me.guest ? "登录" : state.me.name;
}
async function act(op, params = {}) {
  const r = await api("/api/action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op, ...params }),
  });
  await sync();
  return r;
}
function modal(title, html) {
  $("#dlgtitle").textContent = title;
  dlgBody.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
}
function close() {
  if (dlg.open) dlg.close();
}
function go(target) {
  close();
  if (location.hash.slice(1) === target) render();
  else location.hash = target;
}
function landing() {
  return (
    '<div class="landing"><h1>让协作更简单。<i class="cursor" aria-hidden="true"></i></h1><form class="command" id="command"><span class="prompt" aria-hidden="true">&gt;</span><textarea id="goal" aria-label="描述一项任务" placeholder="描述一项任务…" maxlength="1600" rows="2"></textarea><button class="enter" type="submit" aria-label="创建项目并分工" title="创建项目并分工">↵</button><div id="palette" class="palette" hidden></div></form><div class="shortcut">' +
    [
      ["/", "命令", "commands"],
      ["↑↓", "历史记录", "history"],
      ["Tab", "自动补全", "complete"],
    ]
      .map(
        ([k, s, a]) =>
          '<button data-act="' + a + '"><kbd>' + k + "</kbd>" + s + "</button>",
      )
      .join("") +
    "</div></div>"
  );
}
function readHist() {
  try {
    return JSON.parse(
      localStorage.getItem("paper.history." + state.me.id) || "[]",
    );
  } catch {
    return [];
  }
}
function addHist(s) {
  try {
    localStorage.setItem(
      "paper.history." + state.me.id,
      JSON.stringify([s, ...readHist().filter((v) => v !== s)].slice(0, 12)),
    );
  } catch {}
}
function palette(mode) {
  const box = $("#palette");
  if (!box) return;
  box.hidden = false;
  box.innerHTML =
    mode === "history"
      ? readHist().length
        ? readHist()
            .map((s) => btn(s, "use", 'data-text="' + esc(s) + '"', ""))
            .join("")
        : "<small>还没有输入记录。创建项目后会保存在这里。</small>"
      : [
          ["/项目", "打开项目列表", "projects"],
          ["/新建", "上传方案并分工", "new"],
          ["/加入", "用邀请码加入项目", "join"],
          ["/示例", "打开示例项目", "example"],
        ]
          .map(([c, l, a]) => btn(c + "　" + l, a, "", ""))
          .join("");
}
function suggest() {
  const g = $("#goal");
  if (!g) return;
  const text = g.value.trim();
  const prev = samples.indexOf(text);
  const matches = samples.find((s) => s.startsWith(text) && s !== text);
  g.value =
    matches ||
    (prev >= 0
      ? samples[(prev + 1) % samples.length]
      : text.replace(/[，。]+$/, "") + "，明确分工并提交可验收的成果。");
  $("#palette").hidden = true;
  g.focus();
}
function catalog() {
  return (
    '<div class="catalog"><div class="trail">' +
    btn("首页", "home", "", "") +
    ' / 项目</div><div class="heading"><div><h1>项目</h1><p>' +
    state.projects.length +
    ' 个项目</p></div><div class="actions">' +
    btn("加入项目", "join") +
    btn("新建项目", "new", "", "solid") +
    "</div></div>" +
    state.projects
      .map((p) => {
        const total = p.tasks.reduce((a, t) => a + t.points, 0),
          done = p.tasks.reduce(
            (a, t) => a + (t.status === "done" ? t.points : 0),
            0,
          );
        return (
          '<button class="projectlink" data-act="openproject" ' +
          ID(p.id) +
          '><div class="linewrap"><strong>' +
          esc(p.name) +
          '</strong><span class="meta">' +
          esc(p.goal) +
          '</span></div><span class="tag">' +
          Math.round((100 * done) / (total || 1)) +
          "%</span></button>"
        );
      })
      .join("") +
    "</div>"
  );
}
const fileLink = (p, f) =>
  '<a href="/api/download?p=' +
  encodeURIComponent(p.id) +
  "&amp;f=" +
  encodeURIComponent(f.id) +
  '">' +
  esc(f.name) +
  ' <span class="tag">v' +
  f.n +
  "</span></a>";
function taskRows(p, admin) {
  return (
    '<div class="sectiontop"><h2>任务清单</h2>' +
    (admin ? btn("新增任务", "add", "", "outline") : "") +
    "</div>" +
    p.tasks
      .map((t) => {
        const k = kind(t),
          m = person(p, t.owner);
        const marks = {
          done: "✓",
          review: "◐",
          doing: "•",
          ready: "",
          waiting: "−",
        };
        return (
          '<div class="item ' +
          k +
          '"><button class="taskBtn" data-act="task" ' +
          ID(t.id) +
          '><span class="mark ' +
          k +
          '">' +
          marks[k] +
          '</span><span><span class="tasktitle">' +
          esc(t.name) +
          '</span><span class="meta">' +
          esc(m.name) +
          " · " +
          esc(m.model) +
          "　/　" +
          esc(t.mode) +
          "　/　" +
          t.points +
          " 点</span></span></button>" +
          btn(statusNames[k], "task", ID(t.id), "quiet small") +
          "</div>"
        );
      })
      .join("")
  );
}
function fileRows(p) {
  const authors = [...new Set(p.files.map((x) => x.by))];
  const list = p.files.filter(
    (f) =>
      (!filters.category || f.category === filters.category) &&
      (!filters.by || f.by === filters.by),
  );
  return (
    '<div class="sectiontop"><h2>文件版本</h2>' +
    btn("上传文件", "upload", "", "outline") +
    '</div><div class="filters"><select id="categoryfilter" aria-label="按类型筛选">' +
    options(
      [["", "全部类型"], "方案", "输入资料", "任务交付", "其他"],
      filters.category,
    ) +
    '</select><select id="byfilter" aria-label="按上传人筛选">' +
    options([["", "全部上传人"], ...authors], filters.by) +
    "</select></div>" +
    (list
      .map(
        (f) =>
          '<div class="file-line"><div class="linewrap"><strong>' +
          fileLink(p, f) +
          '</strong><span class="file-meta">' +
          esc(f.category) +
          " · " +
          esc(f.by) +
          " · " +
          clock(f.at) +
          " · " +
          Math.max(1, Math.round(f.size / 1024)) +
          " KB</span></div>" +
          btn("上传新版", "version", ID(f.id), "quiet small") +
          "</div>",
      )
      .join("") || '<p class="empty">暂无符合条件的文件</p>')
  );
}
function members(p, admin) {
  return (
    '<div class="sectiontop"><h2>项目成员与 Agent</h2>' +
    (admin ? btn("邀请成员", "invite", "", "outline") : "") +
    "</div>" +
    p.people
      .map(
        (m) =>
          '<div class="member-row"><div class="memberInfo"><span class="avatar">' +
          esc(m.name.slice(-1)) +
          "</span><div><strong>" +
          esc(m.name) +
          '</strong><span class="meta">' +
          esc(m.role) +
          (m.virtual ? " · 演示成员" : "") +
          '</span></div></div><span class="tag">' +
          esc(m.model) +
          "</span></div>",
      )
      .join("")
  );
}
function events(list) {
  return (
    list
      .map(
        (e) =>
          '<div class="entry"><div><strong>' +
          esc(e.text) +
          '</strong><span class="meta">' +
          esc(e.by) +
          '</span></div><span class="activity-time">' +
          clock(e.at) +
          "</span></div>",
      )
      .join("") || '<p class="empty">还没有项目动态</p>'
  );
}
function workspace(p) {
  const tab = route()[2] || "tasks",
    admin = p.manager === state.me.id,
    sum = p.tasks.reduce((n, t) => n + t.points, 0),
    done = p.tasks
      .filter((t) => t.status === "done")
      .reduce((n, t) => n + t.points, 0),
    pct = sum ? +((done * 100) / sum).toFixed(1) : 0;
  return (
    '<div class="work"><div class="trail">' +
    btn("首页", "home", "", "") +
    " / " +
    btn("项目", "projects", "", "") +
    ' / 工作台</div><div class="heading"><div class="linewrap"><h1>' +
    esc(p.name) +
    "</h1><p>" +
    esc(p.goal) +
    "</p></div>" +
    (admin ? btn("修改计划", "plan", "", "outline") : "") +
    '</div><section class="progressbox"><div class="progresslabel"><span>项目进度</span><b>' +
    pct +
    '%</b></div><div class="track" role="progressbar" aria-label="已验收项目进度" aria-valuenow="' +
    pct +
    '" aria-valuemin="0" aria-valuemax="100"><i style="width:' +
    pct +
    '%"></i></div><div class="statline"><span>已验收 ' +
    done +
    " / " +
    sum +
    " 点　·　计划 v" +
    p.rev +
    "</span><span>" +
    p.tasks.filter((t) => kind(t) === "doing").length +
    " 项执行中　" +
    p.tasks.filter((t) => kind(t) === "review").length +
    ' 项待验收</span></div></section><div class="tabs" aria-label="项目视图">' +
    [
      ["tasks", "任务"],
      ["files", "文件"],
      ["team", "成员"],
      ["events", "动态"],
    ]
      .map(([v, k]) => btn(k, "tab", ID(v), tab === v ? "on" : ""))
      .join("") +
    "</div><section>" +
    (tab === "files"
      ? fileRows(p)
      : tab === "team"
        ? members(p, admin)
        : tab === "events"
          ? events(p.events)
          : taskRows(p, admin)) +
    "</section></div>"
  );
}
function render() {
  const [view] = route();
  if (view === "p" && project()) {
    main.innerHTML = workspace(project());
    renderStamp = JSON.stringify(project());
  } else if (view === "projects" || view === "p") {
    main.innerHTML = catalog();
  } else {
    main.innerHTML = landing();
  }
  document.title = (project()?.name || "项目") + " · 协作工作台";
}
function openTask(id) {
  detailId = id;
  const p = project(),
    t = task();
  if (!t) return;
  editRev = t.rev;
  const k = kind(t),
    admin = p.manager === state.me.id,
    allowed = admin || t.owner === state.me.id;
  const deps = t.deps
    .map((id) => p.tasks.find((a) => a.id === id))
    .filter(Boolean);
  let controls = "";
  if (k === "ready" && allowed)
    controls += btn(
      t.mode === "Harness" ? "启动本地 Harness" : "领取任务",
      "start",
      "",
      "solid",
    );
  if (k === "doing" && t.mode === "MCP" && allowed)
    controls += btn("提交交付物", "submit", "", "solid");
  if (k === "review" && admin)
    controls +=
      btn("退回修改", "return") + btn("验收通过", "accept", "", "solid");
  if (admin && k !== "done") controls += btn("编辑任务", "edit");
  const files = t.outputs
    .map((id) => p.files.find((f) => f.id === id))
    .filter(Boolean);
  modal(
    t.name,
    '<div class="detail"><dl><dt>状态</dt><dd>' +
      statusNames[k] +
      "</dd><dt>负责人</dt><dd>" +
      esc(person(p, t.owner).name) +
      " · " +
      esc(person(p, t.owner).model) +
      "</dd><dt>执行方式</dt><dd>" +
      t.mode +
      "　/　" +
      t.points +
      " 点</dd></dl><h3>验收条件</h3><p>" +
      esc(t.check) +
      "</p>" +
      (deps.length
        ? "<h3>前置任务</h3>" +
          deps
            .map(
              (d) =>
                "<p>" +
                esc(d.name) +
                " · " +
                statusNames[kind(d)] +
                "</p>" +
                d.outputs
                  .slice(-1)
                  .map((id) => p.files.find((f) => f.id === id))
                  .filter(Boolean)
                  .map((f) => fileLink(p, f))
                  .join(""),
            )
            .join("")
        : "") +
      (files.length
        ? "<h3>交付版本</h3>" +
          files.map((f) => "<p>" + fileLink(p, f) + "</p>").join("")
        : "") +
      (k === "doing" && t.mode === "Harness"
        ? '<p class="hint">本地执行器正在根据目标和前序文件生成交付草稿。</p>'
        : "") +
      '<div class="formfoot">' +
      controls +
      "</div></div>",
  );
  dlg.dataset.screen = "task";
}
function other(title, html) {
  modal(title, html);
  dlg.dataset.screen = "other";
}
function newForm() {
  other(
    "新建项目",
    form(
      "new",
      field(
        "项目名称",
        "title",
        "",
        'maxlength="50" placeholder="可选，默认从目标提取"',
      ) +
        area(
          "项目目标",
          "goal",
          $("#goal")?.value || "",
          'maxlength="1600" placeholder="描述你希望团队完成的工作"',
        ) +
        fileInput("附加项目方案（可选，最大 4 MiB）") +
        '<p class="hint">文本方案可用于分工。其他格式作为原始文件归档。</p>',
      "创建并分工",
    ),
  );
}
function editForm(adding) {
  const p = project(),
    t = adding ? {} : task();
  editPlanRev = p.rev;
  if (!adding) editRev = t.rev;
  const extra = adding
    ? sel(
        "前置任务",
        "dep",
        [["", "无"], ...p.tasks.map((t) => [t.id, t.name])],
        "",
      ) + sel("主要技能", "skill", ["研究", "分析", "撰写"], "研究")
    : sel(
        "负责人",
        "owner",
        p.people.map((m) => [m.id, m.name + " · " + m.role]),
        t.owner,
      );
  other(
    adding ? "新增任务" : "编辑任务",
    form(
      adding ? "add" : "edit",
      field("任务名称", "name", t.name || "", 'maxlength="120" required') +
        area("验收条件", "check", t.check || "", 'required maxlength="300"') +
        '<div class="two">' +
        field(
          "权重（点）",
          "points",
          t.points || 2,
          'type="number" min="1" max="50" required',
        ) +
        sel("执行方式", "mode", ["MCP", "Harness"], t.mode || "MCP") +
        "</div>" +
        extra +
        (!adding
          ? '<p class="hint">保存后将生成新任务修订，原交付文件保留，任务重新进入领取流程。</p>'
          : ""),
      adding ? "新增并分配" : "保存修订",
    ),
  );
}
function account(page) {
  const u = state.me;
  if (!u.guest && page !== "login" && page !== "register") page = "profile";
  page = page || "login";
  let nav = u.guest
    ? '<div class="subnav">' +
      [
        ["login", "登录"],
        ["register", "注册"],
        ["profile", "体验档案"],
      ]
        .map(([id, n]) =>
          btn(n, "accountpage", ID(id), id === page ? "on" : ""),
        )
        .join("") +
      "</div>"
    : "";
  let identity =
    field(
      "用户名",
      "name",
      "",
      'required minlength="2" maxlength="32" autocomplete="username"',
    ) +
    field(
      "密码",
      "password",
      "",
      'type="password" required minlength="6" maxlength="128" autocomplete="' +
        (page === "register" ? "new-password" : "current-password") +
        '"',
    );
  let profile =
    field("岗位", "role", u.role, 'required maxlength="32"') +
    field("常用模型", "model", u.model, 'required maxlength="64"') +
    sel("主要技能", "skill", ["管理", "研究", "分析", "撰写"], u.skill);
  other(
    page === "profile" ? "成员档案" : page === "register" ? "注册账号" : "登录",
    nav +
      form(
        page,
        page === "login"
          ? identity
          : page === "register"
            ? identity + profile
            : profile,
        page === "profile"
          ? "保存档案"
          : page === "login"
            ? "登录"
            : "注册并保留当前项目",
      ) +
      (page === "profile"
        ? '<div class="formfoot">' +
          btn("连接 MCP", "connect") +
          (u.guest ? "" : btn("退出登录", "logout")) +
          "</div>"
        : ""),
  );
}
function uploadForm(parent = "") {
  uploadParent = parent;
  const f = project().files.find((f) => f.id === parent);
  other(
    parent ? "上传文件新版本" : "上传文件",
    form(
      "upload",
      (f
        ? "<p>" + esc(f.name) + " · 基于 v" + f.n + "</p>"
        : sel(
            "业务类型",
            "category",
            ["方案", "输入资料", "任务交付", "其他"],
            "输入资料",
          )) + fileInput("选择文件（最大 4 MiB）", true),
      "归档文件",
    ),
  );
}
function submitForm() {
  const p = project();
  editRev = task().rev;
  other(
    "提交交付物",
    form(
      "submit",
      fileInput("上传新的交付文件（最大 4 MiB）") +
        sel(
          "或引用项目内文件",
          "fid",
          [
            ["", "选择一个已有版本"],
            ...p.files.map((f) => [f.id, f.name + " · v" + f.n]),
          ],
          "",
        ),
      "提交验收",
    ),
  );
}
function docs() {
  other(
    "使用文档",
    '<h3>从一个目标开始</h3><ol class="docs-list"><li>在首页描述目标，按回车创建项目并自动分工。</li><li>在“任务”中查看负责人、前置任务和验收条件。</li><li>MCP 任务可在网页代领并提交文件，也可连接自己的 MCP 客户端。Harness 任务由本地模板执行器生成交付草稿。</li><li>项目管理员验收交付。全部前置任务通过后，下游可领取。</li></ol><h3>运行范围</h3><p>项目、账号和上传文件存放在启动本服务的电脑。模型名称用于演示成员档案，默认流程使用本地规则。</p><div class="formfoot">' +
      btn("连接 MCP", "connect") +
      btn("打开示例", "example", "", "solid") +
      "</div>",
  );
}
let busy = false;
async function handleClick(el) {
  const a = el.dataset.act,
    id = el.dataset.id,
    p = project();
  if (a === "close") return close();
  if (a === "home") return go("");
  if (a === "projects") return go("projects");
  if (a === "openproject") return go("p/" + id + "/tasks");
  if (a === "example")
    return go(
      "p/" +
        (
          state.projects.find((x) => x.name === "独立书店读者调研") ||
          state.projects[0]
        ).id +
        "/tasks",
    );
  if (a === "commands" || a === "history") return palette(a);
  if (a === "use") {
    $("#goal").value = el.dataset.text;
    $("#palette").hidden = true;
    return $("#goal").focus();
  }
  if (a === "complete") return suggest();
  if (a === "new") return newForm();
  if (a === "join")
    return other(
      "加入项目",
      form(
        "join",
        field("邀请码", "code", "", 'required autocomplete="off"'),
        "加入项目",
      ),
    );
  if (a === "account" || a === "accountpage") return account(id);
  if (a === "docs") return docs();
  if (a === "activity")
    return other(
      "项目动态",
      events(
        (p ? [...p.events] : state.projects.flatMap((p) => p.events))
          .sort((a, b) => b.at.localeCompare(a.at))
          .slice(0, 18),
      ),
    );
  if (a === "log")
    return other(
      "更新日志",
      "<h3>本地演示版 1.0</h3><p>新增目标拆解与任务分配、MCP 客户端接入、本地 Harness 执行、交付验收和文件版本归档。</p>",
    );
  if (a === "tab") return go("p/" + p.id + "/" + id);
  if (a === "task") return openTask(id);
  if (a === "add" || a === "edit") return editForm(a === "add");
  if (a === "upload" || a === "version") return uploadForm(id || "");
  if (a === "submit") return submitForm();
  if (a === "plan") {
    editPlanRev = p.rev;
    return other(
      "修改项目计划",
      form(
        "plan",
        area("项目目标", "goal", p.goal, 'required maxlength="1600"') +
          '<p class="hint">保存后重排尚未开始且未锁定的任务。已开工与已验收的任务保留当前分配。</p>',
        "保存并重排",
      ),
    );
  }
  if (a === "connect")
    return other(
      "连接 MCP",
      '<p>本机客户端使用项目目录内的 <code>mcp.mjs</code> 通过 stdio 连接。生成的配置仅用于自己的客户端，重新生成会替换旧令牌。</p><div class="formfoot">' +
        btn("生成本机配置", "token", "", "solid") +
        "</div>",
    );
  if (a === "token") {
    const { token, command, args, url } = await act("token");
    const cfg = {
      mcpServers: {
        "paper-project": {
          command,
          args,
          env: { PAPER_URL: url, PAPER_TOKEN: token },
        },
      },
    };
    return other(
      "MCP 客户端配置",
      "<p>将此配置填入支持 stdio 的客户端（Codex 的 TOML 配置见项目说明）。连接后可调用 list_my_tasks。</p><pre>" +
        esc(JSON.stringify(cfg, null, 2)) +
        "</pre>",
    );
  }
  if (a === "invite") {
    const { code } = await act("invite", { pid: p.id });
    return other(
      "邀请成员",
      "<p>在同一服务地址打开首页，使用“命令 → 加入项目”兑换。邀请码限用一次，24 小时有效。</p><pre>" +
        esc(code) +
        "</pre>",
    );
  }
  if (a === "logout") {
    await act("logout");
    go("");
    render();
    return say("已退出登录");
  }
  if (["start", "accept", "return"].includes(a)) {
    const tid = detailId;
    await act(a, { pid: p.id, tid, rev: editRev });
    render();
    openTask(tid);
    say(
      a === "start"
        ? "任务已启动"
        : a === "accept"
          ? "验收通过，项目进度已更新"
          : "已退回修改",
    );
    return;
  }
}
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) {
    const box = $("#palette");
    if (box && !e.target.closest(".command")) box.hidden = true;
    if (e.target === dlg) {
      const r = dlg.getBoundingClientRect();
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      )
        close();
    }
    return;
  }
  if (busy) return;
  busy = true;
  try {
    await handleClick(el);
  } catch (err) {
    if (dlg.open) {
      const errBox =
        dlgBody.querySelector(".err") ||
        dlgBody.appendChild(document.createElement("p"));
      errBox.className = "err";
      errBox.textContent = err.message;
    } else say(err.message);
  } finally {
    busy = false;
  }
});
async function pack(f) {
  if (!f?.size || f.size > 4 * 1024 * 1024)
    throw Error("请选择 1 字节至 4 MiB 的文件");
  const data = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(Error("文件读取失败"));
    r.readAsDataURL(f);
  });
  return { name: f.name, data };
}
async function newProject(goal, title, source) {
  const { pid } = await act("new", { goal, title, source });
  addHist(goal);
  go("p/" + pid + "/tasks");
  say("已创建项目并完成分工");
}
async function submitFormData(e) {
  const formEl = e.target;
  if (!formEl.matches("form")) return;
  e.preventDefault();
  if (busy) return;
  busy = true;
  const buttons = [...formEl.querySelectorAll("[type=submit]")];
  buttons.forEach((b) => (b.disabled = true));
  try {
    if (formEl.id === "command") {
      const text = $("#goal").value.trim();
      if (!text) return $("#goal").focus();
      if (text.startsWith("/")) {
        const route = {
          "/项目": "projects",
          "/新建": "new",
          "/加入": "join",
          "/示例": "example",
        }[text];
        if (route) return await handleClick({ dataset: { act: route } });
        return palette("commands");
      }
      return await newProject(text, "");
    }
    const b = Object.fromEntries(new FormData(formEl)),
      type = formEl.dataset.form,
      p = project(),
      f = b.attachment;
    delete b.attachment;
    if (type === "new") {
      const src = f?.size ? await pack(f) : undefined;
      let goal = b.goal.trim();
      if (f?.size && /\.(md|txt)$/i.test(f.name)) {
        const brief = (await f.text()).trim().slice(0, 1600);
        if (src) src.excerpt = brief;
        if (!goal) goal = brief;
      }
      if (!goal) throw Error("请输入项目目标，或上传包含目标的文本方案");
      return await newProject(goal, b.title, src);
    }
    if (["register", "login", "profile", "join"].includes(type)) {
      const r = await act(type, b);
      close();
      if (type === "join") go("p/" + r.pid + "/tasks");
      else if (type === "login") go("projects");
      render();
      return say(
        type === "profile"
          ? "档案已保存"
          : type === "join"
            ? "已加入项目"
            : "账号已就绪",
      );
    }
    if (type === "upload") {
      if (uploadParent && !p.files.find((f) => f.id === uploadParent))
        throw Error("原版本不存在");
      await act("upload", {
        pid: p.id,
        ...(await pack(f)),
        category:
          b.category || p.files.find((f) => f.id === uploadParent).category,
        parent: uploadParent,
      });
      close();
      render();
      return say("文件已归档");
    }
    if (type === "submit") {
      let fid = b.fid;
      if (f?.size) {
        const r = await act("upload", {
          pid: p.id,
          ...(await pack(f)),
          category: "任务交付",
        });
        fid = r.fid;
      }
      if (!fid) throw Error("请选择交付文件或已有版本");
      await act("submit", { pid: p.id, tid: detailId, rev: editRev, fid });
      render();
      openTask(detailId);
      return say("交付已提交，等待验收");
    }
    if (type === "plan" || type === "edit" || type === "add") {
      if (b.points) b.points = Number(b.points);
      await act(type, {
        ...b,
        pid: p.id,
        planRev: editPlanRev,
        tid: detailId,
        rev: editRev,
      });
      close();
      render();
      return say("计划已更新");
    }
  } catch (err) {
    const msg = formEl.querySelector(".err");
    if (msg) msg.textContent = err.message;
    else say(err.message);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    busy = false;
  }
}
document.addEventListener("submit", submitFormData);
document.addEventListener("change", (e) => {
  if (e.target.id === "categoryfilter" || e.target.id === "byfilter") {
    filters =
      e.target.id === "categoryfilter"
        ? { ...filters, category: e.target.value }
        : { ...filters, by: e.target.value };
    render();
  }
});
let histIndex = -1;
document.addEventListener("keydown", (e) => {
  const g = $("#goal");
  if (!g || dlg.open || e.isComposing || e.keyCode === 229) return;
  if (e.key === "/" && (e.target !== g || !g.value)) {
    e.preventDefault();
    if (!g.value) g.value = "/";
    palette("commands");
    g.focus();
    return;
  }
  if (e.target !== g) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("#command").requestSubmit();
  } else if (
    e.key === "Tab" &&
    !e.shiftKey &&
    (!g.value || samples.some((s) => s !== g.value && s.startsWith(g.value)))
  ) {
    e.preventDefault();
    suggest();
  } else if (["ArrowUp", "ArrowDown"].includes(e.key)) {
    const h = readHist();
    if (h.length) {
      e.preventDefault();
      histIndex =
        (histIndex + (e.key === "ArrowUp" ? 1 : -1) + h.length) % h.length;
      g.value = h[histIndex];
      $("#palette").hidden = true;
    }
  } else if (e.key === "Escape") {
    $("#palette").hidden = true;
    if (g.value === "/") g.value = "";
  }
});
window.addEventListener("hashchange", () => {
  close();
  filters = { category: "", by: "" };
  render();
  scrollTo(0, 0);
});
async function boot() {
  try {
    await sync();
    render();
  } catch (err) {
    main.textContent = "无法连接本地服务。" + err.message;
  }
}
boot();
setInterval(async () => {
  if (loading || busy || document.hidden || route()[0] !== "p") return;
  loading = true;
  try {
    await sync();
    const p = project();
    if (p && JSON.stringify(p) !== renderStamp) {
      render();
      if (dlg.open && dlg.dataset.screen === "task" && task())
        openTask(detailId);
    }
  } catch {
  } finally {
    loading = false;
  }
}, 1600);
