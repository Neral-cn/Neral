// 模型接入：保存用户配置的 API，并在服务端调用模型。
// 密钥只保存在本机配置文件里（默认 ~/.neral/ai.json），不会出现在接口响应里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROVIDERS = ['openai', 'anthropic', 'gemini'];
const DEFAULTS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};
const requestModel = (url, options) => fetch(url, { ...options, redirect: 'error' });
const TIMEOUT = 90_000;

const trimBase = (value) => (typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '');

function reasoningProfile(config) {
  const model = config.model.toLowerCase();
  const origin = URL.parse(config.baseUrl)?.origin;
  if (config.provider === 'openai' && origin === 'https://api.deepseek.com' &&
      ['deepseek-flash', 'deepseek-v4-pro'].includes(model)) {
    // DeepSeek accepts medium and xhigh as aliases for high; each gets its own output allowance.
    return { kind: 'deepseek', levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] };
  }
  if (config.provider === 'openai' && origin === 'https://api.openai.com' &&
      /^(?:gpt-5(?:\.[1-6])?(?:-mini|-nano)?|gpt-6(?:\.[12])?-(?:sol|astra)|o[134](?:-mini)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) {
    return { kind: 'openai', levels: ['low', 'medium', 'high'] };
  }
  if (config.provider === 'anthropic' && origin === 'https://api.anthropic.com' &&
      /^claude-(?:(?:opus|sonnet)-4-[678]|(?:opus|sonnet|haiku)-5(?:-5)?)(?:-\d{8})?$/.test(model)) {
    return { kind: 'anthropic', levels: ['low', 'medium', 'high'] };
  }
  if (config.provider === 'gemini' && origin === 'https://generativelanguage.googleapis.com') {
    if (model === 'gemini-3-pro-preview') return { kind: 'gemini', levels: ['low', 'high'] };
    if (/^gemini-(?:3\.1-pro-preview|3(?:\.[15678])?-flash(?:-lite)?(?:-preview)?)(?:-\d{2}-\d{2})?$/.test(model)) {
      return { kind: 'gemini', levels: ['low', 'medium', 'high'] };
    }
  }
  return { levels: [] };
}

function failConfig(message) {
  throw Object.assign(new Error(message), { status: 422 });
}

