import { DomainError, integer, isAdminRole, string } from "../values.mjs";
import { invitationState } from "../members/identity.mjs";
import { listFileVersions } from "../files/versions.mjs";
import { projectProgress } from "../progress/progress.mjs";
import { completionVersions, getTask } from "../tasks/tasks.mjs";

const projectFields = "project_id, name, goal, plan_summary, plan_rev, owner_member_id, created_at, updated_at, deadline";

export function currentCursor(ctx) {
  return ctx.get("SELECT COALESCE(MAX(cursor), 0) AS cursor FROM events WHERE project_id = ?", ctx.projectId).cursor;
}

export function readEvents(ctx, input) {
  const after = integer(input.after ?? 0, "after");
  const limit = integer(input.limit ?? 100, "limit", 1, 250);
  const head = currentCursor(ctx);
  if (after > head) return { reset: true, cursor: head, events: [] };
  const rows = ctx.all(`SELECT cursor, type, actor_member_id, details, occurred_at FROM events
    WHERE project_id = ? AND cursor > ? ORDER BY cursor LIMIT ?`, ctx.projectId, after, limit);
  const events = rows.map((row) => ({ ...row, details: JSON.parse(row.details) }));
  return { events, cursor: events.at(-1)?.cursor ?? after, head };
}

export function listProjects(ctx) {
  const projects = ctx.credential?.operatorId
    ? ctx.all("SELECT " + projectFields + " FROM projects WHERE owner_operator_id = ? AND deleted_at IS NULL ORDER BY created_at DESC", ctx.operatorId)
    : ctx.all("SELECT " + projectFields + " FROM projects WHERE project_id = ? AND deleted_at IS NULL", ctx.projectId);
  return { projects };
}

export function deleteProject(ctx, input) {
  const id = string(input.project_id, "project_id");
  const project = ctx.get("SELECT name, deleted_at FROM projects WHERE project_id = ? AND owner_operator_id = ?", id, ctx.operatorId);
  if (!project) throw new DomainError(404, "PROJECT_NOT_FOUND");
  const name = string(input.confirmation_name, "confirmation_name", { max: 120 });
  if (name !== project.name) throw new DomainError(422, "PROJECT_NAME_MISMATCH");
  if (project.deleted_at) return { project_id: id, deleted_at: project.deleted_at };

  ctx.run("UPDATE projects SET deleted_at = ?, updated_at = ? WHERE project_id = ?", ctx.now, ctx.now, id);
  ctx.run("UPDATE device_sessions SET revoked_at = ? WHERE project_id = ? AND revoked_at IS NULL", ctx.now, id);
  ctx.run("UPDATE invitations SET revoked_at = ? WHERE project_id = ? AND revoked_at IS NULL", ctx.now, id);
  ctx.run("UPDATE network_versions SET server_wanted = 0 WHERE project_id = ? AND server_wanted = 1", id);
  return { project_id: id, deleted_at: ctx.now };
}

function taskHistory(ctx, taskId) {
  return {
    completions: ctx.all(`SELECT c.*, r.decision AS review_decision, r.reviewer_id, r.note AS review_note
      FROM completion_records c LEFT JOIN task_reviews r USING (project_id, completion_id)
      WHERE c.project_id = ? AND c.task_id = ? ORDER BY c.task_rev`, ctx.projectId, taskId)
      .map((row) => ({ ...row, version_ids: completionVersions(ctx, row) })),
    revisions: ctx.all(`SELECT task_rev, actor_member_id, snapshot, created_at
      FROM task_revisions WHERE project_id = ? AND task_id = ? ORDER BY task_rev DESC`, ctx.projectId, taskId)
      .map((row) => ({ ...row, snapshot: JSON.parse(row.snapshot) })),
  };
}

export function taskDetails(ctx, input) {
  const task = getTask(ctx, string(input.task_id, "task_id"));
  if (!isAdminRole(ctx.role) && task.assignee_member_id !== ctx.memberId) throw new DomainError(404, "TASK_NOT_FOUND");
  return { ...task, ...taskHistory(ctx, task.task_id) };
}

export function projectContext(ctx) {
  const admin = isAdminRole(ctx.role);
  const project = ctx.get("SELECT " + projectFields + " FROM projects WHERE project_id = ?", ctx.projectId);
  const members = ctx.all(`SELECT m.*, p.details AS preferences FROM project_members m
    LEFT JOIN member_preferences p USING (project_id, member_id) WHERE m.project_id = ?
    ORDER BY m.created_at, m.member_id`, ctx.projectId)
    .map((row) => ({ ...row, preferences: row.preferences ? JSON.parse(row.preferences) : null }));
  const rows = ctx.all(`SELECT task_id, title, state, weight, assignee_member_id FROM tasks
    WHERE project_id = ? ORDER BY created_at, task_id`, ctx.projectId);
  const allTasks = rows.map(({ task_id }) => getTask(ctx, task_id));
  const tasks = allTasks.filter((row) => admin || row.assignee_member_id === ctx.memberId);
  const scheduleTasks = allTasks.map(({
    task_id, project_id, task_rev, title, state, weight, assignee_member_id, dependencies, waiting_for_dependencies,
    claim_holder_id, claimed_at, claim_expired, claim_active, scheduled_start, scheduled_end, deadline, effort_hours,
    hold_reason, latest_completion,
  }) => ({
    task_id, project_id, task_rev, title, state, weight, assignee_member_id, dependencies, waiting_for_dependencies,
    claim_holder_id, claimed_at, claim_expired, claim_active, scheduled_start, scheduled_end, deadline, effort_hours,
    hold_reason: hold_reason ? "blocked" : null,
    latest_completion: latest_completion ? {
      completed_at: latest_completion.completed_at,
      is_delivery: latest_completion.is_delivery,
      review_state: latest_completion.review_state,
    } : null,
  }));
  const events = ctx.all(`SELECT cursor, actor_member_id, type, occurred_at
    FROM events WHERE project_id = ? ORDER BY cursor DESC LIMIT 12`, ctx.projectId);
  const sessions = ctx.all(`SELECT session_id, member_id, label, created_at, expires_at, revoked_at FROM device_sessions
    WHERE project_id = ? AND (? = 1 OR member_id = ?) ORDER BY created_at DESC`, ctx.projectId, admin ? 1 : 0, ctx.memberId);
  const management = admin ? {
    invitations: ctx.all(`SELECT invite_id, kind, target_member_id, created_by, created_at, expires_at, used_at, revoked_at
      FROM invitations WHERE project_id = ? ORDER BY created_at DESC`, ctx.projectId)
      .map((invite) => ({ ...invite, state: invitationState(invite, ctx.now) })),
    drafts: ctx.all(`SELECT plan_id, base_plan_rev, created_at FROM plans
      WHERE project_id = ? AND state = 'draft' ORDER BY created_at DESC`, ctx.projectId),
  } : {};
  return {
    project,
    current_member_id: ctx.memberId,
    role: ctx.role,
    // 授权合同：owner 唯一；admin 与 owner 共享项目内管理权，但删除项目、主机管理与归属仍归 owner。
    capabilities: {
      owner: ctx.role === "owner",
      admin,
      manage_members: admin,
      manage_plan: admin,
      manage_host: ctx.role === "owner",
      delete_project: false,
    },
    members,
    tasks,
    schedule_tasks: scheduleTasks,
    task_index: rows,
    progress: projectProgress(ctx),
    files: listFileVersions(ctx),
    sessions,
    cursor: currentCursor(ctx),
    events,
    ...management,
  };
}
