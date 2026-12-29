// Local desktop controller only. The three CLI ids are fixed here; no command,
// path or argument ever comes from the renderer. Launchers are only accepted
// from fixed trusted roots, and the child environment is rebuilt from an
// allowlist so host secrets never reach a CLI process. CLIs start with their
// own stored login (APPDATA/USERPROFILE preserved, no auth flags passed).
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CLIS = [
  ['codex', 'Codex CLI'],
  ['claude', 'Claude Code'],
  ['opencode', 'OpenCode'],
];
const byId = new Map(CLIS);
const launcherCache = new Map();
const system32 = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const cmdExe = () => path.join(system32(), 'cmd.exe');
const whereExe = () => path.join(system32(), 'where.exe');

// Only files under these fixed roots may be launched. PATH entries outside them are ignored.
function trustedRoots(env) {
  return [
    env.APPDATA && path.join(env.APPDATA, 'npm'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.local', 'bin'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.claude', 'local'),
    env.USERPROFILE && path.join(env.USERPROFILE, '.opencode', 'bin'),
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
  ].filter(Boolean);
}

function trusted(file, env) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  return trustedRoots(env).some(root => {
    const rel = path.relative(root, file);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

function npmShim(id, env, exists) {
  if (process.platform !== 'win32' || !env.APPDATA || !path.isAbsolute(env.APPDATA)) return '';
  const cmd = path.join(env.APPDATA, 'npm', id + '.cmd');
  return exists(cmd) ? cmd : '';
}

const defaultLocate = id => new Promise(resolve => {
  if (process.platform !== 'win32') return resolve('');
  execFile(whereExe(), [id], { windowsHide: true, timeout: 5000, encoding: 'utf8' },
    (error, out) => resolve(error || typeof out !== 'string' ? '' : out));
});

// Allowlisted environment: system basics, user directories (so each CLI finds
// its own login), proxies and terminal hints. Everything else - API keys,
// tokens, NODE_OPTIONS, ELECTRON_* - is dropped. P1 会话邮箱变量
// (NERAL_AGENT_PIPE / NERAL_AGENT_CRED) 不在全局白名单：只经 spawnCli 的
// mailbox env 参数按会话注入，避免其他 CLI 进程意外携带他人凭据。
const ENV_ALLOW = ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PATH',
  'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'PUBLIC', 'ALLUSERSPROFILE', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'LANG', 'LC_ALL', 'TERM', 'COLORTERM', 'NO_COLOR'];
const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY'];
// P1 邮箱专用键：值均为宿主生成（管道路径 + 随机会话凭据 + 助手工具路径），
// 不含任何宿主机密。NERAL_MAIL 是 NERAL_AGENT_MAIL 的短别名，两者等价。
const ENV_MAILBOX = ['NERAL_AGENT_PIPE', 'NERAL_AGENT_CRED', 'NERAL_MAIL'];

function cliEnvironment(env, extra) {
  const clean = {};
  for (const key of ENV_ALLOW) if (typeof env[key] === 'string' && env[key]) clean[key] = env[key];
  for (const key of [...PROXY_VARS, ...PROXY_VARS.map(v => v.toLowerCase())]) {
    if (typeof env[key] === 'string' && env[key]) clean[key] = env[key];
  }
  // 会话受限注入：仅接受键白名单内、字符串值的小量环境项。
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const key of ENV_MAILBOX) {
      if (typeof extra[key] === 'string' && extra[key]) clean[key] = extra[key];
    }
  }
  // A "dumb" TERM (common in non-interactive host shells) makes CLI TUIs
  // refuse or degrade; force a real terminal type for ConPTY sessions.
  if (!clean.TERM || clean.TERM === 'dumb') clean.TERM = 'xterm-256color';
  return clean;
}

// The shim path is passed bare: node and node-pty's argsToCommandLine quote it
// themselves when it contains spaces (pre-quoted paths get their quotes
// backslash-escaped and cmd.exe then fails to find the file). /s makes cmd
// strip those quotes around the /c command.
function launchTarget(launcher) {
  return launcher.toLowerCase().endsWith('.cmd')
    ? { file: cmdExe(), args: ['/d', '/s', '/c', launcher] }
    : { file: launcher, args: [] };
}

