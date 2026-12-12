import { randomUUID } from "node:crypto";
import { DomainError, calendarDate, integer, list, object, oneOf, optionalText, requireValue, string } from "../values.mjs";
import { fileVersion, registerFileReference, registerVersion } from "../files/versions.mjs";
import { projectProgress } from "../progress/progress.mjs";

function dependencies(ctx, taskId) {
  return ctx.all("SELECT depends_on_task_id FROM task_dependencies WHERE project_id = ? AND task_id = ? ORDER BY 1",
    ctx.projectId, taskId).map((row) => row.depends_on_task_id);
}

export function getTask(ctx, taskId) {
  const task = ctx.get(`SELECT t.*, k.task_key AS mcp_task_key FROM tasks t LEFT JOIN mcp_task_keys k
    USING (project_id, task_id) WHERE t.project_id = ? AND t.task_id = ?`, ctx.projectId, taskId);
  if (!task) throw new DomainError(404, "TASK_NOT_FOUND");
  const work = task.state === "open" ? taskWork(ctx, task) : null;
  const latest = task.state === "completed" ? ctx.get(`SELECT c.*, r.decision FROM completion_records c
    LEFT JOIN task_reviews r USING (project_id, completion_id)
    WHERE c.project_id = ? AND c.task_id = ? ORDER BY c.task_rev DESC LIMIT 1`, ctx.projectId, taskId) : null;
  const waiting = ctx.get(`SELECT 1 FROM task_dependencies d JOIN tasks t
    ON t.project_id = d.project_id AND t.task_id = d.depends_on_task_id
    WHERE d.project_id = ? AND d.task_id = ? AND t.state <> 'completed' LIMIT 1`, ctx.projectId, taskId);
  return {
    ...task, dependencies: dependencies(ctx, taskId), waiting_for_dependencies: Boolean(waiting),
    claim_holder_id: work?.member_id ?? null, claim_expires_at: work?.expires_at ?? null,
    claimed_at: work?.started_at ?? null, claim_active: Boolean(work && !work.blocked_reason && work.expires_at > ctx.now),
    claim_expired: Boolean(work && !work.blocked_reason && work.expires_at <= ctx.now),
    hold_reason: work?.blocked_reason ?? null,
    latest_completion: latest ? {
      id: latest.completion_id, completed_at: latest.completed_at, member_id: latest.member_id,
      is_delivery: Boolean(latest.version_id), review_state: latest.decision ?? "pending",
      file_count: completionVersions(ctx, latest).length,
    } : null,
  };
}

function taskWork(ctx, task) {
  return ctx.get("SELECT * FROM task_work WHERE project_id = ? AND task_id = ? AND task_rev = ?",
    ctx.projectId, task.task_id, task.task_rev) ?? null;
}

const renewal = (ctx) => new Date(Date.parse(ctx.now) + 120_000).toISOString();

function ownOpenTask(ctx, input, { ownerAllowed = false } = {}) {
  const task = getTask(ctx, string(input.task_id, "task_id"));
  if (task.assignee_member_id !== ctx.memberId && !(ownerAllowed && ctx.role === "owner")) {
    throw new DomainError(403, "TASK_NOT_ASSIGNED");
  }
  checkRevision("task_rev", input.task_rev, task.task_rev);
  if (task.state !== "open") throw new DomainError(409, "TASK_NOT_OPEN");
  return task;
}

function requireClaim(ctx, task, input) {
  const work = taskWork(ctx, task);
  if (!work || work.member_id !== ctx.memberId || work.expires_at <= ctx.now || work.blocked_reason ||
      work.lease_id !== input.lease_id || input.fence !== task.task_rev) throw new DomainError(409, "CLAIM_EXPIRED");
  return work;
}

const claimResult = (task, work) => ({
  task_id: task.task_id, task_rev: task.task_rev, lease_id: work.lease_id, fence: task.task_rev, expires_at: work.expires_at,
});

export function claimTask(ctx, input) {
  const task = ownOpenTask(ctx, input);
  if (task.waiting_for_dependencies || task.hold_reason) throw new DomainError(409, "TASK_NOT_READY");
  const old = taskWork(ctx, task);
  if (old && old.expires_at > ctx.now) throw new DomainError(409, "ALREADY_CLAIMED");
  const work = { lease_id: randomUUID(), expires_at: renewal(ctx) };
  ctx.run(`INSERT INTO task_work VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(project_id, task_id) DO UPDATE SET task_rev=excluded.task_rev, member_id=excluded.member_id,
    lease_id=excluded.lease_id, expires_at=excluded.expires_at, started_at=excluded.started_at, blocked_reason=NULL`,
    ctx.projectId, task.task_id, task.task_rev, ctx.memberId, work.lease_id, work.expires_at, ctx.now);
  ctx.emit("task.claimed", { task_id: task.task_id, title: task.title });
  return claimResult(task, work);
}

