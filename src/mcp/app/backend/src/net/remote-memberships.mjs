import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DomainError, hash, matchSecret } from "../domain/values.mjs";
import { networkInvitation } from "./invitations.mjs";
import { ProtocolError, request } from "./protocol.mjs";
import { defaultRelay, openTransport, updatedHostTicket } from "./transport.mjs";

export function createRemoteMemberships({ directory, db, bindAddress, relayUrl = defaultRelay }) {
  const endpoints = new Map();
  const rowFor = db.prepare("SELECT * FROM remote_memberships WHERE local_id = ? AND project_id = ?");
  const insert = db.prepare("INSERT INTO remote_memberships VALUES (?, ?, ?, ?, ?)");
  const browserBound = (projectId, credential) => {
    const row = credential && rowFor.get(credential.sessionId, projectId);
    return row && matchSecret(credential.secret, row.local_secret_hash) ? row : null;
  };

  async function call(state, payload) {
    const relay = relayUrl === defaultRelay ? state.relayUrl ?? "" : relayUrl;
    try {
      let endpoint = endpoints.get(relay);
      if (!endpoint) {
        if (endpoints.size >= 16) throw new DomainError(503, "REMOTE_UNAVAILABLE");
        endpoint = openTransport({
          identityFile: join(directory, "client-iroh.key"),
          relayUrl: relay,
          bindAddress: bindAddress?.replace(/:\d+$/, ":0"),
        });
        endpoints.set(relay, endpoint);
        endpoint.catch(() => endpoints.delete(relay));
      }
      return await request(await endpoint, state.hostTicket,
        { ...payload, projectId: state.projectId, token: state.token }, state.hostId);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (error instanceof ProtocolError) {
        if (error.code === "PROJECT_ACCESS_DENIED") throw new DomainError(401, "SESSION_INVALID");
        if (error.status) throw new DomainError(error.status, error.code, error.details);
        if (error.code.startsWith("INVITE_")) throw new DomainError(409, error.code);
      }
      throw new DomainError(503, "REMOTE_UNAVAILABLE");
    }
  }

  function invitation(link) {
    let target;
    try {
      target = networkInvitation(link);
    } catch {
      throw new DomainError(422, "INVALID_INVITE");
    }
    if (target.format !== "neral-m01-invite-v1" || typeof target.invite !== "string" ||
      typeof target.hostId !== "string" || typeof target.projectId !== "string" || typeof target.hostTicket !== "string") {
      throw new DomainError(422, "INVALID_INVITE");
    }
    return target;
  }

  return {
    find: browserBound,
    async preview(link) {
      const target = invitation(link);
      return (await call(target, { op: "preview_invite", invite: target.invite })).result;
    },
    async redeem(link, input) {
      const target = invitation(link);
      const result = await call(target, {
        op: "join", invite: target.invite, name: input.identity?.display_name,
        alias: input.identity?.handle, role: input.identity?.job_title, deviceLabel: input.device_label,
      });
      const { project } = result;
      if (project?.id !== target.projectId || typeof result.token !== "string") throw new DomainError(503, "REMOTE_UNAVAILABLE");
      const id = randomUUID();
      const secret = randomBytes(32).toString("base64url");
      const state = {
        hostId: target.hostId, hostTicket: updatedHostTicket(target.hostTicket, result.hostTicket, target.hostId), relayUrl: target.relayUrl,
        projectId: project.id, token: result.token,
      };
      insert.run(id, hash(secret), project.id, project.name, JSON.stringify(state));
      return { project_id: project.id, member_id: result.memberId, cookie: id + "." + secret };
    },
    async command(row, operation, input, key) {
      return (await call(JSON.parse(row.state), { op: "command", operation, input, key })).result;
    },
    async close() {
      await Promise.allSettled([...endpoints.values()].map(async (endpoint) => (await endpoint).close()));
      endpoints.clear();
    },
  };
}
