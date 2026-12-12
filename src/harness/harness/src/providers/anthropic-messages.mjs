import { apiUrl, argumentEvent, committedCalls, completedCall, createHttpAdapter,
  historyWithContinuation, protocolError, upstreamError, usageEvent } from './intranet-openai-chat.mjs';

export function buildAnthropicRequest(request, route) {
  const messages = [];
  let results;
  for (const msg of historyWithContinuation(request, 'anthropic-messages')) {
    if (msg.role === 'tool') {
      if (!results) {
        results = [];
        messages.push({ role: 'user', content: results });
      }
      results.push({ type: 'tool_result', tool_use_id: msg.call_id, content: msg.content,
        ...(msg.is_error && { is_error: true }) });
      continue;
    }
    results = undefined;
    if (msg.role === 'assistant') {
      let content = msg.native_continuation?.assistant_content_blocks;
      if (!content) {
        content = msg.content ? [{ type: 'text', text: msg.content }] : [];
        for (const call of msg.tool_calls ?? []) {
          content.push(call.native ?? { type: 'tool_use', id: call.call_id,
            name: call.name, input: JSON.parse(call.arguments_json) });
        }
      }
      messages.push({ role: 'assistant', content });
    } else messages.push({ role: msg.role, content: msg.content });
  }
  return {
    model: request.model ?? route.model, max_tokens: request.max_output_tokens ?? 4096,
    system: request.system, messages, stream: route.capabilities?.streaming !== false,
    ...(request.tools?.length && { tools: request.tools.map(tool => ({
      name: tool.name, description: tool.description, input_schema: tool.inputSchema,
    })) }),
  };
}

async function* parseAnthropic(frames) {
  const blocks = new Map();
  const open = new Set();
  const fragments = new Map();
  let usage;
  let reason;
  for await (const { data, event, json } of frames) {
    const type = data.type ?? event;
    if (data.error || type === 'error') {
      yield { type: 'error', error: upstreamError(data.error?.type) };
      return;
    }
    if (json) {
      if (!Array.isArray(data.content)) throw protocolError();
      for (const [index, block] of data.content.entries()) {
        blocks.set(index, block);
        if (block.type === 'text' && block.text) yield { type: 'text_delta', text: block.text };
      }
      reason = data.stop_reason;
      usage = data.usage;
    } else if (type === 'message_start') {
      usage = data.message?.usage;
    } else if (type === 'content_block_start') {
      const block = data.content_block;
      if (!Number.isInteger(data.index) || blocks.has(data.index) || !block) throw protocolError();
      blocks.set(data.index, block);
      open.add(data.index);
      if (block.type === 'text' && block.text) yield { type: 'text_delta', text: block.text };
    } else if (type === 'content_block_delta') {
      if (!open.has(data.index)) throw protocolError();
      const block = blocks.get(data.index);
      const delta = data.delta;
      switch (delta.type) {
        case 'text_delta':
          block.text = (block.text ?? '') + delta.text;
          yield { type: 'text_delta', text: delta.text };
          break;
        case 'input_json_delta':
          if (block.type !== 'tool_use' && block.type !== 'server_tool_use') throw protocolError();
          fragments.set(data.index, (fragments.get(data.index) ?? '') + delta.partial_json);
          if (block.type === 'tool_use') yield argumentEvent(block.id, block.name, delta.partial_json);
          break;
        case 'thinking_delta':
          block.thinking = (block.thinking ?? '') + delta.thinking;
          break;
        case 'signature_delta':
          block.signature = (block.signature ?? '') + delta.signature;
          break;
        case 'citations_delta':
          (block.citations ??= []).push(delta.citation);
          break;
        default:
          // A future delta may affect signed replay data. Fail closed on an unknown format.
          throw protocolError();
      }
    } else if (type === 'content_block_stop') {
      if (!open.delete(data.index)) throw protocolError();
    } else if (type === 'message_delta') {
      reason = data.delta?.stop_reason ?? reason;
      if (data.usage) usage = { ...usage, ...data.usage };
    }
    if (!json && type !== 'message_stop') continue;
    if (!reason || (open.size && reason !== 'max_tokens')) throw protocolError();
    const ordered = [...blocks].sort(([a], [b]) => a - b);
    const partial = [];
    const calls = [];
    for (const [index, block] of ordered) {
      if (block.type !== 'tool_use' && block.type !== 'server_tool_use') continue;
      const raw = fragments.get(index) ?? JSON.stringify(block.input);
      if (!fragments.has(index) && block.type === 'tool_use' && raw) {
        yield argumentEvent(block.id, block.name, raw);
      }
      if (reason === 'max_tokens') {
        try { block.input = JSON.parse(raw); }
        catch { partial.push({ index, id: block.id, arguments_json: raw }); }
        continue;
      }
      const call = completedCall(block.id, block.name, raw, block);
      block.input = call.arguments;
      if (block.type === 'tool_use' && reason === 'tool_use') calls.push(call);
    }
    if (usage) yield usageEvent(usage.input_tokens, usage.output_tokens);
    yield* committedCalls(calls);
    yield { type: 'stop', finish_reason: reason, native_continuation: {
      dialect: 'anthropic-messages', assistant_content_blocks: ordered.map(([, block]) => block),
      stop_reason: reason, ...(partial.length > 0 && { partial_tool_inputs: partial }),
    } };
    return;
  }
  throw protocolError();
}

export function createAnthropicMessagesAdapter({ route, fetchImpl = globalThis.fetch, resolveCredential }) {
  return createHttpAdapter({ route, fetchImpl, resolveCredential }, {
    dialect: 'anthropic-messages', build: buildAnthropicRequest, parse: parseAnthropic,
    url: endpoint => apiUrl(endpoint, 'v1', 'messages'),
    headers: key => ({ 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) }),
  });
}