export function renewTaskClaim(ctx, input) {
  const task = ownOpenTask(ctx, input);
  const work = requireClaim(ctx, task, input);
  work.expires_at = renewal(ctx);
  ctx.run("UPDATE task_work SET expires_at = ? WHERE project_id = ? AND task_id = ?", work.expires_at, ctx.projectId, task.task_id);
  return claimResult(task, work);
}

export function blockTask(ctx, input) {
  const task = ownOpenTask(ctx, input);
  requireClaim(ctx, task, input);
  const reason = string(input.reason, "reason", { max: 500 });
  ctx.run("UPDATE task_work SET blocked_reason = ? WHERE project_id = ? AND task_id = ?", reason, ctx.projectId, task.task_id);
  ctx.emit("task.blocked", { task_id: task.task_id, reason });
  return getTask(ctx, task.task_id);
}

export function unblockTask(ctx, input) {
  const task = ownOpenTask(ctx, input, { ownerAllowed: true });
  if (!task.hold_reason) throw new DomainError(409, "TASK_NOT_BLOCKED");
  const resolution = string(input.resolution, "resolution", { max: 500 });
  ctx.run("DELETE FROM task_work WHERE project_id = ? AND task_id = ?", ctx.projectId, task.task_id);
  ctx.emit("task.unblocked", { task_id: task.task_id, resolution });
  return getTask(ctx, task.task_id);
}

export function completionVersions(ctx, completion) {
  if (!completion.version_id) return [];
  return [completion.version_id, ...ctx.all(
    "SELECT version_id FROM completion_attachments WHERE project_id = ? AND completion_id = ? ORDER BY position",
    ctx.projectId, completion.completion_id).map((row) => row.version_id)];
}

function description(value, old, field, max) {
  return optionalText(value ?? old, field, max);
}

function taskSpec(ctx, input, previous, references) {
  const assignee = Object.hasOwn(input, "assignee_member_id") ? input.assignee_member_id : previous?.assignee_member_id;
  const memberId = assignee == null ? null : string(assignee, "assignee_member_id");
  if (memberId) {
    const member = ctx.get("SELECT membership_state FROM project_members WHERE project_id = ? AND member_id = ?", ctx.projectId, memberId);
    requireValue(member && (member.membership_state !== "revoked" || memberId === previous?.assignee_member_id),
      "assignee_member_id", "INVALID_ASSIGNEE");
  }
  const weight = input.weight ?? previous?.weight ?? 1;
  requireValue(Number.isFinite(weight) && weight >= 0.000001 && weight <= 1_000_000, "weight");
  const start = calendarDate(input.scheduled_start === undefined ? previous?.scheduled_start : input.scheduled_start, "scheduled_start");
  const end = calendarDate(input.scheduled_end === undefined ? previous?.scheduled_end : input.scheduled_end, "scheduled_end");
  const deadline = calendarDate(input.deadline === undefined ? previous?.deadline : input.deadline, "deadline");
  const hours = input.effort_hours ?? previous?.effort_hours ?? 8;
  requireValue(!start || !end || start <= end, "scheduled_end");
  requireValue(!deadline || ((!start || start <= deadline) && (!end || end <= deadline)), "deadline");
  requireValue(Number.isFinite(hours) && hours > 0 && hours <= 10000, "effort_hours");
  const items = list(input.dependencies ?? previous?.dependencies ?? [], "dependencies", 200);
  return {
    assignee_member_id: memberId,
    title: string(input.title ?? previous?.title, "title"),
    description: description(input.description, previous?.description, "description", 12000),
    acceptance: description(input.acceptance, previous?.acceptance, "acceptance", 4000),
    source: description(input.source, previous?.source, "source", 2000),
    assignment_reason: description(input.assignment_reason, previous?.assignment_reason, "assignment_reason", 2000),
    unassigned_reason: memberId ? "" : optionalText(input.unassigned_reason ?? previous?.unassigned_reason, "unassigned_reason", 2000),
    weight,
    scheduled_start: start, scheduled_end: end, deadline, effort_hours: hours,
    dependencies: [...new Set(items.map((reference) => {
      const id = string(reference, "dependency");
      return references.get(id) ?? id;
    }))],
  };
}

function checkRevision(field, incoming, current) {
  if (integer(incoming, field, field === "task_rev" ? 1 : 0) !== current) {
    throw new DomainError(409, "REVISION_CONFLICT", { ["current_" + field]: current });
  }
}

