import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { mcpInput, mcpResult, parseMcpArguments } from "../mcp/bridge.mjs";
import { memberTools, toolsForScope } from "../mcp/contracts.mjs";
import { createCore } from "../domain/core.mjs";
import { DomainError, integer, object, oneOf, string } from "../domain/values.mjs";
import { createHostAccess, decodeCredential, operatorCookie, projectCookie, readCookies, setCookie } from "./host-access.mjs";

const assets = new Map([
  ["/", ["../web/index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["../web/app.js", "text/javascript; charset=utf-8"]],
  ["/services/client.js", ["../web/services/client.js", "text/javascript; charset=utf-8"]],
  ["/components/elements.js", ["../web/components/elements.js", "text/javascript; charset=utf-8"]],
  ["/pages/home.js", ["../web/pages/home.js", "text/javascript; charset=utf-8"]],
  ["/pages/workspace.js", ["../web/pages/workspace.js", "text/javascript; charset=utf-8"]],
  ["/pages/forms.js", ["../web/pages/forms.js", "text/javascript; charset=utf-8"]],
  ["/styles/neral.css", ["../web/styles/neral.css", "text/css; charset=utf-8"]],
  ["/assets/stone-texture.webp", ["../web/assets/stone-texture.webp", "image/webp"]],
  ["/assets/source-han-serif-sc.woff2", ["../web/assets/source-han-serif-sc.woff2", "font/woff2"]],
]);
const agentOperations = new Set([
  "create_project", "get_project_context", "add_member_slots", "create_invite",
  "set_member_preferences", "apply_task_plan", "get_project_progress",
]);
const publicInvites = new Set(["preview_invite", "redeem_invite"]);

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function parseBody(request) {
  if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new DomainError(422, "JSON_REQUIRED");
  }
  const limit = 1024 * 1024;
  if (Number(request.headers["content-length"]) > limit) throw new DomainError(413, "REQUEST_TOO_LARGE");
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      request.resume();
      throw new DomainError(413, "REQUEST_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString("utf8")), "body");
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(422, "INVALID_JSON");
  }
}

function bearer(request) {
  return /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
}

function memberCredential(request, projectId) {
  const parts = decodeCredential(bearer(request) ?? readCookies(request).get(projectCookie(projectId)));
  return parts ? { sessionId: parts.id, secret: parts.secret } : null;
}

function invitation(body) {
  const parts = decodeCredential(body.invite);
  if (!parts) throw new DomainError(422, "INVALID_INVITE");
  return { inviteId: parts.id, secret: parts.secret };
}

function errorResponse(response, error) {
  if (response.headersSent) {
    response.end();
    return;
  }
  if (error instanceof DomainError) {
    json(response, error.status, { error: { status: error.status, code: error.code, details: error.details } });
  } else {
    console.error("Neral request failed:", error.code ?? error.name);
    json(response, 500, { error: { status: 500, code: "INTERNAL_ERROR", details: {} } });
  }
}

async function staticFile(response, method, asset) {
  const [path, media] = asset;
  const file = new URL(path, import.meta.url);
  const info = await stat(file).catch((error) => {
    if (error.code === "ENOENT") throw new DomainError(404, "ASSET_UNAVAILABLE");
    throw error;
  });
  response.writeHead(200, {
    "Content-Type": media,
    "Content-Length": info.size,
    "Cache-Control": media.startsWith("image/") || media.startsWith("font/") ? "public, max-age=3600" : "no-cache",
  });
  if (method === "HEAD") response.end();
  else {
    const stream = createReadStream(file);
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    stream.pipe(response);
  }
}

async function openEvents(request, response, params, read) {
  let cursor = integer(Number(request.headers["last-event-id"] ?? params.get("after") ?? 0), "after");
  const first = await read(cursor);
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  let idle = 0;
  const emit = (event, data, id) => {
    const heading = id === undefined ? "" : "id: " + id + "\n";
    if (!response.write(heading + "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n")) {
      response.end();
    }
  };
  const publish = (batch) => {
    if (batch.reset) {
      emit("reset", batch);
      response.end();
    } else if (batch.events.length) {
      cursor = batch.cursor;
      idle = 0;
      emit("change", batch, cursor);
    } else if (++idle === 20) {
      idle = 0;
      response.write(": heartbeat\n\n");
    }
  };
  emit("ready", { cursor });
  publish(first);
  if (response.writableEnded) return;
  let pending = false;
  const timer = setInterval(async () => {
    if (pending) return;
    pending = true;
    try {
      const batch = await read(cursor);
      if (!response.destroyed) publish(batch);
    } catch (error) {
      emit(error.status === 401 || error.status === 404 ? "authorization_lost" : "stream_error", {});
      response.end();
    } finally {
      pending = false;
    }
  }, 750);
  response.on("close", () => clearInterval(timer));
}

export function createHostHttp({ db, secretKey, integration, onStop, publicOrigin, isReady = () => true }) {
  const core = createCore(db, { secretKey, fileAdapter: integration?.files });
  const access = createHostAccess(db, secretKey);
  const instanceId = randomUUID();
  const publicAuthority = publicOrigin && new URL(publicOrigin).host;

  function agentRequired(request) {
    const expectedHost = request.headers["x-neral-host-id"];
    const principal = access.agent(bearer(request));
    if (!principal || (expectedHost && expectedHost !== access.hostId)) throw new DomainError(401, "AGENT_BINDING_INVALID");
    return principal;
  }

  // The connector's own grant never reaches the model; only the bound identity does.
  function agentCredential(principal) {
    return principal.scope
      ? { agentMember: { projectId: principal.scope.project_id, memberId: principal.scope.member_id },
        agentBindingId: principal.bindingId }
      : principal;
  }

  function agentToolRequired(principal, operation) {
    if (principal.scope && !memberTools.has(operation)) throw new DomainError(403, "AGENT_SCOPE_FORBIDDEN");
  }

  function agentTools(principal) {
    return [...toolsForScope(principal.scope)];
  }

  function browserRequired(request) {
    const principal = access.browser(request);
    if (!principal) throw new DomainError(401, "OPERATOR_REQUIRED");
    return principal;
  }

  function credential(request, projectId) {
    // A valid member cookie scopes the browser to its explicit project identity.
    return memberCredential(request, projectId) ?? access.browser(request);
  }

  const remoteMembership = (request, projectId) => integration?.remote?.find(projectId, memberCredential(request, projectId));

  function projects(request) {
    const list = new Map();
    const operator = access.browser(request);
    if (operator) {
      for (const project of core.execute("list_projects", operator, {}).projects) list.set(project.project_id, project);
    }
    for (const name of readCookies(request).keys()) {
      if (!name.startsWith("neral_p_")) continue;
      const fromCookie = memberCredential(request, name.slice(8));
      if (!fromCookie) continue;
      const remote = remoteMembership(request, name.slice(8));
      if (remote) {
        list.set(remote.project_id, { project_id: remote.project_id, name: remote.name, goal: "", plan_rev: null });
        continue;
      }
      try {
        for (const project of core.execute("list_projects", fromCookie, {}).projects) list.set(project.project_id, project);
      } catch (error) {
        if (error.code !== "SESSION_INVALID") throw error;
      }
    }
    return { projects: [...list.values()], operator: !!operator };
  }

  async function sharedInvite(result) {
    if (!result.invite_secret || !integration?.invitationLink) return result;
    try {
      const link = await integration.invitationLink({
        host_id: access.hostId, project_id: result.project_id,
        invite_code: result.invite_id + "." + result.invite_secret, expires_at: result.expires_at,
      });
      const url = new URL(link);
      if (url.protocol === "neral:" || url.protocol === "https:") return { ...result, invite_url: url.href };
    } catch {
      // The database operation has already committed. The owner can still retrieve the invitation.
    }
    return { ...result, invitation_link_state: "unavailable" };
  }

  async function route(request, response) {
    const method = request.method;
    const host = request.headers.host ?? "";
    const localPort = request.socket.localPort;
    const localPeer = request.socket.remoteAddress === "127.0.0.1";
    const proxyHttps = !!publicOrigin && localPeer && host === publicAuthority && request.headers["x-forwarded-proto"] === "https";
    const local = localPeer && !proxyHttps && (host === "127.0.0.1:" + localPort || host === "localhost:" + localPort);
    if (!local && !proxyHttps) {
      throw new DomainError(403, "LOCAL_HOST_REQUIRED");
    }
    const origin = proxyHttps ? publicOrigin : "http://" + host;
    if (request.headers.origin && request.headers.origin !== origin) throw new DomainError(403, "ORIGIN_FORBIDDEN");
    if (request.headers["sec-fetch-site"] === "cross-site") throw new DomainError(403, "ORIGIN_FORBIDDEN");
    const url = new URL(request.url, origin);
    const path = url.pathname;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

    if (method === "GET" && path === "/api/health") {
      db.prepare("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get();
      const ready = isReady();
      return json(response, ready ? 200 : 503, { service: "neral", status: ready ? "ready" : "starting",
        instance_id: instanceId, host_id: access.hostId, project_deletion: true,
        // 能力协商：旧版私有服务器没有该字段，客户端据此拒绝保存角色选择而不是静默降级。
        member_roles: true, capabilities: { member_roles: true, project_roles: ["owner", "admin", "member"] } });
    }
    if (!isReady()) throw new DomainError(503, "HOST_STARTING");
    if (path.startsWith("/api/control/") && !local) throw new DomainError(404, "ROUTE_NOT_FOUND");
    if (publicOrigin && local && !path.startsWith("/api/control/")) throw new DomainError(404, "ROUTE_NOT_FOUND");
    if ((method === "GET" || method === "HEAD") && assets.has(path)) return staticFile(response, method, assets.get(path));
    if (method === "GET") {
      if (path === "/api/agent/status") {
        const principal = agentRequired(request);
        return json(response, 200, { host_id: access.hostId, device_id: principal.bindingId,
          ...(principal.scope ? { scope: principal.scope } : {}), tools: agentTools(principal) });
      }
      if (path === "/api/projects") return json(response, 200, projects(request));
      if (path === "/api/events") {
        const projectId = url.searchParams.get("project_id");
        const remote = remoteMembership(request, projectId);
        return openEvents(request, response, url.searchParams, (after) => {
          const input = { project_id: projectId, after };
          return remote ? integration.remote.command(remote, "get_events", input) :
            core.execute("get_events", credential(request, projectId), input);
        });
      }
      if (path === "/api/connection") {
        const agent = access.browser(request) ? access.listAgents() : null;
        const remote = integration?.connectionStatus ? await integration.connectionStatus() : null;
        return json(response, 200, {
          host_id: access.hostId, local: "online", transport: remote, agent_bindings: agent,
          member_roles: true,
          file_access: typeof integration?.files?.access === "function",
          file_registration: typeof integration?.files?.validateRegistration === "function" && !integration.files.registrationMode,
          file_registration_mode: integration?.files?.registrationMode,
        });
      }
    }
    if (method !== "POST") throw new DomainError(404, "ROUTE_NOT_FOUND");
    const data = await parseBody(request);
    if (path === "/api/session/bootstrap") {
      if (!proxyHttps && !access.matchesSetup(data.setup)) throw new DomainError(401, "OPERATOR_REQUIRED");
      const grant = proxyHttps ? access.redeemOwnerLink(data.setup) : access.issueBrowser();
      setCookie(response, operatorCookie, grant.credential, 30 * 86400, proxyHttps);
      return json(response, 200, { operator: true });
    }
    if (path === "/api/session/signout") {
      const browser = access.browser(request);
      if (browser) access.revokeBrowser(browser.bindingId);
      setCookie(response, operatorCookie, "", 0, proxyHttps);
      for (const name of readCookies(request).keys()) {
        if (/^neral_p_[0-9a-f-]{36}$/.test(name)) setCookie(response, name, "", 0, proxyHttps);
      }
      return json(response, 200, { signed_out: true });
    }
    if (path === "/api/control/stop") {
      if (!access.matchesControl(bearer(request))) throw new DomainError(401, "OPERATOR_REQUIRED");
      if (onStop) response.on("finish", onStop);
      return json(response, 200, { stopping: !!onStop });
    }
    if (path === "/api/control/owner-link" && publicOrigin) {
      if (!access.matchesControl(bearer(request))) throw new DomainError(401, "OPERATOR_REQUIRED");
      const { token, expires_at } = access.issueOwnerLink();
      return json(response, 201, { url: publicOrigin + "/#setup=" + token, expires_at });
    }
    if (path === "/api/agent-bindings") {
      browserRequired(request);
      const action = oneOf(data.action, "action", ["create", "revoke"]);
      if (action === "revoke") {
        access.revokeAgent(string(data.binding_id, "binding_id"));
        return json(response, 200, { revoked: true });
      }
      const grant = access.issueAgent(data.host, data.scope ?? null);
      return json(response, 201, { ...grant, api_base: origin + "/api/agent/commands/",
        profile: { origin, host_id: access.hostId, device_id: grant.binding_id, token: grant.credential } });
    }
    const agent = path.startsWith("/api/agent/");
    const mcp = agent && data.format === "mcp-v1";
    if (path === "/api/receipt" || path === "/api/agent/receipt") {
      const operation = string(data.operation, "operation");
      if (agent && !agentOperations.has(operation)) throw new DomainError(404, "OPERATION_NOT_FOUND");
      const remote = !agent && !publicInvites.has(operation) && remoteMembership(request, data.project_id);
      if (remote) {
        const input = { project_id: data.project_id, operation };
        return json(response, 200, await integration.remote.command(remote, "operation_receipt", input, data.idempotency_key));
      }
      const principal = agent ? agentRequired(request) : publicInvites.has(operation)
        ? invitation(data) : credential(request, data.project_id);
      if (agent) agentToolRequired(principal, operation);
      if (mcp) {
        const { input, key } = parseMcpArguments(operation, data.input);
        try {
          const { result } = core.receipt(operation, agent ? agentCredential(principal) : principal, input, key, input);
          const view = operation === "create_invite" ? await sharedInvite(result) : result;
          return json(response, 200, { found: true, result: mcpResult(operation, view, origin, input) });
        } catch (error) {
          if (error.code !== "RECEIPT_NOT_FOUND") throw error;
          return json(response, 200, { found: false });
        }
      }
      return json(response, 200, core.receipt(operation, principal, data, data.idempotency_key));
    }
    if (path === "/api/files/access") {
      const operation = oneOf(data.operation, "operation", ["status", "download", "copy", "torrent", "seed_status", "seed_enable", "seed_disable"]);
      const remote = remoteMembership(request, data.project_id);
      const result = remote ? await integration.remote.command(remote, "file_access", { ...data, operation }) :
        await core.fileAccess(credential(request, data.project_id), data, operation);
      return json(response, 200, result);
    }
    const command = /^(?:\/api\/)(?:agent\/)?commands\/([a-z_]+)$/.exec(path)?.[1];
    if (!command || (agent && !agentOperations.has(command))) throw new DomainError(404, "OPERATION_NOT_FOUND");
    const input = object(data.input ?? {}, "input");
    if (!agent && publicInvites.has(command) && typeof data.invite === "string" && data.invite.startsWith("neral:")) {
      if (!integration?.remote) throw new DomainError(503, "REMOTE_UNAVAILABLE");
      if (command === "preview_invite") return json(response, 200, await integration.remote.preview(data.invite));
      const { cookie, ...member } = await integration.remote.redeem(data.invite, input);
      setCookie(response, projectCookie(member.project_id), cookie, 30 * 86400, proxyHttps);
      return json(response, 200, member);
    }
    const remote = !agent && !publicInvites.has(command) && remoteMembership(request, input.project_id);
    if (remote) return json(response, 200, await integration.remote.command(remote, command, input, data.idempotency_key));
    const principal = agent ? agentRequired(request) : publicInvites.has(command)
      ? invitation(data) : credential(request, input.project_id);
    if (agent) agentToolRequired(principal, command);
    if (mcp) {
      const { input: args, key } = parseMcpArguments(command, input);
      const result = core.execute(command, agent ? agentCredential(principal) : principal, args, key,
        (ctx, value) => mcpInput(command, ctx, value));
      access.markUsed(principal.bindingId);
      const view = command === "create_invite" ? await sharedInvite(result) : result;
      return json(response, 200, mcpResult(command, view, origin, args));
    }
    const result = core.execute(command, agent ? agentCredential(principal) : principal, input, data.idempotency_key);
    if (agent) access.markUsed(principal.bindingId);
    if (command === "redeem_invite") {
      const { session_secret, ...member } = result;
      setCookie(response, projectCookie(member.project_id), member.session_id + "." + session_secret, 30 * 86400, proxyHttps);
      return json(response, 200, member);
    }
    return json(response, 200, command === "create_invite" || command === "copy_invite" ? await sharedInvite(result) : result);
  }

  const server = createServer((request, response) => {
    route(request, response).catch((error) => errorResponse(response, error));
  });
  server.requestTimeout = 30000;
  return { server, access, core, instanceId };
}
