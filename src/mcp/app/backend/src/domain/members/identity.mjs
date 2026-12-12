import { randomUUID } from "node:crypto";
import { DomainError, calendarDate, hash, isAdminRole, list, matchSecret, object, oneOf, optionalText, requireValue, secretFor, string, integer } from "../values.mjs";

export function profile(input, { slot = false, previous = {} } = {}) {
  object(input, "profile");
  const displayName = string(input.display_name ?? previous.display_name, "display_name");
  const handle = (slot ? optionalText(input.handle ?? previous.handle, "handle", 48)
    : string(input.handle ?? previous.handle, "handle", { max: 48 })).normalize("NFKC").toLowerCase();
  requireValue(handle === "" || /^[\p{L}\p{N}_-]{1,48}$/u.test(handle), "handle");
  return {
    display_name: displayName,
    handle,
    job_title: optionalText(input.job_title ?? previous.job_title, "job_title"),
  };
}

function assertHandle(ctx, handle, memberId) {
  if (!handle) return;
  if (ctx.get(`SELECT 1 FROM project_members
    WHERE project_id = ? AND handle = ? AND member_id <> ? AND membership_state <> 'revoked'`,
    ctx.projectId, handle, memberId)) {
    throw new DomainError(409, "HANDLE_TAKEN", { field: "handle" });
  }
}

function findMember(ctx, id) {
  const match = ctx.get("SELECT * FROM project_members WHERE project_id = ? AND member_id = ?", ctx.projectId, id);
  if (!match) throw new DomainError(404, "MEMBER_NOT_FOUND");
  return match;
}

function insertMember(ctx, id, identity, role, state) {
  assertHandle(ctx, identity.handle, id);
  ctx.run(`INSERT INTO project_members (
    project_id, member_id, display_name, handle, job_title, role, membership_state, created_at, joined_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ctx.projectId, id, identity.display_name,
  identity.handle, identity.job_title, role, state, ctx.now, state === "joined" ? ctx.now : null);
}

export function createProject(ctx, input) {
  const identity = profile(input.identity);
  const name = string(input.name, "name");
  const goal = optionalText(input.goal, "goal", 12000);
  const deadline = calendarDate(input.deadline, "deadline");
  ctx.projectId = randomUUID();
  ctx.memberId = randomUUID();
  ctx.run(`INSERT INTO projects (project_id, name, goal, owner_member_id, owner_operator_id, created_at, updated_at, plan_summary, deadline)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ctx.projectId, name, goal, ctx.memberId, ctx.operatorId, ctx.now, ctx.now,
  optionalText(input.plan_summary, "plan_summary", 8000), deadline);
  insertMember(ctx, ctx.memberId, identity, "owner", "joined");
  ctx.emit("project.created", {});
  if (input.slots !== undefined) addMemberSlots(ctx, input);
  return { project_id: ctx.projectId, member_id: ctx.memberId, plan_rev: 0 };
}

export function addMemberSlots(ctx, input) {
  const slots = list(input.slots, "slots", 100);
  requireValue(slots.length > 0, "slots");
  const members = slots.map((entry) => {
    // 兼容旧调用：slots 曾是一组字符串代号，只表示默认 member 角色的占位。
    const slot = typeof entry === "string" ? { display_name: entry } : entry;
    const identity = profile(slot, { slot: true });
    // 创建者以外的席位只能选择 admin 或 member；owner 永远唯一且由 createProject 建立。
    const role = oneOf(slot.role ?? "member", "role", ["admin", "member"]);
    // 额外管理员属于所有者任命：管理员可以加普通成员，但不能自行扩大管理员集合。
    // operator 表示建项时的本机所有者引导，session 则需要真实 owner 角色。
    if (role === "admin" && ctx.role !== "owner" && !ctx.operatorId) throw new DomainError(403, "OWNER_REQUIRED");
    const id = randomUUID();
    insertMember(ctx, id, identity, role, "pending");
    ctx.emit("member.slot_added", { member_id: id, role });
    return findMember(ctx, id);
  });
  return { members };
}

export function updateMember(ctx, input) {
  const member = findMember(ctx, string(input.member_id, "member_id"));
  if (!isAdminRole(ctx.role) && member.member_id !== ctx.memberId) throw new DomainError(403, "FORBIDDEN");
  if (member.membership_state === "revoked") throw new DomainError(409, "MEMBER_REVOKED");
  const identity = profile(input, { slot: member.membership_state === "pending", previous: member });
  assertHandle(ctx, identity.handle, member.member_id);
  ctx.run(`UPDATE project_members SET display_name = ?, handle = ?, job_title = ?
    WHERE project_id = ? AND member_id = ?`, identity.display_name, identity.handle,
  identity.job_title, ctx.projectId, member.member_id);
  ctx.emit("member.profile_updated", { member_id: member.member_id });
  return findMember(ctx, member.member_id);
}

