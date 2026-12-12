import { RunError } from '../domain/run.mjs';
import { createCodingClient } from './client.mjs';
import { readCodeBindings } from './config.mjs';

const text = { type: 'string' };
const line = { type: 'integer', minimum: 1 };
const file = { ...text, maxLength: 1024 };
const tools = [
  ['code_list', 'List files in the task checkout. Use a relative path or omit path to list the repository root.', { path: file }],
  ['code_search', 'Search text in the checkout using a literal query.', { query: { ...text, maxLength: 256 }, path: file }, ['query']],
  ['code_read', 'Read a line range from a UTF-8 source file, using a repository-relative path.',
    { path: file, start_line: line, end_line: line }, ['path']],
  ['code_edit', 'Replace exactly one occurrence of old_text in a source file. Read the relevant lines first.',
    { path: file, old_text: text, new_text: text }, ['path', 'old_text', 'new_text']],
  ['code_create', 'Create a UTF-8 file in the checkout. Existing files are preserved.',
    { path: file, content: text }, ['path', 'content']],
  ['code_diff', 'Inspect the Git diff for the current checkout.', {}],
  ['code_check', 'Run a configured check on the base commit with the staged patch applied. Re-run required checks after edits.',
    { check: text }, ['check']],
].map(([name, description, properties, required = []]) => ({
  name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
}));
const definitions = new Map(tools.map(tool => [tool.name, tool]));
const names = [...definitions.keys()];
const reserved = new Set(['changes.patch', 'checks.json']);
export const codingErrors = ['coding_host_unavailable', 'coding_session_unavailable'];

export async function configureCoding({ filename, socket, authToken = process.env.HARNESS_CODING_HOST_TOKEN }) {
  const bindings = await readCodeBindings(filename, socket);
  const repositories = new Map();
  for (const entry of bindings) {
    const client = createCodingClient(entry.socket, { authToken });
    const { binding, ok } = await client.health();
    if (!ok || ['project_id', 'repository_id', 'base_commit'].some(key => binding?.[key] !== entry[key])) {
      throw new RunError('coding_repository_denied', 403);
    }
    repositories.set(entry.project_id, { ...entry, client });
  }
  return createCodingRuntime(repositories);
}

function validateArgs(definition, args) {
  const { properties, required } = definition.parameters;
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      required.some(key => !Object.hasOwn(args, key)) ||
      Object.entries(args).some(([key, value]) => {
        if (!Object.hasOwn(properties, key)) return true;
        const schema = properties[key];
        return schema.type === 'integer' ? !Number.isSafeInteger(value) || value < schema.minimum :
          typeof value !== 'string' || value.length > (schema.maxLength ?? 128 * 1024);
      })) throw new RunError('coding_arguments_invalid', 422);
}

export function createCodingRuntime(repositories) {
  const select = input => {
    const repo = repositories.get(input.project_id);
    if (!repo || repo.agent_ids && !repo.agent_ids.includes(input.agent_id) ||
        repo.task_ids && !repo.task_ids.includes(input.task_id)) return undefined;
    return repo;
  };
  const matches = (input, repo) => input.code?.repository_id === repo.repository_id &&
    input.code.base_commit === repo.base_commit;

  return {
    attach(input) {
      const repo = select(input);
      if (!repo || input.code) return input;
      return { ...input, code: { repository_id: repo.repository_id, base_commit: repo.base_commit } };
    },
    grantedNames(input) {
      if (!input.code) return [];
      const repo = select(input);
      if (!repo || !matches(input, repo)) throw new RunError('coding_repository_denied', 403);
      return names;
    },
    async open(input, context) {
      if (!input.code) return undefined;
      const repo = select(input);
      if (!repo || !matches(input, repo)) throw new RunError('coding_repository_denied', 403);
      await context.validateAccess();
      const session = await repo.client.open({ ...input.code, project_id: input.project_id },
        context.savedCheckpoint?.coding_workspace, context.signal);
      let finished;
      return {
        guidance: { ...input.code, check_profiles: session.checks, instructions: session.guidance,
          workflow: 'Use the repository tools to edit the checkout. Run required checks on the final changes before finish.' },
        snapshot: () => session.snapshot(context.signal),
        close: session.close,
        artifacts() {
          if (!finished) throw new RunError('coding_finish_required', 422);
          return [
            { name: 'changes.patch', bytes: finished.patch },
            { name: 'checks.json', bytes: JSON.stringify({
              repository_id: input.code.repository_id,
              base_commit: finished.base_commit, checks: finished.checks,
            }, null, 2) + '\n' },
          ];
        },
        registry(delegate) {
          return {
            listDefinitions(allowed) {
              return [...delegate.listDefinitions(allowed), ...tools.filter(tool => allowed.includes(tool.name))];
            },
            async execute(call, ctx) {
              const definition = definitions.get(call.name);
              if (definition) {
                if (!ctx.runInput.allowed_tools.includes(call.name)) throw new RunError('coding_tool_denied', 403);
                validateArgs(definition, call.arguments);
                await context.validateAccess();
                let status = 'failed';
                try {
                  const result = await session.call(call.name, call.arguments, ctx.signal);
                  status = result.ok === false ? 'failed' : 'succeeded';
                  return { ok: true, ...result };
                } finally {
                  await context.recordCodingTool?.(call.name, status);
                }
              }
              const result = await delegate.execute(call, ctx);
              if (result.action === 'finish') {
                await context.validateAccess();
                if (result.draft_keys.length > 6 ||
                    result.draft_keys.some(key => reserved.has(ctx.drafts.get(key)?.filename.toLowerCase()))) {
                  throw new RunError('coding_draft_selection_invalid', 422);
                }
                const snapshot = await session.snapshot(ctx.signal);
                if (!snapshot.patch) throw new RunError('coding_changes_required', 422);
                if (session.checks.some(check => check.required &&
                    !snapshot.checks.some(result => result.id === check.id && result.exit_code === 0))) {
                  throw new RunError('coding_required_checks_pending', 422);
                }
                finished = snapshot;
              }
              return result;
            },
          };
        },
      };
    },
  };
}
