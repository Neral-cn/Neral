import { api, newKey, sha256Hex } from '../api/client';
import type { FileVersion, Upload } from '../api/types';
import { isTerminalWriteError } from './idempotency';

interface UploadAttempt {
  signature: string;
  sha256: string;
  initKey: string;
  commitKey: string;
  upload_id?: string;
  expires_at?: string;
  contentWritten?: boolean;
}

export interface UploadResume {
  current?: UploadAttempt;
}

// 三步上传：声明名称、类别、大小和 SHA-256 → 写入字节 → 确认生成不可变版本。
export async function uploadFile(
  projectId: string, file: File, category: string,
  target?: { fileId: string; baseVersionId: string | null }, resume?: UploadResume,
): Promise<FileVersion> {
  if (file.size > 100 * 1024 * 1024) throw new Error('文件超过 100 MiB，请选择较小的文件。');
  const id = encodeURIComponent(projectId);
  const sha256 = await sha256Hex(file);
  const body = { name: file.name, category, size_bytes: file.size, sha256, file_id: target?.fileId, base_version_id: target?.baseVersionId ?? undefined };
  const signature = JSON.stringify([projectId, body]);
  let attempt = resume?.current;
  if (!attempt || attempt.signature !== signature || (attempt.expires_at && !(Date.parse(attempt.expires_at) > Date.now()))) {
    attempt = { signature, sha256, initKey: newKey(), commitKey: newKey() };
    if (resume) resume.current = attempt;
  }

  const uploads = `/projects/${id}/uploads`;
  try {
    if (!attempt.upload_id) {
      const upload = await api<Upload>('POST', uploads, { body, key: attempt.initKey });
      attempt.upload_id = upload.upload_id;
      attempt.expires_at = upload.expires_at;
    }
    const path = `${uploads}/${encodeURIComponent(attempt.upload_id)}`;
    if (!attempt.contentWritten) {
      await api<void>('PUT', `${path}/content`, { body: file, noKey: true });
      attempt.contentWritten = true;
    }
    const version = await api<FileVersion>('POST', `${path}/commit`, { key: attempt.commitKey });
    if (resume?.current === attempt) resume.current = undefined;
    return version;
  } catch (cause) {
    if (resume?.current === attempt && isTerminalWriteError(cause)) resume.current = undefined;
    throw cause;
  }
}
