import { createHash, timingSafeEqual } from 'node:crypto';
import { readJsonObject, sendHarnessError, sendJson } from '../api/run-http-server.mjs';
import { RunError } from '../domain/run.mjs';
import { ERROR_CODES, HarnessError } from '../domain/types.mjs';
import { createProjectHttpClient } from './port.mjs';

const prefix = '/api/internal/harness/';
const digest = value => createHash('sha256').update(value).digest();
const operations = ['inspect', 'claim', 'heartbeat', 'validate', 'readVersion', 'lookupReceipt',
  'beginUpload', 'putArtifact', 'confirmVersion', 'submit', 'revoke', 'reportBlocked'];

export function createDemoPortHandler(port, { token, projectIds, agentIds }) {
  const tokenDigest = token && digest('Bearer ' + token);
  const canAccess = input => projectIds.includes(input?.project_id) && agentIds.includes(input?.agent_id);
  return async (req, res, url) => {
    if (!url.pathname.startsWith(prefix)) return false;
    try {
      if (!tokenDigest || !timingSafeEqual(tokenDigest, digest(req.headers.authorization ?? ''))) {
        throw new HarnessError(ERROR_CODES.UNAUTHORIZED);
      }
      const name = url.pathname.slice(prefix.length);
      if (req.method !== 'POST' || !['listProjects', 'listReady', ...operations].includes(name)) {
        throw new HarnessError(ERROR_CODES.NOT_FOUND);
      }
      const { projectId, cursor, limit = 100, ctx, value } = await readJsonObject(req);
      if (name === 'listProjects') {
        sendJson(res, 200, (await port.listProjects()).filter(id => projectIds.includes(id)));
      } else if (name === 'listReady') {
        if (!projectIds.includes(projectId)) throw new HarnessError(ERROR_CODES.FORBIDDEN);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HarnessError(ERROR_CODES.VALIDATION_ERROR);
        const result = await port.listReady(projectId, { cursor, limit });
        result.items = result.items.filter(canAccess);
        sendJson(res, 200, result);
      } else {
        if (!canAccess(ctx?.input)) throw new HarnessError(ERROR_CODES.FORBIDDEN);
        const input = ctx.input;
        if (![input.task_id, input.dispatch_key].every(id => typeof id === 'string' && /^[a-z0-9:_-]{1,128}$/i.test(id) &&
          !Object.hasOwn(Object.prototype, id)) ||
          (ctx.operationKey !== undefined && !/^[a-f0-9]{64}$/.test(ctx.operationKey))) {
          throw new HarnessError(ERROR_CODES.VALIDATION_ERROR);
        }
        if (!['inspect', 'validate', 'readVersion'].includes(name) &&
            (!ctx.operationKey || !/^[a-f0-9]{64}$/.test(ctx.signature ?? ''))) {
          throw new HarnessError(ERROR_CODES.VALIDATION_ERROR);
        }
        port.authorizeContext(ctx);
        if (typeof port[name] !== 'function') throw new HarnessError(ERROR_CODES.NOT_FOUND);
        const result = await port[name](ctx, value);
        sendJson(res, 200, name === 'readVersion' ? { bytes: Buffer.from(result).toString('base64') } : result ?? {});
      }
    } catch (error) {
      if (error instanceof RunError) {
        sendJson(res, error.status, { code: error.code, details: { code: error.code, definitive: error.definitive === true } });
      } else {
        sendHarnessError(res, error);
      }
    }
    return true;
  };
}

export function createDemoProjectAdapter({ baseUrl, serviceToken, fetchImpl = globalThis.fetch }) {
  const client = createProjectHttpClient({ baseUrl, serviceToken, fetchImpl });
  async function post(name, body, signal) {
    try {
      return await client.json(prefix + name, { method: 'POST', body, signal });
    } catch (error) {
      if (error.projectCode) throw Object.assign(new RunError(error.projectCode, error.status), {
        definitive: error.definitive === true,
      });
      if (name === 'reportBlocked' && error.status === 404) return { reported: false };
      throw error;
    }
  }
  const invoke = (name, ctx, value) => {
    const { signal, ...snapshot } = ctx;
    return post(name, { ctx: snapshot, value }, signal);
  };
  return {
    replaySafe: Object.fromEntries(operations.filter(name => name !== 'readVersion').map(name => [name, true])),
    listProjects: () => post('listProjects', {}),
    listReady: (projectId, page) => post('listReady', { projectId, ...page }),
    ...Object.fromEntries(operations.map(name => [name, (ctx, value) => invoke(name, ctx, value)])),
    async readVersion(ctx, versionId) {
      return Buffer.from((await invoke('readVersion', ctx, versionId)).bytes, 'base64');
    },
  };
}
