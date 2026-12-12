import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import { lookup as lookupHost } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_V1_TOOL_SET, ERROR_CODES, HarnessError, isNonEmptyString, validateRunInput,
} from '../domain/types.mjs';

function includesGrant(grants, value) {
  return isNonEmptyString(value) && Array.isArray(grants) && grants.includes(value);
}

function projectGrant(grants, projectId) {
  return grants && Object.hasOwn(grants, projectId) ? grants[projectId] : undefined;
}

export function hasProjectRole(identity, projectId, role) {
  if (identity?.project_roles !== undefined) {
    const grant = projectGrant(identity.project_roles, projectId);
    return isNonEmptyString(role) && (grant === role || includesGrant(grant, role));
  }
  return Array.isArray(identity?.project_ids) && identity.project_ids.length <= 1 &&
    identity.project_ids.includes(projectId) && includesGrant(identity.roles, role);
}

export function hasProjectScope(identity, projectId, scope) {
  const grant = projectGrant(identity?.project_scopes, projectId);
  return includesGrant(grant === undefined ? identity?.scopes : grant, scope);
}

export function credentialExpiry(value) {
  if (value === undefined) return Infinity;
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function authorizeProject(identity, projectId, { agentId, requiredScope } = {}) {
  if (!includesGrant(identity?.project_ids, projectId)) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Identity has no grant for this project');
  }
  if (agentId !== undefined && identity.agent_ids !== undefined && !includesGrant(identity.agent_ids, agentId)) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Identity has no grant for this agent');
  }
  if (requiredScope !== undefined && !hasProjectScope(identity, projectId, requiredScope)) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Identity lacks the required scope');
  }
  return identity;
}

function digest(token) {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function createServiceIdentityValidator(identities = []) {
  const entries = Array.isArray(identities) || identities instanceof Map
    ? identities.entries() : Object.entries(identities);
  const grants = [];
  for (const [key, entry] of entries) {
    const token = entry?.token ?? (Array.isArray(identities) ? undefined : key);
    if (!isNonEmptyString(token) || /\s/.test(token) || !isNonEmptyString(entry?.subject_id)
      || !['service', 'user'].includes(entry.subject_type)) continue;
    const { subject_id, subject_type, project_ids, agent_ids, scopes, roles, expires_at,
      project_roles, project_scopes } = entry;
    const expiry = credentialExpiry(expires_at);
    if (expires_at !== undefined && !Number.isFinite(expiry)) continue;
    grants.push({
      hash: digest(token), expiry,
      identity: structuredClone({ subject_id, subject_type, project_ids, agent_ids, scopes, roles,
        ...(expires_at !== undefined && { expires_at }),
        ...(project_roles !== undefined && { project_roles }),
        ...(project_scopes !== undefined && { project_scopes }) }),
    });
  }
  return {
    authenticate(authHeaderOrToken) {
      const match = typeof authHeaderOrToken === 'string'
        && /^(?:Bearer[ \t]+)?(\S+)$/i.exec(authHeaderOrToken.trim());
      if (match) {
        const hash = digest(match[1]);
        for (const grant of grants) {
          if (!timingSafeEqual(hash, grant.hash)) continue;
          if (Date.now() < grant.expiry) return structuredClone(grant.identity);
          break;
        }
      }
      throw new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Missing or invalid service credential');
    },
    authorizeProject,
  };
}

export function assertRunPermissions(runInput, identity, additionalTools = []) {
  const run = validateRunInput(runInput);
  if (identity != null) authorizeProject(identity, run.project_id, { agentId: run.agent_id });
  if (runInput.input_manifest !== undefined && (!Array.isArray(runInput.input_manifest)
    || runInput.input_manifest.some(item => item.project_id !== runInput.project_id))) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Manifest entry lacks a matching project grant');
  }
  if (runInput.allowed_tools !== undefined && (!Array.isArray(runInput.allowed_tools)
    || runInput.allowed_tools.some(name => !ALLOWED_V1_TOOL_SET.has(name) && !additionalTools.includes(name)))) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Run requests an unauthorized tool');
  }
  return run;
}

export function assertVersionAccess(runInput, versionId, projectId) {
  if (!isNonEmptyString(projectId) || projectId !== runInput?.project_id || !isNonEmptyString(versionId)
    || !Array.isArray(runInput.input_manifest)) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Version is outside the run manifest');
  }
  const item = runInput.input_manifest.find(entry => entry?.version_id === versionId);
  if (item?.project_id !== projectId) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Version is outside the run manifest');
  }
  return item;
}

export function assertToolAccess(runInput, toolName) {
  if (!ALLOWED_V1_TOOL_SET.has(toolName) || !includesGrant(runInput?.allowed_tools, toolName)) {
    throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Tool is outside the run grant');
  }
}

const publicProviderHosts = new Set([
  'api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com',
]);

