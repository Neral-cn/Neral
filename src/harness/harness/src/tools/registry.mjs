import { assertToolRegistry } from '../domain/contracts.mjs';
import {
  ALLOWED_V1_TOOL_SET, DEFAULT_LIMITS, ERROR_CODES, HarnessError, isNonEmptyString, sha256Hex,
} from '../domain/types.mjs';
import { assertToolAccess, assertVersionAccess } from '../security/policy.mjs';
import { runLocalTool, sandboxUnavailable } from '../sandbox/client.mjs';

const string = { type: 'string' };
const nonblank = { type: 'string', pattern: '\\S' };
const definitions = [
  define('read_input', 'Read a fixed project file version from the run manifest.', {
    version_id: nonblank,
  }, ['version_id']),
  define('write_draft', 'Create or replace a draft deliverable in this run.', {
    logical_key: { ...string, pattern: '^[a-zA-Z0-9_-]{1,64}$' },
    filename: { ...nonblank, maxLength: 125 }, content: string, mime_type: string,
  }, ['logical_key', 'filename', 'content']),
  define('ask_user', 'Pause the run to request information from the user.', {
    question: { ...nonblank, maxLength: 4000 }, context_hint: string,
  }, ['question']),
  define('finish', 'Select draft deliverables and return a summary, optional changes, and check results to the controller.', {
    summary: { ...nonblank, maxLength: 2000 },
    draft_keys: { type: 'array', items: string },
    changes: { type: 'array', maxItems: 32, items: { ...nonblank, maxLength: 400 } },
    checks: {
      type: 'array', maxItems: 32,
      items: {
        type: 'object',
        properties: { name: { ...nonblank, maxLength: 120 }, passed: { type: 'boolean' }, details: { ...string, maxLength: 400 } },
        required: ['name', 'passed'],
        additionalProperties: false,
      },
    },
  }, ['summary']),
];

function define(name, description, properties, required) {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}

function invalid(message) {
  throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, message);
}

function validateArguments(args, { properties, required }) {
  if (!args || ![null, Object.prototype].includes(Object.getPrototypeOf(args))) {
    invalid('Tool arguments must be a plain object');
  }
  if (required.some(key => !Object.hasOwn(args, key))) invalid('Missing required tool argument');
  // Snapshot own data properties only. Optional arguments cannot come from a prototype.
  const clean = Object.create(null);
  for (const key of Reflect.ownKeys(args)) {
    if (!Object.hasOwn(properties, key)) invalid('Unknown tool argument');
    const descriptor = Object.getOwnPropertyDescriptor(args, key);
    if (!descriptor.enumerable || !('value' in descriptor)) invalid('Invalid tool argument');
    const value = descriptor.value;
    const schema = properties[key];
    if (schema.type === 'array') {
      if (!Array.isArray(value)) invalid(key + ' must be an array');
      if (schema.maxItems !== undefined && value.length > schema.maxItems) invalid(key + ' exceeds the item limit');
      clean[key] = [];
      for (const item of value) {
        if (schema.items.type === 'object') {
          clean[key].push(validateArguments(item, schema.items));
        } else {
          if (typeof item !== schema.items.type) invalid(key + ' contains an invalid item');
          if (schema.items.pattern && (!isNonEmptyString(item) || !new RegExp(schema.items.pattern).test(item))) {
            invalid(key + ' contains an invalid item');
          }
          if (schema.items.maxLength && item.length > schema.items.maxLength) {
            invalid(key + ' contains an item exceeding the length limit');
          }
          clean[key].push(item);
        }
      }
    } else if (schema.type === 'boolean') {
      if (typeof value !== 'boolean') invalid(key + ' must be a boolean');
      clean[key] = value;
    } else {
      if (typeof value !== 'string') invalid(key + ' must be a string');
      if (schema.pattern && (!isNonEmptyString(value) || !new RegExp(schema.pattern).test(value))) {
        invalid(key + ' does not match the required format');
      }
      if (schema.maxLength && value.length > schema.maxLength) {
        invalid(key + ' exceeds the length limit');
      }
      clean[key] = value;
    }
  }
  return clean;
}

function validateDraftName(name) {
  if (name.trim() === '.' || name.includes('..') || /[/\\:\x00-\x1f\x7f]/.test(name)) {
    invalid('Draft filename and logical key must be single path components');
  }
}

