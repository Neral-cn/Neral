import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { assertProviderAdapter } from '../domain/contracts.mjs';
import { ERROR_CODES, HarnessError, isNonEmptyString } from '../domain/types.mjs';
import { assertInternalHostAddresses, isInternalEndpointUrl, resolveCredentialRef, validateRouteAccess } from '../security/policy.mjs';
import { redactObject, redactText } from '../security/redaction.mjs';
import { createAnthropicMessagesAdapter } from './anthropic-messages.mjs';
import { createGoogleGeminiAdapter } from './google-gemini.mjs';
import { createIntranetChatAdapter } from './intranet-openai-chat.mjs';
import { createOpenAIResponsesAdapter } from './openai-responses.mjs';
import { createReplayProvider } from './replay.mjs';

const httpAdapters = new Map([
  ['intranet-chat', createIntranetChatAdapter],
  ['openai-responses', createOpenAIResponsesAdapter],
  ['anthropic-messages', createAnthropicMessagesAdapter],
  ['google-gemini', createGoogleGeminiAdapter],
]);

// Keep the original origin for the Host header and TLS SNI while connecting only to validated internal IPs.
function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (input instanceof Headers) {
    for (const [k, v] of input.entries()) out[k] = v;
    return out;
  }
  if (Array.isArray(input)) {
    for (const [k, v] of input) out[k] = v;
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function pinnedHttpFetch(urlInput, options = {}, addresses = []) {
  const url = new URL(urlInput);
  const transport = url.protocol === 'https:' ? https : http;
  const records = addresses.map(({ address }) => ({ address, family: isIP(address) }));
  const headers = normalizeHeaders(options.headers);
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      return;
    }
    let settled = false;
    const finishError = error => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    };
    const request = transport.request(url, {
      method: options.method ?? 'GET',
      headers,
      agent: false,
      ...(url.protocol === 'https:' ? { servername: isIP(url.hostname) ? undefined : url.hostname } : {}),
      lookup(_hostname, opts, callback) {
        const family = typeof opts === 'number' ? opts : opts?.family;
        const all = typeof opts === 'object' && Boolean(opts?.all);
        const candidates = family ? records.filter(record => record.family === family) : records;
        if (all) callback(null, candidates);
        else if (candidates.length) callback(null, candidates[0].address, candidates[0].family);
        else callback(new Error('Internal address family is unavailable'));
      },
    });
    const onAbort = () => {
      const reason = signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      request.destroy(reason);
      finishError(reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('error', finishError);
    request.on('response', response => {
      signal?.removeEventListener('abort', onAbort);
      const status = response.statusCode ?? 500;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        finishError(new TypeError('Redirect responses are not allowed'));
        return;
      }
      if (settled) {
        response.resume();
        return;
      }
      settled = true;
      const responseHeaders = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
      }
      const noBody = status === 204 || status === 205 || status === 304 || (options.method ?? 'GET').toUpperCase() === 'HEAD';
      if (noBody) response.resume();
      const bodyStream = noBody ? null : Readable.toWeb(response);
      if (signal && !noBody) {
        signal.addEventListener('abort', () => response.destroy(signal.reason), { once: true });
      }
      resolve(new Response(bodyStream, {
        status,
        statusText: response.statusMessage ?? '',
        headers: responseHeaders,
      }));
    });
    async function sendBody() {
      const body = options.body;
      if (body == null) {
        request.end();
        return;
      }
      if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
        request.end(body);
        return;
      }
      if (body instanceof ArrayBuffer) {
        request.end(Buffer.from(body));
        return;
      }
      if (typeof body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of body) {
          if (request.destroyed) return;
          if (!request.write(chunk)) await once(request, 'drain');
        }
        request.end();
        return;
      }
      request.end(String(body));
    }
    sendBody().catch(error => {
      request.destroy(error);
      finishError(error);
    });
  });
}

function redactEndpoint(endpoint) {
  if (!isNonEmptyString(endpoint)) return null;
  const url = URL.parse(endpoint);
  if (!url) return null;
  if (!url.username && !url.password && !url.search && !url.hash) return redactText(endpoint);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return redactText(url.href);
}

function routeView(route) {
  const fields = ['id', 'route_id', 'zone', 'dialect', 'model', 'name', 'enabled',
    'capabilities', 'allowed_projects', 'allowed_agents', 'allowed_classifications'];
  const metadata = Object.fromEntries(fields.filter(key => Object.hasOwn(route, key))
    .map(key => [key, route[key]]));
  if (Object.hasOwn(route, 'endpoint')) metadata.endpoint = redactEndpoint(route.endpoint);
  return redactObject(metadata);
}

