import { transaction } from "../store/database.mjs";
import { fileVersion, listFileVersions } from "./files/versions.mjs";
import {
  addMemberSlots, authorizeInvitation, copyInvite, createInvite, createProject, describeInvite, invitationState, redeemInvite,
  revokeInvite, revokeMember, revokeSession, setMemberPreferences, updateMember,
} from "./members/identity.mjs";
import { projectProgress } from "./progress/progress.mjs";
import { deleteProject, listProjects, projectContext, readEvents, taskDetails } from "./projects/context.mjs";
import { applyTaskPlan, archiveTask, blockTask, claimTask, completeTask, registerTaskFile, registerTaskFileReference, renewTaskClaim, reopenTask, reviewTask, unblockTask, updateTask } from "./tasks/tasks.mjs";
import { DomainError, canonical, hash, integer, isAdminRole, matchSecret, object, secretFor, string } from "./values.mjs";

const reads = {
  copy_invite: ["admin", copyInvite],
  preview_invite: ["invite", describeInvite],
  list_projects: ["account", listProjects],
  get_project_context: ["member", projectContext],
  get_project_progress: ["member", projectProgress],
  get_task: ["member", taskDetails],
  get_events: ["member", readEvents],
  list_files: ["member", listFileVersions],
};
const commands = {
  create_project: ["operator", createProject],
  delete_project: ["operator", deleteProject],
  redeem_invite: ["invite", redeemInvite],
  add_member_slots: ["admin", addMemberSlots],
  update_member: ["member", updateMember],
  set_member_preferences: ["admin", setMemberPreferences],
  create_invite: ["admin", createInvite],
  revoke_invite: ["admin", revokeInvite],
  revoke_member: ["admin", revokeMember],
  revoke_session: ["member", revokeSession],
  apply_task_plan: ["admin", applyTaskPlan],
  update_task: ["admin", updateTask],
  archive_task: ["admin", archiveTask],
  claim_task: ["member", claimTask],
  renew_task_claim: ["member", renewTaskClaim],
  block_task: ["member", blockTask],
  unblock_task: ["member", unblockTask],
  review_task: ["admin", reviewTask],
  complete_task: ["member", completeTask],
  reopen_task: ["admin", reopenTask],
  register_file: ["member", registerTaskFile],
  register_file_reference: ["member", registerTaskFileReference],
};

function findSession(ctx) {
  const { sessionId, secret } = ctx.credential ?? {};
  const session = typeof sessionId === "string" && ctx.get(`
    SELECT s.*, m.role, m.membership_state FROM device_sessions s
    JOIN project_members m USING (project_id, member_id) WHERE session_id = ?`, sessionId);
  if (!session || !matchSecret(secret, session.secret_hash) || session.revoked_at ||
    session.expires_at <= ctx.now || session.membership_state !== "joined") {
    throw new DomainError(401, "SESSION_INVALID");
  }
  return session;
}

// A scoped connector acts as one joined member of one project; the role is always the host's record.
function findAgentMember(ctx) {
  const scope = ctx.credential?.agentMember;
  if (!scope) return null;
  const member = ctx.get("SELECT * FROM project_members WHERE project_id = ? AND member_id = ?",
    scope.projectId, scope.memberId);
  if (!member || member.membership_state !== "joined") throw new DomainError(401, "AGENT_BINDING_INVALID");
  return member;
}

