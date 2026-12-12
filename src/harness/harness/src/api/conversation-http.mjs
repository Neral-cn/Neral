import { ERROR_CODES, HarnessError, isNonEmptyString } from '../domain/types.mjs';
import { decodePathSegment, readIdempotencyKey, readJsonObject, sendHarnessError, sendJson } from './run-http-server.mjs';

const path = /^\/api\/v1\/projects\/([^/]+)\/conversation$/;
const invalid = () => new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid conversation message');
const bounded = (value, limit, allowEmpty = false) =>
  typeof value === 'string' && value.length <= limit && (allowEmpty || value.trim().length > 0);

function cleanBrowser(browser) {
  if (!['github', 'page'].includes(browser?.kind) || !['ok', 'failed', 'empty', 'disabled'].includes(browser.status) ||
      !bounded(browser.request, 4000) || (browser.details !== undefined && !bounded(browser.details, 2000, true))) throw invalid();
  const { kind, status, request, details } = browser;
  return { kind, status, request, ...(details !== undefined ? { details } : {}) };
}

function cleanAction(action) {
  if (!bounded(action?.type, 80, true) || !bounded(action.summary, 4000)) throw invalid();
  const { type, summary, file } = action;
  if (file === undefined) return { type, summary };
  if (!bounded(file?.name, 255) || (file.version_id !== undefined && !bounded(file.version_id, 160))) throw invalid();
  const { name, version_id } = file;
  return { type, summary, file: { name, ...(version_id !== undefined ? { version_id } : {}) } };
}

function cleanMessage(body) {
  const { role, text, actions, browser, activity } = body;
  if (!['user', 'assistant'].includes(role) || !bounded(text, 24_000, role === 'assistant') ||
      Object.keys(body).some(key => !['role', 'text', 'actions', 'browser', 'activity'].includes(key))) throw invalid();
  if (role === 'user' && (actions !== undefined || browser !== undefined || activity !== undefined)) throw invalid();
  if (actions !== undefined && (!Array.isArray(actions) || actions.length > 16)) throw invalid();
  if (activity !== undefined && (!Number.isInteger(activity?.duration_ms) || activity.duration_ms < 0 || activity.duration_ms > 600_000 ||
      !Array.isArray(activity.stages) || activity.stages.length > 6 ||
      !activity.stages.every(stage => ['prepare', 'model', 'browse', 'apply', 'write', 'plugin'].includes(stage)))) throw invalid();
  return {
    role, text,
    ...(actions?.length ? { actions: actions.map(cleanAction) } : {}),
    ...(browser !== undefined ? { browser: cleanBrowser(browser) } : {}),
    ...(activity !== undefined ? { activity: { duration_ms: activity.duration_ms, stages: activity.stages } } : {}),
  };
}

export function createConversationHttpHandler({ conversations, identityValidator }) {
  return async (req, res) => {
    const match = path.exec(new URL(req.url, 'http://localhost').pathname);
    if (!match || !['GET', 'POST'].includes(req.method)) return false;
    try {
      const identity = await identityValidator.authenticate(req.headers.authorization, req, res);
      if (!identity) throw new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Missing or invalid credential');
      const project = decodePathSegment(match[1]);
      if (identity.subject_type !== 'user' || !isNonEmptyString(identity.subject_id) ||
          await identityValidator.authorizeProject(identity, project) === false) {
        throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Conversation access denied');
      }
      if (req.method === 'GET') {
        sendJson(res, 200, { items: await conversations.latest(project, identity.subject_id) });
      } else {
        const id = readIdempotencyKey(req);
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw invalid();
        const message = cleanMessage(await readJsonObject(req, { maxBytes: 128 * 1024 }));
        sendJson(res, 201, await conversations.append(project, identity.subject_id, id, message));
      }
    } catch (error) {
      if (!res.headersSent) sendHarnessError(res, error);
      else res.end();
    }
    return true;
  };
}