export function createRegistrationRecord(route, verification = {}) {
  return redactObject({
    route_id: route.id ?? route.route_id,
    zone: route.zone,
    dialect: route.dialect,
    endpoint: redactEndpoint(route.endpoint),
    model: route.model ?? null,
    capabilities: route.capabilities ?? {},
    verified_at: verification.verified_at ?? null,
    usage: verification.usage ?? null,
    status: verification.status ?? 'unverified',
    notes: verification.notes ?? null,
    redacted_sample: verification.redacted_sample ?? verification.sample ?? null,
  });
}

export function createProviderRouter({
  routes = [], fetchImpl = globalThis.fetch, allowedInternalHosts = [], lookupImpl, env = process.env, fsModule,
} = {}) {
  const registered = new Map();
  const internalHosts = [...allowedInternalHosts];

  function registerRoute(route) {
    const id = route?.id ?? route?.route_id;
    if (!isNonEmptyString(id) || id === 'auto') {
      throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Provider route requires an explicit ID');
    }
    if (!httpAdapters.has(route.dialect) && route.dialect !== 'replay') {
      throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Unsupported provider dialect');
    }
    if (registered.has(id)) throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Duplicate provider route');
    const stored = structuredClone({ ...route, id });
    registered.set(id, stored);
    return routeView(stored);
  }

  function getRoute(routeId) {
    const route = registered.get(routeId);
    return route && routeView(route);
  }

  function listRoutes() {
    return Array.from(registered.values(), routeView);
  }

  async function fetchInternal(url, options) {
    if (!isInternalEndpointUrl(url, internalHosts)) {
      throw new HarnessError(ERROR_CODES.ROUTE_POLICY_VIOLATION, 'Internal-only run requires an internal fetch URL');
    }
    const useNativeFetch = fetchImpl === globalThis.fetch;
    const addresses = lookupImpl || useNativeFetch
      ? await assertInternalHostAddresses(new URL(url).hostname, { lookup: lookupImpl })
      : null;
    options?.signal?.throwIfAborted();
    if (useNativeFetch) return pinnedHttpFetch(url, options, addresses);
    return fetchImpl(url, { ...options, redirect: 'error' });
  }

  function resolve({ runInput, requireTools = false, estimatedContextTokens = 0, replayConfig } = {}) {
    if (!isNonEmptyString(runInput?.route_id)) {
      throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Run requires a provider route ID');
    }

    const requiredCapabilities = { tools: requireTools, minContextTokens: estimatedContextTokens };

    function select(route) {
      const access = { runInput, allowedInternalHosts: internalHosts };
      validateRouteAccess({ ...access, route });

      let adapter;
      if (route.dialect === 'replay') {
        adapter = createReplayProvider({
          ...replayConfig,
          capabilities: { ...replayConfig?.capabilities, ...route.capabilities, network: false },
        });
      } else {
        adapter = httpAdapters.get(route.dialect)({
          route,
          fetchImpl: route.zone === 'internal' || runInput.route_policy === 'internal_only' ? fetchInternal : fetchImpl,
          resolveCredential: ref => resolveCredentialRef(ref, { env, fsModule }),
        });
      }

      validateRouteAccess({
        ...access, requiredCapabilities,
        route: { ...route, capabilities: {
          tools: adapter.capabilities.tools,
          max_context_tokens: Math.min(route.capabilities?.max_context_tokens ?? Infinity,
            adapter.capabilities.max_context_tokens ?? Infinity),
        } },
      });
      // One route owns the whole stream, including any failure from its transport.
      return { route: routeView(route), adapter: assertProviderAdapter(adapter) };
    }

    if (runInput.route_id !== 'auto') {
      const route = registered.get(runInput.route_id);
      if (!route) throw new HarnessError(ERROR_CODES.NOT_FOUND, 'Provider route was not found');
      return select(route);
    }

    const preferredModel = runInput.preferred_model ?? runInput.model;
    let capabilityError;
    for (const route of registered.values()) {
      if (preferredModel != null && preferredModel !== route.model) continue;
      try {
        return select(route);
      } catch (error) {
        if (!(error instanceof HarnessError)) throw error;
        if (error.code === ERROR_CODES.UNSUPPORTED_CAPABILITY.code) capabilityError ??= error;
        else if (error.code !== ERROR_CODES.ROUTE_POLICY_VIOLATION.code) throw error;
      }
    }
    throw capabilityError ?? new HarnessError(ERROR_CODES.ROUTE_POLICY_VIOLATION, 'No eligible provider route');
  }

  for (const route of routes) registerRoute(route);
  return { registerRoute, listRoutes, getRoute, resolve, createRegistrationRecord };
}
