import { button, clipboard, field, formPanel, formatDate, link, node, section, selectField, table } from "../components/elements.js";

const messages = {
  expired: "邀请已经过期。", used: "邀请已经使用。", revoked: "邀请已经撤销。",
  target_unavailable: "邀请对应的占位已被认领，或成员授权已失效。",
};
const localHint = "在运行主机的电脑上从启动器打开工作台，或执行 npm run workspace。";
const storageKey = "neral-project-draft";

const identity = (fields) => ({
  display_name: fields.display_name, handle: fields.handle, job_title: fields.job_title,
});
const identityFields = (name = "") => [
  field("姓名或显示名", "display_name", { required: true, value: name, maxlength: 200, autocomplete: "name" }),
  field("项目代号", "handle", { required: true, maxlength: 48, autocomplete: "off" }),
  field("工作身份", "job_title", { maxlength: 200, autocomplete: "organization-title" }),
];

export function frame(title, ...children) {
  return node("article", { class: "content narrow" }, node("h1", {}, title), children);
}

export function accountPage(state, api, navigate) {
  return frame("项目身份",
    state.operator ? node("p", {}, "当前浏览器已取得本机负责人授权。") :
      node("p", {}, "通过项目邀请登记成员身份。" + localHint),
    node("div", { class: "row" }, link("我的项目", "projects"), link("输入邀请", "join"), link("连接 Agent", "agent")),
    state.operator || state.projects.length ? section("当前浏览器",
      button("退出项目会话", async (event) => {
        const control = event.currentTarget;
        control.disabled = true;
        try {
          await api.post("/api/session/signout", {});
          navigate("projects", {}, { replace: true });
        } catch (error) {
          control.disabled = false;
          control.after(node("p", { class: "error", role: "alert" }, error.message));
        }
      })) : null);
}

export function projectsPage(state) {
  return frame("项目",
    node("div", { class: "row" }, link("起草项目", "create", {}, { class: "primary" }), link("加入项目", "join")),
    state.projects.length ? section("可访问的项目", table(["项目", "目标", "计划版本", "最近更新"],
      state.projects.map((project) => [
        link(project.name, "project", { project: project.project_id }),
        project.goal, project.plan_rev, formatDate(project.updated_at),
      ]))) : node("p", { class: "muted" }, "当前浏览器还没有可访问的项目。"));
}

export function createPage(state) {
  const intake = formPanel(null, [
    field("项目名称", "name", { required: true, maxlength: 200 }),
    field("项目目标", "goal", { multiline: true, required: true, value: sessionStorage.getItem(storageKey) ?? "", maxlength: 12000 }),
    ...identityFields(),
  ], "整理建项指令", (data, status, form) => {
    const intent = [
      "在 Neral 中创建项目。请先阅读目标，使用 create_project 创建项目并返回项目入口。保留真实成员与任务，未确认分工前保持待规划。",
      JSON.stringify({ name: data.name, goal: data.goal, identity: identity(data) }, null, 2),
    ].join("\n\n");
    const previous = form.parentElement.querySelector(".agent-instruction");
    previous?.remove();
    const output = node("textarea", { readonly: true, rows: 7, class: "invite-output", "aria-label": "建项指令" }, intent);
    const copy = button("复制到剪贴板", async () => {
      try { await clipboard(intent); status.textContent = "已复制。"; }
      catch { output.select(); status.textContent = "请选择文本并手动复制。"; }
    });
    form.after(node("section", { class: "section agent-instruction" }, node("h2", {}, "交给已绑定的负责人 Agent"), output,
      node("div", { class: "row" }, copy, link("连接 Agent", "agent"), link("查看已建项目", "projects"))));
    status.textContent = "建项指令已生成。";
  });
  return frame("起草项目", state.operator ? null : node("p", { class: "muted" }, localHint), intake);
}

