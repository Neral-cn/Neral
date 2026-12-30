// Neral 娘二期动作（plane/rest）Electron 实机冒烟（仅供手动测试运行，不碰用户现有窗口）。
// 用法：
//   先构建 bundle.js（node build.mjs 或 esbuild renderer/core.js -> bundle.js）
//   node ../desktop/node_modules/electron/cli.js renderer/season2.smoke.cjs [desktop-pet 目录]
// 断言：纸墨动作条中文按钮手动可点、按原帧与 GIF 节奏播放、重播回落、工作态 1.4 倍速不二次播放、
//       保留旧动作与语音状态联动、透明无光晕、整帧不裁脚（canvas 非空像素不触边）。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const petRoot = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-pet-season2-'));
app.setPath('userData', path.join(root, 'user-data'));
app.setPath('cache', path.join(root, 'cache'));
const shotDir = process.env.PET_SCREENSHOT_DIR || path.join(root, 'shots');
fs.mkdirSync(shotDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PRELOAD = String.raw`
const { contextBridge } = require('electron');
const listeners = new Set();
const events = [];
let lastIgnore = true;
contextBridge.exposeInMainWorld('petDemo', {
  close: async () => true,
  setIgnoreMouse: async (value) => { lastIgnore = Boolean(value); return true; },
  beginDrag: async () => true,
  dragTo: async () => true,
  endDrag: async () => true,
});
contextBridge.exposeInMainWorld('petHost', {
  version: 1,
  onCommand(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  sendEvent(event) { events.push(event); return true; },
});
contextBridge.exposeInMainWorld('neralCompanion', {
  intent: () => true,
});
contextBridge.exposeInMainWorld('__petSeasonTest', {
  send(cmd) { for (const fn of [...listeners]) fn(cmd); },
  events: () => events.slice(),
  lastIgnore: () => lastIgnore,
});
`;

let win = null;
let wc = null;
const js = (code) => wc.executeJavaScript(code, true);

async function poll(code, label, timeout = 10000, step = 60) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await js(code).catch(() => null);
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('超时: ' + label);
    await sleep(step);
  }
}

const STATS_JS = `(() => {
  const c = document.getElementById('pet');
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let hash = 2166136261 >>> 0, solid = 0;
  let minX = c.width, minY = c.height, maxX = -1, maxY = -1;
  for (let y = 0; y < c.height; y++) {
    for (let x = 0; x < c.width; x++) {
      const i = (y * c.width + x) * 4;
      if (d[i + 3] > 20) {
        solid++;
        hash ^= (d[i] + d[i+1]*3 + d[i+2]*7 + x + y*13) >>> 0;
        hash = Math.imul(hash, 16777619) >>> 0;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  const pressed = (sel) => document.querySelector(sel)?.getAttribute('aria-pressed');
  return {
    w: c.width, h: c.height, hash, solid,
    bbox: solid ? [minX, minY, maxX, maxY] : null,
    season: document.getElementById('stage').dataset.seasonActive,
    state: document.getElementById('stage').dataset.state,
    planePressed: pressed('[data-season="plane"]'),
    restPressed: pressed('[data-season="rest"]'),
    wavePressed: pressed('[data-emote="wave"]'),
  };
})()`;

const stats = () => js(STATS_JS);

