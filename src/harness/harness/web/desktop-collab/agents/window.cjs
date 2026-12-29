const { BrowserWindow, dialog, globalShortcut, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { pathToFileURL } = require('node:url');
const git = require('./worktrees.cjs');
const { detectClis, spawnCli } = require('./cli.cjs');
const { createManager } = require('./sessions.cjs');
const { createLedger } = require('./ledger.cjs');
const { createTeam } = require('./team.cjs');
const { createMailbox } = require('./mailbox.cjs');
const { createFreefall } = require('./freefall.cjs');
const { randomUUID } = require('node:crypto');
const { runtime: embeddedRuntime } = require('./embedded.cjs');
const desktopModule = (() => { try { return require('./desktop.cjs'); } catch { return null; } })();
const voiceModule = (() => { try { return require('./voice.cjs'); } catch { return null; } })();
const companionModule = (() => { try { return require('./companion.cjs'); } catch { return null; } })();
const pilotModule = (() => { try { return require('./pilot.cjs'); } catch { return null; } })();
const hotkeyModule = (() => { try { return require('./hotkey.cjs'); } catch { return null; } })();
const overlayModule = (() => { try { return require('./overlay.cjs'); } catch { return null; } })();
const serverModule = (() => { try { return require('../server.cjs'); } catch { return null; } })();

function createWorkbench(root, icon) {
  const page = pathToFileURL(path.join(__dirname, 'index.html')).href;
  let win, selected, pending = 0, closing = false;
  let project = null;
  const team = createTeam({ledger:createLedger(root), context:()=>project, list:()=>manager.list()});
  const mailbox = createMailbox({handle:(id,payload)=>team.handle(id,payload)});
  const freefall = createFreefall();
  let swarmCleaned = false;

  function sendWorkbench(event) {
    if (win && !win.isDestroyed() && win.webContents.getURL() === page) win.webContents.send('neral:agents:event', event);
  }
  function sendPetIntent(intent) {
    if (win && !win.isDestroyed() && win.webContents.getURL() === page) win.webContents.send('neral:agents:pet', intent);
  }
  function pipeState(state) {
    if (!['listen','think','speak','wait','done','blocked','idle'].includes(state)) return;
    try { companion?.state?.(state); } catch { /* companion 不可用时忽略 */ }
    sendWorkbench({ type: 'swarm-state', state });
  }
  async function focusWorkbench() {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return;
    }
    // 工作台已关闭：重建窗口并等页面加载完成后再转发意图。
    show();
    const target = win;
    if (!target) return;
    for (let i = 0; i < 100; i += 1) {
      if (target.isDestroyed()) return;
      if (!target.webContents.isLoading()) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!target.isDestroyed()) { target.show(); target.focus(); }
  }
  async function onCompanionIntent(intent) {
    if (!['voice','desktop','stop'].includes(intent)) return;
    if (intent === 'stop') {
      Promise.resolve(desktop?.handle?.({ op: 'stop' })).catch(() => {});
      Promise.resolve(voice?.handle?.({ op: 'cancel' })).catch(() => {});
      pipeState('idle');
      sendPetIntent(intent);
      return;
    }
    await focusWorkbench();
    sendPetIntent(intent);
  }
  async function confirmDesktop({ summary, title } = {}) {
    if (!win || win.isDestroyed()) return false;
    const answer = await dialog.showMessageBox(win, {
      type: 'question', title: 'Neral · 桌面操作',
      message: '允许执行这次本机桌面操作吗？',
      detail: (title ? String(title).slice(0, 120) + '\n\n' : '') + String(summary || '').slice(0, 1200),
      buttons: ['取消', '确认执行'], defaultId: 0, cancelId: 0, noLink: true,
    });
    return answer.response === 1;
  }
  const desktop = desktopModule?.createDesktop ? desktopModule.createDesktop({
    dir: embeddedRuntime,
    confirm: confirmDesktop,
    active: () => Boolean(!closing && win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()),
    emit: pipeState,
  }) : null;
  let voice = null;
  try {
    voice = voiceModule?.createVoice ? voiceModule.createVoice({ dir: embeddedRuntime }) : null;
  } catch {
    // 缺 Voice.exe 或初始化失败时只让语音暂不可用，不能拖垮整个应用。
    voice = null;
  }
  const companion = companionModule?.createCompanion ? companionModule.createCompanion({ onIntent: onCompanionIntent }) : null;

  // 顶部悬浮球：屏幕上方居中的独立置顶小窗，透明区域点击穿透。
  let overlay = null;
  try {
    overlay = overlayModule?.createOverlay ? overlayModule.createOverlay({ icon }) : null;
  } catch {
    overlay = null;
  }
  if (overlay) overlay.show();

  ipcMain.handle('neral:overlay', async (event, action, payload) => {
    if (!overlay || !overlay.trusted(event)) throw Error('仅允许悬浮球调用');
    switch (action) {
      case 'ignore':
        overlay.setIgnore(Boolean(payload));
        return true;
      case 'run': {
        if (!pilot) return { ok: false, error: '智能操作模块未就绪' };
        if (typeof payload !== 'string' || !payload.trim() || payload.length > 500) {
          return { ok: false, error: '请输入 1 到 500 个字符' };
        }
        return pilot.handle({ op: 'run', instruction: payload.trim() });
      }
      case 'stop':
        return pilot ? pilot.handle({ op: 'stop' }) : { ok: true };
      case 'voice-start': {
        if (!voice) return { ok: false, error: '语音模块暂不可用' };
        const result = await Promise.resolve(voice.handle({ op: 'start' }))
          .catch(() => ({ ok: false, error: '语音模块暂不可用' }));
        if (result?.ok) pipeState('listen');
        return result;
      }
      case 'voice-finish': {
        if (!voice) return { ok: false, error: '语音模块暂不可用' };
        const result = await Promise.resolve(voice.handle({ op: 'finish' }))
          .catch(() => ({ ok: false, error: '语音模块暂不可用' }));
        pipeState('idle');
        return result;
      }
      default:
        throw Error('未知操作');
    }
  });

  // —— 智能操作（Freefall 客户端翻译版）：截屏 → 模型 → 模拟点击 ——
  let pilotConfirmEach = true; // 执行前确认（每次任务开始时问一次），默认开；拿不到用户决定一律拒绝
  let pilot = null;
  let hotkey = null;
  let talking = false;
  function emitPilot(event) {
    if (typeof event === 'string') { pipeState(event); return; }
    if (event && typeof event === 'object' && event.type === 'pilot') {
      sendWorkbench(event);
      overlay?.send?.(event);
    }
  }
  async function confirmPilot({ summary, title } = {}) {
    if (!pilotConfirmEach) return true;
    // 从悬浮球发起时，确认框挂在当前聚焦的窗口上；没有可用窗口一律拒绝。
    const parent = BrowserWindow.getFocusedWindow()
      || (win && !win.isDestroyed() ? win : null);
    if (!parent) return false;
    const answer = await dialog.showMessageBox(parent, {
      type: 'question', title: 'Neral · 智能操作',
      message: '允许执行这一步吗？',
      detail: (title ? String(title).slice(0, 120) + '\n\n' : '') + String(summary || '').slice(0, 1200),
      buttons: ['取消', '确认执行'], defaultId: 0, cancelId: 0, noLink: true,
    });
    return answer.response === 1;
  }
  try {
    // 模型 API：pilot.json 作为显式覆盖；否则实时复用主界面「AI 连接」里保存的配置；
    // 都没有时由 pilot 读环境变量。config 是函数，任务开始时才读取，改了配置不用重启。
    const dataDir = path.dirname(root);
    function readPilotJson() {
      try {
        const parsed = JSON.parse(fsSync.readFileSync(path.join(root, 'pilot.json'), 'utf8'));
        if (parsed && parsed.baseUrl && parsed.apiKey && parsed.model) return parsed;
      } catch { /* 没有或用的是主界面配置 */ }
      return null;
    }
    function readAppAiConfig() {
      try {
        if (!serverModule || typeof serverModule.readHostAiConfig !== 'function') return null;
        const row = serverModule.readHostAiConfig({ dataDir, dbFile: path.join(dataDir, 'db.sqlite') });
        if (!row || !row.baseUrl || !row.model || !row.key) return null;
        let baseUrl = String(row.baseUrl);
        // Gemini 的 OpenAI 兼容入口挂在 /v1beta/openai，主界面存的是站点根地址。
        if (row.provider === 'gemini' && !/\/openai\/?$/.test(baseUrl)) {
          baseUrl = baseUrl.replace(/\/+$/, '') + '/v1beta/openai';
        }
        return { baseUrl, apiKey: row.key, model: row.model };
      } catch { return null; }
    }
    function pilotConfig() { return readPilotJson() || readAppAiConfig(); }
    pilot = pilotModule?.createPilot ? pilotModule.createPilot({ dir: embeddedRuntime, confirm: confirmPilot, emit: emitPilot, config: pilotConfig }) : null;
  } catch {
    pilot = null;
  }
  function stopAll() {
    Promise.resolve(pilot?.handle?.({ op: 'stop' })).catch(() => {});
    Promise.resolve(voice?.handle?.({ op: 'cancel' })).catch(() => {});
    Promise.resolve(desktop?.handle?.({ op: 'stop' })).catch(() => {});
    talking = false;
    pipeState('idle');
  }
  async function toggleTalk() {
    if (!voice) return;
    if (!talking) {
      const started = await Promise.resolve(voice.handle({ op: 'start' })).catch(() => null);
      talking = Boolean(started && started.ok);
      if (talking) pipeState('listen');
      return;
    }
    talking = false;
    const done = await Promise.resolve(voice.handle({ op: 'finish' })).catch(() => null);
    pipeState('idle');
    const text = done && done.ok ? String(done.text || '').trim() : '';
    if (!text || !pilot) return;
    await focusWorkbench();
    Promise.resolve(pilot.handle({ op: 'run', instruction: text })).catch(() => {});
  }
  // 全局热键会拦截系统组合键，只在用户显式开启后注册；关闭或退出时注销。
  function setHotkey(enabled) {
    if (!enabled) {
      try { hotkey?.dispose?.(); } catch { /* 已注销 */ }
      hotkey = null;
      return { ok: true, enabled: false };
    }
    if (hotkey) return { ok: true, enabled: true };
    if (!hotkeyModule?.createHotkey) return { ok: false, error: '热键模块未就绪' };
    try {
      const result = hotkeyModule.createHotkey({
        onTalk: () => { void toggleTalk(); },
        onStop: () => { stopAll(); },
        globalShortcut,
      });
      if (!result?.ok) return { ok: false, error: result?.error || '热键注册失败' };
      hotkey = result;
      return { ok: true, enabled: true };
    } catch (error) {
      return { ok: false, error: error?.message || '热键注册失败' };
    }
  }

  async function cleanupSwarm() {
    if (swarmCleaned) return;
    swarmCleaned = true;
    await Promise.resolve(pilot?.handle?.({ op: 'stop' })).catch(() => {});
    ipcMain.removeHandler('neral:overlay');
    try { overlay?.dispose?.(); } catch { /* 已销毁 */ }
    overlay = null;
    try { hotkey?.dispose?.(); } catch { /* 已注销 */ }
    hotkey = null;
    await Promise.resolve(voice?.dispose?.()).catch(() => {});
    await Promise.resolve(desktop?.dispose?.()).catch(() => {});
    await Promise.resolve(companion?.dispose?.()).catch(() => {});
  }
  const embedded = require('./embedded.cjs').createEmbedded({
    active:()=>!closing && win && !win.isDestroyed() && win.isFocused(),
    async confirm({title,text}) {
      const answer=await dialog.showMessageBox(win,{
        type:'question', title:'Neral · 本机操作',
        message:'写入空白记事本？',
        detail:'目标窗口　'+title+'\n\n写入以下文字\n'+text+'\n\n只执行一次，不保存文件。',
        buttons:['取消','确认写入'],defaultId:0,cancelId:0,noLink:true,
      });
      return answer.response===1;
    }
  });
  const manager = createManager({ root, ...git, mailbox, spawnCli(options) {
    if (closing) throw Error('本地智能体窗口正在退出');
    return spawnCli(options);
  }, emit(event) {
    if (win && !win.isDestroyed() && win.webContents.getURL() === page)
      win.webContents.send('neral:agents:event', event);
  }});
  function setContext(next) { project = next || null; }
  function show(next) {
    if (next !== undefined) setContext(next);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      return;
    }
    selected = null;
    win = new BrowserWindow({
      title:'Neral · 多智能体工作台', width:1440, height:920, minWidth:960, minHeight:640,
      icon, backgroundColor:'#f8f5ef', show:false,
      webPreferences:{preload:path.join(__dirname,'preload.cjs'), sandbox:true,
        contextIsolation:true, nodeIntegration:false, partition:'neral-local-agents', webviewTag:false}
    });
    win.setMenu(null);
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({action:'deny'}));
    wc.session.setPermissionRequestHandler((_wc,_permission,cb) => cb(false));
    wc.session.setPermissionCheckHandler(() => false);
    wc.on('will-navigate', event => event.preventDefault());
    wc.on('will-attach-webview', event => event.preventDefault());
    win.once('ready-to-show', () => win?.show());
    win.on('blur', () => {
      Promise.resolve(voice?.handle?.({ op: 'cancel' })).catch(() => {});
    });
    win.once('closed', () => {
      embedded.clear();
      win = null; selected = null;
      // 工作台关闭时立刻中断桌面执行与语音采集，避免后台自动执行。
      Promise.resolve(desktop?.handle?.({ op: 'stop' })).catch(() => {});
      Promise.resolve(voice?.handle?.({ op: 'cancel' })).catch(() => {});
      Promise.resolve(pilot?.handle?.({ op: 'stop' })).catch(() => {});
      Promise.resolve(freefall.stop()).catch(()=>{});
      cleanupSwarm();
    });
    win.loadURL(page).catch(error => dialog.showErrorBox('本地智能体加载失败',error.message));
  }

  function size(cols,rows) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 500 || rows > 300)
      throw Error('终端尺寸无效');
  }
  async function directory(id) {
    const session = (await manager.list()).find(item => item.id === id);
    if (session && ['folder','unborn'].includes(session.mode)) {
      if (session.cwd !== session.repo || !path.isAbsolute(session.cwd) ||
          path.relative(session.cwd,await fs.realpath(session.cwd)) !== '' ||
          !(await fs.stat(session.cwd)).isDirectory()) throw Error('所选文件夹已移动或不可用');
      return session.cwd;
    }
    const expected = path.join(root,'worktrees',id);
    const managed = await fs.realpath(path.join(root,'worktrees'));
    if (!session?.cwd || path.relative(path.join(managed,id),await fs.realpath(expected)) !== '' ||
        path.relative(await fs.realpath(expected),await fs.realpath(session.cwd)) !== '' ||
        !(await fs.stat(expected)).isDirectory()) throw Error('工作区已移走或不可用');
    return expected;
  }
  ipcMain.handle('neral:agents', async (e, action, id, a, b) => {
    if (closing || !win || e.sender !== win.webContents || !e.senderFrame ||
        e.senderFrame !== win.webContents.mainFrame || e.senderFrame.url !== page)
      throw Error('仅允许本机智能体窗口调用');
    switch (action) {
      case 'embedded': return embedded.handle(id);
      case 'desktop':
        if (!desktop) return { ok: false, error: 'desktop 模块未就绪' };
        return desktop.handle(id);
      case 'voice': {
        if (!voice) return { ok: false, error: '语音模块暂不可用' };
        const op = id && typeof id === 'object' ? id.op : null;
        if (!['start','finish','cancel','status'].includes(op)) return { ok: false, error: '未知语音操作' };
        if (op === 'start' && !win.isFocused()) return { ok: false, error: '请先聚焦本机工作台' };
        try {
          const result = await voice.handle({ op });
          if (op === 'start' && result?.ok) pipeState('listen');
          if ((op === 'finish' || op === 'cancel') && result?.ok !== false) pipeState('idle');
          return result;
        } catch {
          return { ok: false, error: '语音模块暂不可用' };
        }
      }
      case 'pilot': {
        const op = id && typeof id === 'object' ? id.op : null;
        if (op === 'config') {
          const hasConfirm = typeof id.confirmEach === 'boolean';
          const hasHotkey = typeof id.hotkey === 'boolean';
          if (!hasConfirm && !hasHotkey) return { ok: false, error: 'config 需要 confirmEach 或 hotkey' };
          if (hasConfirm) pilotConfirmEach = id.confirmEach;
          const hotkeyResult = hasHotkey ? setHotkey(id.hotkey) : { ok: true, enabled: Boolean(hotkey) };
          return { ...hotkeyResult, confirmEach: pilotConfirmEach };
        }
        if (!pilot) return { ok: false, error: '智能操作模块未就绪' };
        if (!['run','stop','status'].includes(op)) return { ok: false, error: '未知智能操作' };
        if (op === 'run' && (typeof id.instruction !== 'string' || !id.instruction.trim() || id.instruction.length > 1000)) {
          return { ok: false, error: '请输入 1 到 1000 个字符的指令' };
        }
        try {
          const result = await pilot.handle(op === 'run' ? { op, instruction: id.instruction } : { op });
          return op === 'status' ? { ...result, confirmEach: pilotConfirmEach, hotkey: Boolean(hotkey) } : result;
        } catch {
          return { ok: false, error: '智能操作模块暂不可用' };
        }
      }
      case 'pet': {
        if (!companion) return { ok: false, error: 'companion 模块未就绪' };
        const op = id && typeof id === 'object' ? id.op : null;
        if (!['show','hide','status'].includes(op)) return { ok: false, error: '未知桌宠操作' };
        return companion.handle({ op });
      }
      case 'team': return team.handle('operator', id);
      case 'freefall':
        if (!['status','test','stop'].includes(id)) throw Error('未知桌面操作');
        if (id === 'test' && !win.isFocused()) throw Error('请先聚焦本机工作台');
        return freefall[id]();
      case 'detect': return detectClis();
      case 'pick': {
        const picker = await dialog.showOpenDialog(win, {title:'选择可信的项目文件夹或 Git 仓库',properties:['openDirectory']});
        if (picker.canceled || !picker.filePaths.length) return null;
        selected = null;
        selected = await git.inspectFolder(picker.filePaths[0]);
        return selected;
      }
      case 'list': return manager.list();
      case 'start': {
        const {repo,cli,cols=100,rows=30} = id || {};
        const choice = selected;
        const projectId = project?.id;
        if (!choice || repo !== choice.repo || !['codex','claude','opencode'].includes(cli))
          throw Error('请先选择本地文件夹和智能体');
        if (choice.mode !== 'worktree' && id.shared !== true) throw Error('请确认使用共享文件夹');
        size(cols,rows);
        pending++;
        try {
          if (pending + (await manager.list()).filter(s=>s.state==='running').length > 12)
            throw Error('最多同时运行 12 个会话');
          const current = await git.inspectFolder(repo);
          if (current.repo !== repo || current.mode !== choice.mode || choice !== selected)
            throw Error('文件夹状态已变化，请重新选择。');
          if (projectId !== project?.id) throw Error('项目已切换，请重新启动会话');
          const session = await manager.start({repo,cli,cols,rows,mode:choice.mode});
          if (projectId) {
            try {
              if (projectId !== project?.id) throw Error('项目已切换，请重新启动会话');
              await team.handle('operator',{op:'bind',to:session.id,requestId:randomUUID()});
            } catch (err) {
              await manager.stop(session.id);
              throw err;
            }
          }
          return session;
        } finally { pending--; }
      }
    }
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error('会话编号无效');
    switch (action) {
      case 'write':
        if (typeof a !== 'string' || a.length > 1048576) throw Error('输入过长');
        return terminalEvent(manager.write(id,a));
      case 'resize': size(a,b); return terminalEvent(manager.resize(id,a,b));
      case 'attach': return manager.attach(id);
      case 'stop': return manager.stop(id);
      case 'open': {
        const error = await shell.openPath(await directory(id));
        if (error) throw Error(error);
        return true;
      }
      case 'status': return git.statusWorktree(await directory(id));
      default: throw Error('未知操作');
    }
  });
  // xterm may acknowledge a final control sequence after stop was requested.
  // A late input/resize is ignored, never retried against a different PTY.
  async function terminalEvent(event) {
    try { return await event; }
    catch (error) {
      if (error.message === 'session not running') return false;
      throw error;
    }
  }
  return { show, setContext, readDelivery:team.readDelivery, async dispose() {
    closing = true;
    await Promise.resolve(desktop?.handle?.({ op: 'stop' })).catch(() => {});
    await Promise.resolve(voice?.handle?.({ op: 'cancel' })).catch(() => {});
    await cleanupSwarm();
    if (win && !win.isDestroyed()) win.destroy();
    ipcMain.removeHandler('neral:agents');
    await manager.dispose();
    await mailbox.dispose();
    await freefall.stop();
  }};
}
module.exports = { createWorkbench };
