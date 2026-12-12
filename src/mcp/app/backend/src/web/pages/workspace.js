import { address, button, clipboard, field, formPanel, formatDate, link, node, section, selectField, table } from "../components/elements.js";
import { connectionDetails } from "./forms.js";

const taskState = { open: "待完成", completed: "已完成", archived: "已归档" };
const memberState = { pending: "待加入", joined: "已加入", revoked: "已撤销" };
const inviteState = { unused: "待使用", used: "已使用", expired: "已过期", revoked: "已撤销" };
const inviteKinds = { ordinary: "普通邀请", slot: "定向认领", device: "新增设备" };
const fileState = {
  client_required: "种源在线，请使用私有文件客户端下载。",
  available: "当前可下载", waiting: "等待做种", downloading: "正在下载", failed: "下载失败",
  completed: "下载完成", server_seeding: "服务器已做种", forbidden: "无下载权限",
};
const serverSeedState = {
  server_unavailable: "企业服务器做种未启用",
  off: "未开启", pulling: "正在拉取", verifying: "正在校验",
  seeding: "服务器已做种", stopped: "停止做种", failed: "执行失败",
};
const eventTypes = {
  "project.created": "项目建立", "member.slot_added": "添加成员占位", "member.joined": "成员加入",
  "member.profile_updated": "更新成员资料", "member.preferences_updated": "更新成员倾向",
  "member.revoked": "撤销成员", "invite.created": "生成邀请", "invite.revoked": "撤销邀请",
  "session.authorized": "新增设备", "session.revoked": "撤销设备", "plan.published": "发布计划",
  "plan.draft_saved": "保存计划草稿", "task.changed": "更新任务", "task.archived": "归档任务",
  "task.reopened": "重新打开任务", "task.completed": "完成任务", "file.version_registered": "登记文件版本",
};

const getProject = (snapshot) => snapshot.project.project_id;
const getMember = (snapshot, id) => snapshot.members.find((member) => member.member_id === id);
const memberName = (snapshot, id) => getMember(snapshot, id)?.display_name ?? "待分配";
const getTask = (snapshot, id) => snapshot.task_index.find((task) => task.task_id === id);
const taskName = (snapshot, id) => getTask(snapshot, id)?.title ?? "—";
const taskAddress = (s, id) => ({ project: getProject(s), view: "task", task: id });
const fileAddress = (s, id) => ({ project: getProject(s), view: "files", version: id });
const words = (value) => value.split(/[,，\n]/).map((word) => word.trim()).filter(Boolean);

function definitions(items) {
  return node("dl", {}, items.flatMap(([label, value]) => [node("dt", {}, label), node("dd", {}, value ?? "—")]));
}

export function progressContent(progress) {
  return [
    node("p", { class: "row spread" }, node("strong", {}, progress.percent === null ? "待规划" : progress.percent + "%"),
      node("span", { class: "muted" }, "工作量 " + progress.completed_weight + " / " + progress.total_weight)),
    node("progress", { class: "progress", max: 100, value: progress.percent ?? 0, "aria-label": "项目进度" }),
    node("p", {}, "已完成 " + progress.completed_tasks + " 项 · 未完成 " + progress.open_tasks +
      " 项 · 待分配 " + progress.unassigned_tasks + " 项 · 待加入成员任务 " + progress.pending_member_tasks + " 项"),
  ];
}

function overview(snapshot) {
  const assignments = snapshot.task_index.filter((task) => task.state !== "archived" && !task.assignee_member_id);
  return [
    node("section", { class: "section", id: "progress-content" }, progressContent(snapshot.progress)),
    assignments.length ? section("待分配任务", node("ul", {}, assignments.map((task) => node("li", {}, task.title)))) : null,
    section("最近项目动态", snapshot.events.length ? table(["事件", "成员", "时间"], snapshot.events.map((event) => [
      eventTypes[event.type] ?? event.type, memberName(snapshot, event.actor_member_id), formatDate(event.occurred_at),
    ])) : node("p", { class: "muted" }, "暂无项目动态。")),
  ];
}

function assignees(snapshot) {
  return [["", "待分配"], ...snapshot.members.filter((m) => m.membership_state !== "revoked").map((m) => [
    m.member_id, m.display_name + (m.membership_state === "pending" ? " · 待加入" : ""),
  ])];
}