function writeRevision(ctx, task) {
  ctx.run("INSERT INTO task_revisions VALUES (?, ?, ?, ?, ?, ?)", ctx.projectId, task.task_id,
    task.task_rev, ctx.memberId, JSON.stringify(task), ctx.now);
}

function preparedTasks(ctx, entries) {
  const references = new Map();
  const unique = new Set();
  const prepared = entries.map((input) => {
    object(input, "task");
    const old = input.task_id ? getTask(ctx, string(input.task_id, "task_id")) : null;
    if (old) {
      if (old.state === "archived") throw new DomainError(409, "TASK_ARCHIVED");
      checkRevision("task_rev", input.task_rev, old.task_rev);
    }
    const id = old?.task_id ?? randomUUID();
    requireValue(!unique.has(id), "task_id", "DUPLICATE_TASK");
    unique.add(id);
    if (input.client_key != null) {
      const key = string(input.client_key, "client_key", { max: 80 });
      requireValue(/^@[a-zA-Z0-9_-]+$/.test(key) && !references.has(key), "client_key");
      references.set(key, id);
    }
    return { id, old, input };
  });
  return prepared.map(({ id, old, input }) => ({
    ...taskSpec(ctx, input, old, references),
    task_id: id,
    mcp_task_key: old?.mcp_task_key ?? input.mcp_task_key ?? null,
    state: old?.state ?? "open",
    task_rev: old ? old.task_rev + 1 : 1,
    created_at: old?.created_at ?? ctx.now,
    updated_at: ctx.now,
    project_id: ctx.projectId,
  }));
}

function validateGraph(ctx, replacements) {
  const graph = new Map(ctx.all("SELECT task_id FROM tasks WHERE project_id = ? AND state <> 'archived'", ctx.projectId)
    .map(({ task_id }) => [task_id, []]));
  for (const edge of ctx.all("SELECT * FROM task_dependencies WHERE project_id = ?", ctx.projectId)) {
    graph.get(edge.task_id)?.push(edge.depends_on_task_id);
  }
  for (const task of replacements) {
    if (task.state === "archived") graph.delete(task.task_id);
    else graph.set(task.task_id, task.dependencies);
  }

  const counts = new Map();
  const dependents = new Map();
  for (const [id, requirements] of graph) {
    counts.set(id, requirements.length);
    for (const requirement of requirements) {
      if (!graph.has(requirement)) throw new DomainError(422, "DEPENDENCY_UNAVAILABLE", { task_id: id });
      if (requirement === id) throw new DomainError(422, "DEPENDENCY_CYCLE", { task_id: id });
      if (!dependents.has(requirement)) dependents.set(requirement, []);
      dependents.get(requirement).push(id);
    }
  }
  const ready = [...counts].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  while (ready.length) {
    const parent = ready.pop();
    visited++;
    for (const id of dependents.get(parent) ?? []) {
      const count = counts.get(id) - 1;
      counts.set(id, count);
      if (count === 0) ready.push(id);
    }
  }
  if (visited !== graph.size) throw new DomainError(422, "DEPENDENCY_CYCLE");
}

function saveTask(ctx, task) {
  ctx.run(`INSERT INTO tasks (
    project_id, task_id, assignee_member_id, title, description, acceptance, source,
    assignment_reason, unassigned_reason, state, weight, task_rev, created_at, updated_at, scheduled_start, scheduled_end, deadline, effort_hours
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (project_id, task_id) DO UPDATE SET
    assignee_member_id = excluded.assignee_member_id, title = excluded.title, description = excluded.description,
    acceptance = excluded.acceptance, source = excluded.source, assignment_reason = excluded.assignment_reason,
    unassigned_reason = excluded.unassigned_reason, state = excluded.state, weight = excluded.weight,
    task_rev = excluded.task_rev, updated_at = excluded.updated_at, scheduled_start = excluded.scheduled_start,
    scheduled_end = excluded.scheduled_end, deadline = excluded.deadline, effort_hours = excluded.effort_hours`, ctx.projectId, task.task_id,
  task.assignee_member_id, task.title, task.description, task.acceptance, task.source, task.assignment_reason,
  task.unassigned_reason, task.state, task.weight, task.task_rev, task.created_at, task.updated_at,
  task.scheduled_start, task.scheduled_end, task.deadline, task.effort_hours);
}

