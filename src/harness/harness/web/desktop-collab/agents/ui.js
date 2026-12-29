import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { createTeamPanel } from './team.js';
import { initEmbedded } from './embedded.js';
import { initControl } from './control.js';

const api = window.neralAgents;
const paper = {
  background:'#f8f5ef', foreground:'#23221f', cursor:'#23221f', cursorAccent:'#f8f5ef',
  selectionBackground:'#dcd4c3', black:'#23221f', brightBlack:'#706d67',
  red:'#973933', green:'#326240', yellow:'#815813', blue:'#355985', magenta:'#794665',
  cyan:'#1f666b', white:'#e4e0d8', brightWhite:'#fffdfa',
  brightRed:'#ae302a', brightGreen:'#207144', brightYellow:'#935d08', brightBlue:'#245d96',
  brightMagenta:'#914478', brightCyan:'#00707c',
};
const ink = {background:'#1f1f1d',foreground:'#f8f5ef',cursor:'#f8f5ef',cursorAccent:'#1f1f1d',selectionBackground:'#544d41'};
const tone = document.getElementById('tone');
let dark = false;

const els = {
  pick: document.getElementById('pick-repo'),
  repoLabel: document.getElementById('repo-label'),
  cli: document.getElementById('cli-select'),
  start: document.getElementById('start-session'),
  layout: document.getElementById('layout-toggle'),
  tabs: document.getElementById('session-tabs'),
  stage: document.getElementById('stage'),
  empty: document.getElementById('empty'),
  emptyHint: document.getElementById('empty-hint'),
  status: document.getElementById('ag-status'),
  git: document.getElementById('ag-git'),
  toast: document.getElementById('toast'),
};

const state = {
  repo: null,
  clis: [],
  sessions: new Map(),
  order: [],
  panes: [null, null],
  focus: 0,
  layout: 'single',
};

const panel = document.getElementById('launcher');
const choices = document.getElementById('choices');
const group = document.getElementById('launch-group');
const back = document.getElementById('back');
const warning = document.getElementById('folder-error');
const modeLabel = document.getElementById('folder-mode');
let busy = false;

const terminals = new Map();
const panes = [];
const fitTimers = [0, 0];
let unwatch = null;
let toastTimer = 0;
let lastError = '';

async function call(name, ...args) {
  if (!api || typeof api[name] !== 'function') throw new Error(`本地窗口未提供 neralAgents.${name}`);
  return api[name](...args);
}

function baseName(path) {
  if (!path) return '';
  const parts = String(path).split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || String(path);
}

function cliName(id) {
  const found = state.clis.find((cli) => cli.id === id);
  return found?.name || String(id || '').replace(/[-_]+/g, ' ');
}

function sessionMeta(session) {
  const repo = baseName(session.repo) || '未命名仓库';
  if (session.mode && session.mode !== 'worktree') return repo + ' · 共享目录';
  const branch = session.branch ? ` · ${session.branch.slice(0,14)}` : '';
  const base = session.base ? ` · ${String(session.base).slice(0, 7)}` : '';
  return `${repo}${branch}${base}`;
}

function sessionLabel(session) {
  return [cliName(session?.cli), baseName(session?.repo), session?.branch?.slice(0, 14)].filter(Boolean).join(' · ') ||
    String(session?.id || '会话');
}

function exitLabel(session) {
  if (!session) return '';
  if (session.state === 'exited') {
    return `已退出${session.exitCode != null ? `（${session.exitCode}）` : ''}`;
  }
  return session.state === 'interrupted' ? '已中断' : '';
}

function noteExit(entry, session) {
  const label = exitLabel(session);
  if (!label) return;
  const key = `${session.state}:${session.exitCode}`;
  if (entry.noted === key) return;
  entry.noted = key;
  entry.term.write(`\r\n\x1b[90m[${label}]\x1b[0m\r\n`);
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { els.toast.hidden = true; }, 4000);
}

function report(error) {
  console.error(error);
  const message = error?.message || String(error || '未知错误');
  if (message === lastError) return;
  lastError = message;
  window.setTimeout(() => { if (lastError === message) lastError = ''; }, 1500);
  warning.textContent = message.replace(/^Error invoking remote method .*?: Error: /, '');
  warning.hidden = false;
}

