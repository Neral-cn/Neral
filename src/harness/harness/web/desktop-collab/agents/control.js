// 桌面操控前端：选择窗口、读取控件、手动/自然中文预览、按住语音转写、确认执行。
// 只通过 window.neralAgents.desktop / voice / pet / onPet 通信；不自动执行任何动作。
const ACTION_LABELS = Object.freeze({
  invoke: '点击',
  setValue: '输入',
  select: '选择',
  toggle: '切换',
  scrollUp: '向上滚动',
  scrollDown: '向下滚动',
});
const TEXT_ACTIONS = new Set(['setValue', 'select']);
const PILOT_PHASES = new Set(['start', 'screenshot', 'thinking', 'action', 'result', 'done', 'error', 'stopped']);
const PILOT_STATE_LABELS = Object.freeze({
  working: '进行中',
  planned: '待执行',
  done: '已完成',
  error: '出错',
  stopped: '已停止',
});
const PILOT_ACTION_LABELS = Object.freeze({
  click: '点击',
  double_click: '双击',
  right_click: '右键点击',
  move: '移动鼠标',
  drag: '拖动',
  type: '输入文字',
  type_text: '输入文字',
  key: '按键',
  keypress: '按键',
  hotkey: '快捷键',
  scroll: '滚动',
  wait: '等待',
  open: '打开',
  finish: '完成',
  done: '完成',
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function pilotText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Error) return value.message || '';
  if (typeof value === 'object') {
    for (const key of ['message', 'summary', 'text', 'description', 'detail', 'label']) {
      const text = pilotText(value[key]);
      if (text) return text;
    }
  }
  return '';
}

function formatPilotAction(action) {
  if (action === null || action === undefined) return '';
  if (typeof action === 'string') return action.trim();
  if (typeof action !== 'object') return String(action);
  const name = typeof action.type === 'string' ? action.type
    : typeof action.kind === 'string' ? action.kind
      : typeof action.action === 'string' ? action.action : '';
  const parts = [];
  if (name) parts.push(PILOT_ACTION_LABELS[name] || name);
  const text = action.text ?? action.value ?? action.input;
  if (typeof text === 'string' && text.trim()) parts.push('“' + text.trim() + '”');
  const key = action.key ?? action.keys ?? action.hotkey;
  if (typeof key === 'string' && key.trim()) parts.push(key.trim());
  const x = action.x ?? action.targetX ?? action.position?.x ?? action.target?.x;
  const y = action.y ?? action.targetY ?? action.position?.y ?? action.target?.y;
  if (Number.isFinite(x) && Number.isFinite(y)) parts.push(`(${Math.round(x)}, ${Math.round(y)})`);
  const extra = pilotText(action.description) || pilotText(action.summary);
  if (extra && extra !== name) parts.push(extra);
  if (!parts.length) {
    try { return JSON.stringify(action); } catch { return String(action); }
  }
  return parts.join(' ');
}

function formatPilotDetail(detail) {
  if (detail === null || detail === undefined) return '';
  if (typeof detail === 'string') return detail.trim();
  if (detail instanceof Error) return detail.message || '';
  if (typeof detail !== 'object') return String(detail);
  const direct = pilotText(detail);
  if (direct) return direct;
  try { return JSON.stringify(detail); } catch { return String(detail); }
}

function pilotErrorText(failure, fallback = '智能模式出错。') {
  if (failure instanceof Error && failure.message) return failure.message;
  if (typeof failure === 'string' && failure.trim()) return failure.trim();
  if (failure && typeof failure === 'object') {
    const message = pilotText(failure.error) || pilotText(failure.detail) || pilotText(failure.message);
    if (message) return message;
  }
  const text = pilotText(failure);
  return text || fallback;
}

// 智能模式页面由 control.js 挂载，index.html 不增加结构；原有手动/自然中文保持原样。
function mountPilotUi(panel) {
  const tabs = panel.querySelector('.control-tabs');
  const naturalPane = panel.querySelector('[data-control-pane="natural"]');
  if (!tabs || !naturalPane) return null;
  let tab = tabs.querySelector('[data-control-mode="smart"]');
  if (!tab) {
    tab = el('button', '', '智能模式');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.dataset.controlMode = 'smart';
    tab.setAttribute('aria-selected', 'false');
    tabs.append(tab);
  }
  let pane = panel.querySelector('[data-control-pane="smart"]');
  if (!pane) {
    pane = el('section', 'control-pane control-pilot');
    pane.dataset.controlPane = 'smart';
    pane.dataset.phase = 'idle';
    pane.hidden = true;
    pane.setAttribute('aria-label', '智能模式');

    const hint = el('label', 'control-muted', '智能模式（截屏模型路径，非本地自然中文）：根据全屏画面规划并模拟鼠标键盘。');
    hint.htmlFor = 'control-pilot-instruction';

    const privacy = el('div', 'control-pilot-privacy');
    privacy.id = 'control-pilot-privacy';
    const privacyStrong = el('strong', '', '全屏图将发给模型（全屏画面发送给模型）：');
    privacy.append(privacyStrong,
      document.createTextNode('开始智能模式后，当前全屏画面会作为截图发给模型用于识别界面与规划动作；请注意画面中不要包含密码或隐私信息。本地自然中文（语音草稿/热键转写）只读取所选窗口控件，不截屏、不发模型。'));

    const form = el('div', 'control-pilot-form');
    const input = el('input');
    input.id = 'control-pilot-instruction';
    input.type = 'text';
    input.maxLength = 1000;
    input.autocomplete = 'off';
    input.placeholder = '例如：打开浏览器，搜索今天的天气';
    const start = el('button', 'control-primary', '开始');
    start.type = 'button';
    start.id = 'control-pilot-start';
    const stop = el('button', 'control-pilot-stop', '停止');
    stop.type = 'button';
    stop.id = 'control-pilot-stop';
    form.append(input, start, stop);

    const options = el('div', 'control-pilot-options');
    const confirmToggle = el('label', 'control-pilot-toggle');
    confirmToggle.htmlFor = 'control-pilot-confirm';
    const confirm = el('input');
    confirm.id = 'control-pilot-confirm';
    confirm.type = 'checkbox';
    confirm.checked = true;
    confirm.disabled = true;
    confirm.title = '智能模式强制开启执行前确认，不可取消勾选';
    const lockTag = el('span', 'control-lock-tag', '（强制开启，不可取消）');
    confirmToggle.append(confirm, el('span', '', '执行前确认'), lockTag);
    options.append(confirmToggle, el('span', 'control-muted', '智能模式执行前强制弹窗确认，此勾选锁定不可取消；紧急中断请按两次 Esc 或点“停止”。'));

    const hotkeyOptions = el('div', 'control-pilot-options control-pilot-options-hotkey');
    const hotkeyToggle = el('label', 'control-pilot-toggle');
    hotkeyToggle.htmlFor = 'control-pilot-hotkey';
    const hotkey = el('input');
    hotkey.id = 'control-pilot-hotkey';
    hotkey.type = 'checkbox';
    hotkey.checked = false;
    hotkeyToggle.append(hotkey, el('span', '', '全局语音热键'));
    hotkeyOptions.append(hotkeyToggle,
      el('span', 'control-muted', '默认关闭。开启后 Ctrl+Alt+Space 说话、Ctrl+Alt+Q 停止会被本程序接管。'));

    const status = el('p', 'control-muted control-pilot-status', '输入指令后点击“开始”；每步动作与结果会列在下方。');
    status.id = 'control-pilot-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    const error = el('p', 'control-error control-pilot-error');
    error.id = 'control-pilot-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;

    const list = el('ol', 'control-pilot-steps');
    list.id = 'control-pilot-steps';
    list.setAttribute('aria-label', '智能模式步骤');

    const empty = el('p', 'control-empty control-pilot-empty', '还没有步骤。输入指令后点击“开始”。');
    empty.id = 'control-pilot-empty';

    pane.append(hint, privacy, form, options, hotkeyOptions, status, error, list, empty);
    naturalPane.after(pane);
  }
  return { tab, pane };
}

