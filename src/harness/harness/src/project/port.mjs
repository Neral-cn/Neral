import { ERROR_CODES, HarnessError, isNonEmptyString, sha256Hex } from '../domain/types.mjs';

const conflictCodes = new Set([
  'ALREADY_CLAIMED', 'STALE_REV', 'STALE_STEP', 'KEY_REUSED', 'EDIT_CONFLICT', 'CONFLICT',
]);

const controlCodes = new Set([
  'STALE_REV', 'LEASE_EXPIRED', 'KEY_REUSED', 'ALREADY_CLAIMED',
  'project_not_found', 'task_not_found', 'project_assignment_changed', 'project_lease_lost',
  'assignment_denied', 'assignment_missing', 'operation_conflict', 'version_denied', 'version_not_found',
  'version_digest_mismatch', 'upload_not_found', 'upload_digest_mismatch', 'upload_not_complete',
]);

const safeMessages = {
  UNAUTHORIZED: 'Access denied', FORBIDDEN: 'Access denied', NOT_FOUND: 'Resource not found',
  RATE_LIMITED: 'Rate limited', VALIDATION_ERROR: 'Validation error',
  CHECKSUM_MISMATCH: 'Checksum mismatch', UPSTREAM_UNAVAILABLE: 'Project service unavailable',
};

export function normalizeHttpError(status, payload) {
  const upstreamCode = payload?.code;
  let code;
  switch (status) {
    case 401: code = 'UNAUTHORIZED'; break;
    case 403: code = 'FORBIDDEN'; break;
    case 404: code = 'NOT_FOUND'; break;
    case 409: code = conflictCodes.has(upstreamCode) ? upstreamCode : 'CONFLICT'; break;
    case 422: code = upstreamCode === 'CHECKSUM_MISMATCH' ? upstreamCode : 'VALIDATION_ERROR'; break;
    case 429: code = 'RATE_LIMITED'; break;
    default:
      if (status >= 500) {
        code = upstreamCode === 'UPSTREAM_UNAVAILABLE' ||
          (status !== 500 && upstreamCode !== 'INTERNAL_ERROR')
          ? 'UPSTREAM_UNAVAILABLE' : 'INTERNAL_ERROR';
      } else {
        code = status >= 400 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
      }
  }
  const message = safeMessages[code] ?? (status === 409 ? 'Conflict' : 'Project service request failed');
  const error = new HarnessError(ERROR_CODES[code], message, {
    status, retryable: code === 'UPSTREAM_UNAVAILABLE' || code === 'RATE_LIMITED',
  });
  if (controlCodes.has(upstreamCode)) error.projectCode = upstreamCode;
  return error;
}

function decodeHeader(value) {
  if (value == null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function createProjectHttpClient({ baseUrl, serviceToken, fetchImpl }) {
  const base = baseUrl.replace(/\/+$/, '');

  async function request(path, {
    method = 'GET', body, rawBody, headers = {}, idempotencyKey, requireKey = false,
    allowStatuses = [], signal = AbortSignal.timeout(10_000),
  } = {}) {
    if ((requireKey || idempotencyKey !== undefined) &&
        (!isNonEmptyString(idempotencyKey) || idempotencyKey.trim() !== idempotencyKey ||
          /[^\x20-\x7e]/.test(idempotencyKey))) {
      throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'A valid Idempotency-Key is required');
    }
    const requestHeaders = { ...headers, Authorization: `Bearer ${serviceToken}` };
    if (idempotencyKey !== undefined) requestHeaders['Idempotency-Key'] = idempotencyKey;
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: requestHeaders,
        body: body === undefined ? rawBody : JSON.stringify(body),
        redirect: 'error',
        signal,
      });
    } catch (cause) {
      signal.throwIfAborted();
      throw new HarnessError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'Project service request failed', { cause });
    }
    if (!response.ok && !allowStatuses.includes(response.status)) {
      const payload = await response.json().catch(() => null);
      const error = normalizeHttpError(response.status, payload);
      if (response.status >= 400 && response.status < 500 && response.status !== 408) error.definitive = true;
      const retryAfter = response.headers?.get('Retry-After');
      if (retryAfter) {
        const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(delay)) error.retryAfterMs = Math.max(0, delay);
      }
      throw error;
    }
    return response;
  }

  async function parseJson(response) {
    try {
      return await response.json();
    } catch (cause) {
      throw new HarnessError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'Invalid project service JSON response', { cause });
    }
  }

  return {
    request,
    parseJson,
    async json(path, options) {
      return parseJson(await request(path, options));
    },
    async readVersion(path, versionId, allowedVersionIds, { demoJson = false, expectedSha256, ...options } = {}) {
      if (allowedVersionIds !== undefined &&
          !(Array.isArray(allowedVersionIds) && allowedVersionIds.includes(versionId))) {
        throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Version is outside the run manifest');
      }
      const response = await request(path, options);
      const header = (name) => response.headers.get(name);
      const json = demoJson && /^application\/(?:[\w.+-]+\+)?json\b/i.test(header('Content-Type') ?? '');
      const metadata = json ? await parseJson(response) : {};
      const parts = [];
      let size = 0;
      if (!json && response.body) {
        for await (const part of response.body) {
          size += part.byteLength;
          if (size > 4 * 1024 * 1024) throw new HarnessError(ERROR_CODES.OUTPUT_TOO_LARGE, 'Project input exceeds byte limit');
          parts.push(part);
        }
      }
      const content = json
        ? Buffer.from(metadata.content_base64 ?? metadata.content?.data ?? metadata.content ?? '',
          metadata.content_base64 != null ? 'base64' : 'utf8')
        : Buffer.concat(parts);
      const sha256 = sha256Hex(content);
      for (const expected of [expectedSha256 ?? header('X-File-Sha256'), metadata.sha256]) {
        if (expected != null && sha256 !== String(expected).trim().toLowerCase()) {
          throw new HarnessError(ERROR_CODES.CHECKSUM_MISMATCH, 'File version SHA-256 does not match downloaded bytes');
        }
      }
      const versionNo = metadata.version_no ?? header('X-File-Version-No');
      return {
        version_id: metadata.version_id ?? header('X-File-Version-Id') ?? versionId,
        file_id: metadata.file_id ?? header('X-File-Id'),
        name: metadata.name ?? decodeHeader(header('X-File-Name')),
        category: metadata.category ?? decodeHeader(header('X-File-Category')),
        version_no: versionNo == null ? null : Number(versionNo),
        sha256,
        size: content.length,
        content,
      };
    },
  };
}
