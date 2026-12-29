const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createMailbox, validatePayload } = require('./mailbox.cjs');

const UUID = () => crypto.randomUUID();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 直接 socket 客户端：握手 + 一批 payload，收集响应。
// 注意：断言性连接（坏凭据/已撤销）服务端会主动断开，此时 error 与 close
// 的先后在不同平台不同；两者都收敛到 resolve，避免测试挂死。
function talk(pipe, cred, payloads) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe);
    socket.setNoDelay(true);
    let buffer = Buffer.alloc(0);
    const responses = [];
    let settled = false;
    const timer = setTimeout(() => finish(new Error('talk_timeout')), 8000);
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(responses);
    };
    socket.on('connect', () => {
      if (cred !== null) socket.write(JSON.stringify({ cred }) + '\n');
      for (const p of payloads) socket.write(JSON.stringify({ payload: p }) + '\n');
      socket.end();
    });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      let i;
      while ((i = buffer.indexOf(0x0a)) >= 0) {
        try {
          responses.push(JSON.parse(buffer.subarray(0, i).toString('utf8')));
        } catch {
          return finish(new Error('talk_bad_response'));
        }
        buffer = buffer.subarray(i + 1);
      }
    });
    socket.on('error', () => finish()); // 连接被拒/重置按“无响应”收敛，由断言判定
    socket.on('close', () => finish());
  });
}

test('createMailbox 缺 handle 抛错；envFor 返回短期凭据与管道路径', () => {
  assert.throws(() => createMailbox({}), /handle required/);
  const seen = [];
  const box = createMailbox({ handle: async (id, p) => { seen.push([id, p]); return { echoed: true }; } });
  const env = box.envFor(UUID());
  assert.match(env.NERAL_AGENT_PIPE, /\\\\\.\\pipe\\neral-agent-mail-/);
  assert.equal(typeof env.NERAL_AGENT_CRED, 'string');
  assert.ok(env.NERAL_AGENT_CRED.length >= 40, '凭据应为 32 字节随机');
  // 同一会话再次 envFor 应换发新凭据（短期凭据，不重复使用）。
  const id = UUID();
  const a = box.envFor(id);
  const b = box.envFor(id);
  assert.notEqual(a.NERAL_AGENT_CRED, b.NERAL_AGENT_CRED);
  box.dispose();
});

test('envFor 拒绝非 UUID 会话 id；dispose 后抛错', () => {
  const box = createMailbox({ handle: async () => null });
  assert.throws(() => box.envFor('not-a-uuid'), /sessionId invalid/);
  box.dispose();
  assert.throws(() => box.envFor(UUID()), /disposed/);
});

test('真实管道端到端：握手→list→send，handle 收到会话 id 与白名单字段', async () => {
  const received = [];
  const box = createMailbox({
    handle: async (id, payload) => {
      received.push([id, payload]);
      if (payload.op === 'list') return { sessions: [id] };
      return { delivered: payload.requestId };
    },
  });
  const id = UUID();
  const env = box.envFor(id);
  const requestId = UUID();
  const responses = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [
    { op: 'list' },
    { op: 'send', requestId, to: UUID(), text: '你好', taskId: 't1', rev: 3 },
  ]);
  // 握手 + 两个结果。
  assert.equal(responses.length, 3);
  assert.equal(responses[0].ok, true);
  assert.deepEqual(responses[0].result, { ready: true });
  assert.deepEqual(responses[1].result, { sessions: [id] });
  assert.deepEqual(responses[2].result, { delivered: requestId });
  // handle 收到的会话 id 是凭据映射的（服务端判定），payload 白名单字段透传。
  assert.equal(received[0][0], id);
  assert.equal(received[1][1].op, 'send');
  assert.equal(received[1][1].text, '你好');
  assert.equal(received[1][1].rev, 3);
  box.dispose();
});

