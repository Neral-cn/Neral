const fs = require('node:fs');
const path = require('node:path');

// 每个会话最多保留的原始输出字节数。超出后丢弃最早的数据。
const REPLAY_LIMIT = 256 * 1024;
// 持久元数据文件名，固定放在 root 下，不做版本目录。
const STATE_FILE = 'sessions.json';
const STATE_FORMAT = 'neral-agent-sessions-v1';

// 每次落盘使用唯一的临时文件，避免并发写互相截断后 rename 出半截 JSON。
let writeSeq = 0;

function newId() {
  return require('node:crypto').randomUUID();
}

// 会话对外形状。state 只有 running、exited、interrupted 三种取值。
function sessionView(record) {
  return {
    id: record.id,
    cli: record.cli,
    repo: record.repo,
    mode: record.mode || 'worktree',
    cwd: record.cwd,
    branch: record.branch || null,
    base: record.base || null,
    state: record.state,
    exitCode: record.exitCode == null ? null : record.exitCode,
    createdAt: record.createdAt,
  };
}

// createWorktree 的共用托管目录。会话子目录名由 worktrees 模块按 id 自行拼接，
// 这里必须给出不含 id 的公共根，且提前建好，因为它要求 root 已存在。
function worktreeRoot(root) {
  return path.join(root, 'worktrees');
}

async function readState(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    // 元数据不存在或损坏时不阻断启动，按空集处理并保留原文件。
    return null;
  }
}