function saveTasks(ctx, tasks) {
  validateGraph(ctx, tasks);
  for (const task of tasks) saveTask(ctx, task);
  for (const task of tasks) {
    if (task.mcp_task_key != null) {
      ctx.run("INSERT INTO mcp_task_keys VALUES (?, ?, ?) ON CONFLICT (project_id, task_id) DO NOTHING",
        ctx.projectId, string(task.mcp_task_key, "task_key", { max: 100 }), task.task_id);
    }
    // An archived task keeps its recorded links; rewriting them would unlink history.
    if (task.state === "archived") {
      writeRevision(ctx, task);
      ctx.emit("task.archived", {
        task_id: task.task_id, task_rev: task.task_rev, assignee_member_id: task.assignee_member_id,
      });
      continue;
    }
    ctx.run("DELETE FROM task_dependencies WHERE project_id = ? AND task_id = ?", ctx.projectId, task.task_id);
    for (const id of task.dependencies) {
      ctx.run("INSERT INTO task_dependencies VALUES (?, ?, ?)", ctx.projectId, task.task_id, id);
    }
    writeRevision(ctx, task);
    ctx.emit("task.changed", {
      task_id: task.task_id, task_rev: task.task_rev, assignee_member_id: task.assignee_member_id,
    });
  }
}

function recordPlan(ctx, tasks, base) {
  const revision = base + 1;
  const id = randomUUID();
  ctx.run("UPDATE projects SET plan_rev = ? WHERE project_id = ?", revision, ctx.projectId);
  ctx.project.plan_rev = revision;
  ctx.run("INSERT INTO plans VALUES (?, ?, ?, ?, ?, 'published', ?, ?)", id, ctx.projectId,
    ctx.memberId, base, revision, JSON.stringify(tasks.map((task) => ({ task_id: task.task_id, task_rev: task.task_rev }))), ctx.now);
  ctx.emit("plan.published", { plan_id: id, plan_rev: revision });
  return { plan_id: id, plan_rev: revision, tasks, progress: projectProgress(ctx) };
}

export function applyTaskPlan(ctx, input) {
  checkRevision("plan_rev", input.plan_rev, ctx.project.plan_rev);
  const mode = oneOf(input.mode ?? "publish", "mode", ["draft", "publish"]);
  let entries = input.tasks;
  if (input.draft_id != null) {
    requireValue(mode === "publish" && entries === undefined, "draft_id");
    const draft = ctx.get("SELECT * FROM plans WHERE project_id = ? AND plan_id = ? AND state = 'draft'",
      ctx.projectId, string(input.draft_id, "draft_id"));
    if (!draft) throw new DomainError(404, "DRAFT_NOT_FOUND");
    checkRevision("plan_rev", draft.base_plan_rev, ctx.project.plan_rev);
    entries = JSON.parse(draft.content);
  }
  list(entries, "tasks");
  requireValue(entries.length > 0, "tasks");
  const tasks = preparedTasks(ctx, entries);
  if (mode === "draft") {
    validateGraph(ctx, tasks);
    const id = randomUUID();
    ctx.run("INSERT INTO plans VALUES (?, ?, ?, ?, NULL, 'draft', ?, ?)", id, ctx.projectId,
      ctx.memberId, ctx.project.plan_rev, JSON.stringify(entries), ctx.now);
    ctx.emit("plan.draft_saved", { plan_id: id, base_plan_rev: ctx.project.plan_rev });
    return { plan_id: id, plan_rev: ctx.project.plan_rev, state: "draft" };
  }
  saveTasks(ctx, tasks);
  return recordPlan(ctx, tasks, ctx.project.plan_rev);
}

export function updateTask(ctx, input) {
  const [task] = preparedTasks(ctx, [input]);
  saveTasks(ctx, [task]);
  return recordPlan(ctx, [task], ctx.project.plan_rev);
}

export function archiveTask(ctx, input) {
  const original = getTask(ctx, string(input.task_id, "task_id"));
  checkRevision("task_rev", input.task_rev, original.task_rev);
  if (original.state === "archived") throw new DomainError(409, "TASK_ARCHIVED");
  const task = { ...original, state: "archived", updated_at: ctx.now, task_rev: original.task_rev + 1 };
  saveTasks(ctx, [task]);
  return recordPlan(ctx, [task], ctx.project.plan_rev);
}

function transition(ctx, old, state) {
  const task = { ...old, state, task_rev: old.task_rev + 1, updated_at: ctx.now };
  ctx.run("UPDATE tasks SET state = ?, task_rev = ?, updated_at = ? WHERE project_id = ? AND task_id = ?",
    state, task.task_rev, ctx.now, ctx.projectId, task.task_id);
  writeRevision(ctx, task);
  return task;
}