function authorize(ctx, access, input) {
  if (access === "invite") {
    const invite = authorizeInvitation(ctx, ctx.credential);
    return "invite:" + invite.invite_id;
  }
  const agent = findAgentMember(ctx);
  const operatorId = agent ? null : ctx.credential?.operatorId;
  if (access === "operator") {
    if (agent) throw new DomainError(403, "AGENT_SCOPE_FORBIDDEN");
    if (!operatorId) throw new DomainError(401, "OPERATOR_REQUIRED");
    ctx.operatorId = operatorId;
    return "operator:" + operatorId;
  }
  const session = operatorId || agent ? null : findSession(ctx);
  const actor = operatorId ? "operator:" + operatorId
    : agent ? "agent:" + ctx.credential.agentBindingId : "session:" + session.session_id;
  ctx.operatorId = operatorId;
  if (access === "account") {
    ctx.projectId = session?.project_id ?? agent?.project_id ?? null;
    return actor;
  }
  const projectId = string(input.project_id, "project_id");
  if (session && session.project_id !== projectId) throw new DomainError(404, "PROJECT_NOT_FOUND");
  if (agent && agent.project_id !== projectId) throw new DomainError(404, "PROJECT_NOT_FOUND");
  const project = ctx.get("SELECT * FROM projects WHERE project_id = ? AND deleted_at IS NULL", projectId);
  if (!project || (operatorId && project.owner_operator_id !== operatorId)) throw new DomainError(404, "PROJECT_NOT_FOUND");
  ctx.projectId = projectId;
  ctx.project = project;
  ctx.memberId = session?.member_id ?? agent?.member_id ?? project.owner_member_id;
  ctx.sessionId = session?.session_id;
  ctx.role = session?.role ?? agent?.role ?? "owner";
  if (access === "owner" && ctx.role !== "owner") throw new DomainError(403, "OWNER_REQUIRED");
  // 额外管理员与所有者共享项目内管理权；所有者专属操作仍单独检查 ctx.role === "owner"。
  if (access === "admin" && !isAdminRole(ctx.role)) throw new DomainError(403, "ADMIN_REQUIRED");
  return "project:" + projectId + ":" + actor;
}

function outwardResult(ctx, operation, result) {
  if (operation === "create_invite") {
    const invite = ctx.get("SELECT * FROM invitations WHERE invite_id = ?", result.invite_id);
    if (invitationState(invite, ctx.now) === "unused") {
      return { ...result, invite_secret: secretFor(ctx.key, "invite", result.invite_id) };
    }
  }
  if (operation === "redeem_invite") {
    const session = ctx.get("SELECT * FROM device_sessions WHERE session_id = ?", result.session_id);
    if (!session || session.revoked_at || session.expires_at <= ctx.now) throw new DomainError(401, "SESSION_INVALID");
    if (ctx.invite.expires_at <= ctx.now) throw new DomainError(409, "INVITE_EXPIRED");
    return { ...result, session_secret: secretFor(ctx.key, "session", result.session_id) };
  }
  return result;
}