async function detectClis(options = {}) {
  const env = options.env || process.env;
  const exists = options.exists || (p => fs.existsSync(p));
  const run = options.run || ((file, args, opts, cb) => execFile(file, args, opts, cb));
  const locate = options.locate || defaultLocate;
  const results = [];
  for (const [id, name] of CLIS) {
    let launcher = npmShim(id, env, exists);
    if (!launcher) {
      const exe = (await locate(id)).split(/\r?\n/).map(s => s.trim())
        .find(p => p && p.toLowerCase().endsWith('.exe') && trusted(p, env));
      if (exe) launcher = exe;
    }
    let version = null;
    let reason = null;
    if (!launcher) {
      reason = 'not_installed';
    } else {
      launcherCache.set(id, launcher);
      const target = launchTarget(launcher);
      const out = await new Promise(resolve => {
        run(target.file, [...target.args, '--version'], { windowsHide: true, timeout: 8000, encoding: 'utf8', maxBuffer: 65536, env: cliEnvironment(env) },
          (error, stdout) => resolve(error || typeof stdout !== 'string' ? '' : stdout));
      });
      const line = out.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (line) version = line.slice(0, 100);
      else reason = 'version_unavailable';
    }
    results.push({ id, name, available: Boolean(launcher), version, reason });
  }
  return results;
}

function loadPty() {
  try {
    // Native dependencies and the ConPTY worker need real filesystem paths.
    if (process.versions.electron && path.basename(path.dirname(__dirname)) === 'app.asar') {
      return require(path.join(process.resourcesPath,'app.asar.unpacked','node_modules','node-pty','lib','index.js'));
    }
    return require('node-pty');
  }
  catch { throw new Error('node_pty_missing'); }
}

// P1 助手工具（neral-mail.cjs）的实际磁盘路径。打包后本文件位于 asar 内，
// 子进程的 CLI 无法读 asar 内的脚本；若构建配置把 agents/ 解包到
// app.asar.unpacked（package.json 由队长管理），则优先取解包路径。
function mailToolPath() {
  const self = __filename;
  const inAsar = path.basename(path.dirname(self)) === 'app.asar';
  if (inAsar && process.resourcesPath) {
    const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'agents', 'neral-mail.cjs');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return path.join(path.dirname(self), 'neral-mail.cjs');
}

function spawnCli({ cli, cwd, cols, rows, mailboxEnv } = {}, options = {}) {
  if (!byId.has(cli)) throw new Error('cli_unknown');
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('cwd_invalid');
  const exists = options.exists || (p => fs.existsSync(p));
  const env = options.env || process.env;
  let launcher = launcherCache.get(cli) || npmShim(cli, env, exists);
  if (!launcher) throw new Error('cli_not_installed');
  if (!exists(cwd)) throw new Error('cwd_invalid');
  const width = Number.isSafeInteger(cols) && cols >= 20 && cols <= 500 ? cols : 80;
  const height = Number.isSafeInteger(rows) && rows >= 5 && rows <= 300 ? rows : 24;
  const pty = options.pty || loadPty();
  const target = launchTarget(launcher);
  const clean = cliEnvironment(env, mailboxEnv);
  // P1：把受限消息工具的磁盘路径放进环境，供 CLI 的工具执行机制调用。
  // 与凭据一样只进入本进程 env；值是宿主生成的本地路径，无秘密。
  // NERAL_AGENT_MAIL 与短别名 NERAL_MAIL 同时注入，CLI 可用任一键名。
  clean.NERAL_AGENT_MAIL = mailToolPath();
  clean.NERAL_MAIL = clean.NERAL_AGENT_MAIL;
  return pty.spawn(target.file, target.args, {
    name: 'xterm-256color', cwd, cols: width, rows: height,
    env: clean, useConpty: true, useConptyDll: true,
  });
}

module.exports = { detectClis, spawnCli, cliEnvironment, mailToolPath };