async function realClick(selector) {
  const point = await js(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
  })()`);
  wc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
  await sleep(30);
  wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await sleep(20);
  wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  return point;
}

async function shot(name) {
  const img = await win.webContents.capturePage();
  const file = path.join(shotDir, name + '.png');
  fs.writeFileSync(file, img.toPNG());
  return file;
}

async function run() {
  const page = path.join(petRoot, 'index.html');
  assert.ok(fs.existsSync(page), '缺少 index.html: ' + page);
  assert.ok(fs.existsSync(path.join(petRoot, 'bundle.js')), '缺少 bundle.js，请先运行 node build.mjs');
  const preload = path.join(root, 'season2-test-preload.cjs');
  fs.writeFileSync(preload, PRELOAD, 'utf8');

  win = new BrowserWindow({
    width: 480,
    height: 640,
    show: true,
    transparent: true,
    frame: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  wc = win.webContents;
  await win.loadFile(page);
  await poll('document.readyState === "complete"', '页面加载');
  await poll(`(() => { const s = ${STATS_JS}; return s.solid > 2000; })()`, '原图集角色已绘制');

  // 1) 入口、中文标签与旧契约不变。
  const domInfo = await js(`(() => {
    const plane = document.querySelector('[data-season="plane"]');
    const rest = document.querySelector('[data-season="rest"]');
    return {
      planeText: plane?.textContent, restText: rest?.textContent,
      planeTitle: plane?.getAttribute('title'), restTitle: rest?.getAttribute('title'),
      emoteCount: document.querySelectorAll('[data-emote]').length,
      auraDisplay: getComputedStyle(document.querySelector('.pet-aura')).display,
    };
  })()`);
  assert.equal(domInfo.planeText, '放飞便签');
  assert.equal(domInfo.restText, '下班了');
  assert.equal(domInfo.emoteCount, 6, '原有 6 个 emote 按钮保持不变');
  assert.equal(domInfo.auraDisplay, 'none', '无光晕');

  // 按 ? 展开控制条（真实键盘事件），并检查按钮不被遮挡、在视口内、可用真实鼠标点击。
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))`);
  await poll(`document.getElementById('pet-bar').dataset.visible === 'true' && document.getElementById('pet-bar').inert === false`, '控制条展开');
  const hitInfo = await js(`(() => {
    return ['plane', 'rest'].map(id => {
      const b = document.querySelector('[data-season="' + id + '"]');
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { id, rect: [r.left, r.top, r.right, r.bottom], inViewport: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
        hit: hit === b, disabled: b.disabled, pointerEvents: getComputedStyle(b).pointerEvents };
    });
  })()`);
  for (const item of hitInfo) {
    assert.ok(item.inViewport, '按钮在视口内 ' + JSON.stringify(item));
    assert.equal(item.hit, true, '按钮未被遮挡，可直接点中 ' + item.id);
    assert.equal(item.disabled, false);
    assert.notEqual(item.pointerEvents, 'none');
  }

  // 2) 真实鼠标点击 plane：动作生效、整帧不裁脚、第 9 帧 720ms 定格与重播回落。
  await realClick('[data-season="plane"]');
  await poll(`(() => { const s = ${STATS_JS}; return s.planePressed === 'true' && s.season === 'plane'; })()`, 'plane 按钮按下');
  await sleep(80);
  const p1 = await stats();
  assert.ok(p1.bbox[1] > 0 && p1.bbox[3] < p1.h - 1 && p1.bbox[0] > 0 && p1.bbox[2] < p1.w - 1,
    'plane 第1帧不触画布边界（不裁脚/不裁纸飞机）: ' + JSON.stringify(p1.bbox));

  // plane 各帧均不裁脚（在动作期间多次采样）。
  for (const delay of [320, 380, 260, 300, 380, 380, 260]) {
    await sleep(delay);
    const s = await stats();
    if (s.bbox) {
      assert.ok(s.bbox[1] > 0 && s.bbox[3] < s.h - 1 && s.bbox[0] > 0 && s.bbox[2] < s.w - 1,
        'plane 采样帧不越界: ' + JSON.stringify(s.bbox));
    }
  }

  // 第 9 帧定格：plane 第 9 帧从 1760ms 持续到 2480ms。
  await realClick('[data-season="plane"]'); // 重播，重新计时
  await poll(`(() => { const s = ${STATS_JS}; return s.season === 'plane' && s.planePressed === 'true'; })()`, 'plane 重播');
  await sleep(1850);
  const holdA = await stats();
  await sleep(350); // 到约 2200ms（仍在 1760..2480 定格内）
  const holdB = await stats();
  assert.equal(holdA.hash, holdB.hash, '第 9 帧 720ms 定格画面静止');
  assert.equal(holdB.planePressed, 'true');
  await sleep(420); // 约 2620ms，超过 2480ms + tick 余量
  await poll(`(() => { const s = ${STATS_JS}; return s.planePressed === 'false' && s.season === ''; })()`, 'plane 到期回落');
  assert.equal(await js(`document.getElementById('stage').dataset.state`), 'idle');

  // 3) 工作态 1.4 倍速下 rest：只播放一次，第 9 帧（2080..2800ms）定格不被加速跳过或重播。
  await js(`document.querySelector('.pet-mode [data-mode="work"]').click()`);
  await realClick('[data-season="rest"]');
  await poll(`(() => { const s = ${STATS_JS}; return s.restPressed === 'true' && s.season === 'rest'; })()`, 'rest 在工作态播放');
  await sleep(2240); // 2240..2280ms 处于第 9 帧窗口（2080..2800）
  const rHold1 = await stats();
  await sleep(360); // 约 2640ms，仍在第 9 帧窗口
  const rHold2 = await stats();
  assert.equal(rHold2.restPressed, 'true', '1.4 倍速下 rest 仍按真实 2800ms 播完，未提前结束');
  assert.equal(rHold1.hash, rHold2.hash, '第 9 帧定格未被二次播放打断: ' + JSON.stringify({ h1: rHold1.hash, h2: rHold2.hash }));
  const restShot = await shot('rest-f9');
  console.log('screenshot rest:', restShot);
  await poll(`(() => { const s = ${STATS_JS}; return s.restPressed === 'false' && s.season === ''; })()`, 'rest 到期回落');
  await js(`document.querySelector('.pet-mode [data-mode="daily"]').click()`);

  // 4) 重播从头开始：先播到第 2 段，再点一次回到第 1 帧画面。
  await realClick('[data-season="plane"]');
  await sleep(70);
  const f1Hash = (await stats()).hash;
  await sleep(900); // 推进到中段
  const midHash = (await stats()).hash;
  assert.notEqual(midHash, f1Hash, '动作帧确实在变化');
  await realClick('[data-season="plane"]');
  await sleep(70);
  const replayHash = (await stats()).hash;
  assert.equal(replayHash, f1Hash, '再次点击立即重播回第 1 帧');
  await sleep(2650);
  await poll(`(() => { const s = ${STATS_JS}; return s.planePressed === 'false' && s.season === ''; })()`, '重播后按新计时回落');

  // 留一张放飞便签中段纸墨截图供检查（临时铺纸底色，截完恢复全透明）。
  await js(`document.documentElement.style.background = '#f8f5ef'; document.body.style.background = '#f8f5ef';`);
  await realClick('[data-season="plane"]');
  await sleep(1250);
  const planeShot = await shot('plane-mid');
  console.log('screenshot plane:', planeShot);
  await js(`document.documentElement.style.background = ''; document.body.style.background = '';`);
  await sleep(2800);
  await poll(`(() => { const s = ${STATS_JS}; return s.planePressed === 'false'; })()`, '截图后回落');

  // 5) 与原动作及语音状态联动。
  await realClick('[data-season="plane"]');
  await realClick('[data-emote="wave"]');
  await poll(`(() => { const s = ${STATS_JS}; return s.wavePressed === 'true' && s.planePressed === 'false' && s.season === ''; })()`, '旧 emote 覆盖二期动作');
  await sleep(1500);
  await poll(`(() => { const s = ${STATS_JS}; return s.wavePressed === 'false'; })()`, 'wave 正常到期回落');

  await realClick('[data-season="rest"]');
  await poll(`(() => { const s = ${STATS_JS}; return s.restPressed === 'true'; })()`, 'rest 播放中');
  await js(`window.__petTest = window.__petSeasonTest; window.__petTest.send({ v: 1, type: 'state', value: 'listen' })`);
  await poll(`(() => { const s = ${STATS_JS}; return s.state === 'listen' && s.restPressed === 'false' && s.season === ''; })()`, '语音 listen 指令打断二期动作');
  await js(`window.__petSeasonTest.send({ v: 1, type: 'state', value: 'speak' })`);
  await poll(`document.getElementById('stage').dataset.state === 'speak'`, '语音 speak 状态联动');
  await js(`window.__petSeasonTest.send({ v: 1, type: 'state', value: 'idle' })`);
  await poll(`document.getElementById('stage').dataset.state === 'idle'`, '回到 idle');

  // 5b) 协议 emote 指令携带 plane/rest（host.js SEASON_ACTIONS -> setSeason）。
  await js(`window.__petSeasonTest.send({ v: 1, type: 'emote', value: 'plane' })`);
  await poll(`(() => { const s = ${STATS_JS}; return s.planePressed === 'true' && s.season === 'plane'; })()`, 'host emote:plane 触发 setSeason');
  await sleep(2600);
  await poll(`(() => { const s = ${STATS_JS}; return s.planePressed === 'false' && s.season === ''; })()`, 'host emote:plane 到期回落');
  await js(`window.__petSeasonTest.send({ v: 1, type: 'emote', value: 'rest' })`);
  await poll(`(() => { const s = ${STATS_JS}; return s.restPressed === 'true' && s.season === 'rest'; })()`, 'host emote:rest 触发 setSeason');
  await js(`window.__petSeasonTest.send({ v: 1, type: 'state', value: 'idle' })`);
  await poll(`(() => { const s = ${STATS_JS}; return s.restPressed === 'false' && s.season === ''; })()`, '语音 idle 指令打断 host 触发的 rest');

  // 6) 透明窗口背景（角落无半透明光晕）。
  await sleep(200);
  const pageBg = await js(`getComputedStyle(document.body).backgroundColor + '|' + getComputedStyle(document.documentElement).backgroundColor`);
  assert.equal(pageBg, 'rgba(0, 0, 0, 0)|rgba(0, 0, 0, 0)', '页面背景透明');

  console.log('PASS season2 pet UI (plane/rest), no user windows touched');
}

app.whenReady().then(run).then(() => 0, (error) => {
  console.error(error);
  return 1;
}).then(async (code) => {
  await sleep(200);
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(code);
});
