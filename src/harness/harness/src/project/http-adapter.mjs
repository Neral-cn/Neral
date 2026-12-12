import { RunError } from '../domain/run.mjs';
import { createProjectHttpClient } from './port.mjs';

const enc = encodeURIComponent;
const projectPath = id => '/api/v1/projects/' + enc(id);
const taskPath = ({ project_id, task_id }) => projectPath(project_id) + '/tasks/' + enc(task_id);
const uploadPath = (ctx, id) => projectPath(ctx.input.project_id) + '/uploads/' + enc(id);
const leaseBody = ({ input, lease }) => ({ task_rev: input.task_rev, lease_id: lease?.lease_id, fence: lease?.fence });

function definitiveError(code, status) {
  return Object.assign(new RunError(code, status), { definitive: true });
}

const writeErrorCodes = new Map([
  ['STALE_REV', 'project_assignment_changed'], ['LEASE_EXPIRED', 'project_lease_lost'],
  ['KEY_REUSED', 'operation_conflict'], ['ALREADY_CLAIMED', 'project_lease_lost'],
]);

async function mapWriteErrors(operation) {
  try {
    return await operation;
  } catch (error) {
    const code = writeErrorCodes.get(error.projectCode ?? error.code);
    if (code) throw definitiveError(code, error.status);
    throw error;
  }
}

function parseDeadline(deadline) {
  if (typeof deadline !== 'string') return undefined;
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(deadline) ? deadline + 'T23:59:59.999Z' : deadline);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function requestOptions(ctx) {
  const control = {
    run_id: ctx.runId, task_id: ctx.input.task_id, dispatch_key: ctx.input.dispatch_key, task_rev: ctx.input.task_rev,
    worker_fence: ctx.workerFence, agent_id: ctx.input.agent_id, owner_id: ctx.input.owner_id,
    lease_id: ctx.lease?.lease_id, lease_fence: ctx.lease?.fence, signature: ctx.signature,
  };
  return {
    idempotencyKey: ctx.operationKey, signal: ctx.signal,
    headers: { 'X-Harness-Context': Buffer.from(JSON.stringify(control)).toString('base64url') },
  };
}

