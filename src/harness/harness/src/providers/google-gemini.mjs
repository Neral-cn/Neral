import { randomUUID } from 'node:crypto';
import { ERROR_CODES, HarnessError, isNonEmptyString } from '../domain/types.mjs';
import { apiUrl, committedCalls, completedCall, createHttpAdapter, historyWithContinuation,
  protocolError, upstreamError, usageEvent } from './intranet-openai-chat.mjs';

const dialect = 'google-gemini';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nativeParts(continuation) {
  if ((!continuation?.dialect || continuation.dialect === dialect) &&
      Array.isArray(continuation?.model_parts)) return continuation.model_parts;
}

function functionCallPart(call) {
  if (call.native?.functionCall) return call.native;
  let args;
  try {
    args = call.arguments ?? JSON.parse(call.arguments_json ?? '{}');
  } catch {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid Gemini function arguments');
  }
  const id = call.call_id;
  return { functionCall: { name: call.name, ...(id && { id }), args } };
}

function toolResponse(content, isError) {
  let parsed = content;
  if (typeof content === 'string') {
    try { parsed = JSON.parse(content); } catch { parsed = null; }
  }
  if (isError === true) {
    return { ...(isObject(parsed) && parsed), error: true, message: parsed?.message ?? content };
  }
  return isObject(parsed) ? parsed : { result: content };
}

export function buildGeminiRequest(request, route) {
  const messages = historyWithContinuation(request, dialect);
  const latestAssistant = messages.findLast(msg => msg.role === 'assistant');
  const contents = [];
  let resultParts;
  let modelParts = [];
  let callsById = new Map();

  for (const msg of messages) {
    if (msg.role === 'tool') {
      if (!resultParts) {
        resultParts = [];
        contents.push({ role: 'user', parts: resultParts });
      }
      const callId = msg.call_id ?? msg.id;
      // Gemini can omit a native ID. The worker's synthetic ID identifies the
      // part without introducing a new ID into the signed model history.
      const partIndex = /^gemini-(\d+)-[0-9a-f-]{36}$/.exec(callId)?.[1];
      const call = callsById.get(callId) ?? modelParts[partIndex]?.functionCall;
      const name = call?.name ?? msg.name;
      if (!isNonEmptyString(name)) {
        throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Gemini tool result requires a function name');
      }
      const id = call ? call.id : callId;
      resultParts.push({ functionResponse: { name, ...(id && { id }),
        response: toolResponse(msg.content, msg.is_error) } });
      continue;
    }

    resultParts = undefined;
    if (msg.role === 'assistant') {
      const preserved = nativeParts(msg.native_continuation) ??
        (msg === latestAssistant ? nativeParts(request.native_continuation) : undefined);
      modelParts = preserved ?? [
        ...(msg.content ? [{ text: msg.content }] : []),
        ...(msg.tool_calls ?? []).map(functionCallPart),
      ];
      callsById = new Map();
      const nativeCalls = modelParts.flatMap(part => part.functionCall ? [part.functionCall] : []);
      for (const [index, call] of nativeCalls.entries()) {
        if (call.id) callsById.set(call.id, call);
        const normalizedId = msg.tool_calls?.[index]?.call_id;
        if (normalizedId) callsById.set(normalizedId, call);
      }
      contents.push({ role: 'model', parts: modelParts });
    } else {
      contents.push({ role: msg.role, parts: [{ text: msg.content }] });
    }
  }

  const maxOutputTokens = request.max_output_tokens ?? route?.generationConfig?.maxOutputTokens;
  return {
    ...(request.system && { systemInstruction: { parts: [{ text: request.system }] } }),
    contents,
    ...(request.tools?.length && { tools: [{ functionDeclarations: request.tools.map(tool => ({
      name: tool.name, description: tool.description, parametersJsonSchema: tool.inputSchema ?? tool.parameters,
    })) }] }),
    ...(maxOutputTokens != null && { generationConfig: { maxOutputTokens } }),
  };
}

function geminiUrl(endpoint, model, streaming) {
  const url = URL.parse(endpoint);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid Gemini endpoint');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const modelsPath = /\/models(?:\/([^/:]+)(?::(?:streamGenerateContent|generateContent))?)?$/.exec(path);
  const id = typeof model === 'string' ? model.replace(/^models\//, '') : modelsPath?.[1];
  if (!id || !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(id)) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid Gemini model ID');
  }
  const method = streaming ? 'streamGenerateContent' : 'generateContent';
  const resource = 'models/' + id + ':' + method;
  url.search = '';
  url.hash = '';
  const target = modelsPath ? url : apiUrl(url, 'v1beta', resource);
  if (modelsPath) target.pathname = path.slice(0, modelsPath.index) + '/' + resource;
  if (streaming) target.searchParams.set('alt', 'sse');
  return target;
}

async function* parseGemini(frames) {
  const parts = [];
  let usage;
  let reason;

  for await (const { data } of frames) {
    if (data.error) {
      yield { type: 'error', error: upstreamError(data.error.code ?? data.error.status) };
      return;
    }
    if (data.usageMetadata) usage = { ...usage, ...data.usageMetadata };
    const candidate = data.candidates?.find(entry => (entry.index ?? 0) === 0);
    const fragment = candidate?.content?.parts ?? [];
    if (!Array.isArray(fragment)) throw protocolError();
    const finish = candidate?.finishReason ?? data.promptFeedback?.blockReason;
    if (reason && fragment.length) throw protocolError();
    for (const part of fragment) {
      if (!isObject(part)) throw protocolError();
      parts.push(part);
      if (part.thought !== true && typeof part.text === 'string' && part.text) {
        yield { type: 'text_delta', text: part.text };
      }
    }
    if (isNonEmptyString(finish) && !['FINISH_REASON_UNSPECIFIED', 'BLOCK_REASON_UNSPECIFIED'].includes(finish)) {
      if (reason && reason !== finish) throw protocolError();
      reason = finish;
    }
  }

  if (!reason) throw protocolError();
  if (usage) {
    yield usageEvent((usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0),
      (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0), usage.totalTokenCount);
  }
  if (reason === 'STOP') {
    const batchId = randomUUID();
    const calls = [];
    for (const [index, part] of parts.entries()) {
      if (!Object.hasOwn(part, 'functionCall')) continue;
      const call = part.functionCall;
      if (!isObject(call) || call.willContinue === true || Object.hasOwn(call, 'partialArgs')) {
        throw protocolError();
      }
      const id = call.id ?? 'gemini-' + index + '-' + batchId;
      const args = Object.hasOwn(call, 'args') ? call.args : {};
      calls.push(completedCall(id, call.name, JSON.stringify(args), part));
    }
    yield* committedCalls(calls);
  }
  yield { type: 'stop', finish_reason: reason,
    native_continuation: { dialect, model_parts: parts, finish_reason: reason } };
}

export function createGoogleGeminiAdapter({ route, fetchImpl = globalThis.fetch, resolveCredential }) {
  return createHttpAdapter({ route, fetchImpl, resolveCredential }, {
    dialect, build: buildGeminiRequest, parse: parseGemini, url: geminiUrl,
    headers: key => key ? { 'x-goog-api-key': key } : {},
  });
}