function ensureTerminal(session) {
  const existing = terminals.get(session.id);
  if (existing) return existing;
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    scrollback: 5000,
    fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
    theme: dark ? ink : paper,
    minimumContrastRatio: 4.5,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const entry = { id: session.id, term, fit, opened: false, attached: false, attaching: false, host: null, buffer: [], noted: null };
  term.onData((data) => {
    const current = state.sessions.get(session.id);
    if (!entry.attached || current?.state !== 'running') return;
    void call('write', session.id, data).catch(report);
  });
  terminals.set(session.id, entry);
  return entry;
}

function mountTerminal(entry, host) {
  if (!entry.opened) {
    entry.term.open(host);
    entry.opened = true;
  } else if (entry.term.element && entry.term.element.parentElement !== host) {
    host.append(entry.term.element);
  }
  entry.host = host;
}

function detachTerminal(entry) {
  entry.term.element?.remove();
  entry.host = null;
}

function writeOutput(term, output) {
  if (output == null) return;
  if (typeof output === 'string') term.write(output);
  else if (output instanceof Uint8Array) term.write(output);
  else if (output instanceof ArrayBuffer) term.write(new Uint8Array(output));
  else term.write(String(output));
}

async function attach(id, { reset = false } = {}) {
  const entry = terminals.get(id);
  if (!entry || entry.attaching) return;
  entry.attaching = true;
  if (reset) {
    entry.buffer.length = 0;
    entry.noted = null;
    try { entry.term.reset(); } catch { /* 终端尚未打开时忽略。 */ }
  }
  try {
    const result = await call('attach', id);
    if (!result?.session) throw new Error('会话输出不可用');
    upsertSession(result.session, { quiet: true });
    if (result?.output != null) writeOutput(entry.term, result.output);
    for (const chunk of entry.buffer.splice(0)) writeOutput(entry.term, chunk);
    if (result.session.state !== 'running') noteExit(entry, result.session);
    entry.attached = true;
  } catch (error) {
    report(error);
  } finally {
    entry.attaching = false;
    window.requestAnimationFrame(() => fitPaneFor(id));
  }
}

function fitPane(index) {
  const id = state.panes[index];
  if (!id) return;
  const entry = terminals.get(id);
  const host = panes[index]?.termHost;
  if (!entry || !entry.opened || !host || host.offsetParent === null) return;
  try { entry.fit.fit(); } catch { return; }
  if (entry.attached && state.sessions.get(id)?.state === 'running')
    void call('resize', id, entry.term.cols, entry.term.rows).catch(() => {});
}

function fitPaneFor(id) {
  const index = state.panes.indexOf(id);
  if (index >= 0) fitPane(index);
}

function scheduleFit(index) {
  window.clearTimeout(fitTimers[index]);
  fitTimers[index] = window.setTimeout(() => fitPane(index), 80);
}

function renderTabs() {
  const focused = els.tabs.contains(document.activeElement) ? document.activeElement.dataset.sessionId : null;
  const previousScroll = els.tabs.scrollTop;
  els.tabs.replaceChildren();
  const active = state.layout === 'single' ? [state.panes[0]] : state.panes;
  for (const id of state.order) {
    const session = state.sessions.get(id);
    if (!session) continue;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'ag-tab';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(active.includes(id)));
    tab.dataset.sessionId = id;
    tab.dataset.state = session.state;
    tab.dataset.agent = session.cli || '';
    tab.classList.toggle('is-active', active.includes(id));
    tab.classList.toggle('is-focused', state.panes[state.focus] === id);
    tab.title = `${cliName(session.cli)} · ${session.repo || ''}${session.branch ? ' · ' + session.branch : ''}`;
    const dot = document.createElement('span');
    dot.className = 'ag-dot ag-status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'ag-tab-name';
    name.textContent = cliName(session.cli);
    const meta = document.createElement('span');
    meta.className = 'ag-tab-meta';
    meta.textContent = [baseName(session.repo), session.branch?.slice(0,14) || (session.mode !== 'worktree' ? '共享目录' : ''), exitLabel(session)].filter(Boolean).join(' · ');
    tab.append(dot, name, meta);
    tab.addEventListener('click', () => {
      assign(state.layout === 'single' ? 0 : state.focus, id);
    });
    els.tabs.append(tab);
    if (focused === id) tab.focus({preventScroll:true});
  }
  els.tabs.scrollTop = previousScroll;
}

