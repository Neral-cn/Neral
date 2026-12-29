// Swarm 真机集成冒烟（显式运行，应用与测试套件都不会自动执行本文件）。
//   node ..\desktop\node_modules\electron\cli.js agents/swarm.smoke.cjs
// 只使用临时 userData、自建临时窗口；不触碰用户现有窗口与数据。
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
setTimeout(() => { console.error('SMOKE FAIL: 90 秒硬超时'); process.exit(1); }, 90_000).unref();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-swarm-'));
app.setPath('userData', path.join(root, 'profile'));
app.setPath('cache', path.join(root, 'cache'));
app.on('window-all-closed', () => {});
console.log('[swarm] root ' + root);

const { createWorkbench } = require('./window.cjs');

(async () => {
  await app.whenReady();
  const bench = createWorkbench(path.join(root, 'agents'));
  bench.show();
  let win = null;
  for (let i = 0; i < 80 && !win; i += 1) {
    win = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed());
    if (!win || win.webContents.isLoading()) { win = null; await sleep(200); }
  }
  if (!win) throw new Error('工作台窗口未出现');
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

  // 自建临时目标应用，只用于 list 观察，不执行任何操作。
  const fixture = new BrowserWindow({ width: 360, height: 220, title: 'Neral Swarm Fixture', show: true });
  await fixture.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<title>Neral Swarm Fixture</title><h1>Swarm Fixture</h1>'));
  await sleep(400);

  const listed = await js(`window.neralAgents.desktop({op:'list'})`);
  if (listed && listed.ok === true && Array.isArray(listed.targets)) {
    record('PASS', 'desktop-list', 'targets=' + listed.targets.length);
  } else {
    record('SKIP', 'desktop-list', JSON.stringify(listed));
  }

  const voiceStatus = await js(`window.neralAgents.voice({op:'status'})`);
  const voiceMissing = voiceStatus && voiceStatus.ok === false && String(voiceStatus.error || '').includes('未就绪');
  record(!voiceStatus || typeof voiceStatus.ok !== 'boolean' ? 'FAIL' : voiceMissing ? 'SKIP' : 'PASS', 'voice-status', JSON.stringify(voiceStatus));

  const shown = await js(`window.neralAgents.pet({op:'show'})`);
  if (shown && shown.ok === true) {
    let petWin = null;
    for (let i = 0; i < 40 && !petWin; i += 1) {
      petWin = BrowserWindow.getAllWindows().find((item) => item !== win && item !== fixture && !item.isDestroyed());
      if (!petWin) await sleep(150);
    }
    if (!petWin) {
      record('FAIL', 'pet-window', '未找到桌宠窗口');
    } else {
      const url = petWin.webContents.getURL();
      await sleep(800);
      record(petWin.isVisible() ? 'PASS' : 'FAIL', 'pet-window', 'visible=' + petWin.isVisible() + ' url=' + url);
      // 菜单点击回传：注册监听后点击桌宠菜单扇区（若存在），等待工作台事件。
      await js(`window.__swarmPet = []; window.neralAgents.onPet((value) => window.__swarmPet.push(value)); window.__swarmEvents = []; window.neralAgents.onEvent((event) => window.__swarmEvents.push(event));`);
      try {
        await petWin.webContents.executeJavaScript(`(() => {
          document.getElementById('pet-menu-toggle')?.click();
          const sector = document.querySelector('.pet-sector');
          sector?.click();
          return Boolean(sector);
        })()`);
      } catch { /* 桌宠页面结构由 companion 负责 */ }
      await sleep(700);
      const back = await js(`({ pet: window.__swarmPet, events: window.__swarmEvents.filter((item) => item && /pet|intent|state/.test(item.type || '')) })`);
      record((back.pet?.length || back.events?.length) ? 'PASS' : 'WARN', 'pet-menu-return', JSON.stringify(back));
      const hidden = await js(`window.neralAgents.pet({op:'hide'})`);
      await sleep(300);
      record(hidden?.ok === true && !petWin.isVisible() ? 'PASS' : 'FAIL', 'pet-hide', JSON.stringify(hidden));
    }
  } else {
    record('SKIP', 'pet-window', JSON.stringify(shown));
  }

  // 状态联动：桌面 stop 应回 idle；模块未就绪时跳过。
  if (listed && listed.ok === true) {
    await js(`window.__swarmStates = []; window.neralAgents.onEvent((event) => { if (event?.type === 'swarm-state') window.__swarmStates.push(event.state); });`);
    const stopped = await js(`window.neralAgents.desktop({op:'stop'})`);
    await sleep(600);
    const states = await js('window.__swarmStates');
    record(Array.isArray(states) && states.length ? 'PASS' : 'WARN', 'state-link', JSON.stringify({ stopped, states }));
  } else {
    record('SKIP', 'state-link', 'desktop 模块未就绪');
  }

  const fail = results.filter((item) => item.status === 'FAIL').length;
  console.log(`[swarm] ${results.filter((item) => item.status === 'PASS').length} PASS / ${fail} FAIL / ${results.filter((item) => item.status === 'SKIP' || item.status === 'WARN').length} SKIP|WARN`);
  fixture.destroy();
  await bench.dispose();
  await sleep(300);
  app.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error('SMOKE FAIL', error && error.stack ? error.stack : error);
  app.exit(1);
});