function taskEditor(task, snapshot, ctx) {
  const deps = node("fieldset", {}, node("legend", {}, "前置任务"),
    snapshot.task_index.filter((item) => item.state !== "archived" && item.task_id !== task?.task_id).map((item) =>
      node("label", { class: "row" }, node("input", { type: "checkbox", name: "dependencies", value: item.task_id,
        checked: task?.dependencies?.includes(item.task_id) }), item.title)));
  return formPanel(task ? "编辑任务" : "添加任务", [
    field("标题", "title", { required: true, value: task?.title, maxlength: 200 }),
    field("说明", "description", { multiline: true, value: task?.description, maxlength: 12000 }),
    field("完成条件", "acceptance", { multiline: true, value: task?.acceptance, maxlength: 4000 }),
    selectField("负责人", "assignee_member_id", assignees(snapshot), task?.assignee_member_id ?? ""),
    field("工作量", "weight", { type: "number", min: 0.000001, max: 1000000, step: "any", value: task?.weight ?? 1, required: true }),
    field("分工理由", "assignment_reason", { value: task?.assignment_reason, maxlength: 2000 }),
    field("输入资料或来源", "source", { value: task?.source, maxlength: 2000 }),
    deps,
  ], "保存任务", async (data, status, form) => {
    const { assignee_member_id, weight, ...content } = data;
    const item = {
      ...content, assignee_member_id: assignee_member_id || null, weight: Number(weight),
      dependencies: new FormData(form).getAll("dependencies"),
    };
    if (task) await ctx.command("update_task", { ...item, task_id: task.task_id, task_rev: task.task_rev });
    else await ctx.command("apply_task_plan", { plan_rev: snapshot.project.plan_rev, tasks: [item] });
    if (!task) form.reset();
    await ctx.refresh(true);
  });
}

function tasksPage(snapshot, ctx, mine) {
  const tasks = snapshot.tasks.filter((task) => !mine || task.assignee_member_id === snapshot.current_member_id);
  const tableRows = tasks.map((task) => [
    link(task.title, "project", taskAddress(snapshot, task.task_id)),
    memberName(snapshot, task.assignee_member_id), taskState[task.state], task.weight,
    task.dependencies.map((id) => taskName(snapshot, id)).join("、") || "—",
  ]);
  return [
    node("h2", {}, mine ? "我的任务" : "项目任务"),
    tableRows.length ? table(["任务", "负责人", "状态", "工作量", "前置任务"], tableRows) :
      node("p", { class: "muted" }, "当前列表没有任务。"),
    !mine && snapshot.role === "owner" ? section("调整计划", taskEditor(null, snapshot, ctx),
      snapshot.drafts?.length ? table(["草稿时间", "基线版本", "操作"], snapshot.drafts.map((draft) => [
        formatDate(draft.created_at), draft.base_plan_rev, draft.base_plan_rev === snapshot.project.plan_rev ?
          button("发布草稿", ctx.action(async () => {
            await ctx.command("apply_task_plan", { plan_rev: snapshot.project.plan_rev, draft_id: draft.plan_id });
            await ctx.refresh(true);
          }, "计划已发布。")) : "基线已有更新",
      ])) : null) : null,
  ];
}

function filesForTask(snapshot, task) {
  return snapshot.files.filter((file) => file.task_id === task.task_id);
}