function fillEmptyPane(index) {
  if (state.panes[index]) return;
  const other = state.panes[1 - index];
  const candidates = state.order.filter((id) => id !== other && state.sessions.has(id));
  const pick = candidates.find((id) => state.sessions.get(id)?.state === 'running') || candidates[0];
  if (pick) state.panes[index] = pick;
}

function renderPanes() {
  if (state.layout === 'split') {
    fillEmptyPane(0);
    fillEmptyPane(1);
  }
  const visible = state.layout === 'split' ? 2 : 1;
  const empty = !state.repo && !state.panes.slice(0,visible).some(Boolean);
  document.body.classList.toggle('is-empty', empty);
  document.body.classList.toggle('choosing', !panel.hidden);
  // 启动面板打开时总给一条退路：有会话就回到终端，没有会话就取消本次选择。
  back.hidden = panel.hidden;
  back.textContent = state.order.length ? '返回已有会话' : '取消';
  els.empty.hidden = !empty;
  for (const pane of panes) {
    const index = pane.index;
    const shown = index < visible;
    pane.root.hidden = !shown;
    pane.root.style.display = shown ? '' : 'none';
    if (!shown || !panel.hidden) continue;
    const host = pane.termHost;
    const id = state.panes[index];
    const current = host.dataset.sessionId || '';
    if (current && current !== (id || '')) {
      const entry = terminals.get(current);
      if (entry && entry.term.element?.parentElement === host) detachTerminal(entry);
      delete host.dataset.sessionId;
    }
    const session = id ? state.sessions.get(id) : null;
    pane.root.dataset.sessionId = id || '';
    pane.root.dataset.state = session?.state || '';
    pane.root.toggleAttribute('data-active', index === state.focus);
    pane.root.classList.toggle('is-focused', index === state.focus);
    pane.title.textContent = session ? cliName(session.cli) : '空闲面板';
    pane.meta.textContent = session
      ? [sessionMeta(session), exitLabel(session)].filter(Boolean).join(' · ')
      : '从左侧选择会话';
    pane.meta.title = [session?.repo,session?.branch,session?.base].filter(Boolean).join(' · ');
    for (const button of pane.actions) button.disabled = !session;
    if (!session) continue;
    const entry = ensureTerminal(session);
    if (entry.host !== host) mountTerminal(entry, host);
    host.dataset.sessionId = session.id;
    if (!entry.attached && !entry.attaching) void attach(session.id);
    scheduleFit(index);
  }
  renderTabs();
  updateStatus();
}

function updateStatus() {
  const total = state.order.length;
  const running = [...state.sessions.values()].filter((session) => session.state === 'running').length;
  els.status.textContent = total ? `${running} / ${total} 运行中` : '就绪';
}

function assign(index, id) {
  panel.hidden = true;
  els.git.textContent = '';
  if (state.layout === 'single') index = 0;
  const other = 1 - index;
  const displaced = state.panes[index];
  if (state.panes[other] === id) state.panes[other] = displaced;
  state.panes[index] = id;
  state.focus = index;
  renderPanes();
  window.requestAnimationFrame(() => fitPane(index));
}

function upsertSession(session, { quiet = false } = {}) {
  if (!session || typeof session.id !== 'string') return;
  const previous = state.sessions.get(session.id);
  state.sessions.set(session.id, session);
  if (!previous) {
    state.order.push(session.id);
    if (!state.panes.some(Boolean)) {
      const target = state.layout === 'single' ? 0 : state.focus;
      state.panes[target] = session.id;
    }
    renderPanes();
    return;
  }
  if (!quiet && previous.state !== session.state && session.state !== 'running') {
    const label = session.state === 'interrupted' ? '已中断' : '已退出';
    const code = session.exitCode != null ? `（${session.exitCode}）` : '';
    toast(`${cliName(session.cli)} ${label}${code}`);
  }
  const entry = terminals.get(session.id);
  if (entry && session.state !== 'running') noteExit(entry, session);
  renderPanes();
}

