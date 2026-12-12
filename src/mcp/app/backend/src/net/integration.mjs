import { join } from "node:path";
import { decodeCredential } from "../api/host-access.mjs";
import { DomainError, canonical, hash, integer, object, requireValue, string } from "../domain/values.mjs";
import { startEnterpriseSeeder } from "../torrent/enterprise-seeder.mjs";
import { inspectTorrent, magnetFor, referenceHash } from "../torrent/torrent.mjs";
import { invitationLink } from "./invitations.mjs";
import { createRemoteMemberships } from "./remote-memberships.mjs";
import { startProjectHost, trackerAddress } from "./project-host.mjs";
import { ProtocolError } from "./protocol.mjs";
import { defaultRelay } from "./transport.mjs";
import { createHostedFiles } from "./hosted-files.mjs";

const remoteCommands = new Set([
  "get_project_context", "get_project_progress", "get_events", "get_task", "list_files",
  "update_member", "complete_task", "claim_task", "renew_task_claim", "block_task", "unblock_task",
  "register_file_reference", "revoke_session",
  "add_member_slots", "set_member_preferences", "create_invite", "copy_invite", "revoke_invite", "revoke_member",
  "apply_task_plan", "update_task", "archive_task", "review_task", "reopen_task",
]);
// Receipt lookups only: a member may read back its own file registration, never write one here.
const receiptOnly = new Set(["register_file", "register_task_attachment"]);

const versionFields = `SELECT v.*, m.display_name, n.torrent, n.sha256, n.server_wanted
  FROM network_versions n JOIN file_versions v USING (project_id, version_id)
  JOIN project_members m USING (project_id, member_id)`;

function networkVersion(row) {
  return {
    projectId: row.project_id, versionId: row.version_id, fileId: row.file_id,
    version: row.version_number, name: row.name, category: row.category,
    taskId: row.task_id, memberId: row.member_id, memberName: row.display_name,
    length: row.size_bytes, infoHash: row.info_hash, sha256: row.sha256,
    createdAt: row.created_at, torrent: row.torrent,
  };
}

function protocolAction(callback) {
  return (...args) => {
    try {
      return callback(...args);
    } catch (error) {
      if (error instanceof DomainError) throw new ProtocolError(error.code, error.message, error);
      throw error;
    }
  };
}

