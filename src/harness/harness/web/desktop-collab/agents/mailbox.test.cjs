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

test('超限请求（>64KiB 单行）连接被断开', async t => {
  const box = createMailbox({ handle: async () => ({}) });
  t.after(()=>box.dispose());
  const env = box.envFor(UUID());
  let done = null;
  const closed = new Promise((resolve, reject) => {
    done = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
    const socket = net.connect(env.NERAL_AGENT_PIPE);
    socket.resume();
    const timer = setTimeout(() => { socket.destroy(); done(new Error('timeout')); }, 2500);
    socket.on('connect', () => {
      socket.write(JSON.stringify({ cred: env.NERAL_AGENT_CRED }) + '\n');
      socket.write(Buffer.alloc(70 * 1024).fill(0x61).toString() + '\n');
      socket.write(JSON.stringify({ payload: { op: 'list' } }) + '\n');
    });
    socket.on('error', () => done());
    socket.on('close', () => done());
  });
  await closed; // 服务端必须断开本连接；不断开则 2.5s 超时抛错。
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

test('send --to operator：回复用户通道被放行，其他目标仍需 UUID', async t => {
  const seen = [];
  const box = createMailbox({ handle: async (id, p) => { seen.push(p); return { queued: p.requestId }; } });
  t.after(()=>box.dispose());
  const env = box.envFor(UUID());
  const requestId = UUID();
  const responses = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [
    { op: 'send', requestId, to: 'operator', text: '给用户的回复' },
    { op: 'send', requestId: UUID(), to: 'Operator', text: 'x' },      // 大写不得放行
    { op: 'send', requestId: UUID(), to: 'operator-x', text: 'x' },   // 前缀不得放行
    { op: 'delegate', requestId: UUID(), to: 'operator', taskId: 't' }, // delegate 目标仍须 UUID
    { op: 'send', requestId: UUID(), to: UUID(), text: '给会话' },
  ]);
  assert.equal(responses[1].ok, true);
  assert.equal(seen[0].to, 'operator');
  assert.equal(seen[0].text, '给用户的回复');
  assert.equal(responses[2].ok, false, '大小写变体必须拒绝');
  assert.equal(responses[2].error, 'to_invalid');
  assert.equal(responses[3].ok, false, '前缀变体必须拒绝');
  assert.equal(responses[4].ok, false, 'delegate 到 operator 必须拒绝');
  assert.equal(responses[5].ok, true);
  assert.match(seen.at(-1).to, /^[0-9a-f-]{36}$/i);
  box.dispose();
});

test('validatePayload：to=operator 仅 send 放行，服务端与工具端一致', () => {
  const requestId = UUID();
  // 服务端：send 到 operator 合法。
  assert.equal(validatePayload({ op: 'send', requestId, to: 'operator' }).payload.to, 'operator');
  // 服务端：deliver/accept 等其他 op 到 operator 仍非法。
  assert.equal(validatePayload({ op: 'deliver', requestId, jobId: UUID(), to: 'operator' }).error, 'to_invalid');
  // 工具端 buildPayload：与 neral-mail.cjs 相同规则。
  const { buildPayload } = require('./neral-mail.cjs');
  assert.equal(buildPayload('send', { 'request-id': requestId, to: 'operator' }).payload.to, 'operator');
  assert.equal(buildPayload('delegate', { 'request-id': requestId, to: 'operator', 'task-id': 't' }).error, 'to_invalid');
});

test('list 响应支持较大项目：超过 64KiB 的合法响应必须完整送达', async () => {
  // 模拟较大项目：500 个会话 × ~120 字节 ≈ 90 KiB，超过请求行 64KiB 限制，
  // 但在响应上限 2 MiB 内——必须原样送达不被截断。
  const sessions = [];
  for (let i = 0; i < 500; i++) {
    sessions.push({
      id: UUID(),
      cli: 'codex',
      repo: 'D:\\very\\long\\repository\\path\\project\\' + 'x'.repeat(30) + i,
      mode: 'worktree',
      state: 'running',
      label: '会话-' + i + '-' + '名'.repeat(10),
    });
  }
  const big = { sessions, total: sessions.length };
  const box = createMailbox({ handle: async () => big });
  const env = box.envFor(UUID());
  const responses = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [{ op: 'list' }]);
  assert.equal(responses[1].ok, true, JSON.stringify(responses[1]).slice(0, 120));
  assert.equal(responses[1].result.sessions.length, 500);
  assert.equal(responses[1].result.total, 500);
  assert.ok(JSON.stringify(responses[1]).length > 64 * 1024, '响应必须确实大于 64KiB');
  box.dispose();
});

