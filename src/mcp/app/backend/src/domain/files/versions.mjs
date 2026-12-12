import { randomUUID } from "node:crypto";
import { DomainError, integer, object, requireValue, string } from "../values.mjs";

export function registerVersion(ctx, task, input, resolvedMetadata) {
  object(input, "delivery");
  const taskId = task?.task_id ?? null;
  const metadata = object(resolvedMetadata ?? validateProof(ctx, taskId, input), "validated_metadata");
  const name = string(metadata.name, "name", { max: 255 });
  const mediaType = string(metadata.media_type, "media_type", { max: 150 });
  const size = integer(metadata.size_bytes, "size_bytes");
  const hash = string(metadata.info_hash, "info_hash").toLowerCase();
  requireValue(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash), "info_hash");
  const reference = string(metadata.seed_metadata_ref, "seed_metadata_ref", { max: 2000 });
  const category = metadata.category == null ? "" : string(metadata.category, "category", { max: 60 });
  const fileId = input.file_id == null ? randomUUID() : string(input.file_id, "file_id");

  if (input.file_id != null) {
    const file = ctx.get("SELECT owner_member_id FROM files WHERE project_id = ? AND file_id = ?", ctx.projectId, fileId);
    if (!file) throw new DomainError(404, "FILE_NOT_FOUND");
    if (file.owner_member_id !== ctx.memberId && !(ctx.role === "owner" && taskId)) {
      throw new DomainError(403, "FORBIDDEN");
    }
  } else {
    ctx.run("INSERT INTO files VALUES (?, ?, ?, ?)", ctx.projectId, fileId, ctx.memberId, ctx.now);
  }

  const { next } = ctx.get(`SELECT COALESCE(MAX(version_number), 0) + 1 AS next
    FROM file_versions WHERE project_id = ? AND file_id = ?`, ctx.projectId, fileId);
  const id = randomUUID();
  ctx.run(`INSERT INTO file_versions (
    project_id, file_id, version_id, version_number, task_id, member_id, name, media_type,
    size_bytes, info_hash, seed_metadata_ref, created_at, category
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ctx.projectId, fileId, id, next,
  taskId, ctx.memberId, name, mediaType, size, hash, reference, ctx.now, category);
  ctx.fileAdapter.persistVersion?.(ctx, id, metadata);
  ctx.emit("file.version_registered", { file_id: fileId, version_id: id, task_id: taskId });
  return { file_id: fileId, version_id: id, version_number: next };
}

function validateProof(ctx, taskId, input) {
  const proof = string(input.registration_proof, "registration_proof", { max: 12000 });
  if (!ctx.fileAdapter?.validateRegistration) throw new DomainError(503, "FILE_PROVIDER_UNAVAILABLE");
  return ctx.fileAdapter.validateRegistration({
    project_id: ctx.projectId, task_id: taskId, member_id: ctx.memberId, registration_proof: proof,
  });
}

export function registerFileReference(ctx, task, input) {
  if (!ctx.fileAdapter?.resolveReference) throw new DomainError(503, "FILE_PROVIDER_UNAVAILABLE");
  const category = string(input.category, "category", { max: 60 });
  const metadata = ctx.fileAdapter.resolveReference(ctx.projectId, input);
  const base = input.base_version_id ? fileVersion(ctx, string(input.base_version_id, "base_version_id")) : null;
  if (base) {
    requireValue(base.task_id === (task?.task_id ?? null) && base.category === category,
      "base_version_id", "VERSION_METADATA_CONFLICT");
    const { latest } = ctx.get("SELECT MAX(version_number) AS latest FROM file_versions WHERE project_id = ? AND file_id = ?",
      ctx.projectId, base.file_id);
    if (latest !== base.version_number) throw new DomainError(409, "STALE_FILE_VERSION");
  }
  return registerVersion(ctx, task, { file_id: base?.file_id }, { ...metadata, category });
}

export function fileVersion(ctx, versionId) {
  const version = ctx.get("SELECT * FROM file_versions WHERE project_id = ? AND version_id = ?", ctx.projectId, versionId);
  if (!version) throw new DomainError(404, "VERSION_NOT_FOUND");
  return version;
}

export function listFileVersions(ctx) {
  return ctx.all(`SELECT f.file_id, v.version_id, v.version_number, v.task_id, t.title AS task_title,
    v.member_id, m.display_name AS member_name, v.name, v.media_type, v.size_bytes, v.info_hash, v.created_at, v.category,
    n.sha256 AS sha256
    FROM files f JOIN file_versions v USING (project_id, file_id)
    LEFT JOIN tasks t USING (project_id, task_id)
    JOIN project_members m USING (project_id, member_id)
    LEFT JOIN network_versions n USING (project_id, version_id)
    WHERE v.project_id = ? ORDER BY f.created_at DESC, f.file_id, v.version_number DESC`, ctx.projectId);
}