export function setMemberPreferences(ctx, input) {
  const member = findMember(ctx, string(input.member_id, "member_id"));
  if (member.membership_state === "revoked") throw new DomainError(409, "MEMBER_REVOKED");
  const details = Object.fromEntries(["strengths", "preferences", "constraints", "weaknesses", "skills", "avoids"]
    .map((field) => [field, list(input[field] ?? [], field, 30).map((item) => string(item, field, { max: 500 }))]));
  ctx.run(`INSERT INTO member_preferences VALUES (?, ?, ?) ON CONFLICT (project_id, member_id)
    DO UPDATE SET details = excluded.details`, ctx.projectId, member.member_id, JSON.stringify(details));
  ctx.emit("member.preferences_updated", { member_id: member.member_id });
  return { member_id: member.member_id, ...details };
}

export function invitationState(invite, now) {
  if (invite.revoked_at) return "revoked";
  if (invite.used_at) return "used";
  return invite.expires_at <= now ? "expired" : "unused";
}

function requireInvitationAuthority(ctx, role) {
  if (role !== "member" && ctx.role !== "owner" && !ctx.operatorId) throw new DomainError(403, "OWNER_REQUIRED");
}

function inviteTargetRole(ctx, invite) {
  return invite.kind === "device" ? findMember(ctx, invite.target_member_id).role : invite.invite_role;
}

