import { ERROR_CODES, HarnessError, isNonEmptyString } from '../domain/types.mjs';

const maxResponseBytes = 2 * 1024 * 1024;
const largeResponse = () => new HarnessError(ERROR_CODES.OUTPUT_TOO_LARGE, 'Model HTTP response exceeds the byte limit');

// Shared transport for the four HTTP dialects. Only the dialect parser decides
// which vendor event commits a turn and makes its calls executable.
export function protocolError() {
  return new HarnessError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'Invalid or incomplete model response');
}

function isTimeoutReason(reason) {
  return reason?.name === 'TimeoutError' ||
    ['TIMEOUT', 'model_timeout', 'request_timeout', 'deadline_exceeded'].includes(reason?.code);
}

function checkSignal(signal) {
  if (!signal?.aborted) return;
  if (isTimeoutReason(signal.reason)) {
    throw new HarnessError(ERROR_CODES.TIMEOUT, 'Model request timed out', { retryable: true });
  }
  throw new HarnessError(ERROR_CODES.CANCELLED, 'Model request cancelled', { retryable: false });
}

function httpError(status, retryAfter) {
  const codes = { 400: 'VALIDATION_ERROR', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN',
    404: 'NOT_FOUND', 422: 'VALIDATION_ERROR', 429: 'RATE_LIMITED' };
  let retryAfterMs = null;
  if ((status === 429 || status === 503) && retryAfter?.trim()) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms)) retryAfterMs = Math.max(0, Math.ceil(ms));
  }
  return new HarnessError(ERROR_CODES[codes[status] ?? 'UPSTREAM_UNAVAILABLE'],
    'Model endpoint returned HTTP ' + status, {
      status, retryAfterMs, retryable: status === 429 || status >= 500,
    });
}

export function upstreamError(code) {
  // Vendor error messages may contain credentials or echoed request data.
  const statuses = { rate_limit_error: 429, rate_limit_exceeded: 429, RESOURCE_EXHAUSTED: 429,
    overloaded_error: 503, authentication_error: 401, invalid_api_key: 401,
    permission_error: 403, invalid_request_error: 400 };
  const status = Number(code) || (Object.hasOwn(statuses, code) && statuses[code]);
  return status ? httpError(status) : protocolError();
}

export function apiUrl(endpoint, version, resource) {
  const url = new URL(endpoint);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid model endpoint');
  }
  let path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/' + resource)) {
    if (!/\/v\d+(?:beta\d*|alpha\d*)?$/.test(path)) path += '/' + version;
    path += '/' + resource;
  }
  url.pathname = path;
  return url;
}

