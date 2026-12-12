import { ERROR_CODES, HarnessError } from './types.mjs';

function assertMethods(obj, name, methods) {
  if (!obj || typeof obj !== 'object') {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, `${name} must be an object`);
  }
  for (const method of methods) {
    if (typeof obj[method] !== 'function') {
      throw new HarnessError(
        ERROR_CODES.VALIDATION_ERROR,
        `${name} is missing required method "${method}"`
      );
    }
  }
  return obj;
}

/**
 * Worker <-> Model ProviderAdapter contract (B -> A).
 *
 * stream(request, options) returns an AsyncIterable yielding normalized events:
 *  - { type: 'text_delta', text: string }
 *  - { type: 'tool_call_delta', call_id: string, name?: string, arguments_delta: string }
 *  - { type: 'tool_call', call_id: string, name: string, arguments_json: string, arguments?: object, native?: object }
 *  - { type: 'usage', input_tokens: number, output_tokens: number, total_tokens?: number, cost_usd?: number | null }
 *  - { type: 'stop', finish_reason: string, native_continuation?: object }
 *  - { type: 'error', error: HarnessError | { code, message, retryable?, retryAfterMs? } }
 */
export function assertProviderAdapter(adapter) {
  assertMethods(adapter, 'ProviderAdapter', ['stream']);
  if (typeof adapter.name !== 'string' || !adapter.name.trim()) {
    throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'ProviderAdapter.name is required');
  }
  return adapter;
}

/**
 * Worker <-> Restricted ToolRegistry contract (B -> A).
 */
export function assertToolRegistry(registry) {
  return assertMethods(registry, 'ToolRegistry', ['listDefinitions', 'execute']);
}

