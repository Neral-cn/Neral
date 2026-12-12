import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAnthropicMessagesAdapter } from '../src/providers/anthropic-messages.mjs';
import { createGoogleGeminiAdapter } from '../src/providers/google-gemini.mjs';
import { createIntranetChatAdapter } from '../src/providers/intranet-openai-chat.mjs';
import { createOpenAIResponsesAdapter } from '../src/providers/openai-responses.mjs';
import { createProviderRouter, createRegistrationRecord } from '../src/providers/router.mjs';
import { runToolLoop } from '../src/providers/tool-loop.mjs';
import { createToolRegistry } from '../src/tools/registry.mjs';

const openAI = { create: createOpenAIResponsesAdapter, dialect: 'openai-responses', path: '/v1/responses' };
const anthropic = { create: createAnthropicMessagesAdapter, dialect: 'anthropic-messages', path: '/v1/messages' };
const gemini = {
  create: createGoogleGeminiAdapter, dialect: 'google-gemini',
  path: '/v1beta/models/replay-model:streamGenerateContent?alt=sse',
};
const intranet = { dialect: 'intranet-chat', path: '/v1/chat/completions' };
const loopTimeout = { timeout: 15_000 };
const forbiddenRead = { version_id: 'outside-manifest' };
const question = { question: 'Proceed with the observation draft?' };
const answer = 'Proceed with the draft.';
const draft = { logical_key: 'main', filename: '观察记录.md', content: '# 观察记录\n\n已复核。' };
const finish = { summary: '观察记录已完成。', draft_keys: ['main'] };

function sse(frames, { done = false } = {}) {
  return response => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const data of frames) response.write('data: ' + JSON.stringify(data) + '\n\n');
    response.end(done ? 'data: [DONE]\n\n' : undefined);
  };
}

function httpError(status, headers = {}) {
  return response => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify({ error: { message: 'raw upstream body must not leak' } }));
  };
}