export function createCore(db, { secretKey, now = () => new Date(), fileAdapter } = {}) {
  if (!Buffer.isBuffer(secretKey) || secretKey.length < 32) throw new Error("A persistent host key is required");
  const context = (credential) => {
    const ctx = {
      credential, fileAdapter, key: secretKey, now: now().toISOString(),
      get: (sql, ...args) => db.prepare(sql).get(...args),
      all: (sql, ...args) => db.prepare(sql).all(...args),
      run: (sql, ...args) => db.prepare(sql).run(...args),
    };
    ctx.emit = (type, details) => {
      ctx.run("INSERT INTO events (project_id, actor_member_id, type, details, occurred_at) VALUES (?, ?, ?, ?, ?)",
        ctx.projectId, ctx.memberId, type, JSON.stringify(details), ctx.now);
      ctx.run("UPDATE projects SET updated_at = ? WHERE project_id = ?", ctx.now, ctx.projectId);
    };
    return ctx;
  };

  function confirmProjectAccess(credential, projectId) {
    return transaction(db, () => {
      const ctx = context(credential);
      authorize(ctx, "member", { project_id: projectId });
      return { project_id: ctx.projectId, member_id: ctx.memberId, session_id: ctx.sessionId, role: ctx.role };
    }, "DEFERRED");
  }

  return {
    execute(operation, credential, input, operationKey, prepare = (_ctx, value) => value) {
      object(input, "input");
      const write = Object.hasOwn(commands, operation);
      const definition = write ? commands[operation] : Object.hasOwn(reads, operation) ? reads[operation] : null;
      if (!definition) throw new DomainError(404, "OPERATION_NOT_FOUND");
      const [access, handler] = definition;
      return transaction(db, () => {
        const ctx = context(credential);
        const scope = authorize(ctx, access, input);
        if (!write) return handler(ctx, prepare(ctx, input));
        const key = string(operationKey, "idempotency_key", { min: 16, max: 120 });
        const digest = hash(canonical(input));
        const receipt = ctx.get(`SELECT request_hash, response FROM idempotency_records
          WHERE scope = ? AND operation = ? AND idempotency_key = ?`, scope, operation, key);
        if (receipt) {
          if (receipt.request_hash !== digest) throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
          return outwardResult(ctx, operation, JSON.parse(receipt.response));
        }
        const result = handler(ctx, prepare(ctx, input));
        ctx.run("INSERT INTO idempotency_records VALUES (?, ?, ?, ?, ?, ?)",
          scope, operation, key, digest, JSON.stringify(result), ctx.now);
        return outwardResult(ctx, operation, result);
      }, write ? "IMMEDIATE" : "DEFERRED");
    },

    receipt(operation, credential, input, operationKey, expectedInput) {
      if (!Object.hasOwn(commands, operation)) throw new DomainError(404, "OPERATION_NOT_FOUND");
      return transaction(db, () => {
        const ctx = context(credential);
        const [access] = commands[operation];
        const scope = authorize(ctx, access, input);
        const key = string(operationKey, "idempotency_key", { min: 16, max: 120 });
        const receipt = ctx.get(`SELECT response, created_at, request_hash FROM idempotency_records
          WHERE scope = ? AND operation = ? AND idempotency_key = ?`, scope, operation, key);
        if (!receipt) throw new DomainError(404, "RECEIPT_NOT_FOUND");
        if (expectedInput !== undefined && receipt.request_hash !== hash(canonical(expectedInput))) {
          throw new DomainError(409, "IDEMPOTENCY_CONFLICT");
        }
        return { result: outwardResult(ctx, operation, JSON.parse(receipt.response)), committed_at: receipt.created_at };
      }, "DEFERRED");
    },

    authorizeDevice(credential, projectId) {
      return confirmProjectAccess({ sessionId: credential?.sessionId, secret: credential?.secret }, projectId);
    },

    revocations(after = 0, limit = 100) {
      const cursor = integer(after, "after");
      const size = integer(limit, "limit", 1, 250);
      return db.prepare("SELECT cursor, project_id, type, details, occurred_at FROM events" +
        " WHERE cursor > ? AND type IN ('member.revoked', 'session.revoked') ORDER BY cursor LIMIT ?")
        .all(cursor, size).map((row) => ({ ...row, details: JSON.parse(row.details) }));
    },

    async fileAccess(credential, input, operation) {
      const grant = transaction(db, () => {
        const ctx = context(credential);
        authorize(ctx, "member", input);
        if (!fileAdapter?.access) throw new DomainError(503, "FILE_PROVIDER_UNAVAILABLE");
        const version = fileVersion(ctx, string(input.version_id, "version_id"));
        if ((operation === "seed_enable" || operation === "seed_disable") && ctx.role !== "owner") {
          throw new DomainError(403, "OWNER_REQUIRED");
        }
        return {
          project_id: ctx.projectId, member_id: ctx.memberId, session_id: ctx.sessionId ?? null,
          operator_id: ctx.operatorId ?? null, operation, version,
        };
      }, "DEFERRED");
      const confirmGrant = () => confirmProjectAccess(credential, grant.project_id);
      const result = await fileAdapter.access({ ...grant, confirmGrant });
      confirmGrant();
      return result;
    },
  };
}
