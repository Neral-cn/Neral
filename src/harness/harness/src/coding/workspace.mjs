import path from 'node:path';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { fingerprint, hash, RunError } from '../domain/run.mjs';
import { codingEnvironment, runCodingProcess } from './process.mjs';

const maxPatchBytes = 64 * 1024;
const maxFileBytes = 128 * 1024;
const maxTextBytes = 16 * 1024;
const invalid = () => new RunError('coding_arguments_invalid', 422);
const denied = () => new RunError('coding_path_denied', 403);

function segments(value, allowRoot = false) {
  if (allowRoot && (value === undefined || value === '.')) return [];
  if (typeof value !== 'string' || !value || value.length > 1024) throw invalid();
  const parts = value.split('/');
  if (parts.some(part => !part || /^\.{1,2}$|^\.git$|[. ]$|[\\:\x00-\x1f<>:"|?*]/i.test(part) ||
    /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(part))) throw denied();
  return parts;
}

async function lookup(target) {
  try { return await lstat(target); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function removeCodeScratch(root, scratch) {
  const resolved = path.resolve(scratch);
  if (path.dirname(resolved) !== root || !/^neral-code-(?:run|check)-[a-z0-9]+$/i.test(path.basename(resolved))) throw denied();
  await rm(resolved, { recursive: true, force: true, maxRetries: 3 });
}

function clip(text, limit = maxTextBytes) {
  const bytes = Buffer.from(text);
  return bytes.length <= limit ? text : new StringDecoder('utf8').write(bytes.subarray(0, limit));
}

export async function openRepositoryWorkspace(root, config, checkpoint, signal) {
  const dir = await mkdtemp(path.join(root, 'neral-code-run-'));
  const cwd = path.join(dir, 'repository');
  const gitEnv = codingEnvironment(dir);
  const gitDir = path.join(cwd, '.git');
  const index = path.join(gitDir, 'index');
  const candidateIndex = path.join(dir, 'candidate-index');
  const git = async (args, stop, options = {}) => {
    const result = await runCodingProcess(config.git, [
      '-c', 'core.hooksPath=' + path.join(dir, 'disabled-hooks'), '-c', 'core.autocrlf=false',
      '-c', 'safe.directory=' + config.source, ...args,
    ], { cwd, env: gitEnv, signal: stop, ...options });
    if (!([0, ...(options.okExit ?? [])].includes(result.exit_code))) throw new RunError('coding_git_failed', 422);
    return result.stdout;
  };

  const definition = fingerprint({ tree: 'head-and-staged-patch', checks: [...config.checks.values()] });
  const results = new Map();
  try {
    await mkdir(cwd);
    await git(['clone', '--quiet', '--no-local', '--no-checkout', '--', config.source, '.'], signal);
    await git(['checkout', '--quiet', '--detach', config.base_commit], signal);
    if ((await git(['rev-parse', 'HEAD'], signal)).trim() !== config.base_commit) throw new RunError('coding_base_not_found', 422);
    if (checkpoint) {
      if (checkpoint.base_commit !== config.base_commit || typeof checkpoint.patch !== 'string' ||
          Buffer.byteLength(checkpoint.patch) > maxPatchBytes) throw new RunError('coding_checkpoint_invalid', 422);
      if (checkpoint.patch) await git(['apply', '--index', '--binary', '--whitespace=nowarn', '-'], signal, { input: checkpoint.patch });
      if (checkpoint.check_definition === definition && Array.isArray(checkpoint.checks)) {
        for (const item of checkpoint.checks) {
          if (config.checks.has(item?.id) && item.patch_sha256 === hash(checkpoint.patch)) results.set(item.id, item);
        }
      }
    }
  } catch (error) {
    await removeCodeScratch(root, dir);
    throw error;
  }

  async function filePath(relative, createdDirs) {
    const parts = segments(relative);
    let current = cwd;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const info = await lookup(current);
      const last = index === parts.length - 1;
      if (!info && createdDirs) {
        if (!last) {
          await mkdir(current);
          createdDirs.push(current);
        }
      } else if (!info) {
        throw new RunError('coding_path_not_found', 404);
      } else if (info.isSymbolicLink() || !(last ? info.isFile() : info.isDirectory())) {
        throw denied();
      }
    }
    return current;
  }

  async function readText(file) {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > maxFileBytes) throw new RunError('coding_file_limit', 422);
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file));
      if (!text.includes('\0')) return text;
    } catch { /* Binary files remain untouched. */ }
    throw new RunError('coding_text_required', 422);
  }

  async function stagedPatch(stop, env = gitEnv) {
    try {
      return await git(['diff', '--cached', '--binary', '--full-index', '--no-color',
        '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--'], stop, { maxBytes: maxPatchBytes, env });
    } catch (error) {
      if (error.code === 'coding_output_limit') throw new RunError('coding_patch_too_large', 422);
      throw error;
    }
  }

  async function stageChange(target, stop) {
    await copyFile(index, candidateIndex);
    try {
      const env = { ...gitEnv, GIT_INDEX_FILE: candidateIndex };
      await git(['add', '--', target], stop, { env });
      await stagedPatch(stop, env);
      stop.throwIfAborted();
      await rename(candidateIndex, index);
    } catch (error) {
      await rm(candidateIndex, { force: true });
      await rm(candidateIndex + '.lock', { force: true });
      throw error;
    }
  }

  async function snapshot(stop) {
    const patch = await stagedPatch(stop);
    const patchSha = hash(patch);
    return {
      base_commit: config.base_commit, patch, check_definition: definition,
      checks: [...config.checks.keys()].map(id => results.get(id))
        .filter(check => check?.patch_sha256 === patchSha),
    };
  }

  function isWithin(rootDir, target) {
    const relative = path.relative(rootDir, target);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }

  async function checkLinks(checkout) {
    const entries = await readdir(checkout, { recursive: true, withFileTypes: true });
    for (const item of entries) {
      if (!item.isSymbolicLink()) continue;
      const link = path.join(item.parentPath, item.name);
      const destination = await readlink(link);
      if (path.isAbsolute(destination) || !isWithin(checkout, path.resolve(item.parentPath, destination))) throw denied();
      const resolved = await realpath(link).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (resolved && !isWithin(checkout, resolved)) throw denied();
    }
  }

  async function buildCheckTree(scratch, patch, stop) {
    const checkout = path.join(scratch, 'checkout');
    const checkoutGitDir = path.join(scratch, 'git');
    await mkdir(checkout);
    const env = { ...codingEnvironment(scratch), GIT_CEILING_DIRECTORIES: scratch };
    const options = { cwd: checkout, env };
    const repo = ['--git-dir=' + checkoutGitDir, '--work-tree=' + checkout];
    const objectFormat = config.base_commit.length === 64 ? 'sha256' : 'sha1';
    await git(['init', '--bare', '--quiet', '--template=', '--object-format=' + objectFormat, checkoutGitDir], stop, options);
    // Export canonical Git bytes so checkout attributes cannot change the input to git apply.
    await mkdir(path.join(checkoutGitDir, 'info'), { recursive: true });
    await writeFile(path.join(checkoutGitDir, 'info', 'attributes'), '* -text -crlf -ident -filter -working-tree-encoding\n');
    const readHead = { ...options, env: { ...env, GIT_OBJECT_DIRECTORY: path.join(gitDir, 'objects') } };
    await git([...repo, 'read-tree', config.base_commit], stop, readHead);
    await git([...repo, 'checkout-index', '--all'], stop, readHead);
    await rm(checkoutGitDir, { recursive: true, force: true, maxRetries: 3 });
    await checkLinks(checkout);
    if (patch) await git(['apply', '--binary', '--whitespace=nowarn', '-'], stop, { ...options, input: patch });
    await checkLinks(checkout);
    return checkout;
  }

  const ops = {
    async code_list({ path: requested }, stop) {
      const scope = segments(requested, true).join('/') || '.';
      const files = [...new Set((await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', scope], stop))
        .split('\0').filter(Boolean))];
      return { files: files.slice(0, 200), truncated: files.length > 200 };
    },
    async code_search({ query, path: requested }, stop) {
      if (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\r\n\0]/.test(query)) throw invalid();
      const scope = segments(requested, true).join('/') || '.';
      const matches = await git(['grep', '-I', '-n', '--untracked', '--exclude-standard', '-F', '-e',
        query, '--', scope], stop, { okExit: [1] });
      return { matches: clip(matches), truncated: Buffer.byteLength(matches) > maxTextBytes, untrusted_data: true };
    },
    async code_read({ path: relative, start_line = 1, end_line = start_line + 149 }) {
      if (!Number.isSafeInteger(start_line) || !Number.isSafeInteger(end_line) || start_line < 1 ||
          end_line < start_line || end_line - start_line >= 200) throw invalid();
      const lines = (await readText(await filePath(relative))).split('\n');
      const text = lines.slice(start_line - 1, end_line).join('\n');
      return { path: relative, start_line, total_lines: lines.length, content: clip(text),
        truncated: end_line < lines.length || Buffer.byteLength(text) > maxTextBytes, untrusted_data: true };
    },
    async code_edit({ path: relative, old_text, new_text }, stop) {
      if (typeof old_text !== 'string' || !old_text || typeof new_text !== 'string' ||
          new_text === old_text || new_text.includes('\0')) throw invalid();
      const file = await filePath(relative);
      const text = await readText(file);
      const found = text.indexOf(old_text);
      if (found < 0 || text.indexOf(old_text, found + 1) >= 0) throw new RunError('coding_edit_match_required', 422);
      const next = text.slice(0, found) + new_text + text.slice(found + old_text.length);
      if (Buffer.byteLength(next) > maxFileBytes) throw new RunError('coding_file_limit', 422);
      stop.throwIfAborted();
      try {
        await writeFile(file, next);
        await stageChange(relative, stop);
      } catch (error) {
        await writeFile(file, text);
        throw error;
      }
      return { path: relative, sha256: hash(next) };
    },
    async code_create({ path: relative, content }, stop) {
      if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > maxFileBytes) throw invalid();
      const target = segments(relative).join('/');
      if (await git(['check-ignore', '--', target], stop, {
        okExit: [1], env: { ...gitEnv, GIT_LITERAL_PATHSPECS: '0' },
      })) {
        throw new RunError('coding_path_ignored', 422);
      }
      const createdDirs = [];
      let file;
      let created = false;
      try {
        file = await filePath(target, createdDirs);
        stop.throwIfAborted();
        const output = await open(file, 'wx');
        created = true;
        try { await output.writeFile(content); }
        finally { await output.close(); }
        await stageChange(target, stop);
      } catch (error) {
        if (created) await rm(file, { force: true });
        for (const directory of createdDirs.reverse()) await rmdir(directory);
        if (error.code === 'EEXIST') throw new RunError('coding_file_exists', 422);
        throw error;
      }
      return { path: relative, sha256: hash(content) };
    },
    async code_diff(_args, stop) {
      const { base_commit, patch } = await snapshot(stop);
      return { base_commit, patch: clip(patch), truncated: Buffer.byteLength(patch) > maxTextBytes, untrusted_data: true };
    },
    async code_check({ check }, stop) {
      const command = config.checks.get(check);
      if (!command) throw new RunError('coding_check_denied', 403);
      const before = await snapshot(stop);
      const scratch = await mkdtemp(path.join(root, 'neral-code-check-'));
      try {
        const checkout = await buildCheckTree(scratch, before.patch, stop);
        const result = await runCodingProcess(command.command, command.args, {
          cwd: checkout, env: codingEnvironment(scratch), signal: stop, maxBytes: 3072, truncate: true,
        });
        if (hash((await snapshot(stop)).patch) !== hash(before.patch)) throw new RunError('coding_check_changed_workspace', 422);
        const recorded = { id: check, patch_sha256: hash(before.patch), ...result };
        results.set(check, recorded);
        return { ...recorded, ok: result.exit_code === 0, untrusted_data: true };
      } finally {
        await removeCodeScratch(root, scratch);
      }
    },
  };

  return {
    checks: [...config.checks.values()].map(({ id, required }) => ({ id, required })),
    snapshot,
    async guidance() {
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        const info = await lookup(path.join(cwd, name));
        if (info?.isFile() && info.size <= maxFileBytes) return { file: name, content: clip(await readText(path.join(cwd, name)), 8192) };
      }
      return null;
    },
    execute(name, args, stop) {
      if (!Object.hasOwn(ops, name)) throw new RunError('coding_tool_denied', 403);
      return ops[name](args, stop);
    },
    close: () => removeCodeScratch(root, dir),
  };
}