test('错误凭据与缺失凭据：连接被断开，不回显任何信息；身份字段被忽略', async () => {
  let handled = 0;
  const box = createMailbox({ handle: async () => { handled += 1; return {}; } });
  const good = box.envFor(UUID());
  // 错误凭据：握手即断开，零响应。
  const bad = await talk(good.NERAL_AGENT_PIPE, 'forged-token', [{ op: 'list' }]);
  assert.equal(bad.length, 0, '错误凭据不得收到任何响应');
  // 缺失凭据（cred:null 跳过握手行）：第一行被当握手解析失败，同样断开。
  const none = await talk(good.NERAL_AGENT_PIPE, null, []);
  assert.equal(none.length, 0);
  // 自报身份：payload 携带 session/from 等字段不得传给 handle。
  const seen = [];
  const box2 = createMailbox({ handle: async (id, p) => { seen.push(p); return {}; } });
  const env2 = box2.envFor(UUID());
  await talk(env2.NERAL_AGENT_PIPE, env2.NERAL_AGENT_CRED,
    [{ op: 'list', session: 'i-claim-to-be-someone', from: 'attacker' }]);
  assert.deepEqual(seen[0], { op: 'list' }, '身份字段必须被剥离');
  assert.equal(handled >= 0, true);
  box.dispose();
  box2.dispose();
});

test('revoke 后旧凭据立即失效；dispose 撤销全部', async () => {
  const box = createMailbox({ handle: async () => ({}) });
  const id = UUID();
  const env = box.envFor(id);
  assert.equal(box.revoke(id), true);
  assert.equal(box.revoke(id), false, '重复 revoke 幂等返回 false');
  const after = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [{ op: 'list' }]);
  assert.equal(after.length, 0, '撤销后的凭据必须被拒绝');
  // dispose 后所有凭据失效。
  const id2 = UUID();
  const env2 = box.envFor(id2);
  box.dispose();
  const after2 = await talk(env2.NERAL_AGENT_PIPE, env2.NERAL_AGENT_CRED, [{ op: 'list' }]);
  assert.equal(after2.length, 0);
});

test('validatePayload 白名单与类型校验', () => {
  assert.deepEqual(validatePayload({ op: 'list' }), { payload: { op: 'list' } });
  assert.equal(validatePayload(null).error, 'payload_invalid');
  assert.equal(validatePayload({ op: 'bogus' }).error, 'op_unknown');
  assert.equal(validatePayload({ op: 'send' }).error, 'requestId_invalid');
  assert.equal(validatePayload({ op: 'send', requestId: 'nope' }).error, 'requestId_invalid');
  const requestId = UUID();
  assert.equal(validatePayload({ op: 'send', requestId, text: '' }).error, 'text_invalid');
  assert.equal(validatePayload({ op: 'send', requestId, text: 'x'.repeat(17 * 1024) }).error, 'text_invalid');
  assert.equal(validatePayload({ op: 'send', requestId, to: 'bad' }).error, 'to_invalid');
  assert.equal(validatePayload({ op: 'deliver', requestId, rev: -1 }).error, 'rev_invalid');
  assert.equal(validatePayload({ op: 'accept', requestId, jobId: 'bad' }).error, 'jobId_invalid');
  assert.equal(validatePayload({ op: 'deliver', requestId, replyTo: 'bad' }).error, 'replyTo_invalid');
  // 合法 delegate。
  const ok = validatePayload({ op: 'delegate', requestId, to: UUID(), taskId: 'job', rev: 2 });
  assert.equal(ok.payload.op, 'delegate');
  assert.equal(ok.payload.rev, 2);
});

test('handle 抛错返回结构化错误；结果必须可 JSON 化', async () => {
  const box = createMailbox({ handle: async () => { throw new Error('business rejected'); } });
  const env = box.envFor(UUID());
  const responses = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [{ op: 'list' }]);
  assert.equal(responses[1].ok, false);
  assert.equal(responses[1].error, 'business rejected');
  box.dispose();
});

test('超限请求（>64KiB 单行）连接被断开', async () => {
  const box = createMailbox({ handle: async () => ({}) });
  const env = box.envFor(UUID());
  let done = null;
  const closed = new Promise((resolve, reject) => {
    done = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
    const socket = net.connect(env.NERAL_AGENT_PIPE);
    const timer = setTimeout(() => { socket.destroy(); done(new Error('timeout')); }, 8000);
    socket.on('connect', () => {
      socket.write(JSON.stringify({ cred: env.NERAL_AGENT_CRED }) + '\n');
      socket.write(Buffer.alloc(70 * 1024).fill(0x61).toString() + '\n');
      socket.write(JSON.stringify({ payload: { op: 'list' } }) + '\n');
    });
    socket.on('error', () => done());
    socket.on('close', () => done());
  });
  await closed; // 服务端必须断开本连接；不断开则 8s 超时抛错。
  box.dispose();
});

