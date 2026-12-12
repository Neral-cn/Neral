import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DomainError, hash, matchSecret, secretFor, string } from "../domain/values.mjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
export const operatorCookie = "neral_operator";

export function localIdentity(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "host.key");
  try {
    writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error("Neral host.key has an invalid size");
  return key;
}

export function decodeCredential(value) {
  if (typeof value !== "string") return null;
  const parts = value.split(".");
  const [id, secret] = parts;
  return parts.length === 2 && uuid.test(id) && secretPattern.test(secret) ? { id, secret } : null;
}

export function projectCookie(projectId) {
  return uuid.test(projectId ?? "") ? "neral_p_" + projectId : null;
}

export function readCookies(request) {
  const entries = (request.headers.cookie ?? "").split(";").flatMap((part) => {
    const [key, value] = part.trim().split("=", 2);
    return key && value ? [[key, value]] : [];
  });
  return new Map(entries);
}

export function setCookie(response, name, token, age, secure = false) {
  const next = name + "=" + token + "; HttpOnly; SameSite=Strict; Path=/api; Max-Age=" + age + (secure ? "; Secure" : "");
  response.setHeader("Set-Cookie", [...(response.getHeader("Set-Cookie") ?? []), next]);
}

export function createHostAccess(db, key) {
  const hostId = "neral-" + secretFor(key, "host", "identity");
  const operatorId = "local:" + hostId;
  const setup = secretFor(key, "owner", "bootstrap");
  const control = secretFor(key, "owner", "control");
  const binding = db.prepare("SELECT * FROM operator_bindings WHERE binding_id = ?");
  const scoped = db.prepare("SELECT project_id, member_id FROM agent_scopes WHERE binding_id = ?");
  const now = () => new Date().toISOString();
  let ownerLink;

  function verify(value, kind) {
    const parts = decodeCredential(value);
    const row = parts && binding.get(parts.id);
    if (!row || row.kind !== kind || row.revoked_at || row.expires_at <= now() || !matchSecret(parts.secret, row.secret_hash)) {
      return null;
    }
    const scope = kind === "agent" ? scoped.get(row.binding_id) ?? null : null;
    return { ...(scope ? {} : { operatorId: row.operator_id }), bindingId: row.binding_id, scope };
  }

  function issue(kind, label, days) {
    const id = randomUUID();
    const secret = secretFor(key, kind, id);
    const created = now();
    const expires = new Date(Date.parse(created) + days * 86400000).toISOString();
    db.prepare(`INSERT INTO operator_bindings
      (binding_id, operator_id, kind, label, secret_hash, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, operatorId, kind, label, hash(secret), created, expires);
    return { binding_id: id, label, credential: id + "." + secret, expires_at: expires };
  }

  return {
    hostId,
    setup,
    control,
    matchesSetup: (secret) => matchSecret(secret, hash(setup)),
    matchesControl: (secret) => matchSecret(secret, hash(control)),
    issueOwnerLink() {
      const token = randomBytes(32).toString("base64url");
      const expiresAt = Date.now() + 10 * 60 * 1000;
      ownerLink = { digest: hash(token), expiresAt };
      return { token, expires_at: new Date(expiresAt).toISOString() };
    },
    redeemOwnerLink(token) {
      if (!ownerLink || Date.now() >= ownerLink.expiresAt || !matchSecret(token, ownerLink.digest)) {
        throw new DomainError(401, "OPERATOR_REQUIRED");
      }
      const grant = issue("browser", "浏览器", 30);
      ownerLink = undefined;
      return grant;
    },
    browser: (request) => verify(readCookies(request).get(operatorCookie), "browser"),
    agent: (token) => verify(token, "agent"),
    issueBrowser: () => issue("browser", "浏览器", 30),
    issueAgent(label, scope) {
      const name = string(label, "host", { max: 100 });
      let member = null;
      if (scope != null) {
        const projectId = string(scope.project_id, "project_id");
        const memberId = string(scope.member_id, "member_id");
        member = db.prepare("SELECT membership_state FROM project_members WHERE project_id = ? AND member_id = ?")
          .get(projectId, memberId);
        if (!member || member.membership_state !== "joined") throw new DomainError(404, "MEMBER_NOT_FOUND");
      }
      const grant = issue("agent", name, 90);
      if (member) {
        db.prepare("INSERT INTO agent_scopes VALUES (?, ?, ?, ?)")
          .run(grant.binding_id, scope.project_id, scope.member_id, now());
      }
      return { ...grant, ...(member ? { scope: { project_id: scope.project_id, member_id: scope.member_id } } : {}) };
    },
    markUsed: (id) => db.prepare("UPDATE operator_bindings SET last_used_at = ? WHERE binding_id = ?").run(now(), id),
    listAgents: () => db.prepare(`SELECT b.binding_id, b.label, b.created_at, b.expires_at, b.revoked_at, b.last_used_at,
      s.project_id, s.member_id FROM operator_bindings b LEFT JOIN agent_scopes s USING (binding_id)
      WHERE b.operator_id = ? AND b.kind = 'agent' ORDER BY b.created_at DESC`).all(operatorId),
    revokeAgent(id) {
      const changed = db.prepare(`UPDATE operator_bindings SET revoked_at = COALESCE(revoked_at, ?)
        WHERE binding_id = ? AND operator_id = ? AND kind = 'agent'`).run(now(), id, operatorId);
      if (!changed.changes) throw new DomainError(404, "BINDING_NOT_FOUND");
    },
    revokeBrowser(id) {
      db.prepare("UPDATE operator_bindings SET revoked_at = COALESCE(revoked_at, ?) WHERE binding_id = ? AND kind = 'browser'")
        .run(now(), id);
    },
  };
}