function handleEvent(event) {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'data' && typeof event.id === 'string') {
    const entry = terminals.get(event.id);
    if (!entry) return;
    if (entry.attached) writeOutput(entry.term, event.data);
    else if (entry.attaching) {
      entry.buffer.push(event.data);
      if (entry.buffer.length > 400) entry.buffer.splice(0, entry.buffer.length - 400);
    }
    return;
  }
  if (event.type === 'session' && event.session) upsertSession(event.session);
}

function refreshGroup() {
  const count = choices.querySelectorAll('input:checked').length;
  group.disabled = busy || !count;
  group.textContent = busy ? '正在启动…' : count > 1 ? '并行启动 ' + count + ' 个智能体' : '启动所选智能体';
}

function showChoices() {
  choices.replaceChildren();
  for (const cli of state.clis) {
    const row = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = cli.id;
    box.disabled = !cli.available;
    box.checked = !!cli.available;
    const note = document.createElement('small');
    note.textContent = cli.available ? (cli.version || '可用') : '未检测到';
    row.append(box,cli.name,note);
    choices.append(row);
  }
  refreshGroup();
}

async function pickRepo() {
  if (busy) return;
  els.pick.disabled = true;
  warning.hidden = true;
  const old = els.repoLabel.textContent;
  els.repoLabel.textContent = '正在选择…';
  try {
    const folder = await call('pick');
    if (!folder) { els.repoLabel.textContent = old; return; }
    state.repo = folder.repo;
    state.shared = folder.mode !== 'worktree';
    els.repoLabel.textContent = baseName(folder.repo) || folder.repo;
    els.repoLabel.title = folder.repo;
    modeLabel.hidden = false;
    modeLabel.textContent = state.shared ? '共享目录 · 直接修改原文件' : 'Git · 各自独立工作区';
    document.getElementById('folder-name').textContent = els.repoLabel.textContent;
    document.getElementById('folder-path').textContent = folder.repo;
    const info = document.getElementById('folder-info');
    info.classList.toggle('shared',state.shared);
    info.textContent = state.shared
      ? (folder.mode === 'unborn' ? '仓库还没有提交。' : '这是普通文件夹。') +
        '所有智能体将直接使用同一目录，改动会写入原文件。请避免同时编辑同一文件。'
      : '每个智能体从 ' + folder.base.slice(0,8) + ' 创建独立分支。未提交的改动不会带入。';
    panel.hidden = false;
    els.git.textContent = '';
    showChoices();
    renderPanes();
    refreshStart();
  } catch (error) {
    els.repoLabel.textContent = old;
    report(error);
  } finally { els.pick.disabled = false; }
}

async function launchGroup() {
  if (group.disabled) return;
  const ids = [...choices.querySelectorAll('input:checked')].map(box=>box.value);
  busy = true;
  warning.hidden = true;
  els.pick.disabled = true;
  refreshStart();
  refreshGroup();
  for (const box of choices.querySelectorAll('input')) box.disabled = true;
  try {
    const results = await Promise.allSettled(ids.map(cli=>call('start',{
      repo:state.repo,cli,shared:state.shared,cols:90,rows:30
    })));
    const started = results.filter(r=>r.status==='fulfilled').map(r=>r.value);
    const failures = results.filter(r=>r.status==='rejected');
    if (started.length) {
      for (const session of started) upsertSession(session);
      panel.hidden = true;
      state.panes = [started[0].id,started[1]?.id || null];
      state.focus = 0;
      const layout = started.length > 1 ? 'split' : 'single';
      if (layout !== state.layout) toggleLayout();
      else renderPanes();
      terminals.get(started[0].id)?.term.focus();
    }
    if (failures.length) report(failures[0].reason);
  } finally {
    busy = false;
    els.pick.disabled = false;
    showChoices();
    refreshStart();
  }
}

