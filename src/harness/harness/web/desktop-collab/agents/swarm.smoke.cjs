// Swarm 真机集成冒烟（显式运行，应用与测试套件都不会自动执行本文件）。
//   node ..\desktop\node_modules\electron\cli.js agents/swarm.smoke.cjs
//   node ..\desktop\node_modules\electron\cli.js agents/swarm.smoke.cjs <resources>\app.asar
// 第二种形式把 app.asar 与 .unpacked 复制到临时目录后复跑同一套断言。
// 只使用临时 userData 与自建临时窗口，不触碰用户现有窗口与数据。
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
setTimeout(() => { console.error('SMOKE FAIL: 120 秒硬超时'); process.exit(1); }, 120_000).unref();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-swarm-'));
app.setPath('userData', path.join(root, 'profile'));
app.setPath('cache', path.join(root, 'cache'));
app.on('window-all-closed', () => {});
console.log('[swarm] root ' + root);

const source = process.argv.find((arg) => arg.endsWith('app.asar'));
let workbenchEntry;
if (source) {
  const raw = require('original-fs');
  const archive = path.join(root, 'app.asar');
  raw.copyFileSync(path.resolve(source), archive);
  if (fs.existsSync(path.resolve(source) + '.unpacked')) {
    raw.cpSync(path.resolve(source) + '.unpacked', archive + '.unpacked', { recursive: true });
  }
  workbenchEntry = path.join(archive, 'agents', 'window.cjs');
  console.log('[swarm] asar ' + path.resolve(source));
} else {
  workbenchEntry = path.join(__dirname, 'window.cjs');
}

(async () => {
  await app.whenReady();
  const { createWorkbench } = require(workbenchEntry);
  const bench = createWorkbench(path.join(root, 'agents'));
  bench.show();
  let win = null;
  for (let i = 0; i < 80 && !win; i += 1) {
    win = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed());
    if (!win || win.webContents.isLoading()) { win = null; await sleep(200); }
  }
  if (!win) throw new Error('工作台窗口未出现');
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  win.show();
  win.focus();
  await sleep(900);
  const js = (code) => win.webContents.executeJavaScript(code);

  const apis = await js(`({
    desktop: typeof window.neralAgents?.desktop,
    voice: typeof window.neralAgents?.voice,
    pet: typeof window.neralAgents?.pet,
    onPet: typeof window.neralAgents?.onPet,
  })`);
  record(apis.desktop === 'function' && apis.voice === 'function' && apis.pet === 'function' && apis.onPet === 'function'
    ? 'PASS' : 'FAIL', 'preload-api', JSON.stringify(apis));

  // 自建临时目标应用，只用于 list 观察，不做任何写入。
  const fixture = new BrowserWindow({ width: 360, height: 220, title: 'Neral Swarm Fixture', show: true });
  await fixture.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<title>Neral Swarm Fixture</title><h1>Swarm Fixture</h1>'));
  await sleep(500);

  const listed = await js(`window.neralAgents.desktop({op:'list'})`);
  record(listed && listed.ok === true && Array.isArray(listed.targets) ? 'PASS' : 'FAIL',
    'desktop-list', JSON.stringify(listed));

  const voiceStatus = await js(`window.neralAgents.voice({op:'status'})`);
  record(voiceStatus && voiceStatus.ok === true ? 'PASS' : 'FAIL', 'voice-status', JSON.stringify(voiceStatus));

  // 真实桌宠窗口：show → status 必须 ready/visible，快照存在。
  const shown = await js(`window.neralAgents.pet({op:'show'})`);
  let petWin = null;
  for (let i = 0; i < 60 && !petWin; i += 1) {
    petWin = BrowserWindow.getAllWindows().find((item) => item !== win && item !== fixture && !item.isDestroyed());
    if (!petWin) await sleep(150);
  }
  if (!shown || shown.ok !== true || !petWin) {
    record('FAIL', 'pet-window', JSON.stringify({ shown, pet: Boolean(petWin) }));
  } else {
    let status = null;
    for (let i = 0; i < 60; i += 1) {
      status = await js(`window.neralAgents.pet({op:'status'})`);
      if (status?.ok && status.ready === true && status.visible === true) break;
      await sleep(150);
    }
    const url = petWin.webContents.getURL();
    record(status?.ok && status.ready === true && status.visible === true && status.snapshot
      ? 'PASS' : 'FAIL', 'pet-ready', JSON.stringify({ status, url }));
    record(url.includes('pet') ? 'PASS' : 'FAIL', 'pet-path', url);

    // 菜单回传 + 状态联动：暂停扇区是 companion 唯一映射为 stop 的菜单项。
    await js(`window.__swarmPet = []; window.__swarmStates = [];
      window.neralAgents.onPet((value) => window.__swarmPet.push(value));
      window.neralAgents.onEvent((event) => { if (event?.type === 'swarm-state') window.__swarmStates.push(event.state); });`);
    let clicked = false;
    try {
      clicked = await petWin.webContents.executeJavaScript(`(() => {
        document.getElementById('pet-menu-toggle')?.click();
        const sector = document.querySelector('.pet-sector[data-sector="pause"]');
        sector?.click();
        return Boolean(sector);
      })()`);
    } catch { clicked = false; }
    await sleep(900);
    const back = await js(`({ pet: window.__swarmPet, states: window.__swarmStates })`);
    record(clicked && Array.isArray(back.pet) && back.pet.includes('stop') ? 'PASS' : 'FAIL',
      'pet-menu-return', JSON.stringify({ clicked, back }));
    const after = await js(`window.neralAgents.pet({op:'status'})`);
    record(after?.ok === true && after.state === 'idle' ? 'PASS' : 'FAIL', 'state-link', JSON.stringify(after));

    const hidden = await js(`window.neralAgents.pet({op:'hide'})`);
    await sleep(300);
    const hiddenStatus = await js(`window.neralAgents.pet({op:'status'})`);
    record(hidden?.ok === true && hiddenStatus?.ok === true && hiddenStatus.visible === false ? 'PASS' : 'FAIL',
      'pet-hide', JSON.stringify({ hidden, hiddenStatus }));
  }

  const fail = results.filter((item) => item.status === 'FAIL').length;
  console.log(`[swarm] ${results.filter((item) => item.status === 'PASS').length} PASS / ${fail} FAIL`);
  fixture.destroy();
  await bench.dispose();
  await sleep(300);
  app.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('SMOKE FAIL', error && error.stack ? error.stack : error);
  app.exit(1);
});