function taskPage(snapshot, ctx, task) {
  if (!task) return node("p", { class: "muted" }, "请选择一个任务。");
  const owner = snapshot.role === "owner";
  const assigned = task.assignee_member_id === snapshot.current_member_id;
  const files = filesForTask(snapshot, task);
  const ownFiles = files.filter((file) => [snapshot.current_member_id, snapshot.project.owner_member_id,
    task.assignee_member_id].includes(file.member_id));
  const logicalFiles = [...new Map(ownFiles.map((file) => [file.file_id, file.name])).entries()];
  const attachFields = () => [
    field("私有文件组件登记凭据", "registration_proof", { maxlength: 12000 }),
    logicalFiles.length ? selectField("登记位置", "file_id", [["", "新建逻辑文件"], ...logicalFiles], "") : null,
  ];
  function complete(delivery) {
    const options = [field("完成说明", "note", { multiline: true, maxlength: 4000 })];
    if (delivery) {
      if (ownFiles.length) options.push(selectField("已登记版本", "version_id",
        [["", ctx.connection.file_registration ? "登记新的私有版本" : "请选择一个版本"], ...ownFiles.map((file) => [file.version_id, file.name + " v" + file.version_number])], ""));
      if (ctx.connection.file_registration) options.push(...attachFields());
    }
    return formPanel(delivery ? "附加私有交付" : "直接标记完成", options, delivery ? "提交交付并完成" : "标记完成",
      async (input) => {
        const params = { task_id: task.task_id, task_rev: task.task_rev, note: input.note };
        if (delivery) {
          if (input.version_id) params.version_id = input.version_id;
          else if (input.registration_proof) params.delivery = { registration_proof: input.registration_proof, file_id: input.file_id || undefined };
          else throw new Error(ctx.connection.file_registration ? "请选择一个已登记版本，或填写登记凭据。" : "请选择一个已登记版本。");
        }
        await ctx.command("complete_task", params);
        await ctx.refresh(true);
      });
  }
  return [
    node("h2", {}, task.title),
    definitions([
      ["状态", taskState[task.state]], ["负责人", memberName(snapshot, task.assignee_member_id)],
      ["任务修订", task.task_rev], ["工作量", task.weight], ["前置任务", task.dependencies.map((id) => taskName(snapshot, id)).join("、") || "—"],
      ["完成条件", task.acceptance || "—"], ["输入资料", task.source || "—"],
      ["分工说明", task.assignment_reason || task.unassigned_reason || "—"],
    ]),
    task.description ? node("p", { class: "prewrap" }, task.description) : null,
    (assigned || owner) && task.state === "open" ? section("交付任务", assigned ? complete(false) : null,
      ctx.connection.file_registration || ownFiles.length ? complete(true) :
        node("p", { class: "muted" }, ctx.connection.file_registration_mode === "private_client"
          ? "用私有文件客户端发布交付物，也可在发布时同时完成任务。"
          : "等待私有文件组件验收后可登记新交付。")) : null,
    task.state === "completed" && owner ? section("任务维护",
      button("重新打开任务", ctx.action(async () => {
        await ctx.command("reopen_task", { task_id: task.task_id, task_rev: task.task_rev });
        await ctx.refresh(true);
      }, "任务已重新打开。"))) : null,
    owner && task.state !== "archived" ? node("details", { class: "section" }, node("summary", {}, "编辑或归档任务"), taskEditor(task, snapshot, ctx),
      button("归档任务", ctx.action(async () => {
        await ctx.command("archive_task", { task_id: task.task_id, task_rev: task.task_rev });
        await ctx.refresh(true);
      }, "任务已归档。"))) : null,
    (assigned || owner) && ctx.connection.file_registration && task.state !== "archived" ? section("登记文件版本",
      formPanel(null, attachFields(), "登记交付物", async (data) => {
        if (!data.registration_proof) throw new Error("请填写私有文件组件提供的登记凭据。");
        await ctx.command("register_file", { task_id: task.task_id,
          delivery: { registration_proof: data.registration_proof, file_id: data.file_id || undefined } });
        await ctx.refresh(true);
      })) : null,
    files.length ? section("相关文件版本", node("ul", {}, files.map((file) => node("li", {},
      link(file.name + " v" + file.version_number, "project", fileAddress(snapshot, file.version_id)))))) : null,
    section("任务历史",
      task.completions.length ? table(["完成时间", "成员", "说明", "绑定版本"], task.completions.map((item) => [
        formatDate(item.completed_at), memberName(snapshot, item.member_id), item.note || "—",
        item.version_id ? link("查看交付版本", "project", fileAddress(snapshot, item.version_id)) : "—",
      ])) : node("p", { class: "muted" }, "暂无完成记录。"),
      table(["修订", "状态", "操作者", "时间"], task.revisions.map((item) => [
        item.task_rev, taskState[item.snapshot.state], memberName(snapshot, item.actor_member_id), formatDate(item.created_at),
      ]))),
  ];
}

const preferenceFields = {
  strengths: "擅长工作", preferences: "希望承担", constraints: "当前限制",
  weaknesses: "不擅长", skills: "技能", avoids: "不愿承担",
};

