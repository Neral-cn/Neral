import { apiUrl, argumentEvent, bearerHeaders, committedCalls, completedCall, createHttpAdapter,
  historyWithContinuation, protocolError, upstreamError, usageEvent } from './intranet-openai-chat.mjs';

export function buildResponsesRequest(request, route) {
  const messages = historyWithContinuation(request, 'openai-responses');
  const lastAssistant = messages.findLastIndex(msg => msg.role === 'assistant');
  const native = request.native_continuation ?? messages[lastAssistant]?.native_continuation;
  const previous = native?.response_id ?? native?.previous_response_id;
  const input = [];
  // Responses already holds all items through previous_response_id.
  for (const msg of previous ? messages.slice(lastAssistant + 1) : messages) {
    if (msg.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: msg.call_id,
        output: msg.is_error ? JSON.stringify({ error: msg.content }) : msg.content });
    } else if (msg.role === 'assistant') {
      if (Array.isArray(msg.native_continuation?.output_items)) {
        input.push(...msg.native_continuation.output_items);
        continue;
      }
      if (msg.content) input.push({ role: 'assistant', content: msg.content });
      for (const call of msg.tool_calls ?? []) {
        input.push(call.native ?? { type: 'function_call', call_id: call.call_id,
          name: call.name, arguments: call.arguments_json });
      }
    } else input.push({ role: msg.role, content: msg.content });
  }
  return {
    model: request.model ?? route.model, instructions: request.system, input,
    stream: route.capabilities?.streaming !== false,
    ...(previous && { previous_response_id: previous }),
    ...(request.max_output_tokens != null && { max_output_tokens: request.max_output_tokens }),
    ...(request.tools?.length && { tools: request.tools.map(tool => ({
      type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema,
    })) }),
  };
}

async function* parseResponses(frames) {
  const items = new Map();
  const indices = new Map();
  const streamedText = new Set();
  const streamedArgs = new Set();
  const finalized = new Map();
  let responseId;

  function remember(index, item) {
    items.set(index, item);
    if (item.id) indices.set(item.id, index);
  }

  for await (const { data, event, json } of frames) {
    const type = data.type ?? event;
    const response = json ? data : data.response;
    responseId = response?.id ?? responseId;
    if (json && data.error || type === 'error' || type === 'response.failed' || response?.status === 'failed') {
      yield { type: 'error', error: upstreamError(response?.error?.code ?? data.error?.code ?? data.code) };
      return;
    }
    const index = data.output_index ?? indices.get(data.item_id);
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      if (index == null || !data.item) throw protocolError();
      remember(index, { ...items.get(index), ...data.item });
      if (type.endsWith('.done') && data.item.type === 'function_call') {
        if (data.item.status && data.item.status !== 'completed') continue;
        if (typeof data.item.arguments === 'string') {
          finalized.set(index, data.item.arguments);
        }
      }
    } else if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
      const item = items.get(index);
      if (item?.type !== 'function_call') throw protocolError();
      if (type.endsWith('.delta')) {
        if (typeof data.delta !== 'string' || !item.call_id) throw protocolError();
        item.arguments = (item.arguments ?? '') + data.delta;
        streamedArgs.add(index);
        yield argumentEvent(item.call_id, item.name, data.delta);
      } else {
        if (typeof data.arguments !== 'string') throw protocolError();
        item.arguments = data.arguments;
        finalized.set(index, data.arguments);
      }
    } else if (type === 'response.output_text.delta') {
      streamedText.add(String(index ?? 0) + '/' + (data.content_index ?? 0));
      yield { type: 'text_delta', text: data.delta };
    }

    if (!json && type !== 'response.completed' && type !== 'response.incomplete') continue;
    if (!response) throw protocolError();
    const output = response.output?.length ? response.output :
      [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
    if (json && !Array.isArray(response.output)) throw protocolError();
    const incomplete = type === 'response.incomplete' || response.status === 'incomplete';
    if (!incomplete && response.status && response.status !== 'completed') throw protocolError();
    const calls = [];
    for (const [i, item] of output.entries()) {
      if (item.type === 'function_call') {
        if (!streamedArgs.has(i) && item.arguments) yield argumentEvent(item.call_id, item.name, item.arguments);
        if (!incomplete) {
          const index = indices.get(item.id) ?? i;
          const args = json ? item.arguments : finalized.get(index);
          if ((json || response.output?.length) && item.status && item.status !== 'completed') throw protocolError();
          if (typeof args !== 'string' || (response.output?.length && item.arguments !== args)) throw protocolError();
          calls.push(completedCall(item.call_id, item.name, args, { ...item, arguments: args }));
        }
      } else if (item.type === 'message') {
        for (const [j, part] of (item.content ?? []).entries()) {
          if (part.type === 'output_text' && part.text && !streamedText.has(i + '/' + j)) {
            yield { type: 'text_delta', text: part.text };
          }
        }
      }
    }
    const usage = response.usage;
    if (usage) yield usageEvent(usage.input_tokens, usage.output_tokens, usage.total_tokens);
    yield* committedCalls(calls);
    const providerReason = response.incomplete_details?.reason;
    const reason = incomplete
      ? (['length', 'max_tokens', 'max_output_tokens', 'content_filter', 'refusal', 'safety'].includes(providerReason)
        ? providerReason : 'incomplete')
      : calls.length ? 'tool_calls' : 'stop';
    yield { type: 'stop', finish_reason: reason,
      native_continuation: { dialect: 'openai-responses', response_id: responseId, output_items: output } };
    return;
  }
  throw protocolError();
}

export function createOpenAIResponsesAdapter({ route, fetchImpl = globalThis.fetch, resolveCredential }) {
  return createHttpAdapter({ route, fetchImpl, resolveCredential }, {
    dialect: 'openai-responses', build: buildResponsesRequest, parse: parseResponses,
    url: endpoint => apiUrl(endpoint, 'v1', 'responses'), headers: bearerHeaders,
  });
}
