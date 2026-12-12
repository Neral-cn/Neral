import { DomainError, hash } from "../domain/values.mjs";
import { toolSpecs } from "./contracts.mjs";

export function parseMcpArguments(operation, args) {
  const parsed = toolSpecs[operation].inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new DomainError(422, "INVALID_MCP_ARGUMENTS", {
      fields: parsed.error.issues.map(({ path }) => path.join(".")),
    });
  }
  const { operation_key, ...input } = parsed.data;
  return { input, key: operation_key && hash("mcp-v1:" + operation_key) };
}

export function mcpInput(operation, ctx, input) {
  const { project_id } = input;
  switch (operation) {
    case "create_project": {
      const { name, goal, owner_display_name, plan_summary, deadline, members } = input;
      const handle = /^[\p{L}\p{N}_-]{1,48}$/u.test(owner_display_name.normalize("NFKC"))
        ? owner_display_name : "owner";
      return {
        name, goal, plan_summary, deadline, identity: { display_name: owner_display_name, handle },
        ...(members?.length ? { slots: members.map(({ display_name, role }) => ({ display_name, ...(role ? { role } : {}) })) } : {}),
      };
    }
    case "add_member_slots":
      return {
        project_id,
        slots: (input.members ?? input.display_names.map((display_name) => ({ display_name })))
          .map(({ display_name, role }) => ({ display_name, ...(role ? { role } : {}) })),
      };
    case "create_invite":
      return {
        project_id, kind: input.member_id ? "slot" : "ordinary",
        target_member_id: input.member_id, expires_in_seconds: input.ttl_seconds,
        ...(!input.member_id && input.role ? { role: input.role } : {}),
      };
    case "set_member_preferences": {
      const previous = ctx.get("SELECT details FROM member_preferences WHERE project_id = ? AND member_id = ?",
        project_id, input.member_id);
      return { ...(previous ? JSON.parse(previous.details) : {}), project_id,
        member_id: input.member_id, preferences: [input.preference] };
    }
    case "apply_task_plan": {
      const clientKeys = new Map(input.tasks.map((task, index) => [task.task_key, "@mcp-" + index]));
      if (clientKeys.size !== input.tasks.length) throw new DomainError(422, "DUPLICATE_TASK_KEY");
      function stored(key) {
        return ctx.get(`SELECT t.task_id, t.task_rev FROM tasks t LEFT JOIN mcp_task_keys k USING (project_id, task_id)
          WHERE t.project_id = ? AND (k.task_key = ? OR t.task_id = ?) ORDER BY k.task_key = ? DESC LIMIT 1`,
          project_id, key, key, key);
      }
      return {
        project_id, plan_rev: input.base_plan_rev, mode: input.mode,
        tasks: input.tasks.map((task) => ({
          ...stored(task.task_key),
          mcp_task_key: task.task_key, client_key: clientKeys.get(task.task_key),
          title: task.title, assignee_member_id: task.owner_id ?? null, weight: task.points,
          acceptance: task.completion_condition, assignment_reason: task.reason,
          scheduled_start: task.scheduled_start, scheduled_end: task.scheduled_end, deadline: task.deadline, effort_hours: task.effort_hours,
          dependencies: task.dependencies.map((key) => clientKeys.get(key) ?? stored(key)?.task_id ?? key),
        })),
      };
    }
    default:
      return input;
  }
}

function progressView(progress, planRev) {
  return {
    ...progress, plan_rev: planRev,
    total_points: progress.total_weight, completed_points: progress.completed_weight,
    progress_percent: Math.round(progress.percent ?? 0),
    unassigned_count: progress.unassigned_tasks, pending_member_task_count: progress.pending_member_tasks,
  };
}

function taskViews(tasks) {
  const keys = new Map(tasks.map((task) => [task.task_id, task.mcp_task_key ?? task.task_id]));
  return tasks.map((task) => taskView(task, keys));
}

function taskView(task, keys) {
  return {
    ...task, task_key: task.mcp_task_key ?? task.task_id, owner_id: task.assignee_member_id,
    points: task.weight, completion_condition: task.acceptance, reason: task.assignment_reason,
    dependencies: task.dependencies.map((id) => keys.get(id) ?? id),
    status: { open: "todo", completed: "done", archived: "archived" }[task.state],
  };
}

function memberView(member) {
  return { ...member, alias: member.handle, project_role: member.role, role: member.job_title,
    preference: member.preferences?.preferences?.join("\n") ?? "", join_state: member.membership_state };
}

export function mcpResult(operation, result, origin, input) {
  switch (operation) {
    case "create_project":
      return { ...result, project_url: origin + "/#project?project=" + encodeURIComponent(result.project_id) };
    case "create_invite": {
      const code = result.invite_secret && result.invite_id + "." + result.invite_secret;
      const { invite_secret, ...invite } = result;
      return { ...invite, member_id: result.target_member_id, expires_at: Date.parse(result.expires_at),
        status: result.status ?? (code ? "active" : "inactive"),
        ...(code ? { invite_code: code, invite_url: result.invite_url ?? origin + "/#join?invite=" + encodeURIComponent(code) } : {}) };
    }
    case "get_project_context":
      return {
        ...result, ...result.project,
        tasks: taskViews(result.tasks),
        members: result.members.map(memberView),
        draft: result.drafts?.find((draft) => draft.base_plan_rev === result.project.plan_rev) ?? null,
        progress: progressView(result.progress, result.project.plan_rev),
      };
    case "add_member_slots":
      return { ...result, project_id: input.project_id, members: result.members.map(memberView) };
    case "set_member_preferences":
      return { ...result, project_id: input.project_id, preference: input.preference };
    case "apply_task_plan": {
      const tasks = result.tasks ? taskViews(result.tasks) : input.tasks.map((task) => ({
        ...task, owner_id: task.owner_id ?? null, status: "draft",
      }));
      return { ...result, project_id: input.project_id, mode: input.mode, tasks,
        unassigned: tasks.filter((task) => !task.owner_id).map((task) => ({ task_key: task.task_key, reason: "NO_ASSIGNEE" })) };
    }
    case "get_project_progress":
      return progressView(result, result.plan_rev);
    default:
      return result;
  }
}