function membersPage(snapshot, ctx, id) {
  const owner = snapshot.role === "owner";
  const selected = getMember(snapshot, id);
  const editable = selected && (owner || selected.member_id === snapshot.current_member_id) && selected.membership_state !== "revoked";
  const targets = (member) => ({ project: getProject(snapshot), view: "members", member: member.member_id });
  return [
    node("h2", {}, "成员与设备"),
    table(["成员", "岗位", "身份", "任务", "已完成", "擅长 / 倾向"], snapshot.members.map((member) => {
      const tasks = snapshot.task_index.filter((task) => task.assignee_member_id === member.member_id && task.state !== "archived");
      return [
        link(member.display_name, "project", targets(member)), member.job_title || "—",
        memberState[member.membership_state] + (member.role === "owner" ? " · 负责人" : ""), tasks.length,
        tasks.filter((task) => task.state === "completed").length,
        [member.preferences?.strengths?.join("、"), member.preferences?.preferences?.join("、")].filter(Boolean).join(" / ") || "—",
      ];
    })),
    editable ? section(selected.display_name,
      formPanel("项目资料", [
        field("显示名", "display_name", { required: true, value: selected.display_name }),
        field("项目代号", "handle", { value: selected.handle, required: selected.membership_state === "joined", maxlength: 48 }),
        field("岗位", "job_title", { value: selected.job_title }),
      ], "保存资料", async (data) => { await ctx.command("update_member", { ...data, member_id: selected.member_id }); await ctx.refresh(true); }),
      owner ? formPanel("成员倾向", Object.entries(preferenceFields).map(([name, label]) =>
        field(label, name, { value: selected.preferences?.[name]?.join("、").replaceAll("、", "，") })),
      "保存倾向", async (data) => {
        const details = Object.fromEntries(Object.entries(data).map(([name, value]) => [name, words(value)]));
        await ctx.command("set_member_preferences", { ...details, member_id: selected.member_id }); await ctx.refresh(true);
      }) : null,
      owner && selected.role !== "owner" ? node("div", { class: "row" },
        link(selected.membership_state === "pending" ? "生成定向邀请" : "新增设备授权", "project",
          { project: getProject(snapshot), view: "invites", target: selected.member_id }),
        button("撤销成员授权", ctx.action(async () => {
          await ctx.command("revoke_member", { member_id: selected.member_id }); await ctx.refresh(true);
        }, "成员授权已撤销。"))) : null) : null,
    owner ? section("成员占位", formPanel(null, [
      field("显示名", "display_name", { required: true }), field("项目代号（可选）", "handle", { maxlength: 48 }),
      field("岗位", "job_title"),
    ], "添加占位", async (data, status, form) => {
      await ctx.command("add_member_slots", { slots: [data] }); form.reset(); await ctx.refresh(true);
    })) : null,
    section("设备授权", snapshot.sessions.length ? table(["设备", "成员", "有效期", "状态", "操作"], snapshot.sessions.map((item) => [
      item.label || "未命名设备", memberName(snapshot, item.member_id), formatDate(item.expires_at),
      item.revoked_at ? "已撤销" : new Date(item.expires_at) <= new Date() ? "已过期" : "有效",
      item.revoked_at ? "—" : button("撤销设备", ctx.action(async () => {
        await ctx.command("revoke_session", { session_id: item.session_id }); await ctx.refresh(true);
      }, "设备授权已撤销。")),
    ])) : node("p", { class: "muted" }, "暂无项目成员设备会话。")),
  ];
}

