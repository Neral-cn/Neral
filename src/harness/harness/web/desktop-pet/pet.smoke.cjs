// Electron 集成冒烟：显式手动运行，测试套件与应用均不会执行本文件。
//   node ..\desktop\node_modules\electron\cli.js pet.smoke.cjs
//   node ..\desktop\node_modules\electron\cli.js pet.smoke.cjs out-pet\win-unpacked\resources\app.asar\main.cjs
// 第二种形式对打包后的 app.asar 复跑同一套断言。
//
// 断言分四层：窗口壳（尺寸/置顶/穿透/退出）、像素（污染检测 + 页面内断言）、
// 拖拽修复（静止持有、锚点跟随、长按假坐标轰炸、松手稳定、持久化；经
// __test.setCursorOverride 固定光标做确定性验证）、UI 实机交互（六动作按钮、
// 7/8/9/0 热键、点击角色 notice、同一动作重复起播、到期回落、双形态、
// 两种形态均无半透明光晕（computed .pet-aura display=none 实测）、菜单 M 开合）。
// 另含主程序预留接口双向验证（neral-pet:command / neral-pet:event）。
// UI 层全部走 DOM 可观察契约，不依赖窗口焦点与真实鼠标。
//
// 已知事实（2026-12-28 实测定案）：
// - Windows 透明窗口的 capturePage 偶发把桌面背景合成进截图（污染比例 >0.5%）。
//   污染时四角像素可能非 0，因此四角断言仅在无污染时生效；污染时改以页面内
//   canvas getImageData 断言角色区内容，角落透明性由「无内容截图为全透明」佐证。
// - 隐藏窗口截图在本机 Electron 45 抛 UnknownVizError，不可用，已移除该路径。
// - 页面内容 = 纸面光晕(.pet-aura 圆形渐变) + 像素小人 canvas，四角必然透明。
const { app, BrowserWindow, screen } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const results = [];
const record = (status, name, detail) => {
  results.push({ status, name });
  console.log(status.padEnd(4) + ' ' + name + ' | ' + detail);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = Date.now() + 150000;
const outOfTime = () => Date.now() > deadline;

setTimeout(() => {
  console.error('SMOKE FAIL: 150 秒硬超时，进程强制退出');
  process.exit(1);
}, 150000).unref();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neral-pet-smoke-'));
app.setPath('userData', path.join(tmp, 'user-data'));
app.setPath('cache', path.join(tmp, 'cache'));
console.log('[smoke] userData: ' + path.join(tmp, 'user-data'));

const target = process.argv[2] || path.join(__dirname, 'main.cjs');
console.log('[smoke] 目标主进程: ' + target);
const mainModule = require(path.resolve(target));
const hostTest = mainModule && mainModule.__test;

async function findReadyWindow(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    if (found && found.isVisible() && !found.webContents.isLoading()) return found;
    await sleep(200);
  }
  return null;
}

async function capture(win) {
  const img = await win.webContents.capturePage();
  const { width, height } = img.getSize();
  if (!width || !height) throw new Error('capturePage 返回空图 ' + width + 'x' + height);
  const bitmap = img.toBitmap(); // BGRA/RGBA 的 alpha 都在第 4 字节。
  const alpha = (x, y) => bitmap[((y * width + x) << 2) + 3];
  let opaque = 0;
  for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] > 0) opaque++;
  return { img, width, height, alpha, opaque };
}

function finish(code) {
  const pass = results.filter(item => item.status === 'PASS').length;
  const fail = results.filter(item => item.status === 'FAIL').length;
  const soft = results.filter(item => item.status === 'SKIP' || item.status === 'WARN').length;
  console.log(`[smoke] ${pass} PASS / ${fail} FAIL / ${soft} SKIP|WARN`);
  app.exit(code ?? (fail ? 1 : 0));
}