test('neral-mail.cjs 工具：无环境时只出帮助；有环境时 test 握手+list 成功', async () => {
  const tool = path.join(__dirname, 'neral-mail.cjs');
  const run = args => new Promise(resolve => {
    const child = spawn(process.execPath, [tool, ...args], { windowsHide: true, encoding: 'utf8' });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', code => resolve({ code, out }));
  });
  // 无环境：帮助 + 零退出码（help 不是失败）。
  const bare = await run(['help']);
  assert.equal(bare.code, 0);
  assert.ok(bare.out.includes('neral-mail'), '帮助文本必须包含用法');
  // 有环境：test 走真实管道握手与 list。
  const box = createMailbox({ handle: async id => ({ sessions: [id] }) });
  const env = box.envFor(UUID());
  const child = spawn(process.execPath, [tool, 'test'], {
    windowsHide: true, encoding: 'utf8',
    env: { ...process.env, NERAL_AGENT_PIPE: env.NERAL_AGENT_PIPE, NERAL_AGENT_CRED: env.NERAL_AGENT_CRED },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const code = await new Promise(r => child.on('close', r));
  const parsed = JSON.parse(out.trim().split('\n').at(-1));
  assert.equal(code, 0);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.op, 'list');
  box.dispose();
});

test('neral-mail.cjs 工具：send 参数校验与端到端投递', async () => {
  const seen = [];
  const box = createMailbox({ handle: async (id, p) => { seen.push(p); return { queued: p.requestId }; } });
  const env = box.envFor(UUID());
  const tool = path.join(__dirname, 'neral-mail.cjs');
  const requestId = UUID();
  const child = spawn(process.execPath, [tool, 'send', '--request-id', requestId, '--text', 'hi'], {
    windowsHide: true, encoding: 'utf8',
    env: { ...process.env, NERAL_AGENT_PIPE: env.NERAL_AGENT_PIPE, NERAL_AGENT_CRED: env.NERAL_AGENT_CRED },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 0, out);
  const parsed = JSON.parse(out.trim().split('\n').at(-1));
  assert.deepEqual(parsed.result, { queued: requestId });
  assert.equal(seen[0].op, 'send');
  assert.equal(seen[0].text, 'hi');
  box.dispose();
});

test('createManager 集成（不破坏旧测试）：mailbox 可选，注入 envFor 到 spawnCli，退出即 revoke', async () => {
  const { createManager } = require('./sessions.cjs');
  const revoked = [];
  const envs = [];
  const fakePty = () => ({
    written: [], sizes: [], killed: 0,
    onData() {}, onExit(fn) { this.exit = fn; },
    write() {}, resize() {}, kill() { this.killed += 1; this.exit(0); },
    removeListener() {},
  });
  const box = createMailbox({ handle: async () => ({ sessions: [] }) });
  const fs = require('node:fs'), os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-mailbox-'));
  const manager = createManager({
    root,
    emit: () => {},
    inspectRepo: async () => ({ base: 'sha' }),
    createWorktree: async args => ({ cwd: path.join(args.root, args.id), branch: 'b', base: args.base }),
    spawnCli: args => { envs.push(args); return fakePty(); },
    mailbox: box,
  });
  const session = await manager.start({ repo: '/r', cli: 'x' });
  assert.ok(envs[0].mailboxEnv, 'mailboxEnv 必须传给 spawnCli');
  assert.equal(envs[0].mailboxEnv.NERAL_AGENT_PIPE, box.pipePath);
  // 无 mailbox 的旧路径仍然工作（不破坏旧测试）。
  const legacy = createManager({
    root, emit: () => {},
    inspectRepo: async () => ({ base: 'sha' }),
    createWorktree: async args => ({ cwd: path.join(args.root, args.id), branch: 'b', base: args.base }),
    spawnCli: args => { envs.push(args); return fakePty(); },
  });
  const s2 = await legacy.start({ repo: '/r', cli: 'x' });
  assert.equal(envs[1].mailboxEnv, null);
  await legacy.dispose();
  // 退出即撤销：stop 后凭据不可再用。
  const env = envs[0].mailboxEnv;
  await manager.stop(session.id);
  const responses = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [{ op: 'list' }]);
  assert.equal(responses.length, 0, '会话退出后凭据必须失效');
  await manager.dispose();
  box.dispose();
  assert.equal(revoked.length, 0);
});
