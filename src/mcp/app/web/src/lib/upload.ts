import { useEffect, useState } from 'react';
import { ApiError, api, sha256Hex } from '../api/client';
import type { FileVersion, Upload } from '../api/types';
import type { DeliverySelection } from '../components/DeliveryFileInput';
import { fileSize } from './format';
import { normalizeCategory } from './category';
import { magnetInfo } from './transfer';
import { t } from '../i18n';

// 三步上传：声明名称、类别、大小和 SHA-256 → 写入字节 → 确认生成不可变版本。
// 磁力登记没有字节：声明后直接提交，版本记录私有 info hash 与项目 tracker。
type UploadTarget = { fileId: string; baseVersionId: string | null };

/** 部署实际接受的上传上限；前端只展示和遵守它，不写死数值。 */
export interface UploadLimit {
  max_upload_bytes: number;
  max_upload_source: string;
}

let cached: Promise<UploadLimit | null> | null = null;

export function uploadLimit(): Promise<UploadLimit | null> {
  cached ??= api<UploadLimit>('GET', '/limits')
    .then((limit) => Number.isSafeInteger(limit?.max_upload_bytes) && limit.max_upload_bytes > 0 ? limit : null)
    .catch((cause) => {
      // Some compatible upstreams enforce their own limit on the upload endpoints.
      if (cause instanceof ApiError && (cause.status === 404 || cause.status === 501)) return null;
      cached = null;
      throw cause;
    });
  return cached;
}

export function useUploadLimit(): UploadLimit | null {
  const [limit, setLimit] = useState<UploadLimit | null>(null);
  useEffect(() => {
    let alive = true;
    uploadLimit().then((value) => { if (alive) setLimit(value); }).catch(() => { if (alive) setLimit(null); });
    return () => { alive = false; };
  }, []);
  return limit;
}

export function uploadLimitHint(limit: UploadLimit | null): string | undefined {
  return limit ? t('单个文件不超过 {size}（部署上限）。', { size: fileSize(limit.max_upload_bytes) }) : undefined;
}

export function resolvedCategory(value: string) {
  const result = normalizeCategory(value);
  if (result.error) throw new Error(result.error);
  return result.name;
}

export async function uploadSelection(
  projectId: string,
  taskId: string | null | undefined,
  selection: DeliverySelection,
  category: string,
  target?: UploadTarget,
): Promise<FileVersion> {
  const id = encodeURIComponent(projectId);
  const normalized = resolvedCategory(category);
  const binding = taskId ? { task_id: taskId } : {};
  if (selection.mode === 'magnet') {
    const info = magnetInfo(selection.magnet);
    if (info.error === 'public-tracker') throw new Error(t('不能使用公共 tracker；请使用本项目私网的 neral:// 磁力链接。'));
    if (info.error) throw new Error(t('磁力链接需要且只能包含一个 v1 info hash 和一个 neral:// tracker，不能带 DHT 等来源。'));
    const name = selection.name.trim() || info.name || '';
    if (!name) throw new Error(t('请填写磁力链接对应的原文件名。'));
    const upload = await api<Upload>('POST', `/projects/${id}/uploads`, {
      body: { mode: 'magnet', magnet: selection.magnet.trim(), name, category: normalized, ...binding, ...(target?.fileId ? { file_id: target.fileId, base_version_id: target.baseVersionId ?? undefined } : {}) },
    });
    return api<FileVersion>('POST', `/projects/${id}/uploads/${encodeURIComponent(upload.upload_id)}/commit`);
  }
  const file = selection.file;
  if (!file.size) throw new Error(t('请选择非空文件。'));
  const limit = await uploadLimit();
  if (limit && file.size > limit.max_upload_bytes) {
    throw new Error(t('文件超过部署上限 {size}，请选择较小的文件。', { size: fileSize(limit.max_upload_bytes) }));
  }
  const sha256 = await sha256Hex(file);
  const upload = await api<Upload>('POST', `/projects/${id}/uploads`, {
    body: {
      name: file.name, category: normalized, size_bytes: file.size, sha256, mode: selection.mode,
      ...binding, ...(target?.fileId ? { file_id: target.fileId, base_version_id: target.baseVersionId ?? undefined } : {}),
    },
  });
  await api<void>('PUT', `/projects/${id}/uploads/${encodeURIComponent(upload.upload_id)}/content`, { body: file, noKey: true });
  return api<FileVersion>('POST', `/projects/${id}/uploads/${encodeURIComponent(upload.upload_id)}/commit`);
}

export async function uploadFile(projectId: string, file: File, category: string, target?: UploadTarget): Promise<FileVersion> {
  return uploadSelection(projectId, null, { mode: 'file', file, name: file.name }, category, target);
}

// The demo file API does not return draft task links. A formal submission always uses the server's task endpoint.
const draftTaskLinks = new Map<string, string>();
const uploadTaskKey = (projectId: string, versionId: string) => 'neral.upload-task.' + JSON.stringify([projectId, versionId]);

export function uploadedFileTask(projectId: string, file: FileVersion) {
  if (file.task_id) return file.task_id;
  const key = uploadTaskKey(projectId, file.version_id);
  try {
    return localStorage.getItem(key) ?? draftTaskLinks.get(key);
  } catch {
    return draftTaskLinks.get(key);
  }
}

export async function uploadTaskFile(projectId: string, taskId: string, selection: DeliverySelection, category: string, target?: UploadTarget) {
  const version = await uploadSelection(projectId, taskId, selection, category, target);
  const key = uploadTaskKey(projectId, version.version_id);
  try {
    localStorage.setItem(key, taskId);
  } catch {
    draftTaskLinks.set(key, taskId);
  }
  return version;
}
