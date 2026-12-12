import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import { hash, RunError } from '../domain/run.mjs';
import { approvedMcpEndpoint, openHttpMcp, pluginTimeoutMs } from './mcp.mjs';

const maxPayload = 64 * 1024;
const maxStagedBytes = 2 * 1024 * 1024;
const nameChar = /[\p{L}\p{N}_. -]/u;
const grant = (entry, input) => entry.projectIds.includes(input.project_id) &&
  (!entry.agentIds || entry.agentIds.includes(input.agent_id));

function alias(plugin, tool) {
  const name = 'mcp__' + plugin + '__' + tool;
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name :
    name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 51) + '_' + hash(name).slice(0, 12);
}

function bounded(value, code) {
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > maxPayload) throw new RunError(code, 422);
  return value;
}

async function stageInputs(input, readVersion) {
  if (!input.allowed_tools.includes('read_input')) throw new RunError('plugin_workspace_input_denied', 403);
  if (input.input_manifest.length > 32) throw new RunError('plugin_input_limit', 422);
  const files = [];
  let size = 0;
  for (const [index, version] of input.input_manifest.entries()) {
    const bytes = Buffer.from(await readVersion(version.version_id));
    size += bytes.length;
    if (size > maxStagedBytes) throw new RunError('plugin_input_limit', 422);
    if (version.sha256 && hash(bytes) !== version.sha256.toLowerCase()) {
      throw new RunError('plugin_input_digest_mismatch', 422);
    }
    let name = [...(version.name ?? version.version_id)].map(char => nameChar.test(char) ? char : '_')
      .join('').slice(0, 80).trim().replace(/[. ]+$/, '').replaceAll('..', '_');
    if (!name || /^[-. ]|^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(name) ||
        files.some(file => file.name.toLowerCase() === name.toLowerCase())) {
      name = 'input-' + (index + 1) + '-' + name;
    }
    while (files.some(file => file.name.toLowerCase() === name.toLowerCase())) name = '_' + name;
    files.push({ name, bytes: bytes.toString('base64') });
  }
  return files;
}