function invitePage(snapshot, ctx, target) {
  const destination = node("div", {}, null);
  const selected = getMember(snapshot, target);
  const targets = snapshot.members.filter((member) => member.role !== "owner" && member.membership_state !== "revoked");
  function showInvite(invite) {
    if (!invite.invite_secret) throw new Error("该邀请已经不可使用。");
    const url = invite.invite_url ?? location.origin + "/" + address("join", { invite: invite.invite_id + "." + invite.invite_secret });
    destination.replaceChildren(node("h3", {}, invite.invite_url ? "跨主机邀请" : "当前主机的邀请"),
      node("p", { class: "muted" }, invite.invite_url ? "通过团队配置的客户端连接主机。" : "该地址用于本机连接。跨网邀请由网络组件提供。"),
      node("input", { class: "invite-output", readonly: true, value: url, "aria-label": "邀请链接" }),
      button("复制邀请链接", ctx.action(() => clipboard(url), "邀请已复制。")));
  }
  return [
    node("h2", {}, "项目邀请"),
    formPanel(null, [
      selectField("邀请对象", "target_member_id",
        [["", "新成员 · 普通邀请"], ...targets.map((member) => [
          member.member_id, member.display_name + " · " + (member.membership_state === "pending" ? "定向认领" : "新增设备"),
        ])], selected?.member_id ?? ""),
      field("有效期（小时）", "hours", { type: "number", min: 1, max: 168, value: 24, required: true }),
    ], "生成邀请", async (data) => {
      const member = getMember(snapshot, data.target_member_id);
      const invitation = await ctx.command("create_invite", {
        kind: member ? member.membership_state === "pending" ? "slot" : "device" : "ordinary",
        target_member_id: member?.member_id, expires_in_seconds: Number(data.hours) * 3600,
      });
      await ctx.refresh(true, { keepInvite: invitation });
    }),
    destination,
    snapshot.invitations.length ? table(["类型", "对象", "创建时间", "有效期", "状态", "操作"], snapshot.invitations.map((item) => [
      inviteKinds[item.kind], item.target_member_id ? memberName(snapshot, item.target_member_id) : "新成员",
      formatDate(item.created_at), formatDate(item.expires_at), inviteState[item.state],
      item.state === "unused" ? node("div", { class: "row" },
        button("显示链接", ctx.action(async () => {
          showInvite(await ctx.query("copy_invite", { invite_id: item.invite_id }));
        })),
        button("撤销", ctx.action(async () => {
          await ctx.command("revoke_invite", { invite_id: item.invite_id }); await ctx.refresh(true);
        }, "邀请已撤销。"))) : "—",
    ])) : node("p", { class: "muted" }, "暂无邀请。"),
    (() => { if (ctx.keepInvite) showInvite(ctx.keepInvite); return null; })(),
  ];
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + " MiB";
  return (bytes / 1024 ** 3).toFixed(1) + " GiB";
}

function fileDetail(snapshot, ctx, file) {
  const versions = snapshot.files.filter((item) => item.file_id === file.file_id);
  const versionLink = (item) => link("v" + item.version_number, "project", fileAddress(snapshot, item.version_id));
  const availability = node("span", { role: "status" }, ctx.connection.file_access ? "正在查询…" : "私有文件组件未接入");
  const enterprise = node("p", { role: "status" });
  const availabilityButton = (label, operation, success) => button(label, ctx.action(async () => {
    const response = await ctx.fileAccess(operation, file.version_id);
    if (operation === "copy") await clipboard(response.private_reference);
    else if (operation === "status" || operation === "download") {
      availability.textContent = fileState[response.state] ?? "等待文件组件报告";
    } else {
      enterprise.textContent = serverSeedState[response.state] ?? "等待企业服务报告";
    }
  }, success), { disabled: !ctx.connection.file_access });
  const status = availabilityButton("刷新文件状态", "status");
  const entity = section(file.name + " v" + file.version_number,
    definitions([
      ["任务", file.task_title ?? "项目资料"], ["成员", file.member_name], ["文件类型", file.media_type],
      ["大小", formatSize(file.size_bytes)], ["登记时间", formatDate(file.created_at)], ["内容标识", file.info_hash],
      ["状态", availability],
    ]),
    node("p", { class: "row" }, "历史版本", versions.map(versionLink)),
    node("div", { class: "row" }, status, availabilityButton("下载此版本", "download"),
      availabilityButton("复制私有引用", "copy", "私有引用已复制。")),
    snapshot.role === "owner" ? section("企业服务器做种", enterprise,
      node("div", { class: "row" }, availabilityButton("查询服务器做种", "seed_status"),
        availabilityButton("开启做种", "seed_enable"), availabilityButton("停止做种", "seed_disable"))) : null);
  if (ctx.connection.file_access) {
    ctx.fileAccess("status", file.version_id)
      .then((result) => { availability.textContent = fileState[result.state] ?? "等待文件组件报告"; })
      .catch((error) => { availability.textContent = error.message; });
  }
  return entity;
}

