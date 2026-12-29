// P1 会话邮箱：CLI 受限工具经本地 named pipe 收发消息。
// 纯本机：仅监听 \\.\pipe\ 命名管道，不监听 TCP，不做任何网络暴露。
// 安全模型：
// - 每个会话 id 在 envFor(id) 时同步生成短期随机会话凭据（32 字节随机），
//   通过 spawnCli 的受限 env 注入该 CLI 子进程，仅该进程可见；不落盘、不打日志。
// - 凭据只在会话存续期有效：revoke(id) 与 dispose() 立即撤销；CLI 退出由
//   createManager 在 finish 时调用 revoke。
// - 禁止自报身份：客户端必须携带服务端签发的凭据，不接受任何客户端声称的
//   身份字段；payload 中的身份字段一律忽略。
// - 请求/响应大小受限（64 KiB），超限断开。
'use strict';

const net = require('node:net');
const crypto = require('node:crypto');

// 协议：客户端连接后发一行 JSON 请求（UTF-8，\n 结尾，≤64 KiB）：
//   { cred, payload }
// 服务端回一行 JSON：{ ok: true, result } 或 { ok: false, error }，然后保持连接
// 可继续下一请求；客户端关闭连接即结束。凭据校验失败立即断开且不回显任何信息。
// 请求行限 64 KiB；响应单行限 2 MiB——list 要能装下较大项目（数百会话 ×
// 每条数十字节仍远小于此），同时防止 handle 异常膨胀无限输出。
const MAX_LINE = 64 * 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;
const OPS = new Set(['list', 'send', 'delegate', 'accept', 'deliver']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// to 的两个合法取值形状：会话 UUID，或固定字面量 'operator'（回复用户通道，
// 由注入的 handle 解释；服务端只放行取值形状，不做语义）。
const TO_OPERATOR = 'operator';

function pipeName() {
  // 管道名含随机后缀，避免与其他 Neral 实例或嗅探者猜测冲突；本机内仍可枚举，
  // 但凭据才是真正的访问控制层。
  return `\\\\.\\pipe\\neral-agent-mail-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
}

// payload 校验：op 白名单，字段类型与大小严格限制；多余字段忽略（不报错，
// 前向兼容），但身份字段（session、id、from 等）即使携带也不进入 handle。
function validatePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'payload_invalid' };
  const { op } = raw;
  if (typeof op !== 'string' || !OPS.has(op)) return { error: 'op_unknown' };
  const payload = { op };
  if (op === 'list') {
    return { payload };
  }
  const { requestId, to, text, taskId, rev, jobId, replyTo } = raw;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) return { error: 'requestId_invalid' };
  payload.requestId = requestId;
  if (to !== undefined) {
    // 会话目标必须 UUID；唯一例外是 'operator' 字面量（回复用户）。
    if (typeof to !== 'string' || (!UUID_RE.test(to) && !(op === 'send' && to === TO_OPERATOR))) return { error: 'to_invalid' };
    payload.to = to;
  }
  if (text !== undefined) {
    if (typeof text !== 'string' || !text || Buffer.byteLength(text, 'utf8') > 16 * 1024) return { error: 'text_invalid' };
    payload.text = text;
  }
  if (taskId !== undefined) {
    if (typeof taskId !== 'string' || !taskId || taskId.length > 128) return { error: 'taskId_invalid' };
    payload.taskId = taskId;
  }
  if (rev !== undefined) {
    if (!Number.isSafeInteger(rev) || rev < 0) return { error: 'rev_invalid' };
    payload.rev = rev;
  }
  if (jobId !== undefined) {
    if (typeof jobId !== 'string' || !UUID_RE.test(jobId)) return { error: 'jobId_invalid' };
    payload.jobId = jobId;
  }
  if (replyTo !== undefined) {
    if (typeof replyTo !== 'string' || !UUID_RE.test(replyTo)) return { error: 'replyTo_invalid' };
    payload.replyTo = replyTo;
  }
  return { payload };
}

// createMailbox({handle})：handle(sessionId, payload) 由队长注入——异步业务
// 处理器。返回 { envFor, revoke, dispose, pipePath, sessions }。
// envFor(id) 同步：为会话签发短期凭据并返回含凭据与管道路径的环境变量对象
// （键名固定 NERAL_AGENT_PIPE / NERAL_AGENT_CRED，合并进 spawnCli 的白名单 env）。
function createMailbox({ handle } = {}) {
  if (typeof handle !== 'function') throw new TypeError('handle required');
  const creds = new Map(); // sessionId -> { token, since }
  const sessions = new Map(); // token -> sessionId（凭据 -> 会话，禁止反向自报）
  const connections = new Set(); // 存量已接受连接；dispose 时全部断开。
  let server = null;
  let disposed = false;
  const path = pipeName();

  function envFor(id) {
    if (disposed) throw new Error('disposed');
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw new TypeError('sessionId invalid');
    revoke(id);
    const token = crypto.randomBytes(32).toString('base64url');
    creds.set(id, { token, since: Date.now() });
    sessions.set(token, id);
    return { NERAL_AGENT_PIPE: path, NERAL_AGENT_CRED: token };
  }

  function revoke(id) {
    const entry = creds.get(id);
    if (!entry) return false;
    creds.delete(id);
    sessions.delete(entry.token);
    for (const socket of connections) if (socket.sessionId === id) socket.destroy();
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [, entry] of creds) sessions.delete(entry.token);
    creds.clear();
    // 主动断开全部存量连接：客户端读到 EOF/重置自行退出，不遗留可继续
    // 握手或发请求的半开管道。之后关监听。
    for (const socket of [...connections]) {
      try { socket.destroy(); } catch { /* 已断开 */ }
    }
    connections.clear();
    if (server) {
      server.close();
      server = null;
    }
  }

  server = net.createServer({ allowHalfOpen: false }, socket => {
    socket.setNoDelay(true);
    let buffer = Buffer.alloc(0);
    let authed = false;
    let authedId = null;
    let queue = Promise.resolve();
    // 清理登记：dispose 时主动断开所有存量连接（否则已握手的连接还能继续
    // 发请求；服务端虽已拒绝新握手，但旧连接必须随退出一并终结）。
    connections.add(socket);
    socket.setTimeout(30000, () => socket.destroy());
    socket.once('close', () => connections.delete(socket));

    const respond = value => {
      if (socket.destroyed) return;
      let line;
      try {
        line = JSON.stringify(value);
      } catch {
        line = JSON.stringify({ ok: false, error: 'result_not_serializable' });
      }
      if (Buffer.byteLength(line) > MAX_RESPONSE) {
        line = JSON.stringify({ ok: false, error: 'result_too_large' });
      }
      try {
        socket.write(line + '\n');
      } catch {
        socket.destroy();
      }
    };

    // dispose 期间到来的请求：拒绝且不再调用 handle。
    socket.on('data', chunk => {
      if (disposed) { socket.destroy(); return; }
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_LINE * 2) {
        // 超限防护：未按协议发短行的连接直接断开。
        socket.destroy();
        return;
      }
      let index;
      // eslint-disable-next-line no-cond-assign
      while ((index = buffer.indexOf(0x0a)) >= 0) {
        const line = buffer.subarray(0, index);
        buffer = buffer.subarray(index + 1);
        if (line.length > MAX_LINE) {
          socket.destroy();
          return;
        }
        let request = null;
        try {
          request = JSON.parse(line.toString('utf8'));
        } catch {
          socket.destroy();
          return;
        }
        // 第一个请求必须是握手：{ cred }；校验失败立即断开，不回显原因。
        if (!authed) {
          const token = request && typeof request.cred === 'string' ? request.cred : null;
          const sid = token ? sessions.get(token) : null;
          if (!sid || disposed) {
            socket.destroy();
            return;
          }
          authed = true;
          authedId = sid;
          socket.sessionId = sid;
          respond({ ok: true, result: { ready: true } });
          continue;
        }
        // 后续请求：{ payload }。身份以握手凭据为准，payload 内身份字段忽略。
        const checked = validatePayload(request && request.payload);
        // Validation failures and async replies share the same FIFO.
        queue = queue.then(() => {
            if (disposed || socket.destroyed) return;
            if (checked.error) throw new Error(checked.error);
            return handle(authedId, checked.payload);
          })
          .then(result => {
            if (disposed || socket.destroyed) return;
            respond({ ok: true, result: result === undefined ? null : result });
          })
          .catch(error => {
            if (disposed || socket.destroyed) return;
            respond({ ok: false, error: error && error.message ? String(error.message).slice(0, 200) : 'handle_failed' });
          });
      }
    });
    socket.on('error', () => socket.destroy());
  });

  // Windows 命名管道经 libuv 映射为 AF_INET 管道套接字；只绑本机回环不存在
  // 实际监听端口。listen 失败（如管道名冲突）抛给调用方。
  server.listen(path);

  return { envFor, revoke, dispose, pipePath: path, sessions: { size: () => sessions.size } };
}

module.exports = { createMailbox, validatePayload, OPS, MAX_LINE, MAX_RESPONSE, TO_OPERATOR };
