import { z } from "zod/v4";

const text = (max) => z.string().trim().min(1).max(max);
const id = text(160);
const name = text(120);
const project = { project_id: id };
const operation = { operation_key: text(100) };
const memberRole = z.enum(["admin", "member"]);
const memberInput = z.strictObject({ display_name: name, role: memberRole.optional() });
const task = z.strictObject({
  task_key: text(100),
  title: name,
  owner_id: id.nullish(),
  completion_condition: text(500),
  reason: text(500),
  points: z.number().int().min(1).max(10000).default(1),
  scheduled_start: z.iso.date().optional(),
  scheduled_end: z.iso.date().optional(),
  deadline: z.iso.date().optional(),
  effort_hours: z.number().positive().max(10000).optional(),
  dependencies: z.array(text(100)).max(50).default([]),
});

export const writeTools = new Set([
  "create_project", "add_member_slots", "create_invite",
  "set_member_preferences", "apply_task_plan",
]);

export const toolSpecs = Object.freeze({
  create_project: {
    description: "在已绑定的 Neral 主机建项，并登记已授权发起人的项目身份。仅在用户明确要求建项时调用。",
    inputSchema: z.strictObject({
      name,
      goal: text(2000),
      owner_display_name: name,
      plan_summary: text(8000).optional(),
      deadline: z.iso.date().optional(),
      // 建项时可直接登记待加入席位及其角色；创建者始终是唯一 owner。
      members: z.array(memberInput).max(20).optional(),
      ...operation,
    }),
  },
  get_project_context: {
    description: "读取本人管理的项目、成员和待加入占位、计划修订、草稿及已发布任务。分工前先调用。",
    inputSchema: z.strictObject(project),
  },
  add_member_slots: {
    description: "为项目预填一批待加入成员（可选 admin/member 角色），返回可邀请和分工的稳定成员 ID。",
    inputSchema: z.strictObject({
      ...project,
      display_names: z.array(name).min(1).max(20).optional(),
      members: z.array(memberInput).min(1).max(20).optional(),
      ...operation,
    }).refine((value) => Boolean(value.members?.length || value.display_names?.length), {
      message: "members or display_names is required", path: ["members"],
    }),
  },
  create_invite: {
    description: "创建一次性普通邀请，或指定待加入成员 ID 创建定向邀请。邀请链接请仅交给获邀者。",
    inputSchema: z.strictObject({
      ...project,
      member_id: id.optional(),
      // 普通邀请可按需授予 admin；定向邀请始终沿用占位成员已有角色。
      role: memberRole.optional(),
      ttl_seconds: z.number().int().min(1).max(3600).default(900),
      ...operation,
    }),
  },
  set_member_preferences: {
    description: "记录负责人给出的成员擅长、倾向和限制。",
    inputSchema: z.strictObject({ ...project, member_id: id, preference: text(500), ...operation }),
  },
  apply_task_plan: {
    description: "按当前计划修订保存分工草稿或发布任务。发布需用户明确指令。依赖使用任务的 task_key。",
    inputSchema: z.strictObject({
      ...project,
      base_plan_rev: z.number().int().min(0),
      mode: z.enum(["draft", "publish"]),
      tasks: z.array(task).min(1).max(50),
      ...operation,
    }),
  },
  get_project_progress: {
    description: "读取项目进度、完成和总工作量，以及未分配和待加入成员的任务数。",
    inputSchema: z.strictObject(project),
  },
});

// The connector reads the source file on its own machine and seeds it through the member
// device channel. The host never receives a server file path. This round only appends a new
// attachment to an open task the caller owns: no base version, no completion, no acceptance.
export const localToolSpecs = Object.freeze({
  deliver_task_file: {
    description: "把用户批准的本地文件登记到本人负责的进行中任务。默认从成员设备做种，指定 storage=host 时另将完整文件传到项目主机并核验留存，再返回交付记录。仅在用户已批准项目、本人任务和具体文件路径后调用。",
    inputSchema: z.strictObject({
      ...project,
      task_id: id,
      file_path: text(4096),
      category: text(60),
      torrent_path: text(4096).optional(),
      storage: z.enum(["peer", "host"]).optional(),
      ...operation,
    }),
  },
});

// A connector bound to one project member only ever exposes the read tools for that project.
export const memberTools = new Set(["get_project_context", "get_project_progress"]);

export function toolsForScope(scope) {
  return new Set(Object.keys(toolSpecs).filter((name) => !scope || memberTools.has(name)));
}
