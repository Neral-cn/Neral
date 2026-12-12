// Default to the persistent service. The upstream proxy is opt-in.
import { loadConfig } from './selfhosted/config.mjs';
import { createSelfHostedServer } from './selfhosted/server.mjs';
import { usersCount } from './selfhosted/db.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
if (process.env.API_UPSTREAM?.trim()) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {stdio:'inherit',windowsHide:true});
  child.on('exit', code => { process.exitCode = code ?? 1; });
  process.on('SIGTERM', () => child.kill());
} else {
  const config = loadConfig();
  const app = createSelfHostedServer(config);
  if (!usersCount(app.db)) {
    console.log('请在主机初始化管理员。可使用协作版桌面程序或按 selfhosted/README.md 设置密码并执行 npm run bootstrap:selfhosted -- --username admin。');
    console.log('当前服务数据目录',config.dataDir);
    await app.stop();
    process.exitCode = 1;
  } else {
    const {port} = await app.start();
    console.log('Neral 协作服务',config.publicUrl || (config.tlsCert ? 'https://' : 'http://')+config.host+':'+port);
    console.log('主机工作区',config.workspaceRoot);
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>app.stop().then(()=>process.exit(0)));
  }
}
