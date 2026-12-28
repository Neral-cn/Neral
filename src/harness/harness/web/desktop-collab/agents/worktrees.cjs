// Managed Git worktrees for local terminal sessions (CommonJS, Electron main process).
// Safety rules kept from the Harness coding workspace: no overwrite, no repository hooks,
// no force removal. This module never deletes a directory it did not just register with Git.
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

// A fresh path per invocation: nothing can pre-create a hooks directory that Git would run.
function hooksPath() {
  return path.join(os.tmpdir(), 'neral-hooks-' + randomUUID());
}

// Drop every inherited GIT_* variable so a caller cannot redirect these commands at
// another repository, index or object store.
function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^GIT_/i.test(key)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function git(cwd, args, { okExit = [0], timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', [
      '-c', 'core.hooksPath=' + hooksPath(),
      '-c', 'core.autocrlf=false',
      '-c', 'advice.detachedHead=false',
      ...args,
    ], { cwd, windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env: gitEnv() },
    (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      if (!error || okExit.includes(code)) return resolve({ code, stdout, stderr });
      const detail = String(stderr || stdout || error.message).trim().split(/\r?\n/)[0];
      reject(fail('git_failed', 'git ' + args[0] + ' failed: ' + (detail || code)));
    });
  });
}

async function realDir(value, name) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw fail(name + '_invalid', name + ' must be a path');
  if (!path.isAbsolute(value)) throw fail(name + '_invalid', name + ' must be absolute');
  let resolved;
  try { resolved = await fs.realpath(value); }
  catch { throw fail(name + '_not_found', name + ' does not exist'); }
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) throw fail(name + '_not_directory', name + ' is not a directory');
  return resolved;
}

async function exists(target) {
  try { await fs.lstat(target); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function repositoryRoot(repo) {
  const cwd = await realDir(repo, 'repo');
  let top;
  try { top = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim(); }
  catch { throw fail('repo_not_worktree', 'repo is not a Git work tree'); }
  if (!top) throw fail('repo_not_worktree', 'repo is not a Git work tree');
  return fs.realpath(top);
}

async function commitOf(cwd, revision) {
  const result = await git(cwd, ['rev-parse', '--verify', revision + '^{commit}'], { okExit: [0, 128] });
  const sha = result.stdout.trim();
  if (result.code !== 0 || !COMMIT.test(sha)) return undefined;
  return sha;
}

// Canonical Git root plus the commit currently checked out there.
async function inspectRepo(repo) {
  const root = await repositoryRoot(repo);
  const base = await commitOf(root, 'HEAD');
  if (!base) throw fail('repo_no_head', 'repository has no commit at HEAD');
  return { repo: root, base };
}

// root is the managed directory holding one directory per session id.
async function createWorktree({ repo, id, base, root } = {}) {
  if (typeof id !== 'string' || !UUID.test(id)) throw fail('worktree_id_invalid', 'id must be a UUID');

  const repoRoot = await repositoryRoot(repo);
  // Reject a root inside the repository before touching the filesystem, so the error
  // does not depend on whether that directory already exists.
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw fail('root_invalid', 'root must be absolute');
  const lexical = path.resolve(root);
  if (lexical === repoRoot || isWithin(repoRoot, lexical)) {
    throw fail('worktree_root_denied', 'root must not be inside the repository');
  }
  const managed = await realDir(root, 'root');
  if (managed === repoRoot || isWithin(repoRoot, managed)) {
    throw fail('worktree_root_denied', 'root must not be inside the repository');
  }

  const target = path.resolve(managed, id);
  if (path.dirname(target) !== managed || path.basename(target) !== id) {
    throw fail('worktree_path_invalid', 'worktree path escapes root');
  }
  if (await exists(target)) throw fail('worktree_exists', 'worktree path already exists');
  if (await exists(path.join(managed, id + '.lock'))) throw fail('worktree_locked', 'worktree is being created');

  const baseSha = await commitOf(repoRoot, typeof base === 'string' && base ? base : 'HEAD');
  if (!baseSha) throw fail('worktree_base_not_found', 'base commit not found');

  const branch = 'neral/' + id;
  const taken = await git(repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], { okExit: [0, 1] });
  if (taken.code === 0) throw fail('worktree_branch_exists', 'branch already exists: ' + branch);

  // A failed concurrent add may belong to another session. Never remove its files.
  await git(repoRoot, ['worktree', 'add', '-b', branch, target, baseSha]);

  const cwd = await fs.realpath(target);
  const head = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const checked = await git(cwd, ['rev-parse', 'HEAD']);
  if (head.stdout.trim() !== branch || checked.stdout.trim() !== baseSha) {
    throw fail('worktree_inconsistent', 'worktree does not match the requested branch and commit');
  }
  return { cwd, branch, base: baseSha };
}

// Working tree state of a session checkout: dirty plus the sorted list of changed paths.
async function statusWorktree(cwd) {
  const root = await repositoryRoot(cwd);
  const top = await fs.realpath((await git(root, ['rev-parse', '--show-toplevel'])).stdout.trim());
  if (top !== root) throw fail('worktree_not_root', 'cwd must be the worktree root');

  const result = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const files = result.stdout.split('\0').filter(Boolean).map(entry => entry.slice(3)).filter(Boolean).sort();
  return { dirty: files.length > 0, files };
}

// A folder selection must never create or populate a repository.
async function inspectFolder(input) {
  const folder = await realDir(input, 'folder');
  await fs.access(folder, require('node:fs').constants.R_OK);
  try {
    return { ...await inspectRepo(folder), mode: 'worktree' };
  } catch (error) {
    if (error.code === 'repo_no_head') return { repo:folder, mode:'unborn' };
    if (error.code !== 'repo_not_worktree') throw error;
    // Never downgrade a failing checkout into direct writes.
    for (let dir = folder; ; dir = path.dirname(dir)) {
      if (await exists(path.join(dir,'.git'))) throw Error('无法读取此 Git 仓库，请检查 Git 安装、目录权限和仓库状态。');
      if (path.dirname(dir) === dir) break;
    }
    return { repo:folder, mode:'folder' };
  }
}

module.exports = { inspectFolder, inspectRepo, createWorktree, statusWorktree };