export function createInvite(ctx, input) {
  const kind = oneOf(input.kind ?? "ordinary", "kind", ["ordinary", "slot", "device"]);
  const targetId = kind === "ordinary" ? null : string(input.target_member_id, "target_member_id");
  let inviteRole = "member";
  if (targetId) {
    const member = findMember(ctx, targetId);
    const expected = kind === "slot" ? "pending" : "joined";
    if (member.membership_state !== expected) throw new DomainError(409, "INVITE_TARGET_UNAVAILABLE");
    if (kind === "device") requireInvitationAuthority(ctx, member.role);
    if (kind === "slot") inviteRole = member.role;
  } else {
    // 普通邀请可以预先指定受邀者加入后的角色。旧调用不传时默认 member。
    inviteRole = oneOf(input.role ?? "member", "role", ["admin", "member"]);
  }
  // 只有所有者能以管理员身份邀请/预占席位；额外管理员可邀请普通成员但不能扩大管理员集合。
  // operator 是建项/引导时的本机所有者，等价于 owner。
  requireInvitationAuthority(ctx, inviteRole);
  const ttl = integer(input.expires_in_seconds ?? 86400, "expires_in_seconds", 1, 7 * 86400);
  const id = randomUUID();
  const expiresAt = new Date(Date.parse(ctx.now) + ttl * 1000).toISOString();
  ctx.run(`INSERT INTO invitations (
    invite_id, project_id, kind, target_member_id, created_by, secret_hash, created_at, expires_at, invite_role
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, ctx.projectId, kind, targetId, ctx.memberId,
  hash(secretFor(ctx.key, "invite", id)), ctx.now, expiresAt, inviteRole);
  ctx.emit("invite.created", { invite_id: id, kind, role: inviteRole });
  return { invite_id: id, project_id: ctx.projectId, kind, target_member_id: targetId, role: inviteRole, expires_at: expiresAt };
}

export function copyInvite(ctx, input) {
  const id = string(input.invite_id, "invite_id");
  const invite = ctx.get("SELECT * FROM invitations WHERE project_id = ? AND invite_id = ?", ctx.projectId, id);
  if (!invite) throw new DomainError(404, "INVITE_NOT_FOUND");
  requireInvitationAuthority(ctx, inviteTargetRole(ctx, invite));
  if (describeInvite({ ...ctx, invite }).state !== "unused") throw new DomainError(409, "INVITE_INACTIVE");
  return { invite_id: id, project_id: ctx.projectId, expires_at: invite.expires_at, invite_secret: secretFor(ctx.key, "invite", id) };
}

export function revokeInvite(ctx, input) {
  const id = string(input.invite_id, "invite_id");
  const invitation = ctx.get("SELECT * FROM invitations WHERE project_id = ? AND invite_id = ?", ctx.projectId, id);
  if (!invitation) throw new DomainError(404, "INVITE_NOT_FOUND");
  requireInvitationAuthority(ctx, inviteTargetRole(ctx, invitation));
  if (invitationState(invitation, ctx.now) !== "unused") throw new DomainError(409, "INVITE_INACTIVE");
  ctx.run("UPDATE invitations SET revoked_at = ? WHERE invite_id = ?", ctx.now, id);
  ctx.emit("invite.revoked", { invite_id: id });
  return { invite_id: id, state: "revoked" };
}

export function authorizeInvitation(ctx, credential) {
  const id = string(credential?.inviteId, "invite_id");
  const invite = ctx.get(`SELECT i.* FROM invitations i JOIN projects p USING (project_id)
    WHERE i.invite_id = ? AND p.deleted_at IS NULL`, id);
  if (!invite || !matchSecret(credential.secret, invite.secret_hash)) throw new DomainError(404, "INVITE_NOT_FOUND");
  ctx.projectId = invite.project_id;
  ctx.invite = invite;
  return invite;
}

export function describeInvite(ctx) {
  const invite = ctx.invite;
  const project = ctx.get("SELECT name FROM projects WHERE project_id = ?", invite.project_id);
  const member = invite.target_member_id ? findMember(ctx, invite.target_member_id) : null;
  const targetUnavailable = member && member.membership_state !== (invite.kind === "slot" ? "pending" : "joined");
  const state = invitationState(invite, ctx.now);
  return {
    project_name: project.name,
    project_id: invite.project_id,
    kind: invite.kind,
    target_display_name: member?.display_name ?? null,
    // 定向邀请以占位成员角色为准；普通邀请携带创建时选定的角色。
    role: member?.role ?? invite.invite_role ?? "member",
    expires_at: invite.expires_at,
    state: state === "unused" && targetUnavailable ? "target_unavailable" : state,
  };
}

function issueSession(ctx, memberId, label) {
  const id = randomUUID();
  const expiresAt = new Date(Date.parse(ctx.now) + 30 * 86400 * 1000).toISOString();
  ctx.run(`INSERT INTO device_sessions (
    session_id, project_id, member_id, label, secret_hash, created_at, expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?)`, id, ctx.projectId, memberId, label,
  hash(secretFor(ctx.key, "session", id)), ctx.now, expiresAt);
  return { session_id: id, expires_at: expiresAt };
}

export function redeemInvite(ctx, input) {
  const invite = ctx.invite;
  const state = invitationState(invite, ctx.now);
  if (state !== "unused") throw new DomainError(409, "INVITE_" + state.toUpperCase());
  const label = optionalText(input.device_label, "device_label", 80);
  let memberId = invite.target_member_id;
  if (invite.kind === "ordinary") {
    memberId = randomUUID();
    insertMember(ctx, memberId, profile(input.identity), invite.invite_role ?? "member", "joined");
  } else {
    const member = findMember(ctx, memberId);
    if (invite.kind === "slot") {
      if (member.membership_state !== "pending") throw new DomainError(409, "SLOT_ALREADY_CLAIMED");
      const identity = profile(input.identity, { previous: member });
      assertHandle(ctx, identity.handle, memberId);
      ctx.run(`UPDATE project_members SET display_name = ?, handle = ?, job_title = ?, joined_at = ?, membership_state = 'joined'
        WHERE project_id = ? AND member_id = ?`, identity.display_name, identity.handle, identity.job_title,
      ctx.now, ctx.projectId, memberId);
    } else if (member.membership_state !== "joined") {
      throw new DomainError(409, "INVITE_TARGET_UNAVAILABLE");
    }
  }
  ctx.run("UPDATE invitations SET used_at = ? WHERE invite_id = ?", ctx.now, invite.invite_id);
  ctx.memberId = memberId;
  const session = issueSession(ctx, memberId, label);
  if (ctx.credential.peerId) {
    ctx.run("INSERT INTO network_peer_sessions VALUES (?, ?)", session.session_id, ctx.credential.peerId);
  }
  ctx.emit(invite.kind === "device" ? "session.authorized" : "member.joined", { member_id: memberId, invite_id: invite.invite_id });
  return { project_id: ctx.projectId, member_id: memberId, ...session };
}

export function revokeSession(ctx, input) {
  const id = string(input.session_id, "session_id");
  const session = ctx.get("SELECT * FROM device_sessions WHERE project_id = ? AND session_id = ?", ctx.projectId, id);
  if (!session) throw new DomainError(404, "SESSION_NOT_FOUND");
  if (!isAdminRole(ctx.role) && session.member_id !== ctx.memberId) throw new DomainError(403, "FORBIDDEN");
  if (!session.revoked_at) {
    ctx.run("UPDATE device_sessions SET revoked_at = ? WHERE session_id = ?", ctx.now, id);
    ctx.emit("session.revoked", { session_id: id, member_id: session.member_id });
  }
  return { session_id: id, revoked: true };
}

export function revokeMember(ctx, input) {
  const member = findMember(ctx, string(input.member_id, "member_id"));
  // 所有者不可被移出；额外管理员只能由所有者移出。
  if (member.role === "owner") throw new DomainError(403, "OWNER_REQUIRED");
  if (member.role === "admin" && ctx.role !== "owner") throw new DomainError(403, "OWNER_REQUIRED");
  if (member.membership_state !== "revoked") {
    const id = member.member_id;
    ctx.run(`UPDATE project_members SET membership_state = 'revoked', revoked_at = ?
      WHERE project_id = ? AND member_id = ?`, ctx.now, ctx.projectId, id);
    ctx.run(`UPDATE device_sessions SET revoked_at = ?
      WHERE project_id = ? AND member_id = ? AND revoked_at IS NULL`, ctx.now, ctx.projectId, id);
    ctx.run(`UPDATE invitations SET revoked_at = ?
      WHERE project_id = ? AND target_member_id = ? AND used_at IS NULL AND revoked_at IS NULL`, ctx.now, ctx.projectId, id);
    ctx.emit("member.revoked", { member_id: id });
  }
  return { member_id: member.member_id, revoked: true };
}
