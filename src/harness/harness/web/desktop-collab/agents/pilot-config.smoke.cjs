'use strict';
// 模型配置冒烟：数据目录写入 pilot.json 后，应用里的 pilot 状态应为「已配置」。
//   node ..\desktop\node_modules\electron\cli.js agents/pilot-config.smoke.cjs
//   node ..\desktop\node_modules\electron\cli.js agents/pilot-config.smoke.cjs <app.asar>
// 只查询状态，不截图、不执行任何本机动作。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const results = [];
const record = (status, name, detail) => {
  results.push({ status, name, detail });
  console.log(status.padEnd(4) + ' ' + name + ' | ' + detail);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
setTimeout(() => { console.error('SMOKE FAIL: 60 秒硬超时'); process.exit(1); }, 60_000).unref();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-config-'));
app.setPath('userData', path.join(root, 'profile'));
app.setPath('cache', path.join(root, 'cache'));
app.on('window-all-closed', () => {});
for (const key of Object.keys(process.env)) if (key.startsWith('NERAL_PILOT_')) delete process.env[key];

const archive = process.argv.find((arg) => arg.endsWith('app.asar'));
const entry = archive ? path.join(path.resolve(archive), 'agents', 'window.cjs') : path.join(__dirname, 'window.cjs');

(async () => {
  await app.whenReady();
  const { createWorkbench } = require(entry);
  const dataRoot = path.join(root, 'agents');
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'pilot.json'), JSON.stringify({
    baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'smoke-key', model: 'smoke-model',
  }), 'utf8');

  const bench = createWorkbench(dataRoot);
  bench.show();
  let workbench = null;
  for (let i = 0; i < 80 && !workbench; i += 1) {
    workbench = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed());
    if (!workbench) await sleep(200);
  }
  if (!workbench) throw new Error('工作台窗口未出现');

  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) {
    try {
      ready = await workbench.webContents.executeJavaScript('Boolean(window.neralAgents && window.neralAgents.pilot)');
    } catch { ready = false; }
    if (!ready) await sleep(150);
  }
  record(ready ? 'PASS' : 'FAIL', 'preload-pilot', String(ready));

  const status = await workbench.webContents.executeJavaScript('window.neralAgents.pilot({ op: "status" })');
  record(status && status.ok && status.configured === true ? 'PASS' : 'FAIL', 'pilot-configured', JSON.stringify(status));
  record(status && status.state === 'idle' && status.step === 0 ? 'PASS' : 'FAIL', 'pilot-idle', JSON.stringify(status));

  const fail = results.filter((item) => item.status === 'FAIL').length;
  console.log(`[config] ${results.filter((item) => item.status === 'PASS').length} PASS / ${fail} FAIL`);
  await bench.dispose();
  await sleep(300);
  app.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('SMOKE FAIL', error && error.stack ? error.stack : error);
  app.exit(1);
});