function filesPage(snapshot, ctx, selected) {
  const listing = node("div", {});
  const unique = (fieldName, label) => [...new Map(snapshot.files.map((file) => [String(file[fieldName]), String(file[label])])).entries()];
  const filters = node("form", { class: "filters", onChange: renderList, onSubmit: (event) => event.preventDefault() },
    selectField("成员", "member_id", [["", "全部成员"], ...unique("member_id", "member_name")], ""),
    selectField("文件类型", "media_type", [["", "全部类型"], ...unique("media_type", "media_type")], ""),
    selectField("任务", "task_id", [["", "全部任务"], ...unique("task_id", "task_title").map(([id, title]) =>
      [id, id === "null" ? "项目资料" : title])], ""),
    selectField("版本", "version_number", [["", "全部版本"], ...unique("version_number", "version_number")], ""));
  function renderList() {
    const fields = [...new FormData(filters)].filter(([, value]) => value);
    const files = snapshot.files.filter((file) => fields.every(([key, value]) => String(file[key]) === value));
    const states = [];
    listing.replaceChildren(files.length ? table(["名称", "类型", "任务", "提供成员", "大小", "版本", "登记时间", "可用性"],
      files.map((file) => [
        link(file.name, "project", fileAddress(snapshot, file.version_id)), file.category || file.media_type, file.task_title ?? "项目资料",
        file.member_name, formatSize(file.size_bytes), "v" + file.version_number, formatDate(file.created_at),
        (() => { const status = node("span", {}, ctx.connection.file_access ? "查询中" : "组件未接入");
          states.push([file.version_id, status]); return status; })(),
      ])) : node("p", { class: "muted" }, "没有符合条件的文件版本。"));
    if (ctx.connection.file_access) {
      const consume = async () => {
        while (states.length) {
          const [id, state] = states.shift();
          if (!state.isConnected) return;
          try {
            const answer = await ctx.fileAccess("status", id);
            state.textContent = fileState[answer.state] ?? "等待文件组件报告";
          } catch (error) { state.textContent = error.message; }
        }
      };
      queueMicrotask(() => { for (let slot = 0; slot < 6; slot++) void consume(); });
    }
  }
  renderList();
  const file = snapshot.files.find((item) => item.version_id === selected);
  return [node("h2", {}, "文件库"), ctx.connection.file_registration_mode === "private_client"
    ? node("p", { class: "muted" }, "用私有文件客户端发布项目资料或下载文件。") : null, filters, listing, file ? fileDetail(snapshot, ctx, file) : null];
}

export function workspacePage(snapshot, ctx, params, task) {
  const view = params.get("view") ?? "overview";
  const owner = snapshot.role === "owner";
  const options = [["overview", "总览"], ["mine", "我的任务"], ["members", "成员"],
    ["files", "文件"], ["connection", "连接状态"]];
  if (owner) options.splice(2, 0, ["tasks", "任务管理"], ["invites", "邀请"]);
  const project = getProject(snapshot);
  const nav = node("nav", { class: "project-tabs", "aria-label": "项目视图" }, options.map(([id, label]) =>
    link(label, "project", { project, view: id }, { "aria-current": view === id ? "page" : null })));
  let content;
  switch (view) {
    case "mine": content = tasksPage(snapshot, ctx, true); break;
    case "tasks": content = owner ? tasksPage(snapshot, ctx, false) : overview(snapshot); break;
    case "task": content = taskPage(snapshot, ctx, task); break;
    case "members": content = membersPage(snapshot, ctx, params.get("member")); break;
    case "invites": content = owner ? invitePage(snapshot, ctx, params.get("target")) : overview(snapshot); break;
    case "files": content = filesPage(snapshot, ctx, params.get("version")); break;
    case "connection": content = [node("h2", {}, "主机与连接状态"), connectionDetails(ctx.connection), link("连接负责人 Agent", "agent")]; break;
    default: content = overview(snapshot);
  }
  return node("article", { class: "content" },
    node("div", { class: "row spread" }, link("所有项目", "projects"),
      node("p", { class: "muted", id: "sync-status", role: "status" }, ctx.syncStatus)),
    node("h1", {}, snapshot.project.name), node("p", { class: "prewrap" }, snapshot.project.goal),
    node("p", { class: "muted" }, "计划版本 " + snapshot.project.plan_rev + " · " + (owner ? "项目负责人" : "项目成员")),
    nav, node("div", { class: "workspace-view" }, content));
}