export function createAiService({ configDir = process.env.NERAL_CONFIG_DIR || path.join(os.homedir(), '.neral'), configStore = null, usage = null } = {}) {
  const file = path.join(configDir, 'ai.json');
  let configs = null;

  const load = () => {
    if (configs) return configs;
    try {
      configs = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      configs = {};
    }
    return configs;
  };
  const save = () => {
    fs.mkdirSync(configDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(configs, null, 1));
    fs.renameSync(tmp, file);
  };
  // 自托管模式传入数据库存储；桌面/演示模式继续使用本机 JSON 文件。
  const write = (userId, config) => {
    if (!configStore) {
      load()[userId] = config;
      save();
      return;
    }
    configStore.set(userId, config);
  };
  const remove = (userId) => {
    if (!configStore) {
      delete load()[userId];
      save();
      return;
    }
    configStore.delete(userId);
  };

  const of = (userId) => configStore ? configStore.get(userId) : load()[userId] ?? null;
  const masked = (config) => config && {
    provider: config.provider,
    baseUrl: config.baseUrl,
    model: config.model,
    reasoning_levels: reasoningProfile(config).levels,
    output_budget_boost: true,
    label: config.label || '',
    keyHint: config.key ? `••••${config.key.slice(-4)}` : '',
    configured: true,
    updated_at: config.updated_at,
  };

  function connection(userId, body, listing = false) {
    const previous = of(userId);
    const provider = String(body.provider ?? (listing ? previous?.provider : ''));
    if (!PROVIDERS.includes(provider)) failConfig('请选择支持的接口协议');
    let baseUrl = trimBase(body.baseUrl ?? (listing ? previous?.baseUrl : '')) || DEFAULTS[provider];
    if (provider === 'openai') baseUrl = baseUrl.replace(/\/chat\/completions$/i, '');
    if (provider === 'anthropic') baseUrl = baseUrl.replace(/\/v1(?:\/messages)?$/i, '');
    if (provider === 'gemini') baseUrl = baseUrl.replace(/\/v1beta$/i, '');
    const url = URL.parse(baseUrl);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || /[\\\s]/.test(baseUrl) || baseUrl.length > 512) {
      failConfig('请填写有效的 HTTP(S) 基础地址，不要包含账号、参数或片段');
    }
    baseUrl = trimBase(url.href);
    const same = previous?.provider === provider && previous?.baseUrl === baseUrl;
    const supplied = String(body.key ?? '').trim();
    if (supplied.length > 400 || /[\r\n]/.test(supplied)) failConfig('密钥格式不正确');
    const key = supplied || (same ? previous.key : '');
    if (!key) failConfig(previous && !same ? '更换协议或接口地址时需要重新输入 API Key' : '请填写 API Key');
    const model = String(body.model ?? '').trim();
    if (!listing && (!model || model.length > 120)) failConfig('请填写有效的模型 ID');
    return { provider, baseUrl, model, key, label: String(body.label ?? (same ? previous.label : '')).trim().slice(0,60),
      updated_at: new Date().toISOString() };
  }

  return {
    status(userId) {
      const config = of(userId);
      return config ? masked(config) : { configured: false, provider: null, baseUrl: '', model: '', label: '', keyHint: '', updated_at: null };
    },
    save(userId, body = {}) {
      const config = connection(userId, body);
      write(userId, config);
      return masked(config);
    },
    async testDraft(userId, body) {
      const config = connection(userId, body);
      return createAiService({ configStore: { get: () => config }, usage }).test(userId);
    },
    clear(userId) {
      remove(userId);
      return { configured: false };
    },
    async test(userId) {
      const config = of(userId);
      if (!config) throw Object.assign(new Error('还没有配置 API'), { status: 409 });
      const started = Date.now();
      const text = await this.complete(userId, [
        { role: 'user', content: '请只回复两个字：可用' },
      ], { maxTokens: 32 });
      return { ok: true, latency_ms: Date.now() - started, sample: text.slice(0, 120) };
    },
    // 从上游读取可用模型。允许传入尚未保存的草稿（provider/baseUrl/key），
    // 这样用户只填 Key 就能先拉列表再确定模型；缺省字段回退到已保存的配置。
    async listModels(userId, body = {}) {
      const { provider, baseUrl, key } = connection(userId, body, true);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const models = provider === 'gemini'
          ? await listGeminiModels(baseUrl, key, controller.signal)
          : provider === 'anthropic'
            ? await listAnthropicModels(baseUrl, key, controller.signal)
            : await listOpenaiModels(baseUrl, key, controller.signal);
        return { models: [...new Set(models)].sort((a, b) => a.localeCompare(b)) };
      } catch (error) {
        if (error.name === 'AbortError') throw Object.assign(new Error('获取模型列表超时'), { status: 504 });
        throw Object.assign(new Error(sanitize(error.message, key)), { status: 502 });
      } finally {
        clearTimeout(timer);
      }
    },
    // 调用模型，返回纯文本。消息格式：{ role: 'user'|'assistant', content }
    async complete(userId, messages, { maxTokens = 1200, system, workspaceOutput = false, reasoningEffort,
      outputBudgetMultiplier = 1, signal, tools, onUsage } = {}) {
      const config = of(userId);
      if (!config) throw Object.assign(new Error('还没有配置 API'), { status: 409 });
      const record = body => {
        usage?.record(userId,config.provider,config.model,body);
        onUsage?.(config.provider, body);
      };
      const profile = reasoningProfile(config);
      const effort = reasoningEffort === 'auto' ? undefined : reasoningEffort;
      if (effort !== undefined && !profile.levels.includes(effort)) {
        throw modelFailure('当前模型不支持该思考强度，请重新选择。', 'AI_REASONING_UNSUPPORTED', 422);
      }
      if (outputBudgetMultiplier !== 1 && outputBudgetMultiplier !== 1.5) {
        throw modelFailure('输出额度只支持常规和 1.5 倍两个档位。', 'AI_OUTPUT_BUDGET_UNSUPPORTED', 422);
      }
      // Reasoning tokens and the final answer share the output budget.
      const budgets = { medium: 12_288, high: 16_384, xhigh: 24_576, max: 32_768 };
      const limit = Math.round(Math.max(budgets[effort] ?? 0, maxTokens) * outputBudgetMultiplier);
      const retryCeiling = 16_384 * outputBudgetMultiplier;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT);
      try {
        const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        requestSignal.throwIfAborted();
        if (config.provider === 'openai') return await callOpenai(config, messages, system, limit, requestSignal, {
          workspaceOutput, kind: profile.kind, effort, retryCeiling, record, tools,
        });
        if (config.provider === 'anthropic') return await callAnthropic(config, messages, system, limit, requestSignal, effort, record, tools);
        return await callGemini(config, messages, system, limit, requestSignal, effort, record, tools);
      } catch (error) {
        if (controller.signal.aborted) throw modelFailure('模型请求超时，请稍后重试。', 'AI_TIMEOUT', 504);
        throw modelFailure(sanitize(error.message, config.key), error.code, error.status);
      } finally {
        clearTimeout(timer);
      }
    },
  };

  function sanitize(message, key) {
    let text = String(message ?? '模型调用失败');
    if (key) text = text.split(key).join('••••');
    return text.slice(0, 300);
  }
}