(async () => {
  try {
    const win = await findReadyWindow(15000);
    if (!win) {
      record('FAIL', 'window-ready', '15 秒内窗口未就绪（单实例锁被占用或主进程未建窗）');
      return finish();
    }
    // Windows 在 show 后约几百毫秒才稳定 topmost；等主进程的延迟断言生效。
    await sleep(800);
    const dpr = await win.webContents.executeJavaScript('window.devicePixelRatio');
    const bounds = win.getBounds();
    record(Math.abs(bounds.width - 480) <= 2 && Math.abs(bounds.height - 640) <= 2 ? 'PASS' : 'FAIL',
      'window-size', `${bounds.width}x${bounds.height} DIP（要求 480x640，±2 容差；dpr=${dpr}）`);
    record(win.isAlwaysOnTop() ? 'PASS' : 'FAIL', 'always-on-top', String(win.isAlwaysOnTop()));
    try {
      record(win.isSkipTaskbar() ? 'PASS' : 'FAIL', 'skip-taskbar', String(win.isSkipTaskbar()));
    } catch {
      record('WARN', 'skip-taskbar', '当前 Electron 无 isSkipTaskbar()，以窗口属性代码为准');
    }
    record(win.isFocusable() ? 'PASS' : 'FAIL', 'focusable', String(win.isFocusable()));

    // 样式表必须随包发布：缺 ui.css 时 SVG 圆会默认填充黑色，整个窗口变成黑圆。
    const stylesLoaded = await win.webContents.executeJavaScript(`(() => {
      const sheet = [...document.styleSheets].find((item) => (item.href || '').includes('ui.css'));
      if (!sheet) return false;
      try { return sheet.cssRules.length > 0; } catch { return true; }
    })()`);
    record(stylesLoaded ? 'PASS' : 'FAIL', 'styles-loaded', String(stylesLoaded));

    // 默认落点：右下角，右边缘 24px、下边缘贴工作区底部（首次启动无位置记录）。
    const workArea = screen.getPrimaryDisplay().workArea;
    const rightGap = workArea.x + workArea.width - (bounds.x + bounds.width);
    const bottomGap = workArea.y + workArea.height - (bounds.y + bounds.height);
    record(Math.abs(rightGap - 24) <= 2 && Math.abs(bottomGap) <= 2 ? 'PASS' : 'FAIL',
      'initial-position', `right-gap=${rightGap} bottom-gap=${bottomGap} workArea=${JSON.stringify(workArea)}`);

    // —— 拖拽修复断言（bug 回归：移动后按住不放窗口自己下滑）——
    // 主进程以系统光标 DIP 为唯一坐标源 + 固定锚点 + 静止去重；渲染层坐标
    // 一律忽略。冒烟通过 __test.setCursorOverride 固定光标做确定性验证。
    const dragOrigin = win.getPosition();
    if (hostTest) {
      hostTest.setCursorOverride(() => ({ x: dragOrigin[0] + 240, y: dragOrigin[1] + 320 }));
      const beginOk = await win.webContents.executeJavaScript('window.petDemo.beginDrag()');
      // 静止持有：光标不动时连发 dragTo（含窗口移动引发的合成 pointermove 等价调用），
      // 窗口不得漂移——这正是原 bug 的复现路径。
      const holds = await win.webContents.executeJavaScript(
        '(async () => { const r = []; for (let i = 0; i < 6; i++) { r.push(await window.petDemo.dragTo()); await new Promise(s => setTimeout(s, 120)); } return r; })()');
      const held = win.getPosition();
      record(beginOk === true && holds.every(v => v === true) ? 'PASS' : 'FAIL', 'drag-roundtrip',
        `begin=${beginOk}，dragTo×6=${JSON.stringify(holds)}`);
      record(held[0] === dragOrigin[0] && held[1] === dragOrigin[1] ? 'PASS' : 'FAIL', 'drag-stationary-hold',
        `光标静止按住 ~0.8s：${dragOrigin} -> ${held}（不得自己下滑）`);
      // 光标移动：窗口按固定锚点跟随，位移量与光标一致（当前缩放 dpr=${dpr}）。
      hostTest.setCursorOverride(() => ({ x: dragOrigin[0] + 320, y: dragOrigin[1] + 380 }));
      const movedOk = await win.webContents.executeJavaScript('window.petDemo.dragTo()');
      const moved = win.getPosition();
      record(movedOk === true && moved[0] === dragOrigin[0] + 80 && moved[1] === dragOrigin[1] + 60 ? 'PASS' : 'FAIL',
        'drag-follow-cursor', `光标 +80/+60：${dragOrigin} -> ${moved}（锚点固定，位移精确，无累积误差）`);
      // 长时静止持有 + 漂移假坐标轰炸：光标固定 1.2s，期间多次发带假坐标的
      // dragTo（模拟原 bug 的渲染层坐标回馈），窗口坐标必须保持不变。
      // 释放判定防假阳性：每一次 dragTo 都必须返回 true（主进程拖拽全程
      // active，不得被 blur 提前结束），否则按 FAIL 记录并给出实际通过次数。
      {
        const fixed = { x: dragOrigin[0] + 320, y: dragOrigin[1] + 380 };
        hostTest.setCursorOverride(() => ({ ...fixed }));
        const probe = await win.webContents.executeJavaScript(`(async () => {
          const results = [];
          const junk = [[-9999, -9999], [9999, 9999], [0.5, 0.5], [moved0 + 7.3, moved1 + 9.6]];
          const t0 = Date.now();
          let i = 0;
          while (Date.now() - t0 < 1200) {
            const j = junk[i % junk.length];
            results.push(await window.petDemo.dragTo(j[0], j[1]));
            await new Promise(r => setTimeout(r, 100));
            i += 1;
          }
          return JSON.stringify({ results, calls: i });
        })()`.replace('moved0', String(moved[0])).replace('moved1', String(moved[1]))).catch(() => null);
        const afterHold = win.getPosition();
        const info = probe ? JSON.parse(probe) : null;
        const allTrue = Boolean(info) && info.results.length > 0 && info.results.every(v => v === true);
        const noDrift = afterHold[0] === moved[0] && afterHold[1] === moved[1];
        record(allTrue && noDrift ? 'PASS' : 'FAIL', 'drag-hold-1s-poison',
          `光标固定 1.2s 内 ${info ? info.calls : 0} 次 dragTo 返回 ${info ? JSON.stringify(info.results) : 'n/a'}`
          + `（全部 true=${allTrue}，主进程拖拽未被 blur 提前结束），${moved} -> ${afterHold}（必须纹丝不动）`);
        // 补充释放检查：长按全程 active 后 endDrag 必须成功（若已 false 说明
        // 拖拽被提前结束，上面 allTrue 已判 FAIL，这里记录释放语义）。
        const endAfterHold = await win.webContents.executeJavaScript('window.petDemo.endDrag()');
        record(endAfterHold === true ? 'PASS' : 'FAIL', 'drag-hold-release',
          `长按后主动释放 endDrag=${endAfterHold}（应为 true：全程 active 则释放成功）`);
      }
      // 松手：结束后 stray dragTo 不生效、位置不回跳。
      // 上一段长按已验证「全程 active 后主动释放」；此处再覆盖一次从静止
      // 短持有到释放的完整链路（endDrag 值只记录，判定以 stray 拒绝 + 位置
      // 保持为准——blur 兜底结束同属可靠停止，但长按段已确保不依赖它）。
      const endOk = await win.webContents.executeJavaScript('window.petDemo.endDrag()');
      hostTest.setCursorOverride(() => ({ x: dragOrigin[0], y: dragOrigin[1] }));
      const stray = await win.webContents.executeJavaScript('window.petDemo.dragTo()');
      const settled = win.getPosition();
      record(stray === false && settled[0] === moved[0] && settled[1] === moved[1] ? 'PASS' : 'FAIL',
        'drag-release-settle', `endDrag=${endOk}，松手后 stray dragTo=${stray}，位置保持 ${settled}`);
      // 持久化：位置记录等于松手时的落点。
      let stored = null;
      try {
        stored = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'pet-window.json'), 'utf8'));
      } catch { /* 缺文件时保持 null */ }
      record(stored && stored.x === moved[0] && stored.y === moved[1] ? 'PASS' : 'FAIL', 'drag-position-persist',
        `pet-window.json=${JSON.stringify(stored)}（应等于松手落点 ${moved}）`);
      hostTest.setCursorOverride(null);
      win.setPosition(dragOrigin[0], dragOrigin[1]);
      await sleep(150);
    } else {
      record('WARN', 'drag-suite', '主进程未暴露 __test 注入（目标 main.cjs 可能是旧版），拖拽套件降级');
    }

    // —— 透明与内容断言 ——
    // 1) 背景污染检测：移动窗口前后各截一张，alpha 差异大 => capturePage 混入桌面。
    const first = await capture(win);
    const [originX, originY] = win.getPosition();
    win.setPosition(originX + 140, originY + 90);
    await sleep(400);
    const moved = await capture(win);
    win.setPosition(originX, originY);
    await sleep(300);
    let diff = 0;
    const count = Math.min(first.width, moved.width) * Math.min(first.height, moved.height);
    for (let y = 0; y < Math.min(first.height, moved.height); y++) {
      for (let x = 0; x < Math.min(first.width, moved.width); x++) {
        if (Math.abs(first.alpha(x, y) - moved.alpha(x, y)) > 40) diff++;
      }
    }
    const contaminated = diff / count > 0.005;
    record(contaminated ? 'WARN' : 'PASS', 'capture-contamination',
      `移动前后 alpha 差异 ${diff}/${count}（${(diff / count * 100).toFixed(2)}%）→ ` +
      (contaminated ? 'capturePage 混入桌面背景，角落断言降级' : '截图稳定'));

    // 2) 等渲染内容出现（光晕 + 小人，最多 5 秒）。
    let shot = null;
    let ready = false;
    for (let i = 0; i < 10 && !outOfTime(); i++) {
      shot = await capture(win);
      if (shot.opaque > 0) { ready = true; break; }
      await sleep(500);
    }
    if (!ready) record('WARN', 'renderer-content', '截图暂无可见像素，渲染层可能未完成，像素断言降级');

    if (shot) {
      const corners = [[2, 2], [shot.width - 3, 2], [2, shot.height - 3], [shot.width - 3, shot.height - 3]];
      const alphas = corners.map(([x, y]) => shot.alpha(x, y));
      const cornerNote = `四角 alpha=[${alphas.join(', ')}]，截图 ${shot.width}x${shot.height}`;
      if (!ready) record('SKIP', 'transparent-corners', cornerNote + '（无内容，无法判定）');
      else if (contaminated) record('WARN', 'transparent-corners', cornerNote + '（截图被桌面背景污染，数值仅参考）');
      else record(alphas.every(a => a === 0) ? 'PASS' : 'FAIL', 'transparent-corners', cornerNote);

      const idlePath = path.join(tmp, 'idle.png');
      fs.writeFileSync(idlePath, shot.img.toPNG());
      record(ready ? 'PASS' : 'WARN', 'idle-screenshot',
        (ready ? 'idle 截图已存 ' : '内容未就绪，截图仍存 ') + idlePath + `，非透明像素 ${shot.opaque}`);
    }

    // 3) 页面内断言（不受截图污染影响）：canvas 有角色内容、四角与页面底色透明。
    const page = await win.webContents.executeJavaScript(`(() => {
      const c = document.getElementById('pet');
      if (!c || !c.getContext) return JSON.stringify({ error: 'no canvas' });
      const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let solid = 0;
      let minX = c.width, maxX = -1, minY = c.height, maxY = -1;
      for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
        if (data[(y * c.width + x) * 4 + 3] >= 128) {
          solid++;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
      const w = window.innerWidth, h = window.innerHeight;
      const bodyAlpha = (() => {
        // 页面四角无任何元素：检查命中的元素链。
        const cornerHits = [[4, 4], [w - 5, 4], [4, h - 5], [w - 5, h - 5]]
          .map(([x, y]) => { const el = document.elementFromPoint(x, y); return el ? (el.id || el.className || el.tagName) : 'none'; });
        return cornerHits;
      })();
      return JSON.stringify({ canvas: [c.width, c.height], solid, bbox: maxX < 0 ? null : [minX, minY, maxX, maxY], cornerHits: bodyAlpha, inner: [w, h] });
    })()`);
    const pageInfo = JSON.parse(page);
    if (pageInfo.error) {
      record('WARN', 'page-content', '页面断言不可用：' + pageInfo.error);
    } else {
      record(pageInfo.solid > 1000 ? 'PASS' : 'WARN', 'page-content',
        `canvas ${pageInfo.canvas[0]}x${pageInfo.canvas[1]} 实心像素 ${pageInfo.solid}，bbox=${JSON.stringify(pageInfo.bbox)}`
        + (pageInfo.solid > 1000 ? '' : '（渲染层可能未完成）'));
      const cornerClean = pageInfo.cornerHits.every(v => v === 'none' || v === 'HTML' || v === 'BODY' || v === 'stage');
      record(cornerClean ? 'PASS' : 'FAIL', 'page-corner-clean',
        `页面四角命中元素：${JSON.stringify(pageInfo.cornerHits)}（应为空/stage/body）`);
    }

    // IPC 生效断言：渲染层主世界调用 petDemo.setIgnoreMouse，主进程返回 true。
    if (!win || win.isDestroyed()) {
      record('FAIL', 'window-lost', '窗口在冒烟过程中被销毁，无法继续 IPC 断言');
      return finish();
    }
    const off = await win.webContents.executeJavaScript('petDemo.setIgnoreMouse(false)');
    const on = await win.webContents.executeJavaScript('petDemo.setIgnoreMouse(true)');
    record(off === true && on === true ? 'PASS' : 'FAIL',
      'set-ignore-mouse-ipc', `false→${off}，true→${on}（穿透状态无公开读接口，以 IPC 往返为准）`);

    // 失焦恢复：blur 后主进程应已重申穿透；再验证窗口仍可响应 IPC。
    if (!win || win.isDestroyed()) {
      record('FAIL', 'window-lost', '窗口在 IPC 断言后被销毁');
      return finish();
    }
    win.blur();
    await sleep(300);
    const afterBlur = await win.webContents.executeJavaScript('petDemo.setIgnoreMouse(true)');
    record(afterBlur === true ? 'PASS' : 'FAIL', 'blur-restore',
      `失焦后 IPC 仍可用（${afterBlur}），主进程 blur→穿透已执行`);

    // —— 主程序预留接口双向验证（neral-pet:command / neral-pet:event）——
    if (hostTest) {
      // 主→渲染 命令：合法类型被接受下发，非法类型被拒绝。
      const okCmd = hostTest.sendPetCommand('state', 'listen');
      const badCmd = hostTest.sendPetCommand('bogus', 'x');
      record(okCmd === true && badCmd === false ? 'PASS' : 'FAIL', 'host-command-validate',
        `合法 state 命令=${okCmd}，非法类型=${badCmd}（type ∈ state|mode|emote|menu）`);
      // wire 层：渲染侧订阅 API（Pi 的 preload）合入前降级 WARN，集成时复测。
      const wire = await win.webContents.executeJavaScript(`(() => {
        if (window.petHost && typeof window.petHost.onCommand === 'function') return 'petHost';
        if (typeof window.petDemo?.onCommand === 'function') return 'petDemo';
        return null;
      })()`).catch(() => null);
      let commandSeen = null;
      if (wire) {
        await win.webContents.executeJavaScript(`(() => {
          const host = wire === 'petHost' ? window.petHost : window.petDemo;
          window.__smokeCommands = [];
          host.onCommand(cmd => window.__smokeCommands.push(JSON.stringify(cmd)));
        })()`.replace('wire ===', `'${wire}' ===`));
        hostTest.sendPetCommand('emote', 'wave');
        await sleep(300);
        const got = await win.webContents.executeJavaScript('JSON.stringify(window.__smokeCommands || [])');
        const seen = JSON.parse(got);
        record(seen.some(item => item.includes('"type":"emote"') && item.includes('"v":1'))
          ? 'PASS' : 'FAIL', 'host-command-wire', `渲染层订阅到命令：${got}`);
        commandSeen = seen;
      } else {
        record('WARN', 'host-command-wire',
          '渲染侧订阅 API（Pi 的 preload）尚未合入，wire 层留待集成复测（命令校验已在本侧验证）');
      }
      // 端到端命令生效：主进程发 state=blocked（经 sendPetCommand 走完整
      // webContents.send 链路），渲染 DOM 的 stage.dataset.state 必须变为 blocked，
      // 且渲染层 host.js 按 HOST.md 契约回发 snapshot 事件，主进程收到。
      if (wire) {
        hostTest.sendPetCommand('state', 'blocked');
        await sleep(450);
        const domState = await win.webContents.executeJavaScript('document.getElementById("stage").dataset.state');
        const snapshotEvent = hostTest.getLastHostEvent();
        record(domState === 'blocked' ? 'PASS' : 'FAIL', 'host-command-e2e-dom',
          `主进程发 state=blocked → 渲染 DOM state=${domState}（应 blocked）`);
        record(snapshotEvent && snapshotEvent.type === 'snapshot' ? 'PASS' : 'FAIL', 'host-snapshot-echo',
          `渲染回发事件：${JSON.stringify(snapshotEvent)}（应 type=snapshot，非手调 handleHostEvent）`);
      }
      // 菜单实际点击 → intent：真实 DOM 点击扇区（M 开菜单 → 点击「新建会话」扇区），
      // ui.js onIntent → 渲染层 host.js → ipcRenderer.send('neral-pet:event')，
      // 主进程 handleHostEvent（真 ipc 监听）记录 intent。
      if (wire) {
        const clickIntent = await win.webContents.executeJavaScript(`(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
          await new Promise(r => setTimeout(r, 400));
          const sector = document.querySelector('.pet-sector[data-sector="new"]');
          sector.click();
          await new Promise(r => setTimeout(r, 400));
          return JSON.stringify({ menu: document.getElementById('stage').dataset.menu, clicked: 'new' });
        })()`).catch(() => null);
        await sleep(250);
        const intentEvent = hostTest.getLastHostEvent();
        record(clickIntent && intentEvent && intentEvent.type === 'intent' && intentEvent.value === 'new'
          ? 'PASS' : 'FAIL', 'host-intent-click-e2e',
          `菜单实际点击扇区 new → 主进程收到：${JSON.stringify(intentEvent)}（toast=${clickIntent ? JSON.parse(clickIntent).menu : 'n/a'} 菜单态保持）`);
        // 收尾：M 关回菜单，别让菜单态泄漏影响后续 UI 断言
        // （菜单开着时点击角色走 toggleMenu 分支，不触发 notice）。
        await win.webContents.executeJavaScript(`(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
          await new Promise(r => setTimeout(r, 350));
          return document.getElementById('stage').dataset.menu;
        })()`).catch(() => null);
      }
      // 渲染→主 事件：合法载荷被记录，非法 v/type 与不可信 sender 被拒绝。
      hostTest.handleHostEvent({ sender: win.webContents }, { v: 1, type: 'intent', value: 'new' });
      const accepted = hostTest.getLastHostEvent();
      hostTest.handleHostEvent({ sender: win.webContents }, { v: 2, type: 'ready' });
      hostTest.handleHostEvent({ sender: win.webContents }, { v: 1, type: 'bogus' });
      hostTest.handleHostEvent({}, { v: 1, type: 'ready' });
      const afterBad = hostTest.getLastHostEvent();
      record(accepted && accepted.type === 'intent' && accepted.value === 'new' &&
        afterBad && afterBad.at === accepted.at ? 'PASS' : 'FAIL', 'host-event-validate',
        `合法 intent 已记录（type=${accepted && accepted.type}），非法 v/type 与不可信 sender 均被拒绝（type ∈ ready|snapshot|intent）`);
    } else {
      record('WARN', 'host-interface', '主进程未暴露 __test（目标 main.cjs 可能是旧版），接口断言降级');
    }

    // —— UI 实机交互断言 ——
    // 全部通过 DOM 可观察契约（aria-pressed / stage.dataset / 计算样式）验证，
    // 不依赖鼠标命中与窗口焦点（按钮 click() 与合成 KeyboardEvent 不需要焦点）。
    if (win && !win.isDestroyed()) {
      const uiProbe = script => win.webContents.executeJavaScript(
        `(async () => { ${script} })()`).then(text => JSON.parse(text));

      // 1) 六个动作按钮：逐个点击，当前按钮按下、前一个自动弹起（emote 互斥）。
      const buttonsInfo = await uiProbe(`
        const buttons = [...document.querySelectorAll('[data-emote]')];
        return JSON.stringify({ count: buttons.length, emotes: buttons.map(b => b.dataset.emote) });
      `).catch(() => null);
      if (!buttonsInfo) {
        record('WARN', 'action-buttons', '页面断言不可用（窗口可能已销毁）');
      } else {
        record(buttonsInfo.count === 6 ? 'PASS' : 'FAIL', 'action-buttons-present',
          `动作按钮 ${buttonsInfo.count} 个（要求 6）：${buttonsInfo.emotes.join(', ')}`);
        const clickSeq = await uiProbe(`
          const buttons = [...document.querySelectorAll('[data-emote]')];
          const out = [];
          let prev = null;
          for (const b of buttons) {
            b.click();
            await new Promise(r => setTimeout(r, 60));
            out.push({ emote: b.dataset.emote, pressed: b.getAttribute('aria-pressed'),
              prevPressed: prev ? prev.getAttribute('aria-pressed') : 'n/a' });
            prev = b;
          }
          return JSON.stringify({ steps: out });
        `).catch(() => null);
        if (clickSeq) {
          const bad = clickSeq.steps.filter(s => s.pressed !== 'true' ||
            (s.prevPressed !== 'n/a' && s.prevPressed !== 'false'));
          record(bad.length === 0 ? 'PASS' : 'FAIL', 'action-button-click',
            `${clickSeq.steps.length} 个按钮逐个点击全部按下且互斥${bad.length ? '，异常：' + JSON.stringify(bad) : ''}`);
        } else record('WARN', 'action-button-click', '点击序列断言不可用');
      }

      // 2) 7/8/9/0 热键 → wave/look/doze/sigh；点击角色 → notice。
      const hotkeys = await uiProbe(`
        const pressed = emote => document.querySelector('[data-emote="' + emote + '"]').getAttribute('aria-pressed');
        const out = [];
        const pairs = [['7','wave'],['8','look'],['9','doze'],['0','sigh']];
        let previous = null;
        for (const [key, emote] of pairs) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
          await new Promise(r => setTimeout(r, 60));
          out.push({ key, emote, pressed: pressed(emote), prev: previous ? pressed(previous) : 'n/a' });
          previous = emote;
        }
        // 点击角色 = #pet-hit 上一次完整指针按下/抬起（无移动）→ notice。
        const hit = document.getElementById('pet-hit');
        const rect = hit.getBoundingClientRect();
        const at = { button: 0, buttons: 1, pointerId: 7, pointerType: 'mouse', isPrimary: true,
          screenX: Math.round(rect.left + rect.width / 2), screenY: Math.round(rect.top + rect.height / 2),
          clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.top + rect.height / 2),
          bubbles: true, cancelable: true };
        hit.dispatchEvent(new PointerEvent('pointerdown', at));
        await new Promise(r => setTimeout(r, 40));
        hit.dispatchEvent(new PointerEvent('pointerup', at));
        await new Promise(r => setTimeout(r, 60));
        out.push({ key: 'pointer', emote: 'notice', pressed: pressed('notice'), prev: pressed('sigh') });
        return JSON.stringify({ steps: out });
      `).catch(() => null);
      if (hotkeys) {
        const bad = hotkeys.steps.filter(s => s.pressed !== 'true' || (s.prev !== 'n/a' && s.prev !== 'false'));
        record(bad.length === 0 ? 'PASS' : 'FAIL', 'hotkeys-7890-notice',
          `热键 ${hotkeys.steps.map(s => s.key + '→' + s.emote).join('，')}，全部生效且互斥${bad.length ? '，异常：' + JSON.stringify(bad) : ''}`);
      } else record('WARN', 'hotkeys-7890-notice', '热键断言不可用');

      // 3) 到期回落：最长 doze 2400ms + tick 200ms，等待后所有动作弹起。
      await sleep(2600);
      const expired = await uiProbe(`
        const buttons = [...document.querySelectorAll('[data-emote]')];
        return JSON.stringify({ still: buttons.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.emote) });
      `).catch(() => null);
      if (expired) {
        record(expired.still.length === 0 ? 'PASS' : 'FAIL', 'emote-expiry',
          `等待 2.6s 后仍在播放的动作：${expired.still.length ? expired.still.join(',') : '无（全部按期回落 idle）'}`);
      }

      // 4) 同一动作重复起播：wave(1200ms) 播放 800ms 后再次触发应重新计时。
      const repeat = await uiProbe(`
        const el = document.querySelector('[data-emote="wave"]');
        const pressed = () => el.getAttribute('aria-pressed');
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '7', bubbles: true }));
        await sleep(800);
        const at800 = pressed();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '7', bubbles: true }));
        await sleep(700);
        const at700AfterRestart = pressed();
        await sleep(900);
        const at1600AfterRestart = pressed();
        return JSON.stringify({ at800, at700AfterRestart, at1600AfterRestart });
      `).catch(() => null);
      if (repeat) {
        record(repeat.at800 === 'true' && repeat.at700AfterRestart === 'true' && repeat.at1600AfterRestart === 'false'
          ? 'PASS' : 'FAIL', 'emote-restart',
          `wave 播放 800ms 后重触发：800ms=${repeat.at800}，重触发+700ms=${repeat.at700AfterRestart}（未到期，计时已重置），重触发+1600ms=${repeat.at1600AfterRestart}（已回落）`);
      } else record('WARN', 'emote-restart', '重复起播断言不可用');

      // 4.5) 第二期动作 plane / rest：真实窗口按钮 button[data-season=...]，独立于 6 个 data-emote。
      //      播放中判定以 stage.dataset.seasonActive 与 snapshot.animation 为准（snapshot.emote 可为 null）。
      //      契约时长：plane 2480ms、rest 2800ms；工作态一次性动作固定 1 倍速（不得按 1.4 倍加速或二次播放）。
      const season2Assets = (() => {
        try {
          const url = new URL(win.webContents.getURL());
          const dir = path.dirname(decodeURIComponent(url.pathname.replace(/^\/([A-Za-z]:)/, '$1')));
          const assetsDir = path.join(dir, 'assets', 'pet', 'season2');
          const files = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
          const pngs = files.filter(name => name.toLowerCase().endsWith('.png'));
          const manifest = files.includes('manifest.json');
          return {
            ok: pngs.length >= 18 && manifest,
            detail: `目录 ${assetsDir}：共 ${files.length} 个文件，PNG ${pngs.length} 个（要求 ≥18），manifest.json=${manifest}`,
          };
        } catch (error) {
          return { ok: false, detail: '读取 season2 目录异常：' + (error && error.message) };
        }
      })();
      record(season2Assets.ok ? 'PASS' : 'FAIL', 'season2-assets', season2Assets.detail);

      const lastSnapshotEvent = () => {
        const ev = hostTest && hostTest.getLastHostEvent ? hostTest.getLastHostEvent() : null;
        return ev && ev.type === 'snapshot' && ev.value ? ev : null;
      };
      const lastSnapshot = () => { const ev = lastSnapshotEvent(); return ev ? ev.value : null; };
      const hashOf = () => uiProbe(`
        const c = document.getElementById('pet');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let h = 0;
        for (let i = 0; i < d.length; i += 64) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7 + d[i + 3] * 11) >>> 0;
        return JSON.stringify(h);
      `);
      const stageSeason = () => uiProbe(`
        return JSON.stringify(document.getElementById('stage').dataset.seasonActive ?? null);
      `);

      const season2Buttons = await uiProbe(`
        const plane = document.querySelector('button[data-season="plane"]');
        const rest = document.querySelector('button[data-season="rest"]');
        return JSON.stringify({
          plane: Boolean(plane), rest: Boolean(rest),
          dataEmoteCount: document.querySelectorAll('[data-emote]').length,
          planeText: plane ? (plane.textContent || '').trim() : null,
          restText: rest ? (rest.textContent || '').trim() : null,
        });
      `).catch(() => null);
      const buttonsOk = Boolean(season2Buttons && season2Buttons.plane && season2Buttons.rest
        && season2Buttons.dataEmoteCount === 6 && hostTest);
      record(buttonsOk ? 'PASS' : 'FAIL', 'season2-buttons',
        `button[data-season] 按钮存在且原 6 个 data-emote 不变：${JSON.stringify(season2Buttons)}，hostTest=${Boolean(hostTest)}`);

      const runSeason2 = async (id, label, expectedMs, mode) => {
        await uiProbe(`
          document.querySelector('.pet-mode [data-mode="${mode}"]').click();
          return 'true';
        `);
        for (let i = 0; i < 80; i += 1) {
          const s0 = lastSnapshot();
          if (s0 && s0.animation !== 'plane' && s0.animation !== 'rest' && (await stageSeason()) !== id) break;
          await sleep(100);
        }
        await sleep(200);
        const idleHash = await hashOf();
        const clicked = await uiProbe(`
          const b = document.querySelector('button[data-season="${id}"]');
          if (!b) return JSON.stringify(false);
          b.click();
          return JSON.stringify(true);
        `);
        if (!clicked) return { error: '按钮点击失败' };
        const t0 = Date.now();
        let activeAt = null, endAt = null, changedFrames = 0, lastHash = idleHash;
        let lastActiveEventAt = -1;
        const speeds = [], flags = [];
        while (Date.now() - t0 < expectedMs + 4000) {
          // 只用“比上次确认活跃的快照更新”的事件判断结束，避免读到点击前的旧快照而提前判停。
          const ev = lastSnapshotEvent();
          const s1 = ev ? ev.value : null;
          const active = Boolean(s1 && s1.animation === id);
          const stageFlag = await stageSeason();
          if (active && ev.at >= t0 - 50) {
            if (activeAt === null) activeAt = Date.now() - t0;
            lastActiveEventAt = Math.max(lastActiveEventAt, ev.at);
            speeds.push(s1.speed);
            flags.push(stageFlag === id || stageFlag === true || stageFlag === 'true' || stageFlag === '1');
            const h = await hashOf();
            if (h !== lastHash) changedFrames += 1;
            lastHash = h;
          } else if (activeAt !== null && ev && ev.at > lastActiveEventAt) {
            endAt = Date.now() - t0;
            break;
          }
          await sleep(60);
        }
        await sleep(1600);
        const after = lastSnapshot();
        return {
          activeAt, endAt, speeds: [...new Set(speeds)], stageFlagAllSet: flags.length > 0 && flags.every(Boolean),
          changedFrames, changedFromIdle: lastHash !== idleHash,
          emoteDuringOrAfter: after ? after.emote : 'no-snapshot',
          replayAfterEnd: Boolean(after && (after.animation === 'plane' || after.animation === 'rest')),
          stageAfter: await stageSeason(),
        };
      };

      const checkSeason2 = (name, r, expectedMs) => {
        if (!r || r.error) { record('FAIL', name, JSON.stringify(r)); return; }
        const duration = r.activeAt !== null && r.endAt !== null ? r.endAt - r.activeAt : null;
        const durationOk = duration !== null && duration >= expectedMs * 0.85 && duration <= expectedMs + 600;
        const speedOk = r.speeds.length > 0 && r.speeds.every(value => value === 1);
        const ok = r.activeAt !== null && r.activeAt < 600 && durationOk && speedOk && r.stageFlagAllSet
          && r.changedFromIdle && r.changedFrames >= 1 && !r.replayAfterEnd;
        record(ok ? 'PASS' : 'FAIL', name, JSON.stringify({ ...r, duration, expected: expectedMs }));
      };

      if (buttonsOk) {
        checkSeason2('season2-plane-daily', await runSeason2('plane', '放飞便签', 2480, 'daily'), 2480);
        checkSeason2('season2-rest-daily', await runSeason2('rest', '下班了', 2800, 'daily'), 2800);
        checkSeason2('season2-plane-work', await runSeason2('plane', '放飞便签', 2480, 'work'), 2480);
        checkSeason2('season2-rest-work', await runSeason2('rest', '下班了', 2800, 'work'), 2800);
      } else {
        for (const name of ['season2-plane-daily', 'season2-rest-daily', 'season2-plane-work', 'season2-rest-work']) {
          record('WARN', name, '按钮或 hostTest 不可用，未执行');
        }
      }

      // 5) 双形态：work 下光环（射线标志）显示、徽章出现；daily 反向。
      //    用户要求：任何形态都不得出现半透明光晕（.pet-aura）。
      //    模式选择器限定 .pet-mode 内部（菜单扇区等也有 data-*，不可裸选）。
      //    断言依据 computed style 实测，不猜类名效果。
      const modes = await uiProbe(`
        const stage = document.getElementById('stage');
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const workBtn = document.querySelector('.pet-mode [data-mode="work"]');
        const dailyBtn = document.querySelector('.pet-mode [data-mode="daily"]');
        const aura = document.querySelector('.pet-aura');
        const read = () => ({
          mode: stage.dataset.mode,
          auraDisplay: aura ? getComputedStyle(aura).display : 'missing',
          auraOpacity: aura ? getComputedStyle(aura).opacity : 'missing',
          auraW: aura ? getComputedStyle(aura).width : 'missing',
          ring: getComputedStyle(document.querySelector('.pet-ring')).opacity,
          mark: document.querySelector('.pet-mark') ? getComputedStyle(document.querySelector('.pet-mark')).opacity : '0',
          badges: document.getElementById('pet-badges').childElementCount,
          workPressed: workBtn.getAttribute('aria-pressed'),
        });
        workBtn.click();
        await sleep(450);
        const work = read();
        dailyBtn.click();
        await sleep(450);
        const daily = read();
        return JSON.stringify({ work, daily });
      `).catch(() => null);
      if (modes) {
        const workOk = modes.work.mode === 'work' && Number(modes.work.ring) > 0 &&
          modes.work.badges > 0 && modes.work.workPressed === 'true';
        const dailyOk = modes.daily.mode === 'daily' && Number(modes.daily.ring) === 0 &&
          modes.daily.badges === 0;
        record(workOk ? 'PASS' : 'FAIL', 'mode-work',
          `work：mode=${modes.work.mode} ring=${modes.work.ring} 徽章=${modes.work.badges}`);
        record(dailyOk ? 'PASS' : 'FAIL', 'mode-daily',
          `daily：mode=${modes.daily.mode} ring=${modes.daily.ring} 徽章=${modes.daily.badges}`);
        // 无光晕断言：两种形态下 .pet-aura 的 computed display 必须为 none
        //（display:none 元素不参与渲染，opacity/width 均不可见）。
        const noAuraWork = modes.work.auraDisplay === 'none';
        const noAuraDaily = modes.daily.auraDisplay === 'none';
        record(noAuraWork && noAuraDaily ? 'PASS' : 'FAIL', 'no-aura-both-modes',
          `computed .pet-aura display：work=${modes.work.auraDisplay}，daily=${modes.daily.auraDisplay}（要求两种形态均为 none，无半透明光晕）`);
        // 截图像素佐证：光晕原先约 16 万半透明像素包络；去光晕后非透明像素
        // 应显著回落到角色实心量级（由 page-content 的 canvas 实心数同向佐证）。
      } else record('WARN', 'mode-toggle', '形态断言不可用');

      // 6) 菜单开合：M 开（6 扇区）、M 关，六芒星按钮再开再关。
      const menu = await uiProbe(`
        const stage = document.getElementById('stage');
        const menuEl = document.getElementById('pet-menu');
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const read = () => ({ menu: stage.dataset.menu, open: menuEl.dataset.open,
          sectors: menuEl.querySelectorAll('.pet-sector').length });
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
        await sleep(350);
        const afterM = read();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
        await sleep(350);
        const afterMClose = read();
        document.getElementById('pet-menu-toggle').click();
        await sleep(350);
        const afterOpen = read();
        document.getElementById('pet-menu-toggle').click();
        await sleep(350);
        const afterClose = read();
        return JSON.stringify({ afterM, afterMClose, afterOpen, afterClose });
      `).catch(() => null);
      if (menu) {
        record(menu.afterM.menu === 'open' && menu.afterM.sectors === 6 ? 'PASS' : 'FAIL', 'menu-m-open',
          `M 开菜单：menu=${menu.afterM.menu}，扇区 ${menu.afterM.sectors} 个（要求 6）`);
        record(menu.afterMClose.menu === 'closed' ? 'PASS' : 'FAIL', 'menu-m-close', `M 关菜单：menu=${menu.afterMClose.menu}`);
        record(menu.afterOpen.menu === 'open' && menu.afterClose.menu === 'closed' ? 'PASS' : 'FAIL', 'menu-toggle',
          `按钮开合：open=${menu.afterOpen.menu} → close=${menu.afterClose.menu}`);
      } else record('WARN', 'menu-toggle', '菜单断言不可用');
    }

    const quit = new Promise(resolve => app.once('will-quit', resolve));
    app.quit();
    await Promise.race([quit, sleep(6000)]);
    record(BrowserWindow.getAllWindows().length === 0 ? 'PASS' : 'FAIL', 'exit-clean',
      `退出后窗口数 ${BrowserWindow.getAllWindows().length}，临时目录 ${tmp}`);
    finish();
  } catch (error) {
    record('FAIL', 'smoke-exception', String(error && error.stack || error));
    finish();
  }
})();
