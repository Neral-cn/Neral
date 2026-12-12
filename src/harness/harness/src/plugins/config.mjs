import path from 'node:path';
import { readConfig } from '../config.mjs';
import { RunError } from '../domain/run.mjs';
import { loadAgentSkill } from './skills.mjs';

const identifier = /^[a-z][a-z0-9_-]{0,23}$/;
const mcpName = /^[a-zA-Z0-9_.-]{1,128}$/;
const isList = (items, valid) => Array.isArray(items) && items.length > 0 && items.length <= 64 &&
  items.every(item => typeof item === 'string' && valid(item)) && new Set(items).size === items.length;
const classifications = new Set(['public', 'internal', 'confidential', 'restricted']);
const validScope = id => Boolean(id.trim()) && id.length <= 160;
const invalid = () => new RunError('invalid_plugin_config', 422);
const entryList = (items = []) => {
  if (!Array.isArray(items) || items.length > 32 || items.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) throw invalid();
  return items;
};
const getGrant = entry => {
  if (!isList(entry.project_ids, validScope) || entry.agent_ids !== undefined && !isList(entry.agent_ids, validScope)) throw invalid();
  return { projectIds: entry.project_ids, agentIds: entry.agent_ids };
};

export async function loadPluginConfig(filename) {
  if (!filename) return { mcp: [], commands: [], skills: [] };
  const root = path.dirname(path.resolve(filename));
  const doc = await readConfig(filename);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw invalid();
  const mcp = entryList(doc.mcp).map(entry => {
    if (typeof entry.id !== 'string' || !identifier.test(entry.id) || !['stdio', 'streamable_http'].includes(entry.transport) ||
        !isList(entry.tools, tool => mcpName.test(tool))) throw invalid();
    if (entry.transport === 'streamable_http' &&
        (typeof entry.url !== 'string' || !['internal', 'cloud'].includes(entry.zone ?? 'internal') ||
          entry.allowed_classifications !== undefined && !isList(entry.allowed_classifications, value => classifications.has(value)))) {
      throw invalid();
    }
    if (entry.approval_required_tools !== undefined &&
        (!isList(entry.approval_required_tools, tool => entry.tools.includes(tool)))) {
      throw invalid();
    }
    return { ...getGrant(entry), id: entry.id, transport: entry.transport, tools: entry.tools,
      approvalRequiredTools: entry.approval_required_tools ?? [],
      url: entry.url, zone: entry.zone ?? 'internal', credentialRef: entry.credential_ref,
      allowed_classifications: entry.allowed_classifications, stageInputs: entry.stage_inputs === true };
  });
  const commands = entryList(doc.commands).map(entry => {
    if (typeof entry.id !== 'string' || !identifier.test(entry.id) || typeof entry.description !== 'string' ||
        !entry.description.trim() || entry.description.length > 200 ||
        (entry.requires_approval !== undefined && typeof entry.requires_approval !== 'boolean')) throw invalid();
    return { ...getGrant(entry), id: entry.id, description: entry.description,
      stageInputs: entry.stage_inputs === true, requiresApproval: entry.requires_approval === true };
  });
  const skills = await Promise.all(entryList(doc.skills).map(async entry => {
    if (typeof entry.path !== 'string' || !entry.path.trim()) throw invalid();
    return { ...getGrant(entry), ...await loadAgentSkill(path.resolve(root, entry.path)) };
  }));
  for (const list of [mcp.map(item => item.id), commands.map(item => item.id), skills.map(item => item.name)]) {
    if (new Set(list).size !== list.length) throw invalid();
  }
  return { mcp, commands, skills };
}

export function parsePluginHostConfig(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw invalid();
  const parseEntry = entry => {
    if (typeof entry.id !== 'string' || !identifier.test(entry.id) || typeof entry.command !== 'string' ||
        !path.isAbsolute(entry.command) || !Array.isArray(entry.args) || entry.args.length > 64 ||
        entry.args.some(arg => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0'))) throw invalid();
    const env = entry.env ?? {};
    if (typeof env !== 'object' || Array.isArray(env) ||
        Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
          typeof value !== 'string' || value.includes('\0'))) throw invalid();
    const projects = entry.projects !== undefined ? entry.projects : entry.project_ids;
    const agents = entry.agents !== undefined ? entry.agents : entry.agent_ids;
    if (entry.projects !== undefined && entry.project_ids !== undefined ||
        entry.agents !== undefined && entry.agent_ids !== undefined ||
        projects !== undefined && !isList(projects, validScope) || agents !== undefined && !isList(agents, validScope)) throw invalid();
    return { id: entry.id, command: entry.command, args: entry.args, env, projects, agents };
  };
  const mcp = new Map();
  for (const entry of entryList(doc.mcp)) {
    if (!isList(entry.tools, tool => mcpName.test(tool)) || mcp.has(entry.id)) throw invalid();
    mcp.set(entry.id, { ...parseEntry(entry), tools: new Set(entry.tools) });
  }
  const commands = new Map();
  for (const entry of entryList(doc.commands)) {
    if (commands.has(entry.id)) throw invalid();
    commands.set(entry.id, parseEntry(entry));
  }
  return { mcp, commands };
}
