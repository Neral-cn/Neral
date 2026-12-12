import { readFile } from 'node:fs/promises';
import { openPostgres, openSQLite } from './store/run-store.mjs';
import { createHttpProjectAdapter } from './project/http-adapter.mjs';
import { isInternalEndpointUrl } from './security/policy.mjs';

export async function secret(name, env = process.env) {
  const value = env[name] ?? '';
  return (value.trim() || (env[name + '_FILE'] ? await readFile(env[name + '_FILE'], 'utf8') : '')).trim();
}

export async function readConfig(path) {
  if (!path) throw new Error('Missing Harness configuration path');
  return JSON.parse(await readFile(path, 'utf8'));
}

export function integer(name, fallback, env = process.env) {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid ' + name);
  return value;
}

export async function openConfiguredStore(env = process.env) {
  const checkpointKey = await secret('HARNESS_CHECKPOINT_KEY', env);
  if (!/^[0-9a-f]{64}$/i.test(checkpointKey)) throw new Error('HARNESS_CHECKPOINT_KEY requires 32 hex-encoded bytes');
  if (env.HARNESS_SQLITE_PATH) return openSQLite(env.HARNESS_SQLITE_PATH, { checkpointKey });
  const connectionString = await secret('DATABASE_URL', env);
  if (!connectionString) throw new Error('A Harness database is required');
  return openPostgres({ connectionString, connectionTimeoutMillis: 5000 }, { checkpointKey });
}

export async function createConfiguredProject(env = process.env) {
  const allowedInternalHosts = (env.HARNESS_ALLOWED_INTERNAL_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean);
  const baseUrl = env.PROJECT_SERVICE_BASE_URL;
  if (!isInternalEndpointUrl(baseUrl, allowedInternalHosts)) throw new Error('An approved project service URL is required');
  const serviceToken = await secret('HARNESS_SERVICE_TOKEN', env);
  if (!serviceToken || /\s/.test(serviceToken)) throw new Error('A service token is required');
  const grants = await readConfig(env.HARNESS_PROJECT_GRANTS_FILE);
  if (!grants || Array.isArray(grants) || typeof grants !== 'object' || !Object.keys(grants).length ||
      Object.entries(grants).some(([project, agents]) => !project || !Array.isArray(agents) ||
        !agents.length || agents.some(agent => typeof agent !== 'string' || !agent))) {
    throw new Error('Project grants must map project IDs to agent ID arrays');
  }
  const port = createHttpProjectAdapter({ baseUrl, serviceToken, grants, defaultRouteId: env.HARNESS_DEFAULT_ROUTE_ID });
  return { port, allowedInternalHosts };
}