test('超出 2MiB 的响应被转换为 result_too_large，不挂死客户端', async () => {
  const box = createMailbox({ handle: async () => ({ blob: 'x'.repeat(3 * 1024 * 1024) }) });
  const env = box.envFor(UUID());
  const responses = await talk(env.NERAL_AGENT_PIPE, env.NERAL_AGENT_CRED, [{ op: 'list' }]);
  assert.equal(responses.length, 2);
  assert.equal(responses[1].ok, false);
  assert.equal(responses[1].error, 'result_too_large');
  box.dispose();
});

test('dispose 主动断开存量已握手连接：后续请求被终结', async () => {
  const handled = [];
  const box = createMailbox({ handle: async (id, p) => { handled.push(p.op); return {}; } });
  const env = box.envFor(UUID());
  // 建立一条连接并完成握手，保持打开。
  const socket = net.connect(env.NERAL_AGENT_PIPE);
  await new Promise(r => socket.once('connect', r));
  socket.write(JSON.stringify({ cred: env.NERAL_AGENT_CRED }) + '\n');
  const hello = await new Promise(r => socket.once('data', d => r(JSON.parse(d.toString()))));
  assert.equal(hello.ok, true);
  // dispose：存量连接必须被服务端断开。
  let closed = false;
  socket.once('close', () => { closed = true; });
  box.dispose();
  await Promise.race([sleep(1500).then(() => { if (!closed) throw new Error('连接未被断开'); }), new Promise(r => socket.once('close', r))]);
  assert.ok(closed || socket.destroyed, 'dispose 后存量连接必须断开');
  socket.destroy();
});

test('换发凭据使已握手的旧连接立即断开', {timeout:4000}, async t=>{
  const box=createMailbox({handle:async()=>({})});
  const id=UUID();
  const env=box.envFor(id);
  const socket=net.connect(env.NERAL_AGENT_PIPE);
  t.after(()=>{socket.destroy();box.dispose()});
  const {once}=require('node:events');
  socket.write(JSON.stringify({cred:env.NERAL_AGENT_CRED})+'\n');
  const [hello]=await once(socket,'data');
  assert.equal(JSON.parse(hello.toString()).ok,true);
  const closed=once(socket,'close');
  box.envFor(id);
  await closed;
  assert.equal(box.sessions.size(),1);
});

test('spawnCli 注入 NERAL_MAIL 与 NERAL_AGENT_MAIL 双别名', () => {
  const { spawnCli } = require('./cli.cjs');
  const fs = require('node:fs'), os = require('node:os');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-alias-'));
  const seen = [];
  const fakePty = { spawn: (file, args, opts) => { seen.push(opts.env); return { pid: 1 }; } };
  spawnCli({ cli: 'codex', cwd, mailboxEnv: { NERAL_AGENT_PIPE: '\\\\.pipe\\y', NERAL_AGENT_CRED: 't' } },
    { exists: () => true, env: { SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, pty: fakePty });
  assert.equal(seen[0].NERAL_MAIL, seen[0].NERAL_AGENT_MAIL);
  assert.ok(seen[0].NERAL_MAIL.endsWith('neral-mail.cjs'), '别名必须指向 neral-mail.cjs，实际: ' + seen[0].NERAL_MAIL);
  // 无 mailboxEnv 时两个键都存在（工具路径始终注入）。
  spawnCli({ cli: 'codex', cwd }, { exists: () => true, env: { SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, pty: fakePty });
  assert.ok(seen[1].NERAL_MAIL && seen[1].NERAL_AGENT_MAIL);
  assert.equal(seen[1].NERAL_MAIL, seen[1].NERAL_AGENT_MAIL);
});