function modelFailure(message, code = 'UPSTREAM_UNAVAILABLE', status = 502) {
  return Object.assign(new Error(message), { code, status });
}

function modelHttpFailure(status, message) {
  if (status === 401 || status === 403) return modelFailure('模型服务拒绝访问，请检查 API 密钥和模型权限。', 'AI_ACCESS_DENIED');
  if (status === 402) return modelFailure('模型账户余额不足，请检查服务商账户。', 'AI_BALANCE');
  if (status === 429) return modelFailure('模型服务请求过于频繁，请稍后重试。', 'AI_RATE_LIMITED', 429);
  return modelFailure(message || `模型服务请求失败（HTTP ${status}）。`);
}

function modelText(text, finish) {
  const reason = String(finish ?? '').toLowerCase();
  if (['length', 'max_tokens'].includes(reason)) {
    throw modelFailure('模型达到输出额度，回复未生成完整。请缩短要求或分段生成。', 'AI_OUTPUT_LIMIT');
  }
  if (['content_filter', 'safety', 'refusal'].includes(reason)) {
    throw modelFailure('模型服务未返回可用内容。', 'AI_CONTENT_UNAVAILABLE');
  }
  if (['insufficient_system_resource', 'aborted', 'error'].includes(reason)) {
    throw modelFailure('模型服务中途停止生成，请稍后重试。', 'AI_GENERATION_INTERRUPTED');
  }
  if (typeof text !== 'string' || !text.trim()) throw modelFailure('模型返回了空回复，请重试。', 'AI_EMPTY_RESPONSE');
  return text.trim();
}