export function createPluginRuntime({ config, local, allowedInternalHosts = [], defaultRoutePolicy = 'internal_only', fetchImpl }) {
  const declaredNames = config.mcp.flatMap(entry => entry.tools.map(tool => alias(entry.id, tool)));
  if (new Set(declaredNames).size !== declaredNames.length) throw new RunError('duplicate_plugin_tool_alias', 422);
  const remoteEndpoints = new Map(config.mcp.filter(item => item.transport === 'streamable_http')
    .map(item => [item.id, approvedMcpEndpoint(item, allowedInternalHosts)]));
  if (!local && (config.commands.length || config.mcp.some(item => item.transport === 'stdio'))) {
    throw new RunError('plugin_host_required', 422);
  }

  function grantsFor(input, policy = input.policy ?? input) {
    const routePolicy = policy.route_policy ?? input.policy?.route_policy;
    const configuredClassification = policy.data_classification ?? input.policy?.data_classification;
    const classification = (typeof configuredClassification === 'string' && configuredClassification.trim()) || 'internal';
    const mcp = config.mcp.filter(entry => {
      if (!grant(entry, input)) return false;
      if (entry.transport === 'stdio') return true;
      const allowed = entry.allowed_classifications;
      const allowedClassification = allowed?.includes(classification);
      if (allowed && !allowedClassification) return false;
      if (entry.zone === 'internal') return true;
      if (defaultRoutePolicy !== 'cloud_allowed' || routePolicy !== 'cloud_allowed') return false;
      return classification !== 'confidential' && classification !== 'restricted' || allowedClassification;
    });
    const commands = config.commands.filter(entry => grant(entry, input));
    const skills = config.skills.filter(entry => grant(entry, input));
    return { mcp, commands, skills, names: [
      ...mcp.flatMap(entry => entry.tools.map(tool => alias(entry.id, tool))),
      ...commands.map(entry => 'cli__' + entry.id),
      ...(skills.length ? ['read_skill'] : []),
    ], approvalRequiredTools: [
      ...mcp.flatMap(entry => (entry.approvalRequiredTools ?? []).map(tool => alias(entry.id, tool))),
      ...commands.filter(entry => entry.requiresApproval === true).map(entry => 'cli__' + entry.id),
    ] };
  }

  async function open({ input, runInput, context, builtinRegistry }) {
    const { mcp, commands, skills, approvalRequiredTools } = grantsFor(input, runInput);
    const scope = { run_id: context.runId ?? input.run_id ?? undefined, project_id: input.project_id, agent_id: input.agent_id };
    const enabled = new Set(runInput.allowed_tools);
    const required = new Set(input.required_tools);
    const validators = new Ajv({ strict: false, addUsedSchema: false, validateFormats: false, ownProperties: true });
    const modernValidators = new Ajv2020({ strict: false, addUsedSchema: false, validateFormats: false, ownProperties: true });
    const entries = new Map();
    const remoteSessions = [];
    const signal = context.signal;
    const stage = (entry) => entry.stageInputs ? stageInputs(runInput, context.readVersion) : undefined;
    const close = () => Promise.allSettled(remoteSessions.map(session => session.close()));

    function register(name, description, schema, invoke) {
      if (!enabled.has(name)) return;
      bounded(schema, 'plugin_schema_limit');
      const validator = schema.$schema?.includes('2020-12') ? modernValidators : validators;
      let validate;
      try { validate = validator.compile(schema); }
      catch { throw new RunError('plugin_schema_invalid', 422); }
      if (entries.size >= 64 || entries.has(name)) throw new RunError('plugin_tool_limit', 422);
      entries.set(name, { definition: { name, description: description?.slice(0, 1000) || name, parameters: schema },
        validate, invoke });
    }

    try {
      for (const entry of mcp) {
        const selected = entry.tools.filter(name => enabled.has(alias(entry.id, name)));
        if (!selected.length) continue;
        try {
          await context.validateAccess();
          let discovery;
          let remote;
          if (entry.transport === 'stdio') {
            discovery = await local.call({ kind: 'list', id: entry.id, ...scope, files: await stage(entry) }, signal);
          } else {
            remote = await openHttpMcp(entry, remoteEndpoints.get(entry.id), signal, fetchImpl);
            remoteSessions.push(remote);
            discovery = await remote.client.listTools(undefined, { signal, timeout: pluginTimeoutMs });
          }
          for (const tool of discovery.tools.filter(tool => selected.includes(tool.name))) {
            register(alias(entry.id, tool.name), tool.description, tool.inputSchema, async (args, toolSignal) => {
              const value = remote ? await remote.client.callTool({ name: tool.name, arguments: args },
                { signal: toolSignal, timeout: pluginTimeoutMs }) :
                await local.call({ kind: 'call', id: entry.id, ...scope, name: tool.name, args, files: await stage(entry) }, toolSignal);
              const content = value.content?.filter(item => item.type === 'text').map(item => item.text) ?? [];
              return { ok: value.isError !== true, untrusted_data: true, texts: content,
                structured_content: value.structuredContent };
            });
          }
        } catch (error) {
          signal.throwIfAborted();
          if (selected.some(name => required.has(alias(entry.id, name)))) {
            if (error instanceof RunError) throw error;
            throw new RunError('required_plugin_tool_unavailable', 503);
          }
          for (const name of selected) entries.delete(alias(entry.id, name));
          await context.recordPluginCall?.(entry.id, 'unavailable');
        }
      }
      for (const entry of commands) {
        register('cli__' + entry.id, entry.description, { type: 'object', additionalProperties: false }, async (_args, toolSignal) => {
          const value = await local.call({ kind: 'command', id: entry.id, ...scope, files: await stage(entry) }, toolSignal);
          return { ok: value.exit_code === 0, untrusted_data: true, ...value };
        });
      }
      const skillCatalog = skills.map(({ name, description }) => ({ name, description }));
      if (skills.length && enabled.has('read_skill')) {
        register('read_skill', 'Load the instructions or a bundled file from an enabled Agent Skill.', {
          type: 'object', properties: { name: { type: 'string', enum: skills.map(skill => skill.name) },
            file: { type: 'string', maxLength: 200 } },
          required: ['name'], additionalProperties: false,
        }, async ({ name, file }) => ({ ok: true, untrusted_data: true, name, content: await skills.find(skill => skill.name === name).read(file) }));
      }
      if ([...required].some(name => !entries.has(name) && !builtinRegistry.listDefinitions(runInput.allowed_tools)
        .some(tool => tool.name === name))) throw new RunError('required_plugin_tool_unavailable', 503);
      return {
        skills: enabled.has('read_skill') ? skillCatalog : [],
        approvalRequiredTools: approvalRequiredTools.filter(name => entries.has(name)),
        close,
        registry: {
          listDefinitions(allowed) {
            return [...builtinRegistry.listDefinitions(allowed), ...[...entries.values()]
              .filter(item => allowed.includes(item.definition.name))
              .map(item => item.definition)];
          },
          async execute(call, ctx) {
            const entry = entries.get(call.name);
            if (!entry) return builtinRegistry.execute(call, ctx);
            if (!ctx.runInput.allowed_tools.includes(call.name)) throw new RunError('plugin_tool_denied', 403);
            const args = bounded(call.arguments, 'plugin_input_limit');
            if (!entry.validate(args)) throw new RunError('plugin_arguments_invalid', 422);
            ctx.signal?.throwIfAborted();
            await context.validateAccess();
            let status = 'failed';
            try {
              const value = bounded(await entry.invoke(args, ctx.signal), 'plugin_result_limit');
              status = value.ok ? 'succeeded' : 'failed';
              return value;
            } catch (error) {
              ctx.signal?.throwIfAborted();
              if (error instanceof RunError) throw error;
              throw new RunError('plugin_call_failed', 502);
            } finally {
              await context.recordPluginCall?.(call.name, status);
            }
          },
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  return { grantedNames: input => grantsFor(input).names, open };
}