async function writeState(file, records) {
  const tmp = file + '.' + process.pid + '.' + (++writeSeq) + '.tmp';
  const data = JSON.stringify({ format: STATE_FORMAT, sessions: records }, null, 2);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.promises.writeFile(tmp, data, 'utf8');
    await fs.promises.rename(tmp, file);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

// createManager({root,emit,spawnCli,createWorktree,inspectRepo,statusWorktree,mailbox})
// 管理器只负责会话生命周期、输出回放和持久元数据；工作区与进程由注入的依赖完成。
// P1：可选 mailbox（createMailbox 实例）。提供时每个会话在 start 时经
// mailbox.envFor(id) 签发受限凭据并经 spawnCli({mailboxEnv}) 注入；会话退出
// （finish/stop/dispose）立即 mailbox.revoke(id) 撤销凭据。
function createManager({ root, emit, spawnCli, createWorktree, inspectRepo, statusWorktree, mailbox } = {}) {
  if (typeof root !== 'string' || !root) throw new TypeError('root required');
  const stateFile = path.join(root, STATE_FILE);
  const records = new Map(); // id -> 持久记录
  const live = new Map(); // id -> {pty, replay:Buffer[], onExit}
  const writes = new Map(); // 落盘串行队列
  let disposed = false;

  function tell(event) {
    if (typeof emit !== 'function') return;
    try {
      emit(event);
    } catch {
      // 事件消费者异常不应打断会话管理。
    }
  }

  // 重启恢复：上次退出时仍是 running 的会话一律标记为 interrupted，目录保留不动。
  const ready = (async () => {
    const stored = await readState(stateFile);
    for (const item of stored?.sessions ?? []) {
      if (!item || typeof item.id !== 'string') continue;
      const record = { ...item };
      if (record.state === 'running') record.state = 'interrupted';
      records.set(record.id, record);
    }
  })();

  function snapshot() {
    return [...records.values()].map(sessionView);
  }

  async function persist() {
    if (disposed) return;
    // 串行落盘；快照在入队时取，保证不丢已登记的变化。
    const current = snapshot();
    const run = (writes.get(stateFile) ?? Promise.resolve())
      .then(() => writeState(stateFile, current))
      .catch(() => {});
    writes.set(stateFile, run);
    await run;
    if (writes.get(stateFile) === run) writes.delete(stateFile);
  }

  function pushOutput(id, chunk) {
    const entry = live.get(id);
    if (!entry || !chunk) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    entry.replay.push(buffer);
    let total = entry.replay.reduce((sum, item) => sum + item.length, 0);
    // 从最早的块开始丢弃，直到回到限长以内。
    while (total > REPLAY_LIMIT && entry.replay.length > 1) {
      total -= entry.replay.shift().length;
    }
    if (total > REPLAY_LIMIT) entry.replay = [entry.replay.at(-1).subarray(total - REPLAY_LIMIT)];
  }

  function replayOf(id) {
    const entry = live.get(id);
    if (!entry) return '';
    return Buffer.concat(entry.replay).toString('utf8');
  }

  // ConPTY releases its native handle before onExit reaches JavaScript.
  // stop, failed startup and app shutdown must share the same one-shot guard.
  function terminate(id, entry) {
    if (!entry?.pty || entry.stopping) return;
    entry.stopping = true;
    try { mailbox?.revoke?.(id); } catch {}
    try { entry.pty.kill?.(); } catch { /* already closed */ }
  }

  function finish(id, exitCode) {
    const record = records.get(id);
    const entry = live.get(id);
    if (entry?.pty && entry.onExit) {
      entry.pty.removeListener?.('exit', entry.onExit);
    }
    live.delete(id);
    // P1：会话退出立即撤销邮箱凭据（无论成败路径）。
    if (mailbox && typeof mailbox.revoke === 'function') {
      try { mailbox.revoke(id); } catch { /* 撤销失败不阻断收尾 */ }
    }
    if (!record) return null;
    // 已被标记为 interrupted 的记录保留该语义，不覆盖成 exited。
    if (record.state === 'running') {
      record.state = 'exited';
      record.exitCode = Number.isInteger(exitCode) ? exitCode : null;
      record.exitedAt = new Date().toISOString();
      void persist();
      tell({ type: 'session', session: sessionView(record) });
    }
    return sessionView(record);
  }

  return {
    async list() {
      await ready;
      return snapshot();
    },

    async dispose() {
      await ready;
      if (disposed) return;
      disposed = true;
      // 结束运行中的进程，但保留工作区目录与元数据，便于下次恢复。
      for (const [id, entry] of [...live]) {
        terminate(id, entry);
        const record = records.get(id);
        if (record && record.state === 'running') {
          record.state = 'exited';
          record.exitCode = null;
        }
      }
      live.clear();
      await writes.get(stateFile);
      await writeState(stateFile, snapshot());
    },

    async start({ repo, cli, cols, rows, mode = 'worktree' } = {}) {
      await ready;
      if (disposed) throw new Error('disposed');
      if (typeof repo !== 'string' || !repo) throw new TypeError('repo required');
      if (typeof cli !== 'string' || !cli) throw new TypeError('cli required');
      if (typeof inspectRepo !== 'function') throw new TypeError('inspectRepo required');

      const direct = mode === 'folder' || mode === 'unborn';
      const repoInfo = direct ? null : await inspectRepo(repo);
      if (disposed) throw new Error('disposed');
      const id = newId();
      const record = {
        id,
        cli,
        repo,
        mode,
        cwd: null,
        branch: null,
        base: repoInfo?.base ?? null,
        state: 'running',
        exitCode: null,
        createdAt: new Date().toISOString(),
      };
      // 先登记，失败时也能在 list 中看到并把状态收敛为 exited。
      records.set(id, record);

      // P1 邮箱：签发本会话受限凭据；失败即清理登记，不留下 running 幽灵。
      let mailboxEnv = null;
      try {
        if (mailbox && typeof mailbox.envFor === 'function') mailboxEnv = mailbox.envFor(id);
      } catch (error) {
        records.delete(id);
        throw error;
      }

      try {
        if (disposed) throw new Error('disposed');
        if (direct) {
          record.cwd = repo;
        } else {
          if (typeof createWorktree !== 'function') throw new Error('createWorktree required');
          // worktrees 要求 root 是已存在的共用目录，内部自行拼接 id 子目录。
          const shared = worktreeRoot(root);
          await fs.promises.mkdir(shared, { recursive: true });
          const worktree = await createWorktree({ repo, id, base: record.base, root: shared });
          record.cwd = worktree.cwd;
          record.branch = worktree.branch ?? null;
          record.base = worktree.base ?? record.base;
        }
        if (disposed || record.state !== 'running') throw new Error('session cancelled');
        if (typeof spawnCli !== 'function') throw new Error('spawnCli required');
        const pty = spawnCli({ cli, cwd: record.cwd, cols, rows, mailboxEnv });
        const entry = { pty, replay: [], onExit: null };
        live.set(id, entry);

        entry.onExit = (code) => finish(id, code?.exitCode ?? code);
        pty.onData?.((chunk) => {
          pushOutput(id, chunk);
          tell({ type: 'data', id, data: typeof chunk === 'string' ? chunk : String(chunk) });
        });
        pty.onExit?.(entry.onExit);

        await persist();
        const view = sessionView(record);
        tell({ type: 'session', session: view });
        return view;
      } catch (error) {
        terminate(id,live.get(id));
        live.delete(id);
        if (mailbox && typeof mailbox.revoke === 'function') mailbox.revoke(id);
        record.state = 'exited';
        record.exitCode = null;
        await persist();
        tell({ type: 'session', session: sessionView(record) });
        throw error;
      }
    },

    async stop(id) {
      await ready;
      const entry = live.get(id);
      terminate(id,entry);
      // 没有活进程时也要把记录收敛到终态，避免永远停在 running。
      const record = records.get(id);
      if (!record) return null;
      if (!entry) return finish(id, null) ?? sessionView(record);
      return sessionView(record);
    },

    async write(id, data) {
      await ready;
      const entry = live.get(id);
      if (!entry?.pty || entry.stopping) throw new Error('session not running');
      entry.pty.write(String(data));
      return true;
    },

    async resize(id, cols, rows) {
      await ready;
      const entry = live.get(id);
      if (!entry?.pty || entry.stopping) throw new Error('session not running');
      entry.pty.resize(Number(cols), Number(rows));
      return true;
    },

    async attach(id) {
      await ready;
      const record = records.get(id);
      if (!record) return null;
      return { session: sessionView(record), output: replayOf(id) };
    },
  };
}

module.exports = { createManager, sessionView, worktreeRoot, REPLAY_LIMIT, STATE_FILE };
