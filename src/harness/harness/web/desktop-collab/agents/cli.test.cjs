const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { detectClis, spawnCli, cliEnvironment } = require('./cli.cjs');

const env = {
  SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: 'C:\\t',
  APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  USERPROFILE: 'C:\\Users\\u', ProgramFiles: 'C:\\Program Files',
  OPENAI_API_KEY: 'sk-host-secret', ANTHROPIC_AUTH_TOKEN: 'host-secret', NERAL_AI_SECRET: 'host-secret',
  NODE_OPTIONS: '--require evil.js', ELECTRON_RUN_AS_NODE: '1', https_proxy: 'http://127.0.0.1:7890',
};
const npm = path.join(env.APPDATA, 'npm');
const codexCmd = path.join(npm, 'codex.cmd');
const claudeCmd = path.join(npm, 'claude.cmd');
const nativeExe = path.join(env.LOCALAPPDATA, 'Programs', 'opencode', 'opencode.exe');

function fixture({ installed = {}, locate = async () => '', run, exists, pty } = {}) {
  const shims = new Map([['codex', codexCmd], ['claude', claudeCmd]]);
  const defaultExists = p => Object.keys(installed).some(id => shims.get(id) === p && installed[id]) || p === nativeExe && installed.opencodeNative;
  return {
    env, locate, exists: exists || defaultExists, pty,
    run: run || ((file, args, opts, cb) => cb(null, (args.at(-1) === '--version' && args.includes(codexCmd)) ? 'codex-cli 0.20.0\n\n' : '1.0.14\n')),
  };
}

test('detectClis 按固定顺序返回三个 CLI：npm shim 可用、缺失的标记未安装', async () => {
  const list = await detectClis(fixture({ installed: { codex: true, claude: true } }));
  assert.deepEqual(list.map(item => item.id), ['codex', 'claude', 'opencode']);
  assert.deepEqual(list.map(item => item.name), ['Codex CLI', 'Claude Code', 'OpenCode']);
  assert.deepEqual(list[0], { id: 'codex', name: 'Codex CLI', available: true, version: 'codex-cli 0.20.0', reason: null });
  assert.deepEqual(list[2], { id: 'opencode', name: 'OpenCode', available: false, version: null, reason: 'not_installed' });
});

test('spawnCli 对未安装的 CLI 拒绝启动', () => {
  assert.throws(() => spawnCli({ cli: 'opencode', cwd: 'C:\\work' }, fixture()), /cli_not_installed/);
});

test('原生程序仅在受信任根目录内可用，PATH 上的可疑位置被忽略', async () => {
  const evil = 'C:\\evil\\opencode.exe';
  const list = await detectClis(fixture({
    locate: async id => id === 'opencode' ? 'C:\\Users\\u\\npm\\opencode.ps1\n' + evil + '\n' + nativeExe + '\n' : '',
  }));
  assert.deepEqual(list[2], { id: 'opencode', name: 'OpenCode', available: true, version: '1.0.14', reason: null });
  const untrusted = await detectClis(fixture({ locate: async () => evil + '\n' }));
  assert.equal(untrusted[2].available, false);
  assert.equal(untrusted[2].reason, 'not_installed');
});

test('版本探测失败不影响可启动判断', async () => {
  const list = await detectClis(fixture({ installed: { codex: true }, run: (file, args, opts, cb) => cb(new Error('crash')) }));
  assert.deepEqual(list[0], { id: 'codex', name: 'Codex CLI', available: true, version: null, reason: 'version_unavailable' });
});

test('子进程环境按白名单重建：密钥被剔除，代理与终端保留', () => {
  const clean = cliEnvironment({ ...env, TERM: 'dumb' });
  assert.equal(clean.SystemRoot, env.SystemRoot);
  assert.equal(clean.APPDATA, env.APPDATA);
  assert.equal(clean.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(clean.TERM, 'xterm-256color');
  assert.equal(cliEnvironment({ ...env, TERM: 'xterm-truecolor' }).TERM, 'xterm-truecolor');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'NERAL_AI_SECRET', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) {
    assert.equal(key in clean, false, key + ' 必须被剔除');
  }
});

test('spawnCli 用解析后的 shim 启动并转发会话参数', () => {
  const calls = [];
  const fakePty = { spawn: (file, args, opts) => (calls.push({ file, args, opts }), { pid: 1 }) };
  const handle = spawnCli({ cli: 'codex', cwd: 'C:\\work', cols: 120, rows: 30 },
    fixture({ installed: { codex: true }, exists: p => p === codexCmd || p === 'C:\\work', pty: fakePty }));
  assert.equal(handle.pid, 1);
  assert.deepEqual(calls[0].file.toLowerCase(), path.join(env.SystemRoot, 'System32', 'cmd.exe').toLowerCase());
  assert.deepEqual(calls[0].args, ['/d', '/s', '/c', codexCmd]);
  assert.equal(calls[0].opts.cwd, 'C:\\work');
  assert.equal(calls[0].opts.cols, 120);
  assert.equal(calls[0].opts.rows, 30);
  assert.equal('OPENAI_API_KEY' in calls[0].opts.env, false);
  assert.equal(calls[0].opts.env.SystemRoot, env.SystemRoot);
});

test('spawnCli 校验 cli、cwd，列行参数越界时回退默认值', () => {
  const fakePty = { spawn: (file, args, opts) => ({ opts }) };
  assert.throws(() => spawnCli({ cli: 'wget', cwd: 'C:\\work' }, fixture()), /cli_unknown/);
  assert.throws(() => spawnCli({ cli: 'codex', cwd: 'work' }, fixture()), /cwd_invalid/);
  const { opts } = spawnCli({ cli: 'codex', cwd: 'C:\\work' },
    fixture({ installed: { codex: true }, exists: p => p === codexCmd || p === 'C:\\work', pty: fakePty }));
  assert.equal(opts.cols, 80);
  assert.equal(opts.rows, 24);
});

test('版本探测使用清洗后的环境', async () => {
  const runs = [];
  const list = await detectClis(fixture({
    installed: { codex: true },
    run: (file, args, opts, cb) => { runs.push(opts.env); cb(null, 'codex-cli 0.20.0\n'); },
  }));
  assert.equal(list[0].version, 'codex-cli 0.20.0');
  assert.equal('OPENAI_API_KEY' in runs[0], false);
  assert.equal(runs[0].SystemRoot, env.SystemRoot);
});

let hasPty = true;
try { require.resolve('node-pty'); } catch { hasPty = false; }
(hasPty ? test.skip : test)('node-pty 未安装时给出明确错误', () => {
  assert.throws(() => spawnCli({ cli: 'codex', cwd: 'C:\\work' },
    fixture({ installed: { codex: true }, exists: p => p === codexCmd || p === 'C:\\work' })),
    /node_pty_missing/);
});