export function completeTask(ctx, input) {
  const old = getTask(ctx, string(input.task_id, "task_id"));
  const attached = input.delivery != null || input.version_id != null || input.version_ids != null;
  if (old.assignee_member_id !== ctx.memberId && !(ctx.role === "owner" && attached)) {
    throw new DomainError(403, "TASK_NOT_ASSIGNED");
  }
  checkRevision("task_rev", input.task_rev, old.task_rev);
  if (old.state !== "open") throw new DomainError(409, "TASK_NOT_OPEN");
  if (input.require_active_claim === true || input.lease_id || input.fence != null) requireClaim(ctx, old, input);
  if (old.hold_reason || (input.require_ready === true && old.waiting_for_dependencies)) {
    throw new DomainError(409, "TASK_NOT_READY");
  }
  requireValue([input.delivery, input.version_id, input.version_ids].filter((value) => value != null).length <= 1, "delivery");
  let versionId = null;
  let remaining = [];
  if (input.delivery != null) {
    versionId = registerVersion(ctx, old, input.delivery).version_id;
  } else if (input.version_id != null || input.version_ids != null) {
    const ids = [...new Set(list(input.version_ids ?? [input.version_id], "version_ids", 100).map((id) => string(id, "version_id")))];
    requireValue(ids.length > 0, "version_ids");
    for (const id of ids) {
      const version = fileVersion(ctx, id);
      requireValue(version.task_id === old.task_id, "version_id", "VERSION_TASK_MISMATCH");
      if (![ctx.memberId, ctx.project.owner_member_id, old.assignee_member_id].includes(version.member_id)) {
        throw new DomainError(403, "FORBIDDEN");
      }
    }
    [versionId, ...remaining] = ids;
  }
  const note = optionalText(input.note, "note", 4000);
  const task = transition(ctx, old, "completed");
  const id = randomUUID();
  ctx.run("INSERT INTO completion_records VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ctx.projectId, id,
    task.task_id, task.task_rev, ctx.memberId, versionId, note, ctx.now);
  remaining.forEach((version, index) => ctx.run("INSERT INTO completion_attachments VALUES (?, ?, ?, ?)",
    ctx.projectId, id, index + 1, version));
  ctx.emit("task.completed", { task_id: task.task_id, task_rev: task.task_rev, completion_id: id, version_id: versionId });
  return { task, completion_id: id, version_id: versionId, progress: projectProgress(ctx) };
}

export function reviewTask(ctx, input) {
  const task = getTask(ctx, string(input.task_id, "task_id"));
  checkRevision("task_rev", input.task_rev, task.task_rev);
  const completionId = string(input.submission_id, "submission_id");
  const current = task.latest_completion;
  if (!current || current.id !== completionId || current.review_state !== "pending") {
    throw new DomainError(409, "REVIEW_NOT_PENDING");
  }
  const decision = oneOf(input.decision, "decision", ["accept", "return"]);
  const note = optionalText(input.note, "note", 500);
  ctx.run("INSERT INTO task_reviews VALUES (?, ?, ?, ?, ?, ?)", ctx.projectId, completionId, ctx.memberId, decision, note, ctx.now);
  if (decision === "return") transition(ctx, task, "open");
  ctx.emit(decision === "accept" ? "task.accepted" : "task.returned", { task_id: task.task_id, completion_id: completionId, note });
  return getTask(ctx, task.task_id);
}

export function reopenTask(ctx, input) {
  const old = getTask(ctx, string(input.task_id, "task_id"));
  checkRevision("task_rev", input.task_rev, old.task_rev);
  if (old.state !== "completed") throw new DomainError(409, "TASK_NOT_COMPLETED");
  const task = transition(ctx, old, "open");
  ctx.emit("task.reopened", { task_id: task.task_id, task_rev: task.task_rev });
  return { task, progress: projectProgress(ctx) };
}

export function registerTaskFile(ctx, input) {
  if (input.task_id == null) return registerVersion(ctx, null, input.delivery);
  const task = getTask(ctx, string(input.task_id, "task_id"));
  if (task.assignee_member_id !== ctx.memberId && ctx.role !== "owner") throw new DomainError(403, "TASK_NOT_ASSIGNED");
  if (task.state === "archived") throw new DomainError(409, "TASK_ARCHIVED");
  return registerVersion(ctx, task, input.delivery);
}

export function registerTaskFileReference(ctx, input) {
  const task = input.task_id == null ? null : getTask(ctx, string(input.task_id, "task_id"));
  if (task && task.assignee_member_id !== ctx.memberId) throw new DomainError(403, "TASK_NOT_ASSIGNED");
  if (task?.state === "archived") throw new DomainError(409, "TASK_ARCHIVED");
  return registerFileReference(ctx, task, input);
}
