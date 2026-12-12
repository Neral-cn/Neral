import path from 'node:path';
import { readConfig } from '../config.mjs';
import { RunError } from '../domain/run.mjs';

const slug = /^[a-z][a-z0-9_-]{0,47}$/;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const invalid = () => new RunError('coding_config_invalid', 422);
const text = value => typeof value === 'string' && value.trim() && !value.includes('\0');

function binding(entry) {
  if (typeof entry?.repository_id !== 'string' || !slug.test(entry.repository_id) || !text(entry.project_id) ||
      typeof entry.base_commit !== 'string' || !commitPattern.test(entry.base_commit)) throw invalid();
  return { repository_id: entry.repository_id, project_id: entry.project_id, base_commit: entry.base_commit };
}

export function parseCodeHostConfig(entry) {
  if (!text(entry?.source) || !path.isAbsolute(entry.source) || !text(entry.git_command ?? 'git') ||
      !Array.isArray(entry.checks) || entry.checks.length === 0 || entry.checks.length > 8) throw invalid();
  const checks = new Map();
  for (const config of entry.checks) {
    if (typeof config?.id !== 'string' || !slug.test(config.id) || checks.has(config.id) ||
        !text(config.command) || !path.isAbsolute(config.command) ||
        !Array.isArray(config.args) || config.args.length > 64 ||
        config.args.some(arg => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0')) ||
        (config.required !== undefined && typeof config.required !== 'boolean')) throw invalid();
    checks.set(config.id, {
      id: config.id, command: config.command, args: config.args,
      required: config.required !== false,
    });
  }
  if (![...checks.values()].some(item => item.required)) throw invalid();
  return { ...binding(entry), source: entry.source, git: entry.git_command ?? 'git', checks };
}

export async function readCodeBindings(filename, socket) {
  const doc = await readConfig(filename);
  if (!Array.isArray(doc?.repositories) || doc.repositories.length === 0 || doc.repositories.length > 24) throw invalid();
  const projects = new Set();
  return doc.repositories.map(entry => {
    const repo = binding(entry);
    const codeSocket = entry.socket ?? socket;
    const ids = list => list === undefined || (Array.isArray(list) && list.length > 0 && list.length <= 200 &&
      list.every(text) && new Set(list).size === list.length);
    if (!text(codeSocket) || projects.has(repo.project_id) || !ids(entry.agent_ids) || !ids(entry.task_ids)) throw invalid();
    projects.add(repo.project_id);
    return { ...repo, socket: codeSocket, agent_ids: entry.agent_ids, task_ids: entry.task_ids };
  });
}