async function loadClis() {
  try {
    const list = await call('detect');
    state.clis = Array.isArray(list) ? list : [];
    els.cli.replaceChildren();
    for (const cli of state.clis) {
      const option = document.createElement('option');
      option.value = cli.id;
      const version = cli.version?.match(/\d+\.\d+\.\d+/)?.[0];
      option.textContent = `${cli.name || cli.id}${version ? ' · ' + version : ''}${cli.available === false ? '（未检测到）' : ''}`;
      option.disabled = cli.available === false;
      if (cli.reason) option.title = cli.reason;
      els.cli.append(option);
    }
    const first = state.clis.find((cli) => cli.available !== false);
    if (first) els.cli.value = first.id;
    else els.emptyHint.textContent = '未检测到本地智能体。请安装 Codex CLI、Claude Code 或 OpenCode 后重新打开工作台。';
  } catch (error) {
    report(error);
  }
  showChoices();
  refreshStart();
}

function refreshStart() {
  const cli = state.clis.find((item) => item.id === els.cli.value);
  els.start.disabled = busy || !state.repo || !cli || cli.available === false;
}

function nextPane() {
  if (state.layout === 'single') return 0;
  if (!state.panes[state.focus]) return state.focus;
  if (!state.panes[1 - state.focus]) return 1 - state.focus;
  return state.focus;
}

async function startSession() {
  if (els.start.disabled) return;
  const cli = els.cli.value;
  warning.hidden = true;
  const target = nextPane();
  els.start.disabled = true;
  els.start.textContent = '启动中…';
  try {
    const session = await call('start', { repo: state.repo, shared:state.shared, cli, cols: 80, rows: 24 });
    if (!session || typeof session.id !== 'string') throw new Error('start 没有返回会话');
    upsertSession(session);
    assign(target, session.id);
    toast(`${cliName(session.cli)} 已启动`);
  } catch (error) {
    report(error);
  } finally {
    els.start.textContent = '新终端';
    refreshStart();
  }
}

async function showStatus(id) {
  if (state.sessions.get(id)?.mode !== 'worktree') {
    els.git.textContent = '共享目录 · ' + state.sessions.get(id).cwd;
    return;
  }
  try {
    const result = await call('status', id);
    const files = Array.isArray(result?.files) ? result.files : [];
    const summary = result?.dirty ? '有未提交改动' : '工作区干净';
    els.git.textContent = files.length
      ? `${summary}：${files.slice(0, 4).join('、')}${files.length > 4 ? ' 等' : ''}`
      : summary;
  } catch (error) {
    report(error);
  }
}

async function openDirectory(id) {
  try {
    await call('open', id);
    toast('已打开会话目录');
  } catch (error) {
    report(error);
  }
}

async function stopSession(id) {
  try {
    await call('stop', id);
    toast('已请求停止');
  } catch (error) {
    report(error);
  }
}

function handlePaneAction(index, action) {
  const id = state.panes[index];
  if (!id) return;
  if (action === 'status') void showStatus(id);
  else if (action === 'open') void openDirectory(id);
  else if (action === 'stop') void stopSession(id);
  else if (action === 'attach') void attach(id, { reset: true });
}

function toggleLayout() {
  state.layout = state.layout === 'single' ? 'split' : 'single';
  els.stage.dataset.layout = state.layout;
  els.layout.setAttribute('aria-pressed', String(state.layout === 'split'));
  els.layout.textContent = state.layout === 'split' ? '单屏' : '分屏';
  if (state.layout === 'single') {
    const active = state.panes[state.focus] || state.panes[0] || state.panes[1];
    state.panes[0] = active || null;
    if (state.panes[1] === active) state.panes[1] = null;
    state.focus = 0;
  }
  renderPanes();
  window.requestAnimationFrame(() => { fitPane(0); fitPane(1); });
}