export function createNetworkIntegration({
  enterprise = process.env.NERAL_ENTERPRISE_SEED === "1",
  relayUrl = process.env.NERAL_RELAY_URL ?? (enterprise ? "" : defaultRelay),
  bindAddress = process.env.NERAL_IROH_BIND,
  advertiseAddress = process.env.NERAL_IROH_ADVERTISE,
  seedBindAddress = process.env.NERAL_SEED_BIND,
  seedAdvertiseAddress = process.env.NERAL_SEED_ADVERTISE,
  capacity = Number(process.env.NERAL_SEED_CAPACITY ?? 10 * 1024 ** 3),
} = {}) {
  let projectHost;
  let database;
  let remote;
  let hostedFiles;
  const proofs = new Map();
  const getVersion = (projectId, id) =>
    database.prepare(versionFields + " WHERE v.project_id = ? AND v.version_id = ?").get(projectId, id);
  const listVersions = (id) => database.prepare(versionFields +
    " WHERE v.project_id = ? ORDER BY v.created_at DESC, v.version_id DESC").all(id).map(networkVersion);

  const integration = {
    get remote() { return remote; },
    async attachHost({ directory, db, core, host_id: hostId }) {
      database = db;
      if (!Number.isSafeInteger(capacity) || capacity <= 0) {
        throw new Error("NERAL_SEED_CAPACITY must be a positive number of bytes");
      }
      const sessionPeer = db.prepare("SELECT peer_id FROM network_peer_sessions WHERE session_id = ?");
      const activePeer = db.prepare(`SELECT 1 FROM network_peer_sessions n JOIN device_sessions s USING (session_id)
        JOIN project_members m USING (project_id, member_id)
        WHERE s.project_id = ? AND s.member_id = ? AND n.peer_id = ?
        AND s.revoked_at IS NULL AND s.expires_at > ? AND m.membership_state = 'joined' LIMIT 1`);
      const authorize = (projectId, memberId, peerId) => !!activePeer.get(projectId, memberId, peerId, new Date().toISOString());
      hostedFiles = await createHostedFiles({ directory, db, capacity, getVersion });
      function invitationCredentials(header) {
        const parsed = decodeCredential(header.invite);
        if (!parsed) throw new ProtocolError("INVITE_INVALID");
        const credential = { inviteId: parsed.id, secret: parsed.secret };
        const preview = core.execute("preview_invite", credential, {});
        if (preview.project_id !== header.projectId) throw new ProtocolError("INVITE_INVALID");
        return { credential, preview };
      }
      const joinProject = protocolAction((header, peerId) => {
        const { credential, preview } = invitationCredentials(header);
        credential.peerId = peerId;
        const display = header.name ?? preview.target_display_name;
        const handle = header.alias || display?.normalize?.("NFKC").toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 48);
        const result = core.execute("redeem_invite", credential, {
          identity: { display_name: display, handle: handle || "member-" + peerId.slice(0, 12), job_title: header.role },
          device_label: header.deviceLabel || "Iroh " + peerId.slice(0, 12),
        }, hash("iroh-invite:" + peerId));
        return {
          project: { id: preview.project_id, name: preview.project_name },
          memberId: result.member_id, token: result.session_id + "." + result.session_secret,
        };
      });
      const registerVersion = protocolAction((header, member, metadata) => {
        const input = object(header.version, "version");
        const operationKey = string(input.operationKey, "operation_key", { max: 120 });
        const { projectId } = header;
        const baseId = input.baseVersionId == null ? null : string(input.baseVersionId, "base_version_id");
        const base = baseId && getVersion(projectId, baseId);
        if (baseId && !base) throw new DomainError(404, "VERSION_NOT_FOUND");
        const taskId = input.taskId == null ? base?.task_id ?? null : string(input.taskId, "task_id");
        const category = string(input.category, "category", { max: 60 });
        requireValue(input.attachmentOnly === undefined || typeof input.attachmentOnly === "boolean", "attachment_only");
        const attachmentOnly = input.attachmentOnly === true;
        if (attachmentOnly) requireValue(taskId && !baseId && !input.completeTask, "task_attachment");
        if (base && (base.task_id !== taskId || base.category !== category)) throw new DomainError(422, "VERSION_METADATA_CONFLICT");
        requireValue(input.completeTask === undefined || typeof input.completeTask === "boolean", "complete_task");
        requireValue(!input.completeTask || taskId, "task_id");
        const proof = hash(canonical({ projectId, taskId, category, torrent: header.torrent, sha256: header.sha256 }));
        const args = { project_id: projectId, task_id: taskId, base_version_id: baseId, registration_proof: proof };
        if (attachmentOnly) args.attachment_only = true;
        if (input.completeTask) args.task_rev = integer(input.taskRev, "task_rev", 1);
        proofs.set(proof, {
          project_id: projectId, task_id: taskId, member_id: member.id, category,
          name: metadata.name, media_type: "application/octet-stream", size_bytes: metadata.length,
          info_hash: metadata.infoHash, seed_metadata_ref: "iroh:" + metadata.infoHash,
          torrent: header.torrent, sha256: header.sha256,
        });
        try {
          const result = core.execute(input.completeTask ? "complete_task" : "register_file", member.credential,
            args, hash("iroh-file:" + operationKey), (ctx) => {
              if (attachmentOnly) {
                const task = ctx.get("SELECT state, assignee_member_id FROM tasks WHERE project_id = ? AND task_id = ?", projectId, taskId);
                if (!task || task.assignee_member_id !== ctx.memberId) throw new DomainError(403, "TASK_NOT_ASSIGNED");
                if (task.state !== "open") throw new DomainError(409, "TASK_NOT_OPEN");
              }
              if (base && ctx.get(`SELECT MAX(version_number) AS latest FROM file_versions
                WHERE project_id = ? AND file_id = ?`, projectId, base.file_id).latest !== base.version_number) {
                throw new DomainError(409, "STALE_FILE_VERSION");
              }
              return { ...args, delivery: { registration_proof: proof, file_id: base?.file_id } };
            });
          return networkVersion(getVersion(projectId, result.version_id));
        } finally {
          proofs.delete(proof);
        }
      });

      projectHost = await startProjectHost({
        identityFile: join(directory, "iroh.key"),
        relayUrl, bindAddress, advertiseAddress, listVersions, registerVersion, redeemInvite: joinProject, hostedFiles,
        previewInvite: protocolAction((header) => invitationCredentials(header).preview),
        async command(header, member) {
          const input = { ...header.input, project_id: header.projectId };
          try {
            if (header.operation === "operation_receipt") {
              if (!remoteCommands.has(input.operation) && !receiptOnly.has(input.operation)) {
                throw new DomainError(404, "OPERATION_NOT_FOUND");
              }
              // A file registration receipt is stored under the delivery operation key.
              const key = receiptOnly.has(input.operation)
                ? hash("iroh-file:" + string(header.key, "operation_key", { max: 120 })) : header.key;
              if (!receiptOnly.has(input.operation)) return core.receipt(input.operation, member.credential, input, key);
              const receipt = core.receipt("register_file", member.credential, input, key);
              const version = getVersion(header.projectId, receipt.result.version_id);
              if (!version) throw new DomainError(409, "FILE_RECORD_MISSING");
              return { ...receipt, version: networkVersion(version) };
            }
            if (header.operation === "file_access") {
              const operations = ["status", "download", "copy", "torrent", "seed_status", "seed_enable", "seed_disable"];
              requireValue(operations.includes(input.operation), "operation");
              return await core.fileAccess(member.credential, input, input.operation);
            }
            if (!remoteCommands.has(header.operation)) throw new DomainError(404, "OPERATION_NOT_FOUND");
            const result = core.execute(header.operation, member.credential, input, header.key);
            if (header.operation === "revoke_member") projectHost.revokeMember(header.projectId, result.member_id);
            if ((header.operation === "create_invite" || header.operation === "copy_invite") && result.invite_secret) {
              try {
                return { ...result, invite_url: await integration.invitationLink({
                  host_id: hostId, project_id: result.project_id, expires_at: result.expires_at,
                  invite_code: result.invite_id + "." + result.invite_secret,
                }) };
              } catch {
                // The invitation is durable even if transport address discovery is unavailable.
                return { ...result, invitation_link_state: "unavailable" };
              }
            }
            return result;
          } catch (error) {
            if (error instanceof DomainError) throw new ProtocolError(error.code, error.message, error);
            throw error;
          }
        },
        authenticate(header, peerId) {
          const parsed = decodeCredential(header.token);
          if (!parsed || sessionPeer.get(parsed.id)?.peer_id !== peerId) return null;
          const credential = { sessionId: parsed.id, secret: parsed.secret };
          try {
            const permissions = core.authorizeDevice(credential, header.projectId);
            return { id: permissions.member_id, credential };
          } catch (error) {
            if (error instanceof DomainError) return null;
            throw error;
          }
        },
        hasActivePeer: authorize,
        getProject(projectId, member) {
          const { project, tasks, progress } = core.execute("get_project_context", member.credential, { project_id: projectId });
          return { id: project.project_id, name: project.name, goal: project.goal, planRev: project.plan_rev, tasks, progress };
        },
        enterprise: enterprise ? (tracker) => startEnterpriseSeeder({
          directory: join(directory, "enterprise-seeds"), capacity, relayUrl, tracker,
          bindAddress: seedBindAddress, advertiseAddress: seedAdvertiseAddress,
          wanted: () => db.prepare(versionFields + " WHERE n.server_wanted = 1").all().map(networkVersion),
        }) : undefined,
      });
      remote = createRemoteMemberships({ directory, db, bindAddress, relayUrl });
      return async () => {
        try { await remote.close(); }
        finally { await projectHost.close(); }
      };
    },
    async invitationLink({ host_id, project_id, invite_code, expires_at }) {
      return invitationLink(host_id, await projectHost.makeInvite(project_id, invite_code, Date.parse(expires_at)));
    },
    connectionStatus() {
      return projectHost ? { ...projectHost.connectionStatus(), peer_id: projectHost.id } : { state: "offline" };
    },
    files: {
      registrationMode: "private_client",
      resolveReference(projectId, input) {
        if (!projectHost) throw new DomainError(503, "FILE_PROVIDER_UNAVAILABLE");
        requireValue(Boolean(input.magnet) !== Boolean(input.torrent), "file_reference");
        let announce, infoHash;
        try {
          if (input.magnet) {
            const magnet = string(input.magnet, "magnet", { max: 2048 });
            infoHash = referenceHash(magnet);
            announce = new URL(magnet).searchParams.get("tr");
          } else {
            const encoded = string(input.torrent, "torrent", { max: 350_000 });
            const bytes = Buffer.from(encoded, "base64");
            requireValue(bytes.toString("base64") === encoded, "torrent");
            ({ announce, infoHash } = inspectTorrent(bytes));
          }
        } catch {
          throw new DomainError(422, "INVALID_FILE_REFERENCE");
        }
        if (announce !== trackerAddress(projectHost.id, projectId)) throw new DomainError(422, "INVALID_FILE_REFERENCE");
        const row = database.prepare(versionFields + " WHERE v.project_id = ? AND v.info_hash = ? LIMIT 1").get(projectId, infoHash);
        if (!row) throw new DomainError(409, "FILE_REFERENCE_UNREGISTERED");
        return { ...row, name: input.name || row.name };
      },
      validateRegistration(context) {
        const proof = proofs.get(context.registration_proof);
        if (!proof || proof.project_id !== context.project_id || proof.member_id !== context.member_id ||
            proof.task_id !== context.task_id) throw new DomainError(422, "INVALID_FILE_PROOF");
        return proof;
      },
      persistVersion(ctx, versionId, metadata) {
        ctx.run("INSERT INTO network_versions (project_id, version_id, torrent, sha256) VALUES (?, ?, ?, ?)",
          ctx.projectId, versionId, metadata.torrent, metadata.sha256);
      },
      async access({ project_id, version, operation, confirmGrant }) {
        const row = getVersion(project_id, version.version_id);
        if (!row) {
          if (operation === "copy" || operation === "torrent") throw new DomainError(404, "FILE_REFERENCE_UNAVAILABLE");
          return { state: operation.startsWith("seed_") ? "server_unavailable" : "waiting_for_seed" };
        }
        if (operation === "copy") return { private_reference: magnetFor(inspectTorrent(Buffer.from(row.torrent, "base64"))) };
        if (operation === "torrent") return { torrent: row.torrent };
        if (operation.startsWith("seed_")) {
          if (!enterprise) return { state: "server_unavailable" };
          if (operation !== "seed_status") {
            confirmGrant();
            database.prepare("UPDATE network_versions SET server_wanted = ? WHERE project_id = ? AND version_id = ?")
              .run(operation === "seed_enable" ? 1 : 0, project_id, version.version_id);
          }
        }
        const current = projectHost.versionView(networkVersion(row));
        if (operation.startsWith("seed_")) return { state: current.serverSeed };
        if (operation === "download" && await hostedFiles?.available(row)) return { state: "client_required", source: "host" };
        if (operation === "download" && current.status === "available") return { state: "client_required" };
        return { state: current.status };
      },
    },
  };
  return integration;
}