export function createToolRegistry({
  maxInputReadBytes = DEFAULT_LIMITS.maxInputReadBytes,
  maxOutputBytes = DEFAULT_LIMITS.maxOutputBytes,
  maxDraftFiles = DEFAULT_LIMITS.maxDraftFiles,
  runTool = runLocalTool,
} = {}) {
  for (const limit of [maxInputReadBytes, maxOutputBytes, maxDraftFiles]) {
    if (!Number.isSafeInteger(limit) || limit < 0) invalid('Tool limits must be nonnegative integers');
  }
  const execute = async (name, payload, signal) => {
    const result = await runTool(name, payload, { signal });
    if (result?.ok !== true) throw sandboxUnavailable();
    return result;
  };
  const handlers = {
    async read_input({ version_id }, { runInput, projectPort, signal }) {
      const item = assertVersionAccess(runInput, version_id, runInput.project_id);
      const allowedVersionIds = runInput.input_manifest
        .filter(entry => entry.project_id === runInput.project_id).map(entry => entry.version_id);
      const version = await projectPort.readVersion(runInput.project_id, version_id, { allowedVersionIds });
      if (version.version_id !== version_id) {
        throw new HarnessError(ERROR_CODES.FORBIDDEN, 'Project port returned an unrequested version');
      }
      const bytes = version.content;
      if (!Buffer.isBuffer(bytes)) invalid('Project port must return file bytes');
      if (bytes.length > maxInputReadBytes) {
        throw new HarnessError(ERROR_CODES.OUTPUT_TOO_LARGE, 'Input exceeds the byte limit');
      }
      const sha256 = sha256Hex(bytes);
      if (item.sha256 != null && sha256 !== item.sha256.toLowerCase()) {
        throw new HarnessError(ERROR_CODES.CHECKSUM_MISMATCH, 'Input bytes differ from the manifest checksum');
      }
      const name = version.name ?? item.name ?? version_id;
      const result = await execute('read_input', { version_id, name, bytes: bytes.toString('base64') }, signal);
      if (result.sha256 !== sha256 || result.version_id !== version_id || typeof result.content !== 'string') {
        throw sandboxUnavailable();
      }
      return result;
    },
    async write_draft({ logical_key, filename, content, mime_type }, { drafts, writeDraft, signal }) {
      validateDraftName(logical_key);
      validateDraftName(filename);
      const size = Buffer.byteLength(content, 'utf8');
      if (size > maxOutputBytes) throw new HarnessError(ERROR_CODES.OUTPUT_TOO_LARGE, 'Draft exceeds the byte limit');
      if (!drafts.has(logical_key) && drafts.size >= maxDraftFiles) invalid('Draft file limit reached');
      const sha256 = sha256Hex(content);
      const result = await execute('write_draft', { logical_key, filename, content }, signal);
      if (result.sha256 !== sha256 || result.size !== size || result.logical_key !== logical_key || result.filename !== filename) {
        throw sandboxUnavailable();
      }
      signal?.throwIfAborted();
      if (writeDraft) await writeDraft(logical_key, { name: filename, bytes: content });
      drafts.set(logical_key, { logical_key, filename, content, mime_type: mime_type ?? 'text/markdown', size, sha256 });
      return { ok: true, logical_key, filename, size, sha256 };
    },
    async ask_user({ question, context_hint }, { signal }) {
      const result = await execute('ask_user', { question, context_hint }, signal);
      if (result.action !== 'waiting_user' || result.question !== question) throw sandboxUnavailable();
      return result;
    },
    async finish({ summary, draft_keys, changes, checks }, { drafts, allowEmptyDeliverables, signal }) {
      const keys = draft_keys ?? [...drafts.keys()];
      if (new Set(keys).size !== keys.length || keys.some(key => !drafts.has(key))) invalid('Invalid draft selection');
      if (!keys.length && allowEmptyDeliverables !== true) invalid('At least one draft deliverable is required');
      const payload = {
        summary, draft_keys: keys,
        ...(changes !== undefined ? { changes } : {}),
        ...(checks !== undefined ? { checks } : {}),
      };
      const result = await execute('finish', payload, signal);
      if (result.action !== 'finish' || result.summary !== summary ||
          !Array.isArray(result.draft_keys) || result.draft_keys.length !== keys.length ||
          result.draft_keys.some((key, index) => key !== keys[index]) ||
          (changes !== undefined && JSON.stringify(result.changes) !== JSON.stringify(changes)) ||
          (checks !== undefined && JSON.stringify(result.checks) !== JSON.stringify(checks))) throw sandboxUnavailable();
      return result;
    },
  };
  return assertToolRegistry({
    listDefinitions(allowedTools) {
      const allowed = new Set(allowedTools);
      return structuredClone(definitions.filter(({ name }) => ALLOWED_V1_TOOL_SET.has(name) && allowed.has(name)));
    },
    async execute(toolCall, ctx) {
      const name = toolCall?.name;
      assertToolAccess(ctx.runInput, name);
      const definition = definitions.find(tool => tool.name === name);
      const args = validateArguments(toolCall.arguments, definition.parameters);
      return handlers[name](args, ctx);
    },
  });
}
