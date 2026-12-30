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
setTimeout(() => { console.error('SMOKE FAIL: 150 秒硬超时'); process.exit(1); }, 150_000).unref();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-swarm-'));
app.setPath('userData', path.join(root, 'profile'));
app.setPath('cache', path.join(root, 'cache'));
app.on('window-all-closed', () => {});
console.log('[swarm] root ' + root);

const argument = process.argv.slice(2).find((arg) => arg.endsWith('app.asar') || fs.existsSync(path.join(arg, 'window.cjs')));
let workbenchEntry;
if (argument && argument.endsWith('app.asar')) {
  const raw = require('original-fs');
  const archive = path.join(root, 'app.asar');
  raw.copyFileSync(path.resolve(argument), archive);
  if (fs.existsSync(path.resolve(argument) + '.unpacked')) {
    raw.cpSync(path.resolve(argument) + '.unpacked', archive + '.unpacked', { recursive: true });
  }
  workbenchEntry = path.join(archive, 'agents', 'window.cjs');
  console.log('[swarm] asar');
} else if (argument) {
  workbenchEntry = path.join(path.resolve(argument), 'window.cjs');
  console.log('[swarm] source agents');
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
    if (!win) await sleep(200);
  }
  if (!win) throw new Error('工作台窗口未出现');
  win.show();
  win.focus();
  const js = (code) => win.webContents.executeJavaScript(code);
  // did-finish-load 可能早于监听注册，改为轮询 preload 是否已注入。
  let preloadReady = false;
  for (let i = 0; i < 120; i += 1) {
    try { preloadReady = await js("typeof window.neralAgents?.desktop === 'function'"); } catch { preloadReady = false; }
    if (preloadReady) break;
    await sleep(100);
  }
  if (!preloadReady) throw new Error('工作台预加载未就绪');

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
  const listSummary = listed && listed.ok === true && Array.isArray(listed.targets)
    ? { ok: true, targets: listed.targets.length }
    : { ok: false, error: listed?.error || 'invalid response' };
  record(listed && listed.ok === true && Array.isArray(listed.targets) ? 'PASS' : 'FAIL',
    'desktop-list', JSON.stringify(listSummary));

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
      ? 'PASS' : 'FAIL', 'pet-ready', JSON.stringify({ ok: status?.ok, ready: status?.ready, visible: status?.visible, state: status?.state }));
    record(url.includes('pet') ? 'PASS' : 'FAIL', 'pet-path', url.includes('pet') ? 'path-ok' : 'path-mismatch');

    // 菜单回传 + 状态联动：暂停扇区是 companion 唯一映射为 stop 的菜单项。
    await js(`(() => {
      window.__swarmPet = []; window.__swarmStates = [];
      window.neralAgents.onPet((value) => window.__swarmPet.push(value));
      window.neralAgents.onEvent((event) => { if (event?.type === 'swarm-state') window.__swarmStates.push(event.state); });
      return true;
    })()`);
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
    const lastState = Array.isArray(back.states) && back.states.length ? back.states[back.states.length - 1] : null;
    record(after?.ok === true && lastState && after.state === lastState ? 'PASS' : 'FAIL',
      'state-link', JSON.stringify({ state: after?.state, lastEvent: lastState }));

    // 第二期动作 plane / rest：内置桌宠窗口 button[data-season=...]，stage.dataset.seasonActive + snapshot.animation 判定。
    const season2Files = (() => {
      try {
        const dir = path.dirname(decodeURIComponent(new URL(url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
        const assetsDir = path.join(dir, 'assets', 'pet', 'season2');
        const entries = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
        return { dir: assetsDir, entries, pngs: entries.filter(name => name.toLowerCase().endsWith('.png')) };
      } catch (error) {
        return { error: String(error && error.message), entries: [], pngs: [] };
      }
    })();
    record(season2Files.pngs.length >= 18 && season2Files.entries.includes('manifest.json') ? 'PASS' : 'FAIL',
      'pet-season2-assets',
      JSON.stringify({ dir: season2Files.dir, files: season2Files.entries.length, pngs: season2Files.pngs.length, hasManifest: season2Files.entries.includes('manifest.json'), error: season2Files.error }));

    const petJs = (code) => petWin.webContents.executeJavaScript(code);
    const petStatus = () => js(`window.neralAgents.pet({op:'status'})`);
    const petSeasonButtons = JSON.parse(await petJs(`JSON.stringify({
      plane: Boolean(document.querySelector('button[data-season="plane"]')),
      rest: Boolean(document.querySelector('button[data-season="rest"]')),
    })`).catch(() => '{"plane":false,"rest":false}'));
    record(petSeasonButtons.plane && petSeasonButtons.rest ? 'PASS' : 'FAIL', 'pet-season2-buttons', JSON.stringify(petSeasonButtons));

    async function runCompanionSeason(id, expectedMs, mode) {
      await petJs(`(() => { document.querySelector('.pet-mode [data-mode="${mode}"]')?.click(); return true; })()`);
      for (let i = 0; i < 80; i += 1) {
        const st = await petStatus();
        const a = st?.snapshot?.animation;
        if (st?.snapshot && a !== 'plane' && a !== 'rest') break;
        await sleep(100);
      }
      const clicked = await petJs(`(() => {
        const btn = document.querySelector('button[data-season="${id}"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      const t0 = Date.now();
      let activeAt = null, endAt = null;
      const speeds = [], flags = [];
      while (Date.now() - t0 < expectedMs + 4000) {
        const st = await petStatus();
        const snap = st?.snapshot;
        if (snap && snap.animation === id) {
          if (activeAt === null) activeAt = Date.now() - t0;
          speeds.push(snap.speed);
          const flag = await petJs(`document.getElementById('stage').dataset.seasonActive ?? null`);
          flags.push(flag === id || flag === 'true' || flag === '1');
        } else if (activeAt !== null) {
          endAt = Date.now() - t0;
          break;
        }
        await sleep(60);
      }
      await sleep(1500);
      const after = await petStatus();
      return {
        clicked, activeAt, endAt, speeds: [...new Set(speeds)],
        stageFlagAllSet: flags.length > 0 && flags.every(Boolean),
        replay: Boolean(after?.snapshot && (after.snapshot.animation === 'plane' || after.snapshot.animation === 'rest')),
      };
    }

    const checkCompanionSeason = (name, r, expectedMs) => {
      const duration = r.activeAt !== null && r.endAt !== null ? r.endAt - r.activeAt : null;
      const durationOk = duration !== null && duration >= expectedMs * 0.85 && duration <= expectedMs + 800;
      const speedOk = r.speeds.length > 0 && r.speeds.every(value => value === 1);
      const ok = r.clicked && r.activeAt !== null && r.activeAt < 600 && durationOk && speedOk && r.stageFlagAllSet && !r.replay;
      record(ok ? 'PASS' : 'FAIL', name, JSON.stringify({ ...r, duration, expected: expectedMs }));
    };

    if (petSeasonButtons.plane && petSeasonButtons.rest) {
      checkCompanionSeason('pet-season2-plane', await runCompanionSeason('plane', 2480, 'daily'), 2480);
      checkCompanionSeason('pet-season2-rest', await runCompanionSeason('rest', 2800, 'daily'), 2800);
      checkCompanionSeason('pet-season2-plane-work', await runCompanionSeason('plane', 2480, 'work'), 2480);
    } else {
      record('WARN', 'pet-season2-plane', '缺按钮，未执行');
      record('WARN', 'pet-season2-rest', '缺按钮，未执行');
      record('WARN', 'pet-season2-plane-work', '缺按钮，未执行');
    }
    await petJs(`(() => { document.querySelector('.pet-mode [data-mode="daily"]')?.click(); return true; })()`);
    await sleep(3400);

    const hidden = await js(`window.neralAgents.pet({op:'hide'})`);
    await sleep(300);
    const hiddenStatus = await js(`window.neralAgents.pet({op:'status'})`);
    record(hidden?.ok === true && hiddenStatus?.ok === true && hiddenStatus.visible === false ? 'PASS' : 'FAIL',
      'pet-hide', JSON.stringify({ hidden, hiddenStatus }));
  }

  // P1.3：智能模式执行前确认无条件开启（只查配置，不截屏不执行）。
  const pilotConfirm = await js('window.neralAgents.pilot({ op: "config", confirmEach: false })');
  const pilotStatusConfirm = await js('window.neralAgents.pilot({ op: "status" })');
  record(pilotConfirm && pilotConfirm.confirmEach === true && pilotStatusConfirm && pilotStatusConfirm.confirmEach === true
    ? 'PASS' : 'FAIL', 'pilot-confirm-forced', JSON.stringify({ pilotConfirm, confirmEach: pilotStatusConfirm && pilotStatusConfirm.confirmEach }));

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