async function callOpenai(config, messages, system, maxTokens, signal, { workspaceOutput, kind, effort, retryCeiling, record, tools }) {
  const deepSeek = kind === 'deepseek';
  const direct = effort ? effort === 'none' : workspaceOutput || maxTokens <= 128;
  const jsonOutput = deepSeek && workspaceOutput;
  const instruction = jsonOutput
    ? (system ?? '') + '\n本次仅输出一个合法的 JSON 对象。不要使用 Markdown 代码围栏。结构为 {"reply":"简短说明","actions":[{"type":"save_document","name":"文件名.扩展名","content":"完整文件内容","category":"report"}]}。'
    : system;
  const input = [...(instruction ? [{ role: 'system', content: instruction }] : []), ...messages.map(({ role, content }) => ({ role, content }))];
  const request = async (limit, useDirectMode) => {
    const response = await requestModel(config.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.key },
      body: JSON.stringify({
        model: config.model, messages: input,
        ...(tools && { tools: tools.map(fn => ({ type: 'function', function: fn })) }),
        ...(kind === 'openai'
          ? { max_completion_tokens: limit, ...(effort && { reasoning_effort: effort }) }
          : { max_tokens: limit, temperature: 0.3 }),
        ...(deepSeek && (useDirectMode
          ? { thinking: { type: 'disabled' } }
          : { reasoning_effort: effort || 'low' })),
        ...(jsonOutput && { response_format: { type: 'json_object' } }),
      }),
      signal,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.error) throw modelHttpFailure(response.status, body?.error?.message);
    record(body);
    return body?.choices?.[0];
  };
  let choice = await request(maxTokens, direct);
  // One Swarm reservation pays for one request. Never silently retry that turn.
  if (deepSeek && !tools && !effort && choice?.finish_reason === 'length') {
    // Retry generation before returning anything to the caller's file/action handling.
    if (!direct) choice = await request(maxTokens, true);
    else if (workspaceOutput && maxTokens < retryCeiling) choice = await request(Math.min(retryCeiling, maxTokens * 2), true);
  }
  if (tools && choice?.message?.tool_calls?.length) {
    modelText('tool', choice.finish_reason);
    return choice.message.tool_calls.map(c => ({ name: c.function.name, args: JSON.parse(c.function.arguments) }));
  }
  return modelText(choice?.message?.content, choice?.finish_reason);
}

async function callAnthropic(config, messages, system, maxTokens, signal, effort, record, tools) {
  const response = await requestModel(config.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': config.key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: config.model,
      max_tokens: maxTokens,
      ...(tools && { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) }),
      ...(effort && { thinking: { type: 'adaptive' }, output_config: { effort } }),
      ...(system ? { system } : {}),
      messages: messages.map(({ role, content }) => ({ role: role === 'assistant' ? 'assistant' : 'user', content })),
    }),
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.error) throw modelHttpFailure(response.status, body?.error?.message);
  record(body);
  if (tools && body?.stop_reason === 'tool_use') {
    return body.content.filter(part => part.type === 'tool_use').map(c => ({ name: c.name, args: c.input }));
  }
  const text = (body?.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('');
  return modelText(text, body?.stop_reason);
}

async function callGemini(config, messages, system, maxTokens, signal, effort, record, tools) {
  const url = `${config.baseUrl}/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.key)}`;
  const response = await requestModel(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(tools && { tools: [{ functionDeclarations: tools }] }),
      contents: messages.map(({ role, content }) => ({ role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }] })),
      generationConfig: {
        maxOutputTokens: maxTokens, temperature: 0.3,
        ...(effort && { thinkingConfig: { thinkingLevel: effort.toUpperCase() } }),
      },
    }),
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.error) throw modelHttpFailure(response.status, body?.error?.message);
  record(body);
  const candidate = body?.candidates?.[0];
  if (tools && candidate?.finishReason === 'STOP') {
    const calls = (candidate.content?.parts ?? []).filter(part => part.functionCall);
    if (calls.length) return calls.map(({ functionCall: c }) => ({ name: c.name, args: c.args }));
  }
  const text = (candidate?.content?.parts ?? []).filter(part => !part.thought).map(part => part.text ?? '').join('');
  return modelText(text, candidate?.finishReason ?? body?.promptFeedback?.blockReason);
}

// ---------- 模型列表 ----------
const asId = (row) => (typeof row === 'string' ? row : row?.id || row?.name || '');

async function listOpenaiModels(baseUrl, key, signal) {
  const response = await requestModel(baseUrl + '/models', {
    headers: { Authorization: 'Bearer ' + key },
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message || 'HTTP ' + response.status);
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  return rows.map(asId).filter((id) => typeof id === 'string' && id);
}

async function listAnthropicModels(baseUrl, key, signal) {
  const response = await requestModel(baseUrl + '/v1/models?limit=1000', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message || 'HTTP ' + response.status);
  return (body?.data ?? []).map(asId).filter((id) => typeof id === 'string' && id);
}

async function listGeminiModels(baseUrl, key, signal) {
  const response = await requestModel(`${baseUrl}/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}`, { signal });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message || 'HTTP ' + response.status);
  return (body?.models ?? []).map(asId).map((id) => String(id).replace(/^models\//, '')).filter(Boolean);
}