function buildPanes() {
  for (let index = 0; index < 2; index += 1) {
    const root = document.createElement('article');
    root.className = 'ag-pane';
    root.dataset.pane = String(index);
    root.hidden = true;
    root.innerHTML = `
      <header class="ag-pane-head">
        <span class="ag-dot ag-status-dot" aria-hidden="true"></span>
        <span class="ag-pane-title"></span>
        <span class="ag-pane-meta"></span>
        <div class="ag-pane-actions ag-pane-tools">
          <button type="button" class="ag-icon" data-action="status" title="查看仓库改动">状态</button>
          <button type="button" class="ag-icon" data-action="open" title="打开会话目录">目录</button>
          <button type="button" class="ag-icon" data-action="stop" title="停止会话">停止</button>
          <button type="button" class="ag-icon" data-action="attach" title="重新连接输出">重连</button>
        </div>
      </header>
      <div class="ag-term ag-terminal"></div>`;
    const pane = {
      index,
      root,
      termHost: root.querySelector('.ag-term'),
      title: root.querySelector('.ag-pane-title'),
      meta: root.querySelector('.ag-pane-meta'),
      actions: [...root.querySelectorAll('.ag-icon')],
    };
    root.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button')) return;
      if (state.focus !== index) {
        state.focus = index;
        renderPanes();
      }
    });
    for (const button of pane.actions) {
      button.addEventListener('click', () => handlePaneAction(index, button.dataset.action));
    }
    new ResizeObserver(() => scheduleFit(index)).observe(pane.termHost);
    panes.push(pane);
    els.stage.append(root);
  }
}

function bind() {
  choices.addEventListener('change',refreshGroup);
  group.addEventListener('click',launchGroup);
  back.addEventListener('click',()=>{
    panel.hidden = true;
    // 没有会话时取消选择，回到空态；已有会话时只收起面板。
    if (!state.order.length && !state.panes.some(Boolean)) {
      state.repo = null;
      state.shared = null;
      els.repoLabel.textContent = '选择本地文件夹';
      els.repoLabel.removeAttribute('title');
      modeLabel.hidden = true;
    }
    renderPanes();
  });
  els.tabs.addEventListener('keydown',event => {
    if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const items = [...els.tabs.children];
    const pos = items.indexOf(event.target);
    items[(pos + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
  });
  tone.addEventListener('click', () => {
    dark = !dark;
    document.body.classList.toggle('dark-term',dark);
    tone.textContent = dark ? '浅色终端' : '深色终端';
    tone.setAttribute('aria-pressed',String(dark));
    for (const {term} of terminals.values()) term.options.theme = dark ? ink : paper;
  });
  els.pick.addEventListener('click', () => void pickRepo());
  els.start.addEventListener('click', () => void startSession());
  els.layout.addEventListener('click', toggleLayout);
  els.cli.addEventListener('change', refreshStart);
  window.addEventListener('resize', () => { scheduleFit(0); scheduleFit(1); });
}

function unavailable() {
  els.emptyHint.textContent = '这个页面需要在 Neral 本地窗口中打开。';
  for (const element of [els.pick, els.start, els.layout, els.cli]) element.disabled = true;
  els.status.textContent = '本地窗口 API 不可用';
}

async function init() {
  bind();
  buildPanes();
  createTeamPanel({ api, sessionLabel, notify: toast });
  initEmbedded();
  initControl();
  if (!api || typeof api.onEvent !== 'function') {
    unavailable();
    return;
  }
  try {
    unwatch = api.onEvent(handleEvent);
    window.addEventListener('pagehide', () => {
      try { unwatch?.(); } catch { /* 窗口关闭时忽略。 */ }
    });
  } catch (error) {
    report(error);
  }
  const [sessions] = await Promise.allSettled([call('list'), loadClis()]);
  if (sessions.status === 'fulfilled' && Array.isArray(sessions.value)) {
    for (const session of sessions.value) {
      if (!session || typeof session.id !== 'string' || state.sessions.has(session.id)) continue;
      state.sessions.set(session.id, session);
      state.order.push(session.id);
    }
    if (state.order.length && !state.panes.some(Boolean)) {
      state.panes[0] = state.order[0];
      if (state.order.length > 1) state.panes[1] = state.order[1];
      state.focus = 0;
    }
  } else if (sessions.status === 'rejected') {
    report(sessions.reason);
  }
  renderPanes();
}

void init();
