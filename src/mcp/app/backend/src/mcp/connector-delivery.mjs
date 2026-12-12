import { createReadStream, readFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DomainError, object, requireValue, string } from "../domain/values.mjs";
import { openMember } from "../net/client.mjs";
import { trackerAddress } from "../net/project-host.mjs";
import { ProtocolError } from "../net/protocol.mjs";
import { createSeed, magnetFor, verifySeedFile } from "../torrent/torrent.mjs";

const CONFIG_NAME = "delivery.json";
const DEFAULT_SEED_LIMIT = 4;
const SOURCE_LIMIT = 1024 ** 3;
const TORRENT_LIMIT = 256 * 1024;

function within(root, target) {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith("../") && !path.startsWith("..\\") && !isAbsolute(path);
}

function toDomainError(error) {
  if (error instanceof DomainError) return error;
  if (error instanceof ProtocolError) return new DomainError(error.status ?? 502, error.code, error.details ?? {});
  return new DomainError(502, "DELIVERY_FAILED", { reason: String(error?.message ?? error) });
}

export function connectorDeliveryConfigPath(directory) {
  return process.env.NERAL_DELIVERY_CONFIG ? resolve(process.env.NERAL_DELIVERY_CONFIG) : join(directory, CONFIG_NAME);
}

// The operator names the local member credential and the directories a delivery may read.
// Nothing is scanned: only the single file named in a call is opened.
export function loadConnectorDeliveryConfig(directory) {
  let raw;
  try {
    raw = readFileSync(connectorDeliveryConfigPath(directory), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  const entries = new Map();
  for (const [projectId, value] of Object.entries(object(JSON.parse(raw).projects ?? {}, "projects"))) {
    const entry = object(value, "delivery_entry");
    const stateFile = string(entry.member_state_file, "member_state_file", { max: 4096 });
    const roots = entry.allowed_roots;
    requireValue(isAbsolute(stateFile), "member_state_file", "DELIVERY_CONFIG_INVALID");
    requireValue(Array.isArray(roots) && roots.length > 0 &&
      roots.every((root) => typeof root === "string" && isAbsolute(root)), "allowed_roots", "DELIVERY_CONFIG_INVALID");
    entries.set(projectId, { stateFile, roots: roots.map((root) => resolve(root)) });
  }
  return entries;
}

async function resolveSource(filePath, roots, protectedPaths, { field = "file_path", limit = SOURCE_LIMIT } = {}) {
  const requested = string(filePath, field, { max: 4096 });
  if (!isAbsolute(requested)) throw new DomainError(403, "DELIVERY_PATH_FORBIDDEN");
  const resolved = await realpath(requested).catch(() => null);
  if (!resolved) throw new DomainError(404, "DELIVERY_SOURCE_MISSING");
  const allowed = await Promise.all(roots.map((root) => realpath(root).catch(() => root)));
  if (!allowed.some((root) => within(root, resolved))) throw new DomainError(403, "DELIVERY_PATH_FORBIDDEN");
  const protectedLocations = await Promise.all(protectedPaths.map((path) => realpath(path).catch(() => path)));
  if (protectedLocations.some((path) => within(path, resolved))) throw new DomainError(403, "DELIVERY_PATH_FORBIDDEN");
  const info = await stat(resolved);
  if (!info.isFile() || !info.size) throw new DomainError(422, "DELIVERY_SOURCE_INVALID");
  if (info.size > limit) throw new DomainError(422, "DELIVERY_SOURCE_TOO_LARGE", { limit_bytes: limit });
  return resolved;
}

function versionView(found) {
  return {
    version_id: found.versionId, file_id: found.fileId, version_number: found.version,
    task_id: found.taskId ?? null, member_id: found.memberId, name: found.name, category: found.category,
    size_bytes: found.length, info_hash: found.infoHash, sha256: found.sha256, created_at: found.createdAt,
    status: found.status ?? null,
  };
}

// The archive answers a retry without a new seed: the caller keeps the original record.
function deliveryResult(projectId, state, version, { seeding, replayed, storedOnHost = false }) {
  return {
    project_id: projectId,
    task_id: version.task_id,
    member_id: state.memberId,
    file: {
      name: version.name, size_bytes: version.size_bytes, sha256: version.sha256, info_hash: version.info_hash,
      magnet: magnetFor({
        infoHash: version.info_hash, name: version.name,
        announce: trackerAddress(state.hostId, projectId),
      }),
    },
    version,
    read_back: "host_record",
    seeding,
    ...(storedOnHost ? { stored_on_host: true } : {}),
    seed_lifetime: seeding ? "connector_process" : "archive_only",
    replayed,
  };
}

async function readTorrent(path) {
  const chunks = [];
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > TORRENT_LIMIT) throw new DomainError(422, "DELIVERY_SOURCE_TOO_LARGE", { limit_bytes: TORRENT_LIMIT });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// The connector reads the source file, seeds it and registers the version through the
// trusted member device channel. The host only authenticates the member and records the version.
export function createConnectorDelivery({ directory, seedLimit = DEFAULT_SEED_LIMIT } = {}) {
  const pools = new Map();
  const pending = new Map();
  let closing;

  function serialize(projectId, work) {
    if (closing) throw new DomainError(503, "DELIVERY_CLOSED");
    const running = (pending.get(projectId) ?? Promise.resolve()).then(work).catch((error) => { throw toDomainError(error); });
    const queued = running.catch(() => {});
    pending.set(projectId, queued);
    void queued.then(() => { if (pending.get(projectId) === queued) pending.delete(projectId); });
    return running;
  }

  async function session(projectId, entry, purpose) {
    const state = JSON.parse(await readFile(entry.stateFile, "utf8"));
    if (state?.format !== "neral-m01-member-v1" || state.projectId !== projectId) {
      throw new DomainError(403, "DELIVERY_MEMBER_PROJECT_MISMATCH");
    }
    const pool = pools.get(projectId) ?? [];
    for (const item of [...pool]) {
      if (item.state.token !== state.token || item.state.peerId !== state.peerId || item.state.hostId !== state.hostId) {
        pool.splice(pool.indexOf(item), 1);
        await item.member.close();
      }
    }
    for (const item of pool) {
      if (purpose === "receipt" || !item.seed) return item;
      if (!await item.member.hasSeed(item.seed.infoHash)) {
        item.seed = null;
        return item;
      }
    }
    if (pool.length >= seedLimit) throw new DomainError(409, "DELIVERY_SEED_LIMIT");
    const opened = { state, member: await openMember(state, { identityFile: entry.stateFile + ".key" }), seed: null };
    pool.push(opened);
    pools.set(projectId, pool);
    return opened;
  }

  async function archivedReceipt(member, projectId, key, expected) {
    const receipt = await member.command("operation_receipt", { operation: "register_task_attachment", project_id: projectId }, key)
      .catch((error) => {
        if (error instanceof ProtocolError && error.code === "RECEIPT_NOT_FOUND") return null;
        if (error instanceof ProtocolError && error.code === "OPERATION_NOT_FOUND") throw new DomainError(409, "DELIVERY_HOST_UPGRADE_REQUIRED");
        throw error;
      });
    if (!receipt) return null;
    const found = receipt.version;
    if (!found || found.versionId !== receipt.result?.version_id) throw new DomainError(409, "DELIVERY_RECORD_MISMATCH");
    const mismatched = (expected.taskId !== undefined && found.taskId !== expected.taskId) ||
      (expected.category !== undefined && found.category !== expected.category) ||
      (expected.sha256 !== undefined && found.sha256 !== expected.sha256);
    if (mismatched) throw new DomainError(409, "DELIVERY_KEY_CONFLICT");
    return versionView(found);
  }

  function withProject(input, operationKey, work) {
    const projectId = string(input.project_id, "project_id");
    const key = string(operationKey, "operation_key", { max: 100 });
    return serialize(projectId, () => {
      const entries = loadConnectorDeliveryConfig(directory);
      const entry = entries.get(projectId);
      if (!entry) throw new DomainError(404, "DELIVERY_NOT_CONFIGURED");
      return work(projectId, key, entry, entries);
    });
  }

  return {
    projects: () => [...loadConnectorDeliveryConfig(directory).keys()],
    async deliver(input, operationKey) {
      return withProject(input, operationKey, async (projectId, key, entry, entries) => {
        const taskId = string(input.task_id, "task_id");
        const category = string(input.category, "category", { max: 60 });
        const toHost = input.storage === "host";
        const protectedPaths = [directory, connectorDeliveryConfigPath(directory),
          ...Array.from(entries.values()).flatMap(({ stateFile }) => [stateFile, stateFile + ".key"])];
        const source = await resolveSource(input.file_path, entry.roots, protectedPaths);
        const torrent = input.torrent_path == null ? undefined : await readTorrent(await resolveSource(
          input.torrent_path, entry.roots, protectedPaths, { field: "torrent_path", limit: TORRENT_LIMIT },
        ));
        const open = await session(projectId, entry, "receipt");
        const archived = await archivedReceipt(open.member, projectId, key, { taskId, category });
        if (archived) {
          const announce = trackerAddress(open.state.hostId, projectId);
          const metadata = torrent ? await verifySeedFile(torrent, source, { announce }) : await createSeed(source, { announce });
          if (archived.sha256 !== metadata.sha256 || archived.info_hash !== metadata.infoHash) {
            throw new DomainError(409, "DELIVERY_KEY_CONFLICT");
          }
          const seeder = pools.get(projectId)?.find((item) => item.seed?.versionId === archived.version_id);
          const seeding = seeder ? await seeder.member.hasSeed(archived.info_hash) : false;
          if (toHost) await open.member.storeOnHost(archived.version_id, source, metadata);
          return deliveryResult(projectId, open.state, archived, { seeding, replayed: true, storedOnHost: toHost });
        }
        const task = await open.member.command("get_task", { project_id: projectId, task_id: taskId }).catch((error) => {
          if (error instanceof ProtocolError && error.code === "TASK_NOT_FOUND") throw new DomainError(403, "TASK_NOT_ASSIGNED");
          throw error;
        });
        if (task.assignee_member_id !== open.state.memberId) throw new DomainError(403, "TASK_NOT_ASSIGNED");
        if (task.state !== "open") throw new DomainError(409, "TASK_NOT_OPEN");
        const seeder = await session(projectId, entry, "seed");
        const seeded = await seeder.member.seed(source, () => {}, { operationKey: key, category, taskId, attachmentOnly: true }, { torrent });
        seeder.seed = { versionId: seeded.version?.versionId, infoHash: seeded.infoHash };
        const readBack = await archivedReceipt(seeder.member, projectId, key, { taskId, category, sha256: seeded.sha256 });
        if (!readBack || readBack.version_id !== seeder.seed.versionId || readBack.member_id !== seeder.state.memberId) {
          throw new DomainError(409, "DELIVERY_RECORD_MISMATCH");
        }
        if (toHost) await seeder.member.storeOnHost(readBack.version_id, source, seeded);
        return deliveryResult(projectId, seeder.state, readBack, { seeding: true, replayed: false, storedOnHost: toHost });
      });
    },
    // A stored receipt answers without reading or seeding the file again.
    async receipt(input, operationKey) {
      return withProject(input, operationKey, async (projectId, key, entry) => {
        const open = await session(projectId, entry, "receipt");
        const found = await archivedReceipt(open.member, projectId, key, {
          taskId: input.task_id == null ? undefined : string(input.task_id, "task_id"),
          category: input.category == null ? undefined : string(input.category, "category", { max: 60 }),
          sha256: input.sha256 == null ? undefined : string(input.sha256, "sha256", { max: 64 }).toLowerCase(),
        });
        return found ? { found: true, result: { project_id: projectId, version: found, read_back: "host_record" } } : { found: false };
      });
    },
    close() {
      closing ??= Promise.allSettled(pending.values()).then(async () => {
        const open = [...pools.values()].flat();
        pools.clear();
        await Promise.allSettled(open.map((item) => item.member.close()));
      });
      return closing;
    },
  };
}