async function startModelServer(t, replies) {
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = replies[requests.length];
      requests.push({ method: request.method, path: request.url, headers: request.headers, body });
      (reply ?? httpError(500))(response);
    } catch {
      if (!response.headersSent) httpError(400)(response);
      else response.destroy();
    }
  });
  t.after(async () => {
    if (!server.listening) return;
    const closed = new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { endpoint: 'http://127.0.0.1:' + server.address().port, requests };
}

function routeFor(protocol, server, overrides = {}) {
  return { id: protocol.dialect, dialect: protocol.dialect, model: 'replay-model', endpoint: server.endpoint, ...overrides };
}

function runInput(overrides = {}) {
  return {
    project_id: 'protocol-project', task_id: 'protocol-task', spec_rev: 1, route_id: 'protocol-replay',
    owner_id: 'protocol-agent', agent_id: 'protocol-agent',
    acceptance_criteria: 'Return a Markdown observation record.',
    input_manifest: [], allowed_tools: ['read_input', 'write_draft', 'ask_user', 'finish'],
    ...overrides,
  };
}

async function recoverFromCheckpoint(t, makeAdapter) {
  const dir = await mkdtemp(join(tmpdir(), 'neral-provider-checkpoint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = [];
  const hooks = { onEvent: event => events.push(event) };
  const input = runInput();
  const first = await runToolLoop({ runInput: input, provider: makeAdapter(), toolRegistry: createToolRegistry(), hooks });
  assert.ifError(first.error);
  assert.equal(first.outcome, 'waiting_user');
  assert.equal(first.question, question.question);
  assert.equal(first.checkpoint.turn, 1);
  assert.deepEqual(first.steps[0].tool_results.map(item => [item.name, item.is_error]),
    [['read_input', true], ['ask_user', false]]);
  assert.equal(first.steps[0].tool_results[0].result.code, 'FORBIDDEN');

  const file = join(dir, 'checkpoint.json');
  await writeFile(file, JSON.stringify(first.checkpoint));
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const recovered = await runToolLoop({
    runInput: input, provider: makeAdapter(), toolRegistry: createToolRegistry(), hooks,
    initialState: { ...saved, userAnswer: answer },
  });
  assert.ifError(recovered.error);
  assert.equal(recovered.outcome, 'finished');
  assert.equal(recovered.steps[0].turn, 2);
  assert.deepEqual(recovered.steps[0].tool_results.map(item => [item.name, item.is_error]),
    [['write_draft', false], ['finish', false]]);
  assert.deepEqual(recovered.result.artifacts.map(file => [file.filename, file.content]),
    [[draft.filename, Buffer.from(draft.content)]]);
  return { first, recovered, events };
}

function assertPostPaths(server, ...paths) {
  assert.deepEqual(server.requests.map(({ method, path }) => [method, path]),
    paths.map(path => ['POST', path]));
}

function chatFrames(calls, usage) {
  const chunks = calls.map(([id, name, value], index) => {
    const args = JSON.stringify(value);
    const split = Math.floor(args.length / 2);
    return [
      { index, id, type: 'function', function: { name, arguments: args.slice(0, split) } },
      { index, function: { arguments: args.slice(split) } },
    ];
  });
  return [
    ...[0, 1].map(part => ({ choices: [{ index: 0, delta: { tool_calls: chunks.map(call => call[part]) } }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage },
  ];
}

test('H07 intranet SSE reads input and returns a draft across two Chat Completions turns', loopTimeout, async t => {
  const legacySource = '# 合成访谈提纲';
  const version = { version_id: 'outline' };
  const ready = runInput();
  ready.input_manifest = [{ ...version, project_id: ready.project_id }];
  const projectPort = { readVersion: async () => ({ ...version, content: Buffer.from(legacySource) }) };
  const server = await startModelServer(t, [
    sse(chatFrames([['chat-read', 'read_input', version]],
      { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 }), { done: true }),
    sse(chatFrames([['chat-write', 'write_draft', draft], ['chat-finish', 'finish', finish]],
      { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 }), { done: true }),
  ]);
  const apiKey = 'sk-h07-synthetic-credential';
  const credentialRef = 'env://H07_SYNTHETIC_CREDENTIAL';
  const route = routeFor(intranet, server, {
    endpoint: server.endpoint + intranet.path, zone: 'internal', credential_ref: credentialRef,
    capabilities: { tools: true, streaming: true, responses: false, max_context_tokens: 32768 },
  });
  const adapter = createIntranetChatAdapter({
    route,
    resolveCredential: ref => {
      assert.equal(ref, credentialRef);
      return apiKey;
    },
  });
  assert.equal(adapter.capabilities.responses, false);
  assert.equal(adapter.capabilities.chat_completions, true);

  const events = [];
  const result = await runToolLoop({
    runInput: runInput({ ...ready, route_id: route.id }), projectPort, provider: adapter,
    toolRegistry: createToolRegistry(), hooks: { onEvent: event => events.push(event) },
  });
  assert.ifError(result.error);
  assert.equal(result.outcome, 'finished');
  assert.deepEqual(result.result.artifacts[0].content, Buffer.from(draft.content));
  assert.deepEqual(result.steps.map(step => step.tool_results.map(item => item.name)),
    [['read_input'], ['write_draft', 'finish']]);
  assert.deepEqual(events.filter(event => event.type === 'tool_call_delta').map(event => event.call_id),
    ['chat-read', 'chat-read', 'chat-write', 'chat-finish', 'chat-write', 'chat-finish']);
  assertPostPaths(server, intranet.path, intranet.path);
  const [initial, continuation] = server.requests;
  assert.equal(initial.body.model, route.model);
  assert.equal(initial.body.stream, true);
  assert.equal(initial.headers.authorization, 'Bearer ' + apiKey);
  assert.ok(initial.body.tools.some(tool => tool.function.name === 'read_input'));
  const [assistant, tool] = continuation.body.messages.slice(-2);
  assert.deepEqual(assistant, {
    role: 'assistant', content: null,
    tool_calls: [{ id: 'chat-read', type: 'function', function: { name: 'read_input', arguments: JSON.stringify(version) } }],
  });
  assert.equal(tool.role, 'tool');
  assert.equal(tool.tool_call_id, assistant.tool_calls[0].id);
  assert.equal(JSON.parse(tool.content).version_id, version.version_id);
  assert.ok(JSON.parse(tool.content).content.includes(legacySource));
  assert.deepEqual(result.usage, {
    input_tokens: 24, output_tokens: 7, total_tokens: 31, cost_usd: null, cost_status: 'unknown',
  });

  const noTools = createIntranetChatAdapter({ route: { ...route, capabilities: { tools: false } } });
  await assert.rejects(async () => Array.fromAsync(noTools.stream({
    tools: [{ name: 'read_input' }],
  })), { code: 'UNSUPPORTED_CAPABILITY', status: 422 });
  assertPostPaths(server, intranet.path, intranet.path);

  const endpointWithSecrets = new URL(route.endpoint);
  endpointWithSecrets.username = 'test-user';
  endpointWithSecrets.password = 'test-url-password';
  endpointWithSecrets.searchParams.set('key', 'secret-query-value');
  endpointWithSecrets.hash = 'secret-fragment-value';
  const raw = 'RAW-INTRANET-FILE-BYTES';
  const record = createRegistrationRecord({
    ...route, endpoint: endpointWithSecrets.href, capabilities: adapter.capabilities, authorization: apiKey,
  }, {
    verified_at: '2026-02-02T10:00:00.000Z', status: 'verified', usage: result.usage,
    notes: 'authorization: Bearer ' + apiKey,
    sample: { content: raw, headers: { authorization: apiKey }, raw_body: raw, status: 200 },
  });
  const { notes, ...metadata } = record;
  assert.match(notes, /^authorization: \[REDACTED\]/);
  assert.deepEqual(metadata, {
    route_id: route.id, zone: 'internal', dialect: 'intranet-chat', endpoint: route.endpoint,
    model: route.model, capabilities: adapter.capabilities,
    verified_at: '2026-02-02T10:00:00.000Z', usage: result.usage, status: 'verified',
    redacted_sample: { content: '[REDACTED]', headers: { authorization: '[REDACTED]' }, raw_body: '[REDACTED]', status: 200 },
  });
  const serializedRecord = JSON.stringify(record);
  for (const secret of [apiKey, credentialRef, raw, 'test-user', 'test-url-password', 'secret-query-value', 'secret-fragment-value']) {
    assert.ok(!serializedRecord.includes(secret));
  }
});

function responsesFrames(responseId, calls) {
  const items = calls.map(([call_id, name, value], index) => ({
    type: 'function_call', id: 'item-' + responseId + '-' + index, call_id, name,
    arguments: JSON.stringify(value), status: 'completed',
  }));
  return [
    { type: 'response.created', response: { id: responseId, status: 'in_progress', output: [] } },
    ...items.map((item, output_index) => ({
      type: 'response.output_item.added', output_index, item: { ...item, arguments: '', status: 'in_progress' },
    })),
    ...[0, 1].flatMap(part => items.map(item => {
      const split = Math.floor(item.arguments.length / 2);
      return {
        type: 'response.function_call_arguments.delta', item_id: item.id,
        delta: part === 0 ? item.arguments.slice(0, split) : item.arguments.slice(split),
      };
    })),
    ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: {
      id: responseId, status: 'completed', output: items,
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
    } },
  ];
}

test('H07 Responses pairs parallel empty-text calls with outputs after restoring previous_response_id', loopTimeout, async t => {
  const server = await startModelServer(t, [
    sse(responsesFrames('resp-first', [['oa-read', 'read_input', forbiddenRead], ['oa-ask', 'ask_user', question]])),
    sse(responsesFrames('resp-next', [['oa-draft', 'write_draft', draft], ['oa-finish', 'finish', finish]])),
  ]);
  const route = routeFor(openAI, server);
  const { first, recovered, events } = await recoverFromCheckpoint(t, () => openAI.create({ route }));
  assertPostPaths(server, openAI.path, openAI.path);

  const [initial, resumed] = server.requests.map(item => item.body);
  assert.equal(initial.previous_response_id, undefined);
  assert.ok(initial.tools.some(tool => tool.type === 'function' && tool.name === 'read_input'));
  assert.equal(first.steps[0].assistant.content, '');
  const firstCalls = first.steps[0].assistant.tool_calls;
  assert.deepEqual(firstCalls.map(call => [call.call_id, JSON.parse(call.arguments_json)]), [
    ['oa-read', forbiddenRead], ['oa-ask', question],
  ]);
  const fragments = events.filter(event => event.type === 'tool_call_delta' && event.call_id === 'oa-read');
  assert.equal(fragments.length, 2);
  assert.throws(() => JSON.parse(fragments[0].arguments_delta), SyntaxError);
  assert.deepEqual(JSON.parse(fragments.map(event => event.arguments_delta).join('')), forbiddenRead);
  assert.equal(first.native_continuation.response_id, 'resp-first');
  assert.deepEqual(first.native_continuation.output_items.map(item => item.call_id), ['oa-read', 'oa-ask']);
  assert.equal(resumed.previous_response_id, 'resp-first');
  assert.deepEqual(resumed.input.map(item => [item.type, item.call_id]),
    [['function_call_output', 'oa-read'], ['function_call_output', 'oa-ask']]);
  assert.equal(JSON.parse(JSON.parse(resumed.input[0].output).error).code, 'FORBIDDEN');
  assert.deepEqual(JSON.parse(resumed.input[1].output), { answered: true, answer });
  assert.equal(recovered.native_continuation.response_id, 'resp-next');
  assert.equal(recovered.result.usage.total_tokens, 24);
});

test('H07 Responses incomplete arguments are recorded without launching the tool', loopTimeout, async t => {
  const id = 'oa-partial';
  const args = '{"version_id":';
  const item = { id: 'item-partial', call_id: id, type: 'function_call', name: 'read_input', arguments: '' };
  const frames = [
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: args },
    { type: 'response.incomplete', response: {
      id: 'resp-partial', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ ...item, arguments: args }],
    } },
  ];
  const server = await startModelServer(t, [sse(frames)]);
  const provider = openAI.create({ route: routeFor(openAI, server) });
  const registry = createToolRegistry();
  const execute = t.mock.method(registry, 'execute');
  const result = await runToolLoop({
    runInput: runInput(), provider, toolRegistry: registry, failFastCodes: ['VALIDATION_ERROR'],
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal(result.steps[0].finish_reason, 'max_output_tokens');
  assert.equal(result.steps[0].tool_results[0].call_id, id);
  assert.equal(result.steps[0].tool_results[0].result.code, 'VALIDATION_ERROR');
  assert.equal(execute.mock.callCount(), 0);
  assertPostPaths(server, openAI.path);
});

function anthropicFrames(blocks, reason = 'tool_use') {
  const start = (index, content_block) => ({ type: 'content_block_start', index, content_block });
  const delta = (index, delta) => ({ type: 'content_block_delta', index, delta });
  return [
    { type: 'message_start', message: { role: 'assistant', usage: { input_tokens: 6 } } },
    ...blocks.flatMap((block, index) => {
      let events;
      if (block.type === 'thinking') {
        events = [
          start(index, { type: 'thinking', thinking: '', signature: '' }),
          delta(index, { type: 'thinking_delta', thinking: block.thinking }),
          delta(index, { type: 'signature_delta', signature: block.signature }),
        ];
      } else if (block.type === 'text') {
        events = [start(index, { type: 'text', text: '' }), delta(index, { type: 'text_delta', text: block.text })];
      } else {
        const json = typeof block.input === 'string' ? block.input : JSON.stringify(block.input);
        const split = Math.floor(json.length / 2);
        events = [
          start(index, { ...block, input: {} }),
          ...[json.slice(0, split), json.slice(split)]
            .map(partial_json => delta(index, { type: 'input_json_delta', partial_json })),
        ];
      }
      return [...events, { type: 'content_block_stop', index }];
    }),
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ];
}

const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });

test('H07 Anthropic restores signed assistant blocks and pairs a parallel batch with tool_result IDs', loopTimeout, async t => {
  const blocks = [
    { type: 'thinking', thinking: 'Check the project manifest first.', signature: 'signed-replay-value' },
    { type: 'text', text: '先核对输入。' },
    toolUse('an-read', 'read_input', forbiddenRead),
    toolUse('an-ask', 'ask_user', question),
  ];
  const server = await startModelServer(t, [
    sse(anthropicFrames(blocks)),
    sse(anthropicFrames([toolUse('an-draft', 'write_draft', draft), toolUse('an-finish', 'finish', finish)])),
  ]);
  const route = routeFor(anthropic, server);
  const { first, recovered, events } = await recoverFromCheckpoint(t, () => anthropic.create({ route }));
  assertPostPaths(server, anthropic.path, anthropic.path);

  assert.equal(server.requests[0].headers['anthropic-version'], '2023-06-01');
  assert.ok(server.requests[0].body.tools.some(tool => tool.name === 'read_input' && tool.input_schema));
  assert.equal(first.steps[0].assistant.content, '先核对输入。');
  assert.deepEqual(first.native_continuation.assistant_content_blocks, blocks);
  const fragments = events.filter(event => event.type === 'tool_call_delta' && event.call_id === 'an-read');
  assert.equal(fragments.length, 2);
  assert.throws(() => JSON.parse(fragments[0].arguments_delta), SyntaxError);
  assert.deepEqual(JSON.parse(fragments.map(event => event.arguments_delta).join('')), forbiddenRead);
  const [assistant, results] = server.requests[1].body.messages.slice(-2);
  assert.deepEqual(assistant, { role: 'assistant', content: blocks });
  assert.equal(results.role, 'user');
  assert.deepEqual(results.content.map(part => [part.type, part.tool_use_id, part.is_error]), [
    ['tool_result', 'an-read', true], ['tool_result', 'an-ask', undefined],
  ]);
  assert.equal(JSON.parse(results.content[0].content).code, 'FORBIDDEN');
  assert.deepEqual(JSON.parse(results.content[1].content), { answered: true, answer });
  assert.equal(recovered.result.usage.total_tokens, 20);
});

test('H07 Anthropic max_tokens keeps partial JSON in the step and executes zero tools', loopTimeout, async t => {
  const raw = '{"version_id":"outside';
  const blocks = [toolUse('an-partial', 'read_input', raw)];
  const server = await startModelServer(t, [sse(anthropicFrames(blocks, 'max_tokens'))]);
  const provider = anthropic.create({ route: routeFor(anthropic, server) });
  const registry = createToolRegistry();
  const execute = t.mock.method(registry, 'execute');
  const events = [];
  const result = await runToolLoop({
    runInput: runInput(), provider, toolRegistry: registry,
    failFastCodes: ['VALIDATION_ERROR'], hooks: { onEvent: event => events.push(event) },
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  const [step] = result.steps;
  assert.equal(step.finish_reason, 'max_tokens');
  assert.deepEqual(step.native_continuation.partial_tool_inputs,
    [{ index: 0, id: 'an-partial', arguments_json: raw }]);
  assert.equal(step.tool_results[0].result.code, 'VALIDATION_ERROR');
  assert.equal(events.filter(event => event.type === 'tool_call').length, 0);
  assert.equal(execute.mock.callCount(), 0);
  assertPostPaths(server, anthropic.path);
});

function geminiChunk(parts, finishReason) {
  return { candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }] };
}

function geminiFrames(parts) {
  const split = Math.floor(parts.length / 2);
  return [
    geminiChunk(parts.slice(0, split)),
    geminiChunk(parts.slice(split), 'STOP'),
    { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 15 } },
  ];
}

test('H07 Gemini restores full signed model parts and pairs parallel calls with responses', loopTimeout, async t => {
  const parts = [
    { text: 'Check manifest.', thought: true, thoughtSignature: 'dGhvdWdodA==' },
    { functionCall: { id: 'gem-read', name: 'read_input', args: forbiddenRead }, thoughtSignature: 'cmVhZA==' },
    { text: '先核对输入。' },
    { functionCall: { name: 'ask_user', args: question }, thoughtSignature: 'YXNr' },
  ];
  const completion = [
    { functionCall: { id: 'gem-draft', name: 'write_draft', args: draft } },
    { functionCall: { id: 'gem-finish', name: 'finish', args: finish } },
  ];
  const server = await startModelServer(t, [sse(geminiFrames(parts)), sse(geminiFrames(completion))]);
  const route = routeFor(gemini, server);
  const { first, recovered } = await recoverFromCheckpoint(t, () => gemini.create({ route }));

  assertPostPaths(server, gemini.path, gemini.path);
  assert.equal(first.steps[0].assistant.content, '先核对输入。');
  assert.deepEqual(first.native_continuation.model_parts, parts);
  const calls = first.steps[0].assistant.tool_calls;
  assert.equal(calls[0].call_id, 'gem-read');
  assert.match(calls[1].call_id, /^gemini-3-[a-f0-9-]+$/);
  const [model, functions] = server.requests[1].body.contents.slice(-2);
  assert.deepEqual(model, { role: 'model', parts });
  assert.equal(functions.role, 'user');
  const [errorResult, answeredResult] = functions.parts.map(part => part.functionResponse);
  assert.equal(errorResult.id, parts[1].functionCall.id);
  assert.equal(errorResult.name, parts[1].functionCall.name);
  assert.equal(errorResult.response.error, true);
  assert.equal(errorResult.response.code, 'FORBIDDEN');
  assert.deepEqual(answeredResult, { name: 'ask_user', response: { answered: true, answer } });
  assert.deepEqual(recovered.native_continuation.model_parts, completion);
  assert.equal(recovered.result.usage.total_tokens, 30);
});

test('H07 Gemini rejects an SSE stream that ends before a terminal candidate', loopTimeout, async t => {
  const server = await startModelServer(t, [sse([
    geminiChunk([{ text: 'Stream started.' }, { functionCall: { id: 'gem-early', name: 'write_draft', args: draft } }]),
  ])]);
  const provider = gemini.create({ route: routeFor(gemini, server) });
  const registry = createToolRegistry();
  const execute = t.mock.method(registry, 'execute');
  const events = [];
  const result = await runToolLoop({
    runInput: runInput(), provider, toolRegistry: registry, hooks: { onEvent: event => events.push(event) },
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'UPSTREAM_UNAVAILABLE');
  assert.deepEqual(events, [{ type: 'text_delta', text: 'Stream started.' }]);
  assert.equal(execute.mock.callCount(), 0);
  assert.deepEqual(result.drafts, []);
  assertPostPaths(server, gemini.path);
});

for (const protocol of [openAI, anthropic, gemini]) {
  test('H07 ' + protocol.dialect + ' maps HTTP 429 and Retry-After to a retryable error', loopTimeout, async t => {
    const server = await startModelServer(t, [httpError(429, { 'Retry-After': '3' })]);
    const provider = protocol.create({ route: routeFor(protocol, server) });
    await assert.rejects(() => Array.fromAsync(provider.stream({ messages: [{ role: 'user', content: 'Test' }] })), {
      code: 'RATE_LIMITED', status: 429, retryAfterMs: 3000, retryable: true,
      message: 'Model endpoint returned HTTP 429',
    });
    assertPostPaths(server, protocol.path);
  });
}

test('H07 internal_only surfaces the intranet 503 and sends zero cloud requests', loopTimeout, async t => {
  const internal = await startModelServer(t, [httpError(503)]);
  const cloud = await startModelServer(t, []);
  const cloudEndpoint = 'https://api.openai.com/v1/responses';
  const attempts = [];
  const router = createProviderRouter({
    fetchImpl(url, options) {
      attempts.push(url);
      if (url === cloudEndpoint) return fetch(cloud.endpoint + openAI.path, options);
      assert.equal(url, internal.endpoint + intranet.path);
      return fetch(url, options);
    },
  });
  router.registerRoute(routeFor(intranet, internal, { id: 'inside', zone: 'internal' }));
  router.registerRoute(routeFor(openAI, cloud, { id: 'outside', zone: 'cloud', endpoint: cloudEndpoint }));
  assert.deepEqual(router.listRoutes().map(route => [route.id, route.zone]), [['inside', 'internal'], ['outside', 'cloud']]);

  const input = runInput({ route_id: 'auto', route_policy: 'internal_only' });
  const { route, adapter } = router.resolve({ runInput: input, requireTools: true });
  assert.equal(route.id, 'inside');
  const result = await runToolLoop({ runInput: input, provider: adapter, toolRegistry: createToolRegistry() });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'UPSTREAM_UNAVAILABLE');
  assert.equal(result.error.status, 503);
  assert.equal(result.error.message, 'Model endpoint returned HTTP 503');
  assertPostPaths(internal, intranet.path);

  assert.throws(() => router.resolve({ runInput: { ...input, route_id: 'outside' } }),
    { code: 'ROUTE_POLICY_VIOLATION', status: 403 });
  assert.deepEqual(attempts, [internal.endpoint + intranet.path]);
  assert.equal(cloud.requests.length, 0);
});
