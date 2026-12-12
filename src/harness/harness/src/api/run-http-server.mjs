import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { RunError } from '../domain/run.mjs';
import { ERROR_CODES, HarnessError, isNonEmptyString } from '../domain/types.mjs';
import { createSafeLogRecord, redactObject } from '../security/redaction.mjs';

export function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

export function sendHarnessError(res, cause, requestId = randomUUID()) {
  const runCodes = { run_not_found: 'NOT_FOUND', step_conflict: 'STALE_STEP',
    invalid_resume: 'VALIDATION_ERROR', idempotency_conflict: 'KEY_REUSED' };
  const error = cause instanceof HarnessError ? cause :
    cause instanceof RunError && Object.hasOwn(runCodes, cause.code)
      ? new HarnessError(runCodes[cause.code])
      : new HarnessError(ERROR_CODES.INTERNAL_ERROR, 'Internal server error');
  sendJson(res, error.status, redactObject(error.toHttpPayload(requestId)));
}

export async function readJsonObject(req, { optional = false, maxBytes = 6 * 1024 * 1024 } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'JSON request is too large');
    }
    chunks.push(chunk);
  }
  if (optional && size === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Invalid syntax and invalid document shapes have the same status.
  }
  throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Expected a valid JSON object');
}

export function readIdempotencyKey(req, { required = true } = {}) {
  const key = req.headers['idempotency-key'];
  if (key === undefined && !required) return undefined;
  if (!isNonEmptyString(key) || req.headersDistinct?.['idempotency-key']?.length > 1) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'A single Idempotency-Key header is required');
  }
  return key;
}

export function validateResume(body) {
  const { expected_step, answer } = body;
  if (Object.keys(body).length !== 2 || !Number.isSafeInteger(expected_step) || expected_step < 0 || !isNonEmptyString(answer)) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'expected_step and a non-empty answer are required');
  }
}

export function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid encoded path parameter');
  }
}

const route = /^\/api\/v1\/projects\/([^/]+)\/runs(?:\/([^/]+)(?:\/(detail|resume|cancel))?)?$/;

export function createRunHttpHandler({ runService, identityValidator, authorizeRun, readinessCheck = () => ({ ok: true }), conversationHandler, onLog }) {
  return async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const match = route.exec(url.pathname);
    const action = match?.[3];
    const health = req.method === 'GET' && ['/healthz', '/readyz'].includes(url.pathname);
    if (!health && (!match || req.method !== (action === 'resume' || action === 'cancel' ? 'POST' : 'GET'))) {
      return conversationHandler ? conversationHandler(req, res) : false;
    }
    const startedAt = performance.now();
    let logProjectId;
    let logRunId;
    let logTaskId;
    const emitLog = (status, errorCode) => {
      if (!onLog || health) return;
      try {
        onLog(createSafeLogRecord({
          timestamp: new Date().toISOString(),
          stage: 'api_' + (action ?? (logRunId ? 'get' : 'list')),
          project_id: logProjectId,
          run_id: logRunId,
          task_id: logTaskId,
          status,
          ...(errorCode ? { error_code: errorCode } : {}),
          latency_ms: Math.round(performance.now() - startedAt),
        }));
      } catch {
        // Logging must never break HTTP responses.
      }
    };

    try {
      if (url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, status: 'alive' });
        return true;
      }
      if (url.pathname === '/readyz') {
        let readiness;
        try {
          readiness = await readinessCheck();
        } catch {
          readiness = { ok: false };
        }
        const checks = readiness?.checks ?? {};
        if (readiness?.ok === true || readiness === true) {
          sendJson(res, 200, { ok: true, status: 'ready', checks });
        } else {
          const error = new HarnessError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'Service is not ready');
          sendJson(res, 503, { ...error.toHttpPayload(), ok: false, status: 'not_ready', checks });
        }
        return true;
      }

      const [, projectSegment, runSegment] = match;
      const identity = await identityValidator.authenticate(req.headers.authorization, req, res);
      if (!identity) throw new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Missing or invalid credential');
      const projectId = decodePathSegment(projectSegment);
      logProjectId = projectId;
      const authorized = await identityValidator.authorizeProject(identity, projectId);
      if (authorized === false) throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Project access denied');

      if (runSegment === undefined) {
        const taskId = url.searchParams.get('task_id');
        if (!taskId) throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'task_id is required');
        logTaskId = taskId;
        const visible = [];
        if (authorizeRun) {
          for (const meta of await runService.listMeta(projectId, taskId)) {
            if (await authorizeRun(identity, meta, 'read', projectId)) visible.push(meta.run);
          }
        } else visible.push(...await runService.list(projectId, taskId));
        sendJson(res, 200, { items: visible });
        emitLog(200);
      } else {
        const runId = decodePathSegment(runSegment);
        logRunId = runId;
        const detail = action === 'detail' || authorizeRun ? await runService.detail(projectId, runId) : null;
        if (detail?.run?.task_id) logTaskId = detail.run.task_id;
        if (authorizeRun && !await authorizeRun(identity, detail, action ?? 'read', projectId)) {
          throw new HarnessError(ERROR_CODES.NOT_FOUND, 'Run not found');
        }
        if (action === 'detail') {
          sendJson(res, 200, detail);
          emitLog(200);
        } else if (action === 'resume' || action === 'cancel') {
          const idempotencyKey = readIdempotencyKey(req);
          const body = await readJsonObject(req, { optional: action === 'cancel' });
          const { subject_id: actorId } = identity;
          if (action === 'resume') {
            validateResume(body);
            const { expected_step, answer } = body;
            const resumed = await runService.resume(projectId, runId, { expected_step, answer, idempotencyKey, actorId });
            logTaskId = resumed.task_id;
            sendJson(res, 200, resumed);
            emitLog(200);
          } else {
            if (Object.keys(body).length) throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Cancel takes no body');
            const cancelled = await runService.cancel(projectId, runId, { idempotencyKey, actorId });
            logTaskId = cancelled.task_id;
            sendJson(res, 202, cancelled);
            emitLog(202);
          }
        } else {
          const run = detail?.run ?? await runService.get(projectId, runId);
          logTaskId = run.task_id;
          sendJson(res, 200, run);
          emitLog(200);
        }
      }
    } catch (error) {
      if (!res.headersSent) sendHarnessError(res, error);
      else res.end();
      emitLog(error instanceof HarnessError ? error.status : (error instanceof RunError ? error.status : 500), error?.code ?? 'INTERNAL_ERROR');
    }
    return true;
  };
}

export function createRunHttpServer(options) {
  const handleRequest = createRunHttpHandler(options);
  const server = http.createServer(async (req, res) => {
    try {
      if (!(await handleRequest(req, res))) {
        sendHarnessError(res, new HarnessError(ERROR_CODES.NOT_FOUND, 'Route not found'));
      }
    } catch (error) {
      if (!res.headersSent) sendHarnessError(res, error);
      else res.end();
    }
  });
  return {
    server,
    start(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        });
      });
    },
  };
}
