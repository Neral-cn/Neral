const MASK = '[REDACTED]';
const sensitiveKeys = new Set([
  'authorization', 'xapikey', 'apikey', 'token', 'secret', 'password',
  'credential', 'credentials', 'prompt', 'messages', 'content', 'rawbody',
  'filebytes', 'nativecontinuation', 'answer',
]);
const logFields = [
  'timestamp', 'run_id', 'project_id', 'task_id', 'stage', 'step_no',
  'route_id', 'latency_ms', 'error_code', 'retryable', 'usage', 'status', 'event',
];

// An Authorization header can include a scheme and several credential parameters.
const header = /(\bauthorization[ \t]*:[ \t]*)[^\r\n]+/gi;
const assignment = /((?:^|[^\w-])["']?(?:x-api-key|api[_-]?key|authorization|token|password|secret)["']?[ \t]*[:=][ \t]*)(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]"']+)/gi;
const bearer = /(\bbearer[ \t]+)(?:\[REDACTED\]|[^\s,;&}\]"']+)/gi;
const apiKey = /(?:\bsk-[\w-]+|\bAIza[\w-]+)/g;

export function redactText(text) {
  return String(text ?? '').replace(header, '$1' + MASK)
    .replace(assignment, (_, prefix) => prefix + MASK)
    .replace(bearer, '$1' + MASK)
    .replace(apiKey, MASK);
}

export function redactObject(obj) {
  const ancestors = new WeakSet();
  function clone(value) {
    if (typeof value === 'string') return redactText(value);
    if (value === null || typeof value !== 'object') return value;
    if (ancestors.has(value)) return '[Circular]';
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return MASK;
    ancestors.add(value);
    const result = Array.isArray(value) ? [] : {};
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable) continue;
      const sensitive = sensitiveKeys.has(key.toLowerCase().replace(/[_-]/g, ''));
      const field = sensitive || !('value' in descriptor) ? MASK : clone(descriptor.value);
      Object.defineProperty(result, key, {
        value: field, enumerable: true, writable: true, configurable: true,
      });
    }
    ancestors.delete(value);
    return result;
  }
  return clone(obj);
}

function safeUsage(usage) {
  const result = {};
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens', 'cost_usd']) {
    const value = Object.getOwnPropertyDescriptor(usage, key)?.value;
    if (Number.isFinite(value) || (key === 'cost_usd' && value === null)) result[key] = value;
  }
  const status = Object.getOwnPropertyDescriptor(usage, 'cost_status')?.value;
  if (status === 'known' || status === 'unknown') result.cost_status = status;
  return result;
}

export function createSafeLogRecord(record) {
  const result = {};
  for (const key of logFields) {
    const value = Object.getOwnPropertyDescriptor(record ?? {}, key)?.value;
    if (key === 'usage' && value && typeof value === 'object') result.usage = safeUsage(value);
    else if (typeof value === 'string') result[key] = redactText(value);
    else if (value === null || Number.isFinite(value) || typeof value === 'boolean') result[key] = value;
  }
  return result;
}
