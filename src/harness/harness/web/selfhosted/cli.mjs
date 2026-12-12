#!/usr/bin/env node
// 自托管模式的管理命令。用法：
//   node selfhosted/cli.mjs bootstrap --username admin
//   NERAL_ADMIN_PASSWORD='...' node selfhosted/cli.mjs bootstrap --username admin
//   node selfhosted/cli.mjs reset-password --username admin
//   node selfhosted/cli.mjs disable --username admin
import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { bootstrapAdmin, resetPassword, setUserDisabled } from './admin.mjs';

function parse(argv) {
  const options = { command: argv[0] || '' };
  for (let index = 1; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--password-stdin') options.passwordStdin = true;
    else if (item === '--username') options.username = argv[++index];
    else if (item === '--password') options.password = argv[++index];
    else if (item === '--position') options.position = argv[++index];
    else if (item === '--username=') options.username = item.slice(11);
    else if (item.startsWith('--password=')) options.password = item.slice(11);
    else if (item === '--data-dir') options.dataDir = argv[++index];
    else throw new Error(`未知参数 ${item}`);
  }
  return options;
}

async function stdinPassword() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

function usage() {
  console.log(`Neral 自托管管理命令

  node selfhosted/cli.mjs bootstrap --username <管理员用户名>
      初始化首个管理员。仅在数据库中没有任何账号时可用。
      密码从 NERAL_ADMIN_PASSWORD 或 --password-stdin 读取。

  node selfhosted/cli.mjs reset-password --username <用户名>
      重置密码并撤销该账号的全部会话。密码从 NERAL_PASSWORD 或 --password-stdin 读取。

  node selfhosted/cli.mjs disable --username <用户名>
  node selfhosted/cli.mjs enable  --username <用户名>

数据目录默认 ~/.neral-selfhosted，可用 NERAL_DATA_DIR 指定。`);
}

try {
  const options = parse(process.argv.slice(2));
  if (!options.command || ['help', '-h', '--help'].includes(options.command)) {
    usage();
    process.exit(0);
  }
  const config = loadConfig(options.dataDir ? { ...process.env, NERAL_DATA_DIR: options.dataDir } : process.env);
  fs.mkdirSync(config.dataDir, { recursive: true });
  const password = options.passwordStdin
    ? await stdinPassword()
    : options.password || (options.command === 'bootstrap' ? process.env.NERAL_ADMIN_PASSWORD : process.env.NERAL_PASSWORD);
  const username = options.username || process.env.NERAL_ADMIN_USERNAME || process.env.NERAL_USERNAME;

  if (options.command === 'bootstrap') {
    if (!username) throw new Error('缺少 --username 或 NERAL_ADMIN_USERNAME');
    if (!password) throw new Error('缺少密码：请设置 NERAL_ADMIN_PASSWORD 或使用 --password-stdin');
    const result = await bootstrapAdmin(config, { username, password, position: options.position });
    console.log(`已创建首个管理员 ${result.username}（user_id ${result.user_id}）。`);
    console.log(`数据目录：${result.data_dir}`);
    console.log('下一步：启动服务并用该账号登录，创建项目后邀请成员。');
  } else if (options.command === 'reset-password') {
    if (!username) throw new Error('缺少 --username');
    if (!password) throw new Error('缺少密码：请设置 NERAL_PASSWORD 或使用 --password-stdin');
    const result = await resetPassword(config, { username, password });
    console.log(`已重置 ${result.username} 的密码，旧会话已撤销。`);
  } else if (options.command === 'disable' || options.command === 'enable') {
    if (!username) throw new Error('缺少 --username');
    const result = setUserDisabled(config, username, options.command === 'disable');
    console.log(`已${result.disabled ? '停用' : '启用'}账号 ${result.username}${result.disabled ? '，旧会话已撤销。' : '。'}`);
  } else {
    usage();
    process.exitCode = 1;
  }
} catch (error) {
  console.error('[selfhosted]', error.message);
  process.exitCode = 1;
}
