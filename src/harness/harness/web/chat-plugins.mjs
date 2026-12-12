import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseAgentSkill } from '../src/plugins/skills.mjs';
import { readPublicHttps } from './public-https.mjs';

const MAX_BYTES = 32 * 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const problem = (message, status = 422) => Object.assign(new Error(message), { status });
async function downloadManifest(source) {
  try {
    const { text } = await readPublicHttps(source, { accept: 'text/plain, application/json, text/markdown', maxBytes: MAX_BYTES });
    return text;
  } catch (error) {
    if (error.message === '无法访问该外部地址') throw problem('无法访问该外部插件地址');
    if (error.status === 413) throw problem('插件文件不能超过 32 KB');
    throw problem('无法下载插件，请确认地址直接指向公开的 .json 或 SKILL.md 文件', error.status === 422 ? 422 : 502);
  }
}

function parsePackage(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw problem('插件文件不能超过 32 KB');
  const content = text.trimStart();
  try {
    if (content.startsWith('---')) {
      const skill = parseAgentSkill(content);
      return { name: skill.name, description: skill.description, instructions: skill.instructions.trim(), format: 'agent-skill' };
    }
    const value = JSON.parse(content);
    const { name, description, instructions } = value;
    if (value.schema_version !== 1 || typeof name !== 'string' || !name.trim() || name.length > 64
      || typeof description !== 'string' || description.length > 1024 || typeof instructions !== 'string' || !instructions.trim()
      || Object.keys(value).some((key) => !['schema_version', 'name', 'description', 'instructions'].includes(key))) throw new Error();
    return { name: name.trim(), description: description.trim(), instructions: instructions.trim(), format: 'neral-workflow' };
  } catch {
    throw problem('无法识别插件。请选择标准 SKILL.md 或 Neral 插件 JSON');
  }
}

function accountDirectory(userId) {
  const root = process.env.NERAL_CONFIG_DIR || path.join(os.homedir(), '.neral');
  return path.join(root, 'chat-plugins', hash(userId));
}

const view = ({ id, name, description, format }) => ({ id, name, description, format });

async function readPlugin(dir, id) {
  try {
    return JSON.parse(await readFile(path.join(dir, id + '.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function listChatPlugins(userId) {
  const dir = accountDirectory(userId);
  const files = await readdir(dir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const plugins = await Promise.all(files.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map((name) => readPlugin(dir, name.slice(0, -5))));
  return plugins.filter(Boolean).map(view).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export async function installChatPlugin(userId, input) {
  if (typeof input?.content === 'string' && input.source !== undefined) throw problem('请只提供一种插件来源');
  if (input?.source !== undefined && (typeof input.source !== 'string' || !input.source.trim() || input.source.length > 2048)) {
    throw problem('请输入有效的插件地址');
  }
  if (input?.source === undefined && typeof input?.content !== 'string') throw problem('请选择插件文件或提供插件地址');
  const text = input.source === undefined ? input.content : await downloadManifest(input.source);
  const spec = parsePackage(text);
  const id = hash(JSON.stringify(spec));
  const dir = accountDirectory(userId);
  const temporary = path.join(dir, randomUUID() + '.tmp');
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify({ id, ...spec }), { flag: 'wx' });
    await rename(temporary, path.join(dir, id + '.json'));
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  return view({ id, ...spec });
}

export async function chatPluginContext(userId, id) {
  if (id === undefined) return null;
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw problem('插件 ID 无效');
  const plugin = await readPlugin(accountDirectory(userId), id);
  if (!plugin) throw problem('所选插件未安装，请重新选择', 404);
  return { name: plugin.name, instructions: plugin.instructions };
}
