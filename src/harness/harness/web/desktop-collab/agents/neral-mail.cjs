#!/usr/bin/env node
// neral-mail：CLI 子进程内的受限消息工具（P1 会话邮箱客户端）。
//
// 用法（CLI 经其工具执行机制调用，不需要用户手动跑）：
//   node neral-mail.cjs                 # 帮助
//   node neral-mail.cjs test            # 自测：对环境指定管道做握手与 list
//   node neral-mail.cjs list
//   node neral-mail.cjs send  --request-id <UUID> --to <会话UUID> --text "内容"
//   node neral-mail.cjs delegate --request-id <UUID> --to <会话UUID> --task-id t --rev 1
//   node neral-mail.cjs accept  --request-id <UUID> --job <UUID>
//   node neral-mail.cjs deliver --request-id <UUID> --job <UUID> --text "结果"
//
// 连接参数只从环境变量读取：NERAL_AGENT_PIPE（管道路径）与 NERAL_AGENT_CRED
// （会话凭据）。凭据由宿主在 spawn 时注入，本工具不接受命令行传凭据（避免进
// shell 历史/进程参数被窥探），不写任何日志，不读 PTY，不落盘。
// 输出：成功时把服务端 result 以 JSON 打到 stdout，退出码 0；失败时错误一行
// JSON 到 stdout（便于 CLI 解析），退出码 1。
'use strict';

const net = require('node:net');

const PIPE = process.env.NERAL_AGENT_PIPE;
const CRED = process.env.NERAL_AGENT_CRED;
const MAIL_TOOL_HINT = process.env.NERAL_MAIL || process.env.NERAL_AGENT_MAIL;
const MAX_LINE = 64 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HELP = `neral-mail · Neral 会话受限消息工具

连接：环境变量 NERAL_AGENT_PIPE（命名管道路径）与 NERAL_AGENT_CRED（会话凭据），
由宿主进程在启动本 CLI 会话时注入；缺失时本工具只打印帮助。

操作：
  list                          列出可寻址的会话
  send --request-id UUID [--to 目标] --text 文本
  delegate --request-id UUID --to UUID --task-id 任务 --rev 数字
  accept --request-id UUID --job UUID
  deliver --request-id UUID --job UUID [--text 文本] [--reply-to UUID]

目标 --to：会话 UUID，或字面量 operator（把消息回复给用户；delegate 仍需 UUID）。
参数也可用 --request-id=UUID 形式。文本不超过 16 KiB。requestId 必须是 UUID。
示例：node neral-mail.cjs test`;

function out(value, code) {
  process.stdout.write(JSON.stringify(value) + '\n');
  return code;
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith('--')) continue; // 位置参数（已由命令名消费）忽略
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(item);
    if (!m) return { error: 'bad_flag:' + item };
    if (m[2] !== undefined) {
      flags[m[1]] = m[2];
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      // --key value 空格形式：下一个非 -- 项作为该键的值。
      flags[m[1]] = argv[i + 1];
      i += 1;
    } else {
      flags[m[1]] = true; // 布尔开关
    }
  }
  return { flags };
}

// 单连接多请求：握手（cred）→ 依次发 payload → 逐行收响应。
function request(pipe, cred, payloads) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe);
    socket.setNoDelay(true);
    let buffer = Buffer.alloc(0);
    const responses = [];
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      socket.destroy();
      reject(new Error('mailbox_timeout'));
    }, 10000);
    socket.on('connect', () => {
      socket.write(JSON.stringify({ cred }) + '\n');
      for (const payload of payloads) socket.write(JSON.stringify({ payload }) + '\n');
    });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      let index;
      // eslint-disable-next-line no-cond-assign
      while ((index = buffer.indexOf(0x0a)) >= 0) {
        const line = buffer.subarray(0, index);
        buffer = buffer.subarray(index + 1);
        let value;
        try {
          value = JSON.parse(line.toString('utf8'));
        } catch {
          failed = true;
          socket.destroy();
          clearTimeout(timer);
          return reject(new Error('mailbox_bad_response'));
        }
        responses.push(value);
        if (responses.length === payloads.length + 1) {
          socket.end();
          clearTimeout(timer);
          const [hello, ...rest] = responses;
          if (!hello || hello.ok !== true || !hello.result || hello.result.ready !== true) {
            return reject(new Error('mailbox_handshake_failed'));
          }
          return resolve(rest);
        }
      }
    });
    socket.on('error', error => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      reject(new Error('mailbox_unreachable:' + (error && error.code ? error.code : 'unknown')));
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (!failed && responses.length < payloads.length + 1) {
        failed = true;
        reject(new Error('mailbox_closed_early'));
      }
    });
  });
}

function buildPayload(op, flags) {
  const payload = { op };
  if (op === 'list') return { payload };
  const requestId = flags['request-id'];
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) return { error: 'request_id_required' };
  payload.requestId = requestId;
  if (op !== 'list') {
    if (flags.to !== undefined) {
      // 目标：会话 UUID；send 另允许字面量 operator（回复用户）。
      const isOperator = op === 'send' && flags.to === 'operator';
      if (typeof flags.to !== 'string' || (!UUID_RE.test(flags.to) && !isOperator)) return { error: 'to_invalid' };
      payload.to = flags.to;
    }
    if (flags.text !== undefined) {
      if (typeof flags.text !== 'string' || !flags.text) return { error: 'text_invalid' };
      if (Buffer.byteLength(flags.text, 'utf8') > 16 * 1024) return { error: 'text_too_long' };
      payload.text = flags.text;
    }
    if (flags['task-id'] !== undefined) {
      if (typeof flags['task-id'] !== 'string' || !flags['task-id'] || flags['task-id'].length > 128) return { error: 'task_id_invalid' };
      payload.taskId = flags['task-id'];
    }
    if (flags.rev !== undefined) {
      const rev = Number(flags.rev);
      if (!Number.isSafeInteger(rev) || rev < 0) return { error: 'rev_invalid' };
      payload.rev = rev;
    }
    if (flags.job !== undefined) {
      if (typeof flags.job !== 'string' || !UUID_RE.test(flags.job)) return { error: 'job_invalid' };
      payload.jobId = flags.job;
    }
    if (flags['reply-to'] !== undefined) {
      if (typeof flags['reply-to'] !== 'string' || !UUID_RE.test(flags['reply-to'])) return { error: 'reply_to_invalid' };
      payload.replyTo = flags['reply-to'];
    }
  }
  return { payload };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return 0;
  }
  if (!PIPE || !CRED) {
    console.log(HELP);
    console.log('(环境缺少 NERAL_AGENT_PIPE / NERAL_AGENT_CRED：本进程不在 Neral 会话内)');
    return command === 'test' ? 1 : 0;
  }
  const op = command === 'test' ? 'list' : command;
  const known = ['list', 'send', 'delegate', 'accept', 'deliver'];
  if (!known.includes(op)) return out({ ok: false, error: 'unknown_command:' + command }, 1);
  const { flags, error } = parseArgs(argv);
  if (error) return out({ ok: false, error }, 1);
  const built = buildPayload(op, flags);
  if (built.error) return out({ ok: false, error: built.error }, 1);
  try {
    const [response] = await request(PIPE, CRED, [built.payload]);
    if (response && response.ok === true) {
      return out({ ok: true, result: response.result === undefined ? null : response.result, op }, 0);
    }
    return out({ ok: false, error: response && response.error ? response.error : 'mailbox_error', op }, 1);
  } catch (error) {
    return out({ ok: false, error: error.message, op }, 1);
  }
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(() => { process.exitCode = 1; });
}
module.exports = { request, buildPayload, parseArgs, HELP };