async function* sseLines(body, signal) {
  if (!body) throw protocolError();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let skipLF = false;
  let size = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      checkSignal(signal);
      const { done, value } = await reader.read();
      checkSignal(signal);
      size += value?.byteLength ?? 0;
      if (size > maxResponseBytes) throw largeResponse();
      let chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (skipLF && chunk.startsWith('\n')) chunk = chunk.slice(1);
      if (chunk) skipLF = chunk.endsWith('\r');
      const lines = chunk.split(/\r\n|[\n\r]/);
      lines[0] = buffer + lines[0];
      buffer = lines.pop();
      yield* lines;
      if (done) break;
    }
    if (buffer) yield buffer;
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* frames(response, signal) {
  if (!/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
    let bytes = 0;
    const parts = [];
    if (!response.body) throw protocolError();
    for await (const part of response.body) {
      bytes += part.byteLength;
      if (bytes > maxResponseBytes) throw largeResponse();
      checkSignal(signal);
      parts.push(part);
    }
    const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
    checkSignal(signal);
    yield { data, json: true };
    return;
  }
  let event = '';
  let lines = [];
  for await (const line of sseLines(response.body, signal)) {
    if (line === '') {
      if (lines.length) {
        const payload = lines.join('\n');
        if (payload === '[DONE]') return;
        yield { data: JSON.parse(payload), event, json: false };
      }
      lines = [];
      event = '';
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    if (field === 'data') lines.push(value);
  }
  if (lines.length) throw protocolError();
}

export function createHttpAdapter({ route, fetchImpl, resolveCredential }, protocol) {
  const capabilities = Object.freeze({
    tools: route.capabilities?.tools !== false,
    streaming: route.capabilities?.streaming !== false,
    max_context_tokens: route.capabilities?.max_context_tokens ?? 32768,
    ...protocol.capabilities,
  });
  async function* execute(request, signal) {
    checkSignal(signal);
    const body = protocol.build(request, route);
    const url = protocol.url(route.endpoint, request.model ?? route.model, capabilities.streaming);
    let credential;
    if (route.credential_ref) {
      try {
        credential = await resolveCredential?.(route.credential_ref);
      } catch {
        throw new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Model credential is unavailable');
      }
      if (!isNonEmptyString(credential)) {
        throw new HarnessError(ERROR_CODES.UNAUTHORIZED, 'Model credential is unavailable');
      }
    }
    checkSignal(signal);
    try {
      const response = await fetchImpl(url.href, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream, application/json',
          ...protocol.headers(credential) },
        body: JSON.stringify(body),
      });
      checkSignal(signal);
      if (!response.ok) {
        const error = httpError(response.status, response.headers.get('retry-after'));
        await response.body?.cancel().catch(() => {});
        throw error;
      }
      for await (const event of protocol.parse(frames(response, signal))) {
        checkSignal(signal);
        yield event;
      }
    } catch (error) {
      checkSignal(signal);
      if (error instanceof HarnessError) throw error;
      if (error?.name === 'TimeoutError') {
        throw new HarnessError(ERROR_CODES.TIMEOUT, 'Model request timed out', { retryable: true });
      }
      throw protocolError();
    }
  }
  return {
    name: route.id ?? protocol.dialect, dialect: protocol.dialect, capabilities,
    stream(request, options) {
      if (request.tools?.length && !capabilities.tools) {
        throw new HarnessError(ERROR_CODES.UNSUPPORTED_CAPABILITY,
          protocol.unsupported ?? 'Model endpoint does not support tool calling');
      }
      return execute(request, options?.signal);
    },
  };
}

export function argumentEvent(call_id, name, arguments_delta) {
  return { type: 'tool_call_delta', call_id, name, arguments_delta };
}

export function completedCall(call_id, name, arguments_json, native) {
  let args;
  try { args = JSON.parse(arguments_json); } catch { throw protocolError(); }
  if (!isNonEmptyString(call_id) || !isNonEmptyString(name) ||
      !args || typeof args !== 'object' || Array.isArray(args)) throw protocolError();
  return { type: 'tool_call', complete: true, call_id, name, arguments_json, arguments: args, native };
}

export function* committedCalls(calls) {
  // Validate the entire batch before yielding its first executable call.
  if (new Set(calls.map(call => call.call_id)).size !== calls.length) throw protocolError();
  yield* calls;
}

export function usageEvent(input = 0, output = 0, total = input + output) {
  return { type: 'usage', input_tokens: input, output_tokens: output, total_tokens: total };
}

export function historyWithContinuation(request, dialect) {
  const messages = [...(request.messages ?? [])];
  const native = request.native_continuation;
  if (!native || (native.dialect && native.dialect !== dialect)) return messages;
  let index = messages.findLastIndex(msg => msg.role === 'assistant');
  // A delta-only caller may supply just the pending tool results.
  if (index < 0) {
    index = messages.findIndex(msg => msg.role === 'tool');
    if (index < 0) return messages;
    messages.splice(index, 0, { role: 'assistant', content: '' });
  }
  messages[index] = { ...messages[index],
    native_continuation: messages[index].native_continuation ?? native };
  return messages;
}

export function bearerHeaders(key) {
  return key ? { authorization: 'Bearer ' + key } : {};
}

