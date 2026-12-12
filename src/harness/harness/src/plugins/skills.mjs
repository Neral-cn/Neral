import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { RunError } from '../domain/run.mjs';

const maxFileBytes = 32 * 1024;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function readText(root, relative) {
  if (typeof relative !== 'string' || relative.split('/').some(part =>
    !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
    throw new RunError('skill_path_denied', 403);
  }
  let file;
  try {
    const resolved = await realpath(path.join(root, ...relative.split('/')));
    const fromRoot = path.relative(root, resolved);
    if (!fromRoot || fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot)) {
      throw new RunError('skill_path_denied', 403);
    }
    file = await open(resolved, 'r');
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxFileBytes) throw new RunError('skill_file_limit', 422);
    const buffer = Buffer.alloc(maxFileBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxFileBytes) throw new RunError('skill_file_limit', 422);
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } catch (error) {
    if (error instanceof RunError) throw error;
    throw new RunError('skill_file_unavailable', 404);
  } finally {
    await file?.close();
  }
}

export function parseAgentSkill(document) {
  const [, frontmatter, body] = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(document) ?? [];
  const meta = frontmatter && parse(frontmatter, { maxAliasCount: 0, uniqueKeys: true });
  if (!meta || typeof meta.name !== 'string' || meta.name.length > 64 || !skillName.test(meta.name) ||
      typeof meta.description !== 'string' ||
      !meta.description.trim() || meta.description.length > 1024 || !body.trim()) {
    throw new RunError('invalid_skill_manifest', 422);
  }
  return { name: meta.name, description: meta.description, instructions: body };
}

export async function loadAgentSkill(dir) {
  const root = await realpath(dir);
  const { name, description, instructions } = parseAgentSkill(await readText(root, 'SKILL.md'));
  if (path.basename(root) !== name) throw new RunError('invalid_skill_manifest', 422);
  return {
    name, description,
    async read(relative = 'SKILL.md') {
      if (relative === 'SKILL.md') return instructions;
      if (typeof relative !== 'string' || !/^(references|assets|scripts)\/.+/.test(relative)) {
        throw new RunError('skill_path_denied', 403);
      }
      return readText(root, relative);
    },
  };
}