export function initControl() {
  const panel = document.getElementById('control-panel');
  if (!panel || panel.dataset.controlReady === 'true') return;
  panel.dataset.controlReady = 'true';
  const pilotUi = mountPilotUi(panel);

  const byId = (id) => document.getElementById(id);
  const entry = byId('control-toggle');
  const stopButtons = [byId('control-stop'), byId('control-stop-panel')].filter(Boolean);
  const closeButton = panel.querySelector('[data-control-close]');
  const listButton = byId('control-list');
  const target = byId('control-target');
  const inspectButton = byId('control-inspect');
  const controlsBox = byId('control-controls');
  const keySelect = byId('control-key');
  const actionSelect = byId('control-action');
  const textInput = byId('control-text');
  const instruction = byId('control-instruction');
  const voiceButton = byId('control-voice');
  const voiceStatus = byId('control-voice-status');
  const previewManual = byId('control-preview-manual');
  const previewNatural = byId('control-preview-natural');
  const previewBox = byId('control-preview-box');
  const previewSummary = byId('control-preview-summary');
  const previewSteps = byId('control-preview-steps');
  const applyButton = byId('control-apply');
  const statusLine = byId('control-status');
  const errorLine = byId('control-error');
  const petButton = byId('control-pet');
  const summaryLine = byId('control-summary');
  const modeButtons = [...panel.querySelectorAll('[data-control-mode]')];
  const panes = [...panel.querySelectorAll('[data-control-pane]')];
  const toastElement = document.getElementById('toast');
  const flowBadge = byId('control-flow-state');
  const petFeedback = byId('control-pet-feedback');
  const petMessage = byId('control-pet-message');
  const targetCurrent = byId('control-target-current');
  const targetHint = byId('control-target-hint');
  const targetSection = byId('control-target-section');
  const naturalTarget = byId('control-natural-target');
  const previewTarget = byId('control-preview-target');
  const pilotTab = pilotUi ? pilotUi.tab : null;
  const pilotPane = pilotUi ? pilotUi.pane : null;
  const pilotInput = byId('control-pilot-instruction');
  const pilotStart = byId('control-pilot-start');
  const pilotStop = byId('control-pilot-stop');
  const pilotConfirm = byId('control-pilot-confirm');
  const pilotHotkey = byId('control-pilot-hotkey');
  const pilotError = byId('control-pilot-error');
  const pilotStepsList = byId('control-pilot-steps');
  const pilotEmpty = byId('control-pilot-empty');
  const pilotStatusLine = byId('control-pilot-status');
  const hasPilot = [pilotTab, pilotPane, pilotInput, pilotStart, pilotStop, pilotConfirm, pilotHotkey,
    pilotError, pilotStepsList, pilotEmpty, pilotStatusLine].every(Boolean);
  if (![entry, listButton, target, inspectButton, controlsBox, keySelect, actionSelect, textInput,
    instruction, voiceButton, voiceStatus, previewManual, previewNatural, previewBox, previewSummary,
    previewSteps, applyButton, statusLine, errorLine, petButton, summaryLine, flowBadge,
    petFeedback, petMessage].every(Boolean)) {
    return;
  }

  let stopping = false;
  let applying = false;
  let previewing = false;
  let previewSeq = 0;
  let applySeq = 0;
  let inspectSeq = 0;
  let listSeq = 0;
  let listInFlight = null;
  let stopSeq = 0;
  let draftRevision = 0;
  let flowState = 'idle';
  let pendingVoiceDraft = false;
  let targetRequiredPrompt = false;
  let ticket = null;
  let controls = [];
  let mode = 'manual';
  let voiceActive = false;
  let voiceBusy = false;
  let voicePressed = false;
  let voiceEpoch = 0;
  let petVisible = false;
  let unwatchPet = null;
  let unwatchEvents = null;
  let toastTimer = 0;
  let pilotRunning = false;
  let pilotStarting = false;
  let pilotStopping = false;
  let pilotConfigBusy = false;
  let pilotStatusBusy = false;
  let pilotEpoch = 0;
  let pilotItems = [];
  let pilotItemsByKey = new Map();

  async function call(name, payload) {
    const fn = window.neralAgents && window.neralAgents[name];
    if (typeof fn !== 'function') throw new Error('本地窗口未提供桌面操控接口');
    const result = await fn(payload);
    if (!result || result.ok !== true) throw new Error(result && result.error ? String(result.error) : '操作失败');
    return result;
  }

  function setStatus(message) {
    statusLine.textContent = message ? String(message) : '';
  }

  function showError(failure, options = {}) {
    errorLine.textContent = failure && failure.message ? failure.message : String(failure || '操作失败');
    errorLine.hidden = false;
    if (!options.keepStatus) setStatus(errorLine.textContent);
  }

  function clearError() {
    errorLine.textContent = '';
    errorLine.hidden = true;
  }

  function toast(message) {
    if (!toastElement) return;
    toastElement.textContent = String(message);
    toastElement.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toastElement.hidden = true; }, 4000);
  }

  function placeholder(message, selected = true) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = message;
    option.disabled = true;
    option.selected = selected;
    return option;
  }

  const FLOW_META = Object.freeze({
    idle: { badge: '待预览', mood: 'idle', pet: '选窗口并核对控件后再预览；语音草稿会自动生成本地预览供你确认。' },
    listening: { badge: '正在听你说', mood: 'listen', pet: '正在听你说话…松开转写后进入本地自然中文预览，不会直接执行。' },
    previewing: { badge: '正在预览', mood: 'think', pet: 'Neral 娘正在按当前目标窗口与控件整理预览步骤…' },
    applying: { badge: '执行中', mood: 'think', pet: '正在执行你已确认的步骤并回读结果…' },
    awaiting: { badge: '等待确认', mood: 'wait', pet: '预览已就绪：核对目标窗口与步骤，点“确认执行”才会真正操作。' },
    verified: { badge: '已核验', mood: 'done', pet: '执行完成且回读核验通过。' },
    unverified: { badge: '未验证', mood: 'blocked', pet: '执行结果未能核验通过，请查看原因或重新预览；也可随时点“停止”。' },
    stopped: { badge: '已停止', mood: 'idle', pet: '已停止当前桌面操控与录音，任何待执行票据已作废。' },
  });

  function setPetStatusOnly(message) {
    if (message) petMessage.textContent = String(message);
  }

  function syncPetMoodFromEvent(state) {
    if (flowState !== 'idle') return; // 不盖过等待确认/已核验/未验证/已停止的桌宠反馈
    const moodMap = { idle: 'idle', listen: 'listen', think: 'think', speak: 'think', wait: 'wait', blocked: 'blocked', done: 'done' };
    if (moodMap[state]) petFeedback.dataset.mood = moodMap[state];
  }

  function setFlow(next, petMessageText, options = {}) {
    const meta = FLOW_META[next] || FLOW_META.idle;
    flowState = next;
    flowBadge.dataset.flow = next;
    flowBadge.textContent = meta.badge;
    panel.dataset.flow = next;
    petFeedback.dataset.mood = meta.mood;
    petMessage.textContent = petMessageText !== undefined && petMessageText !== null && String(petMessageText)
      ? String(petMessageText) : meta.pet;
    const statusText = options.statusText !== undefined ? options.statusText : (petMessageText || meta.badge);
    setStatus(statusText);
  }

  function targetTitleText() {
    if (!target.value) return '未选择';
    return target.options[target.selectedIndex]?.textContent || target.value;
  }

  function selectedControl() {
    return controls.find((control) => control.key === keySelect.value) || null;
  }

  function update() {
    const hasTarget = Boolean(target.value);
    const hasControls = controls.length > 0;
    const action = actionSelect.value;
    // 输入与窗口切换始终保持可操作：任何改动都会让票据失效并由异步序号拒绝过期回包。
    listButton.disabled = false;
    target.disabled = false;
    inspectButton.disabled = !hasTarget;
    keySelect.disabled = !hasControls;
    actionSelect.disabled = !hasControls;
    textInput.disabled = !hasControls;
    instruction.disabled = false;
    instruction.readOnly = false;
    previewManual.disabled = !hasTarget || !keySelect.value || !action;
    previewNatural.disabled = !hasTarget || !instruction.value.trim();
    applyButton.disabled = applying || !ticket;
    voiceButton.disabled = applying;
    voiceButton.classList.toggle('is-recording', voiceActive);
    voiceButton.setAttribute('aria-pressed', String(voiceActive));
    for (const button of modeButtons) button.disabled = false;
    for (const button of controlsBox.querySelectorAll('button')) button.disabled = false;
    // 停止随时可用：绝不因 busy/stopping 置灰。
    for (const button of stopButtons) button.disabled = false;
    petButton.disabled = false;
    const label = targetTitleText();
    if (targetCurrent) targetCurrent.textContent = hasTarget ? `当前目标：${label}（${target.value}）` : '当前目标：尚未选择窗口';
    if (naturalTarget) naturalTarget.textContent = `目标窗口：${hasTarget ? label : '未选择'} · 本地自然中文不截屏、不把画面发给模型`;
    if (previewTarget && !previewBox.hidden) previewTarget.textContent = label;
    if (targetSection) {
      const needPick = targetRequiredPrompt && !hasTarget;
      targetSection.classList.toggle('is-target-required', needPick);
      if (targetHint) targetHint.hidden = !needPick;
    }
    summaryLine.textContent = hasTarget
      ? `目标窗口：${label}`
      : '选择窗口，查看可操作控件；预览并确认后才会执行。';
    if (hasPilot) updatePilot();
  }

  function invalidate(message, options = {}) {
    ticket = null;
    previewSummary.textContent = '';
    previewSteps.replaceChildren();
    previewBox.hidden = true;
    if (message !== undefined || options.flow) {
      setFlow(options.flow || 'idle', options.petMessage ?? message, {
        statusText: message !== undefined ? message : '',
      });
    }
    update();
  }

  function syncActions() {
    const control = selectedControl();
    const available = Array.isArray(control?.actions) ? control.actions : [];
    const previous = actionSelect.value;
    actionSelect.replaceChildren();
    if (!available.length) {
      actionSelect.append(placeholder('没有可用动作'));
      textInput.value = '';
      return;
    }
    for (const action of available) {
      const option = document.createElement('option');
      option.value = action;
      option.textContent = ACTION_LABELS[action] || action;
      actionSelect.append(option);
    }
    actionSelect.value = available.includes(previous) ? previous : available[0];
  }

  function populateControls() {
    const previous = keySelect.value;
    keySelect.replaceChildren();
    if (!controls.length) {
      keySelect.append(placeholder('先读取控件'));
      actionSelect.replaceChildren(placeholder('选择动作'));
      textInput.value = '';
      return;
    }
    for (const control of controls) {
      const option = document.createElement('option');
      option.value = control.key;
      option.textContent = control.name || control.key;
      keySelect.append(option);
    }
    keySelect.value = controls.some((control) => control.key === previous) ? previous : controls[0].key;
    syncActions();
  }

  function renderControls() {
    controlsBox.replaceChildren();
    if (!controls.length) {
      const empty = document.createElement('p');
      empty.className = 'control-empty';
      empty.textContent = '选择窗口后读取控件。';
      controlsBox.append(empty);
      return;
    }
    for (const control of controls) {
      const card = document.createElement('article');
      card.className = 'control-control';
      const head = document.createElement('div');
      head.className = 'control-control-head';
      const name = document.createElement('strong');
      name.textContent = control.name || control.key;
      const meta = document.createElement('span');
      meta.className = 'control-muted';
      meta.textContent = [control.role, control.key].filter(Boolean).join(' · ');
      head.append(name, meta);
      card.append(head);
      const actions = document.createElement('div');
      actions.className = 'control-chips';
      for (const action of Array.isArray(control.actions) ? control.actions : []) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'control-chip';
        button.textContent = ACTION_LABELS[action] || action;
        button.addEventListener('click', () => chooseControl(control.key, action));
        actions.append(button);
      }
      card.append(actions);
      controlsBox.append(card);
    }
  }

  function chooseControl(key, action) {
    if (mode !== 'manual') setMode('manual');
    keySelect.value = key;
    syncActions();
    if ([...actionSelect.options].some((option) => option.value === action)) {
      actionSelect.value = action;
    }
    bumpDraft();
    invalidate('已选择控件，请预览。');
  }

  function bumpDraft() {
    draftRevision += 1;
    previewSeq += 1;
    previewing = false;
  }

  async function inspectInto(id, token) {
    const seq = token ?? ++inspectSeq;
    const result = await call('desktop', { op: 'inspect', id });
    // 过期回包（切窗、重新读取或刷新窗口列表之后才返回）直接丢弃。
    if (seq !== inspectSeq || target.value !== id) return false;
    controls = Array.isArray(result.controls)
      ? result.controls.filter((control) => control && typeof control.key === 'string' && control.key)
      : [];
    renderControls();
    populateControls();
    update();
    if (flowState === 'idle') {
      setStatus(!controls.length ? '该窗口没有可操作控件。' : `已读取 ${controls.length} 个可操作控件。`);
    }
    return true;
  }

  function loadTargets(options = {}) {
    if (listInFlight) return listInFlight;
    listInFlight = doLoadTargets(options).finally(() => { listInFlight = null; });
    return listInFlight;
  }

  async function doLoadTargets(options = {}) {
    const selectFirst = options.selectFirst !== false;
    const previousTarget = target.value;
    const seq = ++listSeq;
    inspectSeq += 1;
    bumpDraft();
    invalidate();
    clearError();
    controls = [];
    renderControls();
    populateControls();
    target.replaceChildren(placeholder('正在读取窗口…'));
    targetRequiredPrompt = false;
    setStatus('正在读取窗口…');
    update();
    try {
      const result = await call('desktop', { op: 'list' });
      if (seq !== listSeq) return; // 只接受最后一次窗口列表请求的回包
      const targets = Array.isArray(result.targets) ? result.targets : [];
      target.replaceChildren(placeholder(targets.length ? '请选择目标窗口' : '未找到已打开的窗口'));
      for (const item of targets) {
        if (!item || typeof item.id !== 'string' || !item.id) continue;
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = typeof item.title === 'string' && item.title ? item.title : item.id;
        target.append(option);
      }
      const hasOption = (id) => [...target.options].some((option) => !option.disabled && option.value === id);
      if (previousTarget && hasOption(previousTarget)) {
        target.value = previousTarget;
      } else if (selectFirst && targets.length) {
        target.value = targets[0].id;
      } else {
        target.value = '';
      }
      targetRequiredPrompt = !target.value;
      if (!target.options.length || targets.length === 0) {
        setStatus('没有可操控的窗口，请先打开目标窗口再刷新。');
      } else if (target.value) {
        await inspectInto(target.value, ++inspectSeq);
      } else {
        setStatus('请先显式选择上方目标窗口（不默认代选，也不生成预览）。');
      }
    } catch (failure) {
      if (seq !== listSeq) return;
      showError(failure);
      target.replaceChildren(placeholder('读取失败，请重试'));
      controls = [];
      renderControls();
      populateControls();
    } finally {
      if (seq === listSeq) update();
    }
  }

  async function inspectTarget() {
    const id = target.value;
    if (!id) return;
    const seq = ++inspectSeq;
    targetRequiredPrompt = false;
    bumpDraft();
    invalidate();
    clearError();
    try {
      await inspectInto(id, seq);
    } catch (failure) {
      if (seq !== inspectSeq || target.value !== id) return;
      showError(failure);
      controls = [];
      renderControls();
      populateControls();
    } finally {
      if (seq === inspectSeq) update();
    }
  }

  function renderSteps(steps) {
    previewSteps.replaceChildren();
    for (const step of Array.isArray(steps) ? steps : []) {
      if (!step || typeof step !== 'object') continue;
      const item = document.createElement('li');
      item.className = 'control-step';
      const action = document.createElement('span');
      action.className = 'control-step-action';
      action.textContent = ACTION_LABELS[step.action] || step.action || '操作';
      const name = document.createElement('span');
      name.className = 'control-step-name';
      name.textContent = step.name || step.key || '控件';
      item.append(action, name);
      if (step.text) {
        const text = document.createElement('span');
        text.className = 'control-step-text';
        text.textContent = step.text;
        item.append(text);
      }
      previewSteps.append(item);
    }
  }

  async function preview(which, options = {}) {
    if (applying) return false;
    if (!target.value) {
      targetRequiredPrompt = true;
      invalidate('请先选择目标窗口（未选目标窗口时不会预览，更不会执行）。', {
        flow: 'idle',
        petMessage: '请先选择上方目标窗口：选好窗口后才会生成预览，绝不会自动执行。',
      });
      try { target.focus({ preventScroll: true }); } catch { target.focus(); }
      return false;
    }
    targetRequiredPrompt = false;
    cancelVoice('正在生成预览，录音已停止。');
    let payload;
    if (which === 'natural') {
      const text = instruction.value.trim();
      if (!text) {
        showError('请先输入或转写一句中文指令。');
        return false;
      }
      payload = { op: 'preview', id: target.value, instruction: text };
    } else {
      const action = actionSelect.value;
      if (!keySelect.value || !action) {
        showError('请先选择控件和动作。');
        return false;
      }
      if (TEXT_ACTIONS.has(action) && !textInput.value.trim()) {
        showError('请填写要输入或选择的文字。');
        return false;
      }
      payload = { op: 'preview', id: target.value, key: keySelect.value, action };
      if (textInput.value.trim()) payload.text = textInput.value.trim();
    }
    bumpDraft();
    const seq = previewSeq;
    const rev = draftRevision;
    const id = target.value;
    previewing = true;
    invalidate();
    clearError();
    setFlow('previewing', undefined, { statusText: '正在生成本地预览…（确认后才会执行）' });
    update();
    try {
      const result = await call('desktop', payload);
      // 只接受最新一次预览且草稿/窗口未变的回包；过期回包静默丢弃。
      if (seq !== previewSeq || rev !== draftRevision || target.value !== id) return false;
      if (typeof result.ticket !== 'string' || !result.ticket) throw new Error('预览未返回有效票据。');
      ticket = result.ticket;
      previewing = false;
      pendingVoiceDraft = false;
      if (previewTarget) previewTarget.textContent = targetTitleText();
      previewSummary.textContent = typeof result.summary === 'string' ? result.summary : '';
      renderSteps(result.steps);
      previewBox.hidden = false;
      setFlow('awaiting', undefined, { statusText: '等待确认：预览已生成，确认后才会执行（绝不自动执行）。' });
      update();
      return true;
    } catch (failure) {
      if (seq !== previewSeq || rev !== draftRevision || target.value !== id) return false;
      previewing = false;
      ticket = null;
      previewBox.hidden = true;
      previewSummary.textContent = '';
      previewSteps.replaceChildren();
      const msg = failure && failure.message ? failure.message : String(failure || '预览失败');
      if (options.auto) {
        setFlow('idle', '这句草稿暂时没整理成控件步骤，可直接在上方改字后再点“预览指令”。', {
          statusText: `本地预览未生成（草稿可修改）：${msg}`,
        });
        showError(failure, { keepStatus: true });
      } else {
        setFlow('idle', undefined, { statusText: `预览失败：${msg}` });
        showError(failure, { keepStatus: true });
      }
      update();
      return false;
    }
  }

  async function applyPreview() {
    if (applying || !ticket || !target.value) return;
    const seq = ++applySeq;
    const ticketUsed = ticket;
    applying = true;
    ticket = null; // 立即作废票据，禁止连点重复执行
    previewSeq += 1;
    clearError();
    update();
    setFlow('applying', '正在执行你已确认的步骤并回读结果…', { statusText: '正在执行并回读核验…' });
    try {
      const result = await call('desktop', { op: 'apply', ticket: ticketUsed });
      if (seq !== applySeq || flowState === 'stopped') return; // 过期 apply 或已被停止：不改写当前状态
      if (result.verified === true) {
        setFlow('verified',
          '已执行并回读核验通过：' + (result.detail || '完成'),
          { statusText: '已核验（已执行并回读通过）：' + (result.detail || '完成') });
      } else {
        const detail = result.detail || '执行后回读与预期不一致';
        setFlow('unverified', undefined, { statusText: '未验证：' + detail });
        showError('未验证（回读未通过）：' + detail, { keepStatus: true });
      }
      update();
    } catch (failure) {
      if (seq !== applySeq || flowState === 'stopped') return;
      ticket = null;
      setFlow('unverified', undefined, { statusText: '未验证：' + (failure.message || String(failure)) });
      showError(failure, { keepStatus: true });
      update();
    } finally {
      if (seq === applySeq) {
        applying = false;
        ticket = null;
        update();
      }
    }
  }

  async function stopDesktop() {
    // 停止随时可用：任何时候点击都立即作废旧票据、取消录音并停止后台任务。
    const seq = ++stopSeq;
    stopping = true;
    applying = false;
    previewing = false;
    ticket = null;
    bumpDraft();
    applySeq += 1;
    cancelVoice('停止桌面操控，录音已停止。');
    clearError();
    setFlow('stopped', undefined, { statusText: '已停止。' });
    update();
    if (hasPilot && (pilotRunning || pilotStarting)) void stopPilot();
    try {
      const result = await call('desktop', { op: 'stop' });
      if (seq !== stopSeq) return;
      setFlow('stopped', undefined, {
        statusText: '已停止' + (result && result.detail ? '：' + result.detail : '。'),
      });
      if (!panel.open) toast('已停止桌面操控。');
    } catch (failure) {
      if (seq !== stopSeq) return;
      if (panel.open) showError(failure, { keepStatus: true });
      else toast(failure && failure.message ? failure.message : '停止失败');
      setStatus('已停止（本地票据与录音已停止；后台停止接口报错）');
    } finally {
      if (seq === stopSeq) {
        stopping = false;
        update();
      }
    }
  }

  function setVoiceStatus(message) {
    voiceStatus.textContent = message ? String(message) : '';
  }

  function startVoice() {
    if (applying || voiceActive || voiceBusy) return;
    const epoch = ++voiceEpoch;
    voiceBusy = true;
    bumpDraft();
    invalidate('正在准备录音…', { flow: 'listening' });
    update();
    setVoiceStatus('正在打开麦克风…');
    try {
      return call('voice', { op: 'start' }).then(() => {
        if (epoch !== voiceEpoch) return;
        voiceActive = true;
        voiceBusy = false;
        setVoiceStatus('录音中…松开转写。');
        setFlow('listening', undefined, { statusText: '录音中…松开后进入本地自然中文预览，绝不自动执行。' });
        update();
        if (!voicePressed) return finishVoice(epoch);
      }).catch((failure) => {
        if (epoch === voiceEpoch) {
          voiceBusy = false;
          setVoiceStatus(failure && failure.message ? failure.message : '语音不可用。');
          setFlow('idle', undefined, { statusText: failure && failure.message ? failure.message : '语音不可用。' });
          update();
        }
      });
    } catch (failure) {
      voiceBusy = false;
      setVoiceStatus(failure && failure.message ? failure.message : '语音不可用。');
      update();
      return Promise.resolve();
    }
  }

  async function finishVoice(epoch = voiceEpoch) {
    if (!voiceActive) return;
    voiceActive = false;
    voiceBusy = true;
    update();
    setVoiceStatus('正在识别…');
    try {
      const result = await call('voice', { op: 'finish' });
      if (epoch !== voiceEpoch) return; // 失焦/取消/新录音之后的旧转写一律丢弃
      voiceBusy = false;
      const transcript = typeof result.text === 'string' ? result.text.trim() : '';
      if (!transcript) {
        setVoiceStatus('没有识别到文字。');
        setFlow('idle', '没有识别到文字，可直接打字或再按一次按住说话。', { statusText: '没有识别到文字。' });
        update();
        return;
      }
      // 按住说话松手后统一进入本地自然中文路径（不经过 pilot 截屏模型）。
      receiveTranscript(transcript, { source: 'push-to-talk' });
    } catch (failure) {
      if (epoch !== voiceEpoch) return;
      const message = failure && failure.message ? failure.message : '识别失败。';
      setVoiceStatus(message);
      setFlow('idle', undefined, { statusText: message });
    } finally {
      if (epoch === voiceEpoch) {
        voiceBusy = false;
        update();
      }
    }
  }

  function cancelVoice(message = '录音已停止。') {
    const was = voiceActive || voiceBusy || voicePressed;
    voiceEpoch += 1;
    voiceActive = false;
    voicePressed = false;
    voiceBusy = false;
    update();
    if (!was) return;
    setVoiceStatus(message);
    void call('voice', { op: 'cancel' }).catch(() => {});
  }

  function setMode(next) {
    if (next !== 'manual' && next !== 'natural' && next !== 'smart') next = 'manual';
    if (next === mode) return;
    cancelVoice('切换操作方式，录音已停止。');
    mode = next;
    panel.dataset.controlActive = mode;
    for (const button of modeButtons) {
      const active = button.dataset.controlMode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    }
    for (const pane of panes) pane.hidden = pane.dataset.controlPane !== mode;
    invalidate(mode === 'smart' ? '' : '已切换操作方式，请重新预览。');
    if (mode === 'smart') {
      updatePilot();
      void refreshPilotStatus();
    }
  }

  function receiveTranscript(rawText, meta = {}) {
    const text = String(rawText || '').trim();
    if (!text) return;
    setMode('natural');
    instruction.value = text;
    bumpDraft();
    clearError();
    setVoiceStatus('已转写，可直接修改草稿。');
    pendingVoiceDraft = true;
    if (!target.value) {
      targetRequiredPrompt = true;
      invalidate('已转写并回填草稿；请先在上方选择目标窗口，选好后自动生成预览。', {
        flow: 'idle',
        petMessage: '草稿已回填且可修改；还没有目标窗口，请先显式选窗（绝不自动执行）。',
      });
      update();
      if (!target.querySelector('option:not([disabled])')) {
        void loadTargets({ selectFirst: false }).then(() => {
          if (target.value) return;
          targetRequiredPrompt = true;
          setFlow('idle', '草稿已保留，请先在上方显式选择目标窗口。', {
            statusText: '请先在上方选择目标窗口，选好后会自动生成预览（绝不自动执行）。',
          });
          update();
        });
      }
      try { try { target.focus({ preventScroll: true }); } catch { target.focus(); } } catch { /* 忽略焦点失败。 */ }
      return;
    }
    void preview('natural', { auto: true });
    void meta;
  }

  function handleVoiceDraftEvent(event) {
    if (!event || event.type !== 'voice-draft') return;
    const rawText = typeof event.text === 'string' ? event.text.trim() : '';
    const errorText = event.error !== undefined && event.error !== null && event.error !== '' ? String(event.error) : '';
    // 热键转写只进本地自然中文草稿：打开面板、回填可编辑文本，绝不走 pilot。
    openPanel({ selectFirst: false });
    setMode('natural');
    instruction.disabled = false;
    instruction.readOnly = false;
    if (rawText) instruction.value = rawText;
    setVoiceStatus('热键转写草稿已回填，可直接修改。');
    bumpDraft();
    if (errorText) {
      pendingVoiceDraft = false;
      invalidate('热键转写有提示，草稿可修改后手动预览。', { flow: 'idle' });
      showError('语音转写未完成：' + errorText + (rawText ? '（草稿已保留，可修改后点“预览指令”）' : '（可直接在上方输入中文）'), { keepStatus: true });
      setStatus('转写提示：' + errorText + '（草稿可编辑，不自动预览、不自动执行）');
      update();
      return;
    }
    if (!rawText) {
      pendingVoiceDraft = false;
      invalidate('热键转写为空，请直接输入中文或重新说话。', { flow: 'idle' });
      instruction.focus();
      update();
      return;
    }
    receiveTranscript(rawText, { source: 'hotkey' });
  }

  function openPanel(options = {}) {
    const selectFirst = options.selectFirst !== false;
    for (const dialog of document.querySelectorAll('dialog[open]')) {
      if (dialog !== panel && typeof dialog.close === 'function') dialog.close();
    }
    if (!panel.open) {
      if (typeof panel.showModal === 'function') panel.showModal();
      else panel.setAttribute('open', '');
    }
    entry.setAttribute('aria-expanded', 'true');
    clearError();
    update();
    if (!target.value) void loadTargets({ selectFirst });
    else if (!controls.length) void inspectTarget();
    void refreshPilotStatus();
  }

  function closePanel() {
    bumpDraft();
    applySeq += 1;
    inspectSeq += 1;
    listSeq += 1;
    cancelVoice('面板已关闭，录音已停止。');
    invalidate();
    if (panel.open) panel.close();
    entry.setAttribute('aria-expanded', 'false');
    update();
  }

  // —— 智能模式：说话/打字 → 看屏幕 → 模拟点击；执行前确认与全局热键均由后端配置。 ——
  function defaultPilotStatus() {
    return '输入指令后点击“开始”；每步动作与结果会列在下方。';
  }

  function updatePilot() {
    if (!hasPilot) return;
    const active = pilotRunning || pilotStarting;
    pilotStart.disabled = active || pilotStopping || !pilotInput.value.trim();
    pilotStop.disabled = !active || pilotStopping;
    // 强制确认：任何路径都保持勾选且禁用编辑，绝不可取消。
    pilotConfirm.checked = true;
    pilotConfirm.disabled = true;
    pilotConfirm.setAttribute('aria-disabled', 'true');
    pilotHotkey.disabled = pilotConfigBusy;
    pilotPane.classList.toggle('is-running', active);
    pilotPane.classList.toggle('is-stopping', pilotStopping);
    pilotEmpty.hidden = pilotItems.length > 0;
  }

  function setPilotStatus(message) {
    if (!hasPilot) return;
    pilotStatusLine.textContent = message ? String(message) : '';
  }

  function setPilotPhase(phase) {
    if (pilotPane) pilotPane.dataset.phase = phase || 'idle';
  }

  function showPilotError(failure, fallback) {
    if (!hasPilot) return;
    pilotError.textContent = pilotErrorText(failure, fallback || '智能模式出错。');
    pilotError.hidden = false;
  }

  function clearPilotError() {
    if (!hasPilot) return;
    pilotError.textContent = '';
    pilotError.hidden = true;
  }

  async function callPilot(payload) {
    const fn = window.neralAgents && window.neralAgents.pilot;
    if (typeof fn !== 'function') throw new Error('本地窗口未提供智能模式接口');
    const result = await fn(payload);
    if (!result || result.ok !== true) {
      throw new Error(result && result.error ? String(result.error) : '智能模式操作失败');
    }
    return result;
  }

  function makePilotItem(key, step) {
    const item = {
      key,
      step,
      state: 'working',
      stage: '',
      action: '',
      note: '',
      result: '',
      error: '',
    };
    pilotItemsByKey.set(key, item);
    pilotItems.push(item);
    return item;
  }

  function pilotItemFor(step, phase, create = true) {
    const hasStep = (typeof step === 'number' && Number.isFinite(step))
      || (typeof step === 'string' && step.trim() !== '');
    if (!hasStep) {
      if (phase === 'result' && pilotItems.length) return pilotItems[pilotItems.length - 1];
      if (!create) return null;
      const next = pilotItems.length + 1;
      return makePilotItem(String(next), next);
    }
    const key = String(step).trim();
    let item = pilotItemsByKey.get(key);
    if (!item && create) item = makePilotItem(key, key);
    return item || null;
  }

  function pilotStepLabel(item, index) {
    return `第 ${item.step ?? index + 1} 步`;
  }

  function pilotResultText(item) {
    if (item.result) return item.result;
    if (item.state === 'error') return item.error || '执行失败';
    if (item.state === 'stopped') return '已停止';
    if (item.state === 'done') return '已完成';
    return '尚未执行';
  }

  function pilotStepLine(label, value, pending) {
    const line = el('p', 'control-pilot-step-line' + (pending ? ' is-pending' : ''));
    line.append(el('span', 'control-pilot-step-label', label), el('span', 'control-pilot-step-value', value));
    return line;
  }

  function renderPilotSteps() {
    if (!hasPilot) return;
    pilotStepsList.replaceChildren();
    pilotItems.forEach((item, index) => {
      const row = el('li', 'control-pilot-step');
      row.dataset.state = item.state;
      const head = el('div', 'control-pilot-step-head');
      head.append(
        el('span', 'control-pilot-step-index', pilotStepLabel(item, index)),
        el('span', 'control-pilot-step-state', PILOT_STATE_LABELS[item.state] || '待执行'),
      );
      row.append(head);
      const actionValue = item.action || (item.stage ? item.stage + '…' : '等待模型规划…');
      row.append(pilotStepLine('动作', actionValue, !item.action));
      const pendingResult = !item.result && item.state !== 'done' && item.state !== 'error' && item.state !== 'stopped';
      row.append(pilotStepLine('结果', pilotResultText(item), pendingResult));
      if (item.note && item.note !== item.action && item.note !== item.result) {
        row.append(pilotStepLine('说明', item.note, false));
      }
      pilotStepsList.append(row);
    });
    pilotEmpty.hidden = pilotItems.length > 0;
  }

  function markPilotWorkingItems(state, message) {
    let changed = false;
    for (const item of pilotItems) {
      if (item.state === 'working' || item.state === 'planned' || item.state === 'pending') {
        item.state = state;
        if (state === 'error' && message && !item.error) item.error = message;
        changed = true;
      }
    }
    return changed;
  }

  function applyPilotEventStep(event, phase) {
    const item = pilotItemFor(event.step, phase);
    if (!item) return null;
    const detailText = formatPilotDetail(event.detail);
    if (phase === 'screenshot') {
      if (item.state !== 'done' && item.state !== 'error' && item.state !== 'stopped') {
        item.state = 'working';
        item.stage = '正在看屏幕';
        if (detailText) item.note = detailText;
      }
    } else if (phase === 'thinking') {
      if (item.state !== 'done' && item.state !== 'error' && item.state !== 'stopped') {
        item.state = 'working';
        item.stage = '正在思考下一步';
        if (detailText) item.note = detailText;
      }
    } else if (phase === 'action') {
      const planned = formatPilotAction(event.action);
      if (planned) item.action = planned;
      if (detailText && detailText !== item.action) item.note = detailText;
      item.stage = '';
      if (item.state !== 'done' && item.state !== 'error' && item.state !== 'stopped') item.state = 'planned';
    } else if (phase === 'result') {
      const executed = formatPilotAction(event.action);
      if (executed && !item.action) item.action = executed;
      item.result = detailText || '已执行';
      item.stage = '';
      item.state = 'done';
    }
    return item;
  }

  function handlePilotEvent(event) {
    if (!hasPilot || !event || event.type !== 'pilot') return;
    const phase = typeof event.phase === 'string' ? event.phase : '';
    if (!PILOT_PHASES.has(phase)) return;
    const rawStep = event.step;
    const hasStep = (typeof rawStep === 'number' && Number.isFinite(rawStep))
      || (typeof rawStep === 'string' && rawStep.trim() !== '');
    const detailText = formatPilotDetail(event.detail);

    if (phase === 'start') {
      pilotItems = [];
      pilotItemsByKey = new Map();
      pilotRunning = true;
      pilotStarting = false;
      pilotStopping = false;
      clearPilotError();
      setPilotPhase('start');
      setPilotStatus('智能模式已开始。');
      renderPilotSteps();
      updatePilot();
      return;
    }
    if (phase === 'screenshot' || phase === 'thinking' || phase === 'action' || phase === 'result') {
      pilotRunning = true;
      pilotStarting = false;
      const item = applyPilotEventStep(event, phase);
      setPilotPhase(phase);
      if (item) {
        const label = pilotStepLabel(item, pilotItems.indexOf(item));
        if (phase === 'screenshot') {
          setPilotStatus(`${label}：正在看屏幕${detailText ? '（' + detailText + '）' : ''}…`);
        } else if (phase === 'thinking') {
          setPilotStatus(`${label}：正在思考下一步${detailText ? '（' + detailText + '）' : ''}…`);
        } else if (phase === 'action') {
          setPilotStatus(`${label}：${item.action || detailText || '准备执行动作'}`);
        } else {
          setPilotStatus(`${label}：已执行${item.result ? '（' + item.result + '）' : ''}`);
        }
      }
      renderPilotSteps();
      updatePilot();
      return;
    }
    if (phase === 'done') {
      pilotRunning = false;
      pilotStarting = false;
      pilotStopping = false;
      setPilotPhase('done');
      markPilotWorkingItems('done');
      const detail = detailText ? `已完成：${detailText}` : '已完成。';
      setPilotStatus(detail);
      renderPilotSteps();
      updatePilot();
      return;
    }
    if (phase === 'error') {
      const message = pilotErrorText(event.error, '') || pilotErrorText(event.detail, '') || '智能模式出错。';
      pilotRunning = false;
      pilotStarting = false;
      pilotStopping = false;
      setPilotPhase('error');
      let target = null;
      if (hasStep) target = pilotItemFor(rawStep, phase, false);
      if (!target) {
        for (let index = pilotItems.length - 1; index >= 0; index -= 1) {
          const item = pilotItems[index];
          if (item.state === 'working' || item.state === 'planned' || item.state === 'pending') {
            target = item;
            break;
          }
        }
      }
      if (target) {
        target.state = 'error';
        target.error = message;
        target.result = target.result || message;
      }
      showPilotError(message);
      setPilotStatus('智能模式出错，请查看错误提示。');
      renderPilotSteps();
      updatePilot();
      return;
    }
    if (phase === 'stopped') {
      pilotRunning = false;
      pilotStarting = false;
      pilotStopping = false;
      setPilotPhase('stopped');
      markPilotWorkingItems('stopped');
      setPilotStatus(detailText ? `已停止：${detailText}` : '已停止。');
      renderPilotSteps();
      updatePilot();
    }
  }

  function finishPilotDone(result) {
    pilotRunning = false;
    pilotStarting = false;
    pilotStopping = false;
    setPilotPhase('done');
    markPilotWorkingItems('done');
    const detailText = formatPilotDetail(result && result.detail);
    setPilotStatus(detailText ? `已完成：${detailText}` : '已完成。');
    renderPilotSteps();
    updatePilot();
  }

  async function startPilot() {
    if (!hasPilot || pilotRunning || pilotStarting || pilotStopping) return;
    const instruction = pilotInput.value.trim();
    if (!instruction) {
      showPilotError('请先输入一句要智能模式做什么。');
      return;
    }
    if (instruction.length > 1000) {
      showPilotError('指令最多 1000 个字符。');
      return;
    }
    const epoch = ++pilotEpoch;
    pilotStarting = true;
    pilotRunning = true;
    pilotStopping = false;
    pilotItems = [];
    pilotItemsByKey = new Map();
    clearPilotError();
    setPilotPhase('start');
    setPilotStatus('正在开始…');
    renderPilotSteps();
    updatePilot();
    try {
      // 智能模式强制确认：每次手动开始前都确保后台执行前确认处于开启状态。
      await callPilot({ op: 'config', confirmEach: true }).catch(() => {});
      pilotConfirm.checked = true;
      const result = await callPilot({ op: 'run', instruction });
      if (epoch !== pilotEpoch) return;
      if (result.running === true) {
        pilotStarting = false;
        pilotRunning = true;
        const step = Number.isFinite(result.step) && result.step > 0 ? Math.round(result.step) : 0;
        setPilotPhase('running');
        setPilotStatus(step ? `智能模式运行中（第 ${step} 步）…` : '智能模式运行中…');
        return;
      }
      const phase = pilotPane.dataset.phase;
      if (phase !== 'done' && phase !== 'stopped' && phase !== 'error') finishPilotDone(result);
    } catch (failure) {
      if (epoch !== pilotEpoch) return;
      pilotStarting = false;
      pilotRunning = false;
      pilotStopping = false;
      const message = pilotErrorText(failure);
      markPilotWorkingItems('error', message);
      setPilotPhase('error');
      showPilotError(failure);
      setPilotStatus('智能模式出错，请查看错误提示。');
      renderPilotSteps();
    } finally {
      if (epoch === pilotEpoch) updatePilot();
    }
  }

  async function stopPilot() {
    if (!hasPilot || pilotStopping) return;
    if (!pilotRunning && !pilotStarting) return;
    pilotEpoch += 1;
    pilotStopping = true;
    setPilotPhase('stopping');
    setPilotStatus('正在停止…');
    updatePilot();
    try {
      const result = await callPilot({ op: 'stop' });
      pilotStarting = false;
      pilotStopping = false;
      pilotRunning = result.running === true;
      if (pilotRunning) {
        setPilotPhase('running');
        setPilotStatus('仍在停止，请稍候…');
      } else {
        setPilotPhase('stopped');
        markPilotWorkingItems('stopped');
        const detailText = formatPilotDetail(result.detail);
        setPilotStatus(detailText ? `已停止：${detailText}` : '已停止。');
      }
      renderPilotSteps();
    } catch (failure) {
      pilotStopping = false;
      setPilotPhase(pilotRunning ? 'running' : 'idle');
      showPilotError(failure);
    } finally {
      updatePilot();
    }
  }

  async function refreshPilotStatus() {
    if (!hasPilot || pilotStatusBusy) return;
    pilotStatusBusy = true;
    const epoch = pilotEpoch;
    const wasUnavailable = pilotPane.dataset.phase === 'unavailable';
    const wasRunning = pilotRunning;
    try {
      const result = await callPilot({ op: 'status' });
      pilotConfirm.checked = true;
      // 后端若曾存成不确认，拉回强制确认，保证用户不可关闭。
      if (result.confirmEach === false) void callPilot({ op: 'config', confirmEach: true }).catch(() => {});
      if (typeof result.hotkey === 'boolean') pilotHotkey.checked = result.hotkey;
      if (epoch !== pilotEpoch) return;
      if (result.running === true) {
        pilotRunning = true;
        pilotStarting = false;
        pilotStopping = false;
        const step = Number.isFinite(result.step) && result.step > 0 ? Math.round(result.step) : 0;
        setPilotPhase('running');
        if (!wasRunning || !pilotStatusLine.textContent) {
          setPilotStatus(step ? `智能模式运行中（第 ${step} 步）…` : '智能模式运行中…');
        }
      } else if (pilotRunning && !pilotStarting && !pilotStopping) {
        pilotRunning = false;
        setPilotPhase('idle');
        setPilotStatus('智能模式空闲。');
      } else if (!pilotRunning && !pilotStarting && !pilotStopping && wasUnavailable) {
        setPilotPhase('idle');
        if (mode === 'smart') setPilotStatus(defaultPilotStatus());
      }
      updatePilot();
    } catch (failure) {
      if (epoch === pilotEpoch && mode === 'smart' && panel.open && !pilotRunning && !pilotStarting) {
        setPilotPhase('unavailable');
        setPilotStatus(pilotErrorText(failure, '智能模式暂不可用。'));
      }
    } finally {
      pilotStatusBusy = false;
    }
  }

  function bindPilotHotkeySwitch() {
    if (!pilotHotkey) return;
    pilotHotkey.addEventListener('change', () => {
      if (!hasPilot || pilotConfigBusy) return;
      const wanted = pilotHotkey.checked;
      pilotConfigBusy = true;
      updatePilot();
      void (async () => {
        try {
          await callPilot({ op: 'config', hotkey: wanted });
          if (mode === 'smart') {
            setPilotStatus(wanted
              ? '全局语音热键已开启：Ctrl+Alt+Space 说话、Ctrl+Alt+Q 停止；热键转写只进本地自然中文草稿，不走智能模式。'
              : '全局语音热键已关闭。');
          }
        } catch (failure) {
          pilotHotkey.checked = !wanted;
          showPilotError(failure);
        } finally {
          pilotConfigBusy = false;
          updatePilot();
        }
      })();
    });
  }

  function bindPilotConfirmLock() {
    if (!pilotConfirm) return;
    pilotConfirm.checked = true;
    pilotConfirm.disabled = true;
    pilotConfirm.addEventListener('change', () => {
      pilotConfirm.checked = true;
      pilotConfirm.disabled = true;
      void callPilot({ op: 'config', confirmEach: true }).catch(() => {});
      if (mode === 'smart') setPilotStatus('执行前确认为强制开启，不可取消勾选。');
      updatePilot();
    });
  }

  entry.addEventListener('click', () => (panel.open ? closePanel() : openPanel()));
  if (closeButton) closeButton.addEventListener('click', closePanel);
  panel.addEventListener('close', () => {
    entry.setAttribute('aria-expanded', 'false');
    bumpDraft();
    applySeq += 1;
    inspectSeq += 1;
    listSeq += 1;
    cancelVoice('面板已关闭，录音已停止。');
    invalidate();
    update();
  });
  listButton.addEventListener('click', () => void loadTargets());
  inspectButton.addEventListener('click', () => {
    bumpDraft();
    invalidate('正在重新读取控件，旧预览票据已失效。');
    void inspectTarget();
  });
  target.addEventListener('change', () => {
    const hadVoiceDraft = pendingVoiceDraft;
    const id = target.value;
    cancelVoice('切换窗口，录音已停止。');
    targetRequiredPrompt = !id;
    bumpDraft();
    invalidate('已切换窗口，原预览票据已失效。', {
      statusText: id ? '已切换目标窗口，旧票据已失效，正在读取控件…' : '请先选择目标窗口。',
    });
    if (!id) {
      inspectSeq += 1;
      controls = [];
      renderControls();
      populateControls();
      update();
      return;
    }
    void (async () => {
      const seq = ++inspectSeq;
      try {
        clearError();
        const ok = await inspectInto(id, seq);
        // 语音草稿选窗后或自然中文模式换窗且指令非空：自动生成一次新预览（绝不自动 apply）。
        if (ok && target.value === id && (hadVoiceDraft || mode === 'natural') && instruction.value.trim()) {
          void preview('natural', { auto: true });
        }
      } catch (failure) {
        if (seq !== inspectSeq || target.value !== id) return;
        showError(failure);
        controls = [];
        renderControls();
        populateControls();
      } finally {
        if (seq === inspectSeq) update();
      }
    })();
  });
  keySelect.addEventListener('change', () => {
    syncActions();
    bumpDraft();
    invalidate('已切换控件，原预览票据已失效，请重新预览。');
  });
  actionSelect.addEventListener('change', () => {
    bumpDraft();
    invalidate('已切换动作，原预览票据已失效，请重新预览。');
  });
  textInput.addEventListener('input', () => {
    bumpDraft();
    invalidate('草稿已修改，原预览票据已失效，请重新预览。');
  });
  instruction.addEventListener('input', () => {
    pendingVoiceDraft = false;
    bumpDraft();
    invalidate('指令文字已修改，原预览票据已失效，请重新预览。', {
      petMessage: '你修改了转写文字，旧票据已作废；改好后会自动或手动生成新预览，确认前绝不执行。',
    });
  });
  previewManual.addEventListener('click', () => {
    pendingVoiceDraft = false;
    void preview('manual');
  });
  previewNatural.addEventListener('click', () => {
    pendingVoiceDraft = false;
    void preview('natural');
  });
  applyButton.addEventListener('click', () => {
    pendingVoiceDraft = false;
    void applyPreview();
  });
  for (const button of modeButtons) {
    button.addEventListener('click', () => setMode(button.dataset.controlMode));
  }
  for (const button of stopButtons) button.addEventListener('click', () => void stopDesktop());
  petButton.addEventListener('click', () => {
    void (async () => {
      const op = petVisible ? 'hide' : 'show';
      try {
        await call('pet', { op });
        petVisible = op === 'show';
        petButton.textContent = petVisible ? '收起 Neral 娘' : '唤出 Neral 娘';
        petButton.setAttribute('aria-pressed', String(petVisible));
        setPetStatusOnly(petVisible ? '已唤出 Neral 娘。' : '已收起 Neral 娘。');
      } catch (failure) {
        showError(failure);
      }
    })();
  });

  voiceButton.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    voicePressed = true;
    try { voiceButton.setPointerCapture(event.pointerId); } catch { /* 合成事件无指针。 */ }
    void startVoice();
  });

  if (hasPilot) {
    pilotInput.addEventListener('input', () => {
      if (!pilotError.hidden) clearPilotError();
      if (pilotPane.dataset.phase === 'error' && !pilotRunning && !pilotStarting) {
        setPilotPhase('idle');
        setPilotStatus(defaultPilotStatus());
      }
      updatePilot();
    });
    pilotInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      void startPilot();
    });
    pilotStart.addEventListener('click', () => void startPilot());
    pilotStop.addEventListener('click', () => void stopPilot());
    bindPilotConfirmLock();
    bindPilotHotkeySwitch();
  }
  voiceButton.addEventListener('pointerup', (event) => {
    event.preventDefault();
    voicePressed = false;
    void finishVoice();
  });
  voiceButton.addEventListener('pointercancel', () => cancelVoice('录音已取消。'));
  voiceButton.addEventListener('lostpointercapture', () => {
    if (voiceActive) cancelVoice('录音已取消。');
  });
  voiceButton.addEventListener('keydown', (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (event.repeat) return;
    event.preventDefault();
    voicePressed = true;
    void startVoice();
  });
  voiceButton.addEventListener('keyup', (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    voicePressed = false;
    void finishVoice();
  });
  window.addEventListener('blur', () => cancelVoice('窗口失焦，录音已停止。'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelVoice('切换到其他页，录音已停止。');
  });

  const onPet = window.neralAgents && window.neralAgents.onPet;
  if (typeof onPet === 'function') {
    try {
      unwatchPet = onPet((intent) => {
        if (intent === 'desktop') {
          openPanel();
          setStatus('宠物请求：桌面操控。');
        } else if (intent === 'voice') {
          openPanel();
          setMode('natural');
          setStatus('宠物请求语音：按住“按住说话”开始。');
          setVoiceStatus('按住“按住说话”开始。');
          voiceButton.focus();
        } else if (intent === 'stop') {
          openPanel();
          void stopDesktop();
        }
      });
    } catch {
      unwatchPet = null;
    }
  }

  const onEvent = window.neralAgents && window.neralAgents.onEvent;
  if (typeof onEvent === 'function') {
    try {
      unwatchEvents = onEvent((event) => {
        if (!event || typeof event !== 'object') return;
        if (event.type === 'pilot' && hasPilot) handlePilotEvent(event);
        else if (event.type === 'voice-draft') handleVoiceDraftEvent(event);
        else if (event.type === 'swarm-state') syncPetMoodFromEvent(event.state);
      });
    } catch {
      unwatchEvents = null;
    }
  }

  window.addEventListener('pagehide', () => {
    cancelVoice('窗口关闭，录音已停止。');
    try { unwatchPet?.(); } catch { /* 忽略。 */ }
    try { unwatchEvents?.(); } catch { /* 忽略。 */ }
  });

  panel.dataset.controlActive = mode;
  setMode('manual');
  update();
  void refreshPilotStatus();
}
