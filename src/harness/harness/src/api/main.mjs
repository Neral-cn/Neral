import { stat } from 'node:fs/promises';
import { createConfiguredProject, integer, openConfiguredStore, readConfig, secret } from '../config.mjs';
import { ERROR_CODES, HarnessError, isNonEmptyString } from '../domain/types.mjs';
import { RunService } from '../run-service.mjs';
import { createServiceIdentityValidator, credentialExpiry, hasProjectRole, hasProjectScope } from '../security/policy.mjs';
import { createSafeLogRecord } from '../security/redaction.mjs';
import { createRunHttpServer } from './run-http-server.mjs';
import { createConversationHttpHandler } from './conversation-http.mjs';

const emit = data => console.log(JSON.stringify(createSafeLogRecord(data)));

const unauthorized = () => new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Missing or invalid credential');
const stringArray = value => Array.isArray(value) && value.every(isNonEmptyString);
const optionalMap = (value, accepts) => value === undefined ||
  (value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(accepts));

function validGrant(entry) {
  return isNonEmptyString(entry?.subject_id) && ['user', 'service'].includes(entry.subject_type) &&
    stringArray(entry.project_ids) && (entry.scopes === undefined || stringArray(entry.scopes)) &&
    (entry.agent_ids === undefined || stringArray(entry.agent_ids)) &&
    (entry.roles === undefined || stringArray(entry.roles)) &&
    optionalMap(entry.project_roles, value => isNonEmptyString(value) || stringArray(value)) &&
    optionalMap(entry.project_scopes, stringArray) &&
    (entry.expires_at === undefined || Number.isFinite(credentialExpiry(entry.expires_at)));
}

function fileValidator(path) {
  let current;
  let loading;
  const version = info => [info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size].join(':');
  async function reload() {
    try {
      const before = version(await stat(path));
      if (current?.version === before) return current.validator;
      const grants = await readConfig(path);
      if (!Array.isArray(grants) || grants.some(entry => !validGrant(entry) || !/^\S+$/.test(entry.token ?? '') ||
          typeof entry.token !== 'string') || new Set(grants.map(entry => entry.token)).size !== grants.length ||
          version(await stat(path)) !== before) throw unauthorized();
      const validator = createServiceIdentityValidator(grants);
      current = { version: before, validator };
      return validator;
    } catch {
      current = undefined;
      throw unauthorized();
    }
  }
  return () => loading ??= reload().finally(() => { loading = undefined; });
}

async function configuredIdentityValidator(env) {
  const path = env.HARNESS_API_IDENTITIES_FILE;
  const endpoint = env.HARNESS_API_INTROSPECT_URL && new URL(env.HARNESS_API_INTROSPECT_URL);
  if (!path && !endpoint) throw new Error('An API credential source is required');
  const reload = path && fileValidator(path);
  const serviceToken = endpoint && await secret('HARNESS_SERVICE_TOKEN', env);
  if (endpoint && (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username ||
      endpoint.password || endpoint.hash || !serviceToken || /\s/.test(serviceToken))) {
    throw new Error('Invalid API introspection configuration');
  }
  const { authorizeProject } = createServiceIdentityValidator();
  return {
    authorizeProject,
    async authenticate(header) {
      const match = typeof header === 'string' && /^(?:Bearer[ \t]+)?(\S+)$/i.exec(header.trim());
      if (!match) throw unauthorized();
      const token = match[1];
      if (!endpoint) return (await reload()).authenticate(token);
      if (reload) (await reload()).authenticate(token);
      try {
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { authorization: 'Bearer ' + serviceToken, 'content-type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        if (!response.ok) throw unauthorized();
        const result = await response.json();
        if (result?.active !== true) throw unauthorized();
        const grant = result.identity ?? result;
        if (grant.expires_at !== undefined && !(credentialExpiry(grant.expires_at) > Date.now())) throw unauthorized();
        if (reload) return (await reload()).authenticate(token);
        if (!validGrant(grant)) throw unauthorized();
        return createServiceIdentityValidator([{ ...grant, token }]).authenticate(token);
      } catch {
        throw unauthorized();
      }
    },
  };
}

async function main() {
  const [{ port: project }, identityValidator] = await Promise.all([
    createConfiguredProject(), configuredIdentityValidator(process.env),
  ]);
  const store = await openConfiguredStore();
  const api = createRunHttpServer({
    runService: new RunService(store), identityValidator,
    conversationHandler: createConversationHttpHandler({ conversations: store.conversations, identityValidator }),
    onLog: emit,
    authorizeRun(identity, meta, action, projectId) {
      const scope = ['resume', 'cancel'].includes(action) ? 'runs:write' : 'runs:read';
      return hasProjectScope(identity, projectId, scope) && (
        identity.subject_type === 'user' && (identity.subject_id === meta.owner_id || hasProjectRole(identity, projectId, 'manager')) ||
        identity.subject_type === 'service' && identity.agent_ids?.includes(meta.agent_id)
      );
    },
    async readinessCheck() {
      const [database, upstream] = await Promise.allSettled([store.metrics(), project.ready()]);
      const checks = { database: database.status === 'fulfilled', project: upstream.status === 'fulfilled' && upstream.value === true };
      return { ok: checks.database && checks.project, checks };
    },
  });
  try {
    const { port } = await api.start(process.env.PORT === '0' ? 0 : integer('PORT', 4320),
      process.env.HOST || '127.0.0.1');
    console.log(JSON.stringify({ stage: 'api_listening', port }));
  } catch (error) {
    await store.close();
    throw error;
  }
  const stop = async () => {
    await api.close();
    await store.close();
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    stop().catch(() => { process.exitCode = 1; });
  });
}

main().catch(() => {
  console.error(JSON.stringify({ stage: 'api_start_failed' }));
  process.exitCode = 1;
});