export function joinPage(api, navigate, initialInvite = "") {
  const previewArea = node("div", { class: "section", hidden: true });
  function token(value) {
    let result = value.trim();
    if (result.includes("#join?")) {
      const data = new URLSearchParams(result.split("#join?")[1]);
      result = data.get("invite") ?? "";
    }
    return result;
  }
  const previewForm = formPanel(null, [
    field("邀请链接或邀请码", "invite", { required: true, value: initialInvite, maxlength: 22000, autocomplete: "off" }),
  ], "查询邀请", async ({ invite }, status) => {
    previewArea.hidden = true;
    const code = token(invite);
    const result = await api.query("preview_invite", {}, code);
    previewArea.replaceChildren(node("h2", {}, result.project_name));
    previewArea.hidden = false;
    previewArea.append(node("p", { class: "muted" }, "有效期至 " + formatDate(result.expires_at)));
    if (result.state !== "unused") {
      status.textContent = messages[result.state] ?? "邀请目前不可使用。";
      previewArea.append(node("p", { class: "error" }, status.textContent));
      return;
    }
    if (result.target_display_name) {
      previewArea.append(node("p", {}, result.kind === "device" ? "为此成员新增设备授权 " + result.target_display_name
        : "将认领原成员占位 " + result.target_display_name));
    }
    const fields = result.kind === "device" ? [] : identityFields(result.target_display_name ?? "");
    fields.push(field("设备名称", "device_label", { maxlength: 80, placeholder: "例如工作电脑" }));
    previewArea.append(formPanel(null, fields, result.kind === "device" ? "授权设备" : "登记并加入", async (data) => {
      const joined = await api.command("redeem_invite", {
        identity: result.kind === "device" ? undefined : identity(data), device_label: data.device_label,
      }, code);
      navigate("project", { project: joined.project_id }, { replace: true });
    }));
    status.textContent = "邀请可用。";
  });
  return frame("加入项目", previewForm, previewArea);
}

const pathLabel = { relay_configured: "已配置中继", offline: "离线", direct: "直连", relay: "中继", reconnecting: "重连中", unreachable: "不可达" };
const reasonLabel = { host_offline: "项目主机离线", relay_unavailable: "中继服务异常", network_unavailable: "当前网络异常", unauthorized: "设备授权失效" };

export function connectionDetails(state) {
  const transport = state.transport;
  return node("div", {}, node("dl", {},
    node("dt", {}, "主机标识"), node("dd", {}, state.host_id ?? "—"),
    node("dt", {}, "本机状态"), node("dd", {}, state.local === "online" ? "本机服务在线" : "无法访问本机服务"),
    node("dt", {}, "远端连接"), node("dd", {}, transport ? pathLabel[transport.state] ?? "连接状态未知" : "网络组件未接入"),
    transport?.reason ? [node("dt", {}, "原因"), node("dd", {}, reasonLabel[transport.reason] ?? "等待主机报告")] : null));
}

export function agentPage(state, api, reload, runAction) {
  const active = state.agent_bindings;
  const grant = node("div", { class: "section", hidden: true });
  const bind = active === null ? node("p", {}, localHint) : formPanel("授权负责人 Agent", [
    selectField("宿主", "host", [["Codex", "Codex"], ["Antigravity", "Antigravity"]], "Codex"),
  ], "生成授权", async (fields, status) => {
    const binding = await api.post("/api/agent-bindings", { action: "create", host: fields.host });
    const value = JSON.stringify(binding.profile, null, 2);
    const config = node("textarea", { rows: 6, readonly: true, class: "invite-output", "aria-label": "本机连接器授权配置" }, value);
    grant.replaceChildren(node("h2", {}, "本机连接器授权"),
      node("p", {}, "将配置导入本机 Neral MCP 连接器，再把生成的宿主配置加入 Agent。授权配置仅供本人使用。"),
      config,
      node("div", { class: "row" }, button("复制配置", runAction(() => clipboard(value), "配置已复制。")),
        button("查看调用状态", reload)));
    grant.hidden = false;
    status.textContent = "本机授权已生成。";
  });
  return frame("连接 Agent", connectionDetails(state), bind, grant,
    active?.length ? section("授权与调用", table(["宿主", "授权状态", "最近成功调用", "操作"], active.map((item) => [
      item.label, item.revoked_at ? "已撤销" : new Date(item.expires_at) <= new Date() ? "已过期" : "已授权",
      item.last_used_at ? formatDate(item.last_used_at) : "等待首次成功调用",
      item.revoked_at ? "—" : button("撤销授权", runAction(async () => {
        await api.post("/api/agent-bindings", { action: "revoke", binding_id: item.binding_id });
        await reload();
      }, "授权已撤销。")),
    ]))) : null,
    section("项目操作", node("div", { class: "row" }, link("起草项目", "create"), link("查看所有项目", "projects"))));
}