export function buildChatCompletionsRequest(request, route) {
  const messages = [];
  if (request.system) messages.push({ role: 'system', content: request.system });
  for (const msg of historyWithContinuation(request, 'intranet-chat')) {
    if (msg.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: msg.call_id, content: msg.content });
    } else if (msg.role === 'assistant') {
      const native = msg.native_continuation?.assistant_message ?? msg.native_continuation;
      const reasoning = native?.reasoning_content ?? msg.reasoning_content ??
        (route.capabilities?.reasoning_content ? '' : undefined);
      if (native?.role === 'assistant') {
        messages.push({ ...native, ...(reasoning !== undefined && { reasoning_content: reasoning }) });
      } else messages.push({ role: 'assistant', content: msg.content || null,
        ...(reasoning !== undefined && { reasoning_content: reasoning }),
        ...(msg.tool_calls?.length && { tool_calls: msg.tool_calls.map(call => call.native ?? {
          id: call.call_id, type: 'function', function: { name: call.name, arguments: call.arguments_json },
        }) }) });
    } else messages.push({ role: msg.role, content: msg.content });
  }
  const stream = route.capabilities?.streaming !== false;
  return {
    model: request.model ?? route.model, messages, stream,
    ...(route.thinking === 'disabled' && { thinking: { type: 'disabled' } }),
    ...(stream && route.capabilities?.stream_include_usage !== false && { stream_options: { include_usage: true } }),
    ...(request.max_output_tokens != null && { max_tokens: request.max_output_tokens }),
    ...(request.tools?.length && { tools: request.tools.map(tool => ({ type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })) }),
  };
}

async function* parseChat(frames) {
  const calls = new Map();
  let content = '';
  let reasoning;
  let reason;
  let message;
  let usage;
  for await (const { data, json } of frames) {
    if (data.error) {
      yield { type: 'error', error: upstreamError(data.error.code) };
      return;
    }
    if (data.usage) usage = data.usage;
    const choice = data.choices?.[0];
    if (!choice) continue; // Optional usage-only frame following finish_reason.
    if (reason) throw protocolError();
    const delta = json ? choice.message : choice.delta;
    if (json) message = delta;
    if (typeof delta?.reasoning_content === 'string') reasoning = (reasoning ?? '') + delta.reasoning_content;
    if (delta?.content) {
      content += delta.content;
      yield { type: 'text_delta', text: delta.content };
    }
    for (const [position, fragment] of (delta?.tool_calls ?? []).entries()) {
      const index = fragment.index ?? position;
      const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      call.id += fragment.id ?? '';
      call.function.name += fragment.function?.name ?? '';
      const args = fragment.function?.arguments;
      if (args != null) {
        if (typeof args !== 'string') throw protocolError();
        call.function.arguments += args;
        if (call.id) yield argumentEvent(call.id, call.function.name, args);
      }
      calls.set(index, call);
    }
    if (choice.finish_reason != null && !isNonEmptyString(choice.finish_reason)) throw protocolError();
    reason = choice.finish_reason?.toLowerCase();
  }
  if (!reason) throw protocolError();
  const ordered = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
  if (usage) yield usageEvent(usage.prompt_tokens, usage.completion_tokens, usage.total_tokens);
  if (reason === 'tool_calls' || reason === 'stop') {
    yield* committedCalls(ordered.map(call => completedCall(call.id, call.function.name, call.function.arguments, call)));
  }
  const assistant = message ?? { role: 'assistant', content: content || null,
    ...(reasoning !== undefined && { reasoning_content: reasoning }),
    ...(ordered.length > 0 && { tool_calls: ordered }) };
  yield { type: 'stop', finish_reason: reason, native_continuation: assistant };
}

export function createIntranetChatAdapter({ route, fetchImpl = globalThis.fetch, resolveCredential }) {
  return createHttpAdapter({ route, fetchImpl, resolveCredential }, {
    dialect: 'intranet-chat', build: buildChatCompletionsRequest, parse: parseChat,
    url: endpoint => apiUrl(endpoint, 'v1', 'chat/completions'), headers: bearerHeaders,
    capabilities: { chat_completions: true, responses: Boolean(route.capabilities?.responses) },
    unsupported: 'Intranet endpoint does not support tool calling',
  });
}
