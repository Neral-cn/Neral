'use strict';
// 顶部悬浮球冒烟：启动工作台，找到悬浮球窗口，展开输入条、提交一条指令（未配置模型时应显示错误）、
// 检查语音按钮存在；截图保存到临时目录。只用临时 userData。
//   node ..\desktop\node_modules\electron\cli.js agents/overlay.smoke.cjs
//   node ..\desktop\node_modules\electron\cli.js agents/overlay.smoke.cjs <app.asar>
const { app, BrowserWindow, screen } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const results = [];
const record = (status, name, detail) => {
  results.push({ status, name, detail });
  console.log(status.padEnd(4) + ' ' + name + ' | ' + detail);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
setTimeout(() => { console.error('SMOKE FAIL: 90 秒硬超时'); process.exit(1); }, 90_000).unref();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-overlay-'));
app.setPath('userData', path.join(root, 'profile'));
app.setPath('cache', path.join(root, 'cache'));
app.on('window-all-closed', () => {});
for (const key of Object.keys(process.env)) if (key.startsWith('NERAL_PILOT_')) delete process.env[key];

const archive = process.argv.find((arg) => arg.endsWith('app.asar'));
const entry = archive ? path.join(path.resolve(archive), 'agents', 'window.cjs') : path.join(__dirname, 'window.cjs');

(async () => {
  await app.whenReady();
  const { createWorkbench } = require(entry);
  const bench = createWorkbench(path.join(root, 'agents'));
  bench.show();
  let workbench = null;
  for (let i = 0; i < 80 && !workbench; i += 1) {
    workbench = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed());
    if (!workbench) await sleep(200);
  }
  if (!workbench) throw new Error('工作台窗口未出现');
  await sleep(900);

  let overlay = null;
  for (let i = 0; i < 60 && !overlay; i += 1) {
    overlay = BrowserWindow.getAllWindows().find((item) => item !== workbench && !item.isDestroyed() && item.webContents.getURL().includes('overlay.html'));
    if (!overlay) await sleep(150);
  }
  record(overlay ? 'PASS' : 'FAIL', 'overlay-window', overlay ? 'found' : 'not found');
  if (!overlay) throw new Error('悬浮球窗口未出现');

  const { workArea } = screen.getPrimaryDisplay();
  const bounds = overlay.getBounds();
  const expectedX = Math.round(workArea.x + (workArea.width - bounds.width) / 2);
  record(Math.abs(bounds.x - expectedX) <= 2 && Math.abs(bounds.y - workArea.y - 8) <= 2 ? 'PASS' : 'FAIL',
    'overlay-position', JSON.stringify({ x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height }));
  const shot = async (name) => {
    overlay.webContents.invalidate();
    await sleep(250);
    fs.writeFileSync(path.join(root, name + '.png'), (await overlay.webContents.capturePage()).toPNG());
  };
  await shot('overlay-ball');

  const js = (code) => overlay.webContents.executeJavaScript(code);
  const ui = await js(`({
    ball: !!document.getElementById('ball'),
    panelHidden: getComputedStyle(document.getElementById('panel')).display === 'none',
    mic: !!document.getElementById('mic'),
    micTitle: document.getElementById('mic')?.title || '',
  })`);
  record(ui.ball && ui.panelHidden && ui.mic ? 'PASS' : 'FAIL', 'overlay-collapsed', JSON.stringify(ui));
  record(ui.micTitle.includes('预览') ? 'PASS' : 'FAIL',
    'overlay-mic-draft-hint', ui.micTitle);

  await js("document.getElementById('ball').click()");
  await sleep(300);
  const opened = await js(`({
    panelHidden: getComputedStyle(document.getElementById('panel')).display === 'none',
    focused: document.activeElement && document.activeElement.id,
  })`);
  record(!opened.panelHidden && opened.focused === 'prompt' ? 'PASS' : 'FAIL', 'overlay-expand', JSON.stringify(opened));
  await shot('overlay-open');

  await js(`(() => {
    const input = document.getElementById('prompt');
    input.value = '帮我点一下按钮';
    document.getElementById('form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;
  })()`);
  await sleep(900);
  const failed = await js(`({ text: document.getElementById('status').textContent, tone: document.getElementById('status').dataset.tone, running: document.getElementById('root').dataset.state })`);
  record(failed.text.includes('未配置模型 API') && failed.tone === 'error' && failed.running === 'idle'
    ? 'PASS' : 'FAIL', 'overlay-unconfigured', JSON.stringify(failed));
  await shot('overlay-error');

  // Esc 收起
  await js("document.getElementById('prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await sleep(250);
  const collapsed = await js(`({ panelHidden: getComputedStyle(document.getElementById('panel')).display === 'none' })`);
  record(collapsed.panelHidden ? 'PASS' : 'FAIL', 'overlay-collapse', JSON.stringify(collapsed));

  const fail = results.filter((item) => item.status === 'FAIL').length;
  console.log(`[overlay] ${results.filter((item) => item.status === 'PASS').length} PASS / ${fail} FAIL  screenshots=${root}`);
  await bench.dispose();
  await sleep(300);
  app.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('SMOKE FAIL', error && error.stack ? error.stack : error);
  app.exit(1);
});