export function createHttpProjectAdapter({ baseUrl, serviceToken, grants, defaultRouteId, fetchImpl = globalThis.fetch }) {
  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new TypeError('Invalid project service URL');
  }
  const client = createProjectHttpClient({ baseUrl, serviceToken, fetchImpl });
  const control = ctx => taskPath(ctx.input) + '/harness-control';
  const post = (ctx, path, body) => client.json(path, { ...requestOptions(ctx), method: 'POST', body, requireKey: true });
  const canRead = (projectId, agentId) => Array.isArray(grants[projectId]) && grants[projectId].includes(agentId);
  const requireGrant = input => {
    if (!canRead(input.project_id, input.agent_id)) throw definitiveError('project_assignment_changed', 403);
  };

  return {
    replaySafe: { putArtifact: true },
    listProjects: () => Object.keys(grants),
    async ready() {
      const capabilities = await client.json('/api/v1/harness-capabilities');
      return capabilities?.runtime_control === 1;
    },
    async listReady(projectId, { cursor, limit } = {}) {
      const query = new URLSearchParams({ state: 'ready' });
      if (cursor != null) query.set('cursor', cursor);
      if (limit != null) query.set('limit', String(limit));
      const page = await client.json(projectPath(projectId) + '/tasks?' + query);
      return {
        nextCursor: page.next_cursor,
        items: page.items.filter(task => task.executor === 'harness' && canRead(projectId, task.agent_id)).map(task => ({
          ...task, task_id: task.id, route_id: task.route_id ?? defaultRouteId,
          dispatch_key: task.dispatch_key ?? (Number.isSafeInteger(task.attempt_no) ? task.id + ':' + task.task_rev + ':' + task.attempt_no : undefined),
          input_manifest: task.input_manifest ?? task.input_version_ids.map(version_id => ({ version_id, project_id: task.project_id })),
          dependencies_satisfied: task.state === 'ready',
          assignment_valid: Boolean(task.owner_id),
          deadline: parseDeadline(task.deadline),
          policy: {
            route_policy: task.route_policy ?? 'internal_only', data_classification: task.data_classification,
            allowed_tools: task.allowed_tools, approval_mode: task.approval_mode,
            approval_required_tools: task.approval_required_tools,
          },
        })),
      };
    },
    async inspect(ctx) {
      requireGrant(ctx.input);
      try {
        await client.json(control(ctx) + '/assignment', requestOptions(ctx));
      } catch (error) {
        if ([404, 409].includes(error.status)) throw definitiveError('project_assignment_changed', error.status);
        throw error;
      }
    },
    claim(ctx) {
      requireGrant(ctx.input);
      return mapWriteErrors(post(ctx, taskPath(ctx.input) + '/claims', { task_rev: ctx.input.task_rev }));
    },
    heartbeat(ctx) {
      requireGrant(ctx.input);
      return mapWriteErrors(post(ctx, taskPath(ctx.input) + '/heartbeat', leaseBody(ctx)));
    },
    async validate(ctx) {
      requireGrant(ctx.input);
      try {
        await client.json(control(ctx) + '/lease', requestOptions(ctx));
      } catch (error) {
        if ([404, 409].includes(error.status)) {
          const code = (error.projectCode ?? error.code) === 'STALE_REV' || error.projectCode === 'project_assignment_changed'
            ? 'project_assignment_changed' : 'project_lease_lost';
          throw definitiveError(code, error.status);
        }
        throw error;
      }
    },
    async readVersion(ctx, versionId) {
      await this.validate(ctx);
      const path = projectPath(ctx.input.project_id) + '/file-versions/' + enc(versionId) + '/content';
      const manifest = ctx.input.input_manifest;
      try {
        const version = await client.readVersion(path, versionId, manifest.map(v => v.version_id), {
          ...requestOptions(ctx), expectedSha256: manifest.find(v => v.version_id === versionId)?.sha256,
        });
        if (version.version_id !== versionId) throw new RunError('invalid_version_receipt', 502);
        return version.content;
      } catch (error) {
        if (error.code === 'CHECKSUM_MISMATCH') throw new RunError('version_digest_mismatch', 502);
        throw error;
      }
    },
    beginUpload(ctx, { name, size, sha256 }) {
      requireGrant(ctx.input);
      return post(ctx, projectPath(ctx.input.project_id) + '/uploads', { name, category: 'report', size_bytes: size, sha256 });
    },
    async putArtifact(ctx, { upload_id, bytes, sha256 }) {
      requireGrant(ctx.input);
      const options = requestOptions(ctx);
      try {
        const response = await client.request(uploadPath(ctx, upload_id) + '/content', {
          ...options, method: 'PUT', rawBody: Buffer.from(bytes, 'base64'),
          headers: { ...options.headers, 'Content-Type': 'application/octet-stream' },
        });
        await response.body?.cancel();
        return { sha256 };
      } catch (error) {
        if (error.status === 404) throw definitiveError('upload_not_found', 404);
        throw error;
      }
    },
    async confirmVersion(ctx, { upload_id }) {
      requireGrant(ctx.input);
      try {
        return await post(ctx, uploadPath(ctx, upload_id) + '/commit');
      } catch (error) {
        if (error.status === 404) throw definitiveError('upload_not_found', 404);
        throw error;
      }
    },
    async submit(ctx, { summary, file_version_ids }) {
      requireGrant(ctx.input);
      const response = await mapWriteErrors(post(ctx, taskPath(ctx.input) + '/submissions',
        { ...leaseBody(ctx), summary, file_version_ids }));
      if (response.task_id !== ctx.input.task_id || response.task_rev !== ctx.input.task_rev || response.state !== 'in_review') {
        throw new RunError('invalid_submission_receipt', 502);
      }
      return { submission_id: response.id, file_version_ids };
    },
    async reportBlocked(ctx, { reason, code }) {
      requireGrant(ctx.input);
      const response = await client.request(control(ctx) + '/blocked', {
        ...requestOptions(ctx), method: 'POST', body: { ...leaseBody(ctx), reason, code },
        requireKey: true, allowStatuses: [404],
      });
      await response.body?.cancel();
      return { reported: response.ok };
    },
    async lookupReceipt(ctx, operation) {
      requireGrant(ctx.input);
      const options = requestOptions(ctx);
      const path = control(ctx) + '/receipts/' + enc(ctx.operationKey) + '?operation=' + enc(operation);
      const response = await client.request(path, { ...options, idempotencyKey: undefined, allowStatuses: [404, 501] });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: 'unknown' };
      }
      const value = await client.parseJson(response);
      if (value?.status === 'found' && value.receipt && typeof value.receipt === 'object') return value;
      return { status: value?.status === 'absent' ? 'absent' : 'unknown' };
    },
    revoke(ctx) {
      requireGrant(ctx.input);
      return post(ctx, control(ctx) + '/revoke');
    },
  };
}