function isPrivateAddress(address) {
  if (typeof address !== 'string') return false;
  const host = address.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (family !== 6 || host.includes('%')) return false;
  const normalized = new URL('http://[' + host + ']').hostname.slice(1, -1);
  if (normalized === '::1' || /^f[cd][\da-f]{2}:/.test(normalized)) return true;
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(normalized);
  if (!mapped) return false;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return isPrivateAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'));
}

export async function assertInternalHostAddresses(hostname, { lookup = lookupHost } = {}) {
  const denied = () => new HarnessError('ROUTE_DENIED', 'Internal route resolved outside private or loopback addresses', { status: 403 });
  const host = hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  let addresses;
  try {
    addresses = family ? [{ address: host, family }] : await lookup(host, { all: true, verbatim: true });
  } catch {
    throw denied();
  }
  if (!Array.isArray(addresses) || !addresses.length || !addresses.every(record => isPrivateAddress(record?.address))) {
    throw denied();
  }
  return addresses;
}

export function isInternalEndpointUrl(urlStr, allowedInternalHosts = []) {
  if (typeof urlStr !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(urlStr)) return false;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(urlStr)?.[1];
  if (!authority || /[@%]/.test(authority)) return false;
  let url;
  try {
    url = new URL(urlStr);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const configured = allowedInternalHosts.some(entry =>
    typeof entry === 'string' && entry.toLowerCase().replace(/\.$/, '') === host);
  if (allowedInternalHosts.length && !configured) return false;
  if (host.startsWith('[')) return isPrivateAddress(host);
  if (isIP(host) === 4) {
    // WHATWG URL also accepts octal, hex and abbreviated addresses. Require dotted decimal.
    return authority.split(':')[0] === host && isPrivateAddress(host);
  }
  if (host.length > 253 || !host.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  if (publicProviderHosts.has(host)) return false;
  return configured || host === 'localhost' || /\.(?:internal|local|corp)$/.test(host);
}

export function validateRouteAccess({ route, runInput, requiredCapabilities = {}, allowedInternalHosts = [] }) {
  const violation = ERROR_CODES.ROUTE_POLICY_VIOLATION;
  if (!route || route.enabled === false) throw new HarnessError(violation, 'Route is unavailable');
  if (!['internal', 'cloud'].includes(route.zone) || route.zone === 'cloud' &&
      !includesGrant(route.allowed_classifications, runInput.data_classification)) {
    throw new HarnessError(violation, 'Route lacks a matching data classification grant');
  }
  const policy = runInput.route_policy ?? 'internal_only';
  if (!['internal_only', 'cloud_allowed'].includes(policy)) throw new HarnessError(violation, 'Unknown route policy');
  if (policy === 'internal_only' && route.zone !== 'internal') throw new HarnessError(violation, 'Run requires an internal route');
  const localAdapter = route.dialect === 'template' || route.dialect === 'replay';
  if (route.zone === 'internal' && !localAdapter && !isInternalEndpointUrl(route.endpoint, allowedInternalHosts)) {
    throw new HarnessError(violation, 'Route requires an approved internal endpoint');
  }
  if (route.zone === 'cloud' && !/^https:\/\//i.test(route.endpoint ?? '')) {
    throw new HarnessError(violation, 'Cloud routes require an HTTPS endpoint');
  }
  for (const [field, value] of [
    ['allowed_projects', runInput.project_id],
    ['allowed_agents', runInput.agent_id],
    ['allowed_classifications', runInput.data_classification],
  ]) {
    if (route[field] != null && !includesGrant(route[field], value)) {
      throw new HarnessError(violation, 'Route access denied by ' + field);
    }
  }
  const caps = route.capabilities;
  if (requiredCapabilities.tools && caps?.tools === false) {
    throw new HarnessError(ERROR_CODES.UNSUPPORTED_CAPABILITY, 'Route lacks required tool support');
  }
  if (requiredCapabilities.minContextTokens > caps?.max_context_tokens) {
    throw new HarnessError(ERROR_CODES.UNSUPPORTED_CAPABILITY, 'Route context window is too small');
  }
  return route;
}

export function resolveCredentialRef(credRef, { env = process.env, fsModule = fs } = {}) {
  if (credRef == null || (typeof credRef === 'string' && !credRef.trim())) return null;
  if (typeof credRef === 'string') {
    const variable = /^env:\/\/([A-Za-z_][A-Za-z0-9_]*)$/.exec(credRef);
    if (variable && Object.hasOwn(env, variable[1])) {
      const value = env[variable[1]];
      if (isNonEmptyString(value)) return value;
    }
    if (credRef.startsWith('file://') && credRef.length > 7) {
      try {
        const path = /^file:\/\/\/[A-Za-z]:\//.test(credRef)
          ? fileURLToPath(credRef, { windows: true })
          : decodeURIComponent(credRef.slice(7));
        const value = fsModule.readFileSync(path, 'utf8').trim();
        if (value) return value;
      } catch {
        // Filesystem errors may expose credential paths or data from a secret-store adapter.
      }
    }
  }
  throw new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Credential reference could not be resolved');
}

