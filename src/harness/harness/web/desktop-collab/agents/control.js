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

    const hint = el('label', 'control-muted', '说一句话或直接打字，智能模式会截屏、思考并模拟鼠标键盘。');
    hint.htmlFor = 'control-pilot-instruction';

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
    confirm.checked = false;
    confirmToggle.append(confirm, el('span', '', '执行前确认'));
    options.append(confirmToggle, el('span', 'control-muted', '默认关闭：开启后每次任务开始前先问你一次；执行中按 Esc 两次或点“停止”即可中断。'));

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

    pane.append(hint, form, options, hotkeyOptions, status, error, list, empty);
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
    previewSteps, applyButton, statusLine, errorLine, petButton, summaryLine].every(Boolean)) {
    return;
  }

  let busy = false;
  let stopping = false;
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

  function showError(failure) {
    errorLine.textContent = failure && failure.message ? failure.message : String(failure || '操作失败');
    errorLine.hidden = false;
    setStatus('');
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

  function selectedControl() {
    return controls.find((control) => control.key === keySelect.value) || null;
  }

  function update() {
    const hasTarget = Boolean(target.value);
    const hasControls = controls.length > 0;
    const action = actionSelect.value;
    listButton.disabled = busy;
    target.disabled = busy;
    inspectButton.disabled = busy || !hasTarget;
    keySelect.disabled = busy || !hasControls;
    actionSelect.disabled = busy || !hasControls;
    textInput.disabled = busy || !hasControls;
    instruction.disabled = busy;
    previewManual.disabled = busy || !hasTarget || !keySelect.value || !action;
    previewNatural.disabled = busy || !hasTarget || !instruction.value.trim();
    applyButton.disabled = busy || !ticket;
    voiceButton.disabled = busy;
    voiceButton.classList.toggle('is-recording', voiceActive);
    voiceButton.setAttribute('aria-pressed', String(voiceActive));
    for (const button of modeButtons) button.disabled = busy;
    for (const button of controlsBox.querySelectorAll('button')) button.disabled = busy;
    for (const button of stopButtons) button.disabled = stopping;
    petButton.disabled = busy;
    summaryLine.textContent = hasTarget
      ? (target.options[target.selectedIndex]?.textContent || '已选择窗口')
      : '选择窗口，查看可操作控件；预览并确认后才会执行。';
    if (hasPilot) updatePilot();
  }

  function invalidate(message) {
    ticket = null;
    previewSummary.textContent = '';
    previewSteps.replaceChildren();
    previewBox.hidden = true;
    if (message) setStatus(message);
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
    if (busy) return;
    if (mode !== 'manual') setMode('manual');
    keySelect.value = key;
    syncActions();
    if ([...actionSelect.options].some((option) => option.value === action)) {
      actionSelect.value = action;
    }
    invalidate('已选择控件，请预览。');
  }

  async function inspectInto(id) {
    const result = await call('desktop', { op: 'inspect', id });
    controls = Array.isArray(result.controls)
      ? result.controls.filter((control) => control && typeof control.key === 'string' && control.key)
      : [];
    renderControls();
    populateControls();
    if (!controls.length) setStatus('该窗口没有可操作控件。');
    else setStatus(`已读取 ${controls.length} 个可操作控件。`);
  }

  async function loadTargets() {
    if (busy) return;
    setBusy(true);
    invalidate();
    clearError();
    controls = [];
    renderControls();
    populateControls();
    target.replaceChildren(placeholder('正在读取…'));
    setStatus('正在读取窗口…');
    try {
      const result = await call('desktop', { op: 'list' });
      const targets = Array.isArray(result.targets) ? result.targets : [];
      target.replaceChildren();
      for (const item of targets) {
        if (!item || typeof item.id !== 'string' || !item.id) continue;
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = typeof item.title === 'string' && item.title ? item.title : item.id;
        target.append(option);
      }
      if (!target.options.length) {
        target.append(placeholder('未找到已打开的窗口'));
        setStatus('没有可操控的窗口。');
        return;
      }
      target.selectedIndex = 0;
      await inspectInto(target.value);
    } catch (failure) {
      showError(failure);
      target.replaceChildren(placeholder('读取失败，请重试'));
      controls = [];
      renderControls();
      populateControls();
    } finally {
      setBusy(false);
    }
  }

  async function inspectTarget() {
    if (busy || !target.value) return;
    setBusy(true);
    invalidate();
    clearError();
    try {
      await inspectInto(target.value);
    } catch (failure) {
      showError(failure);
      controls = [];
      renderControls();
      populateControls();
    } finally {
      setBusy(false);
    }
  }

  function setBusy(value) {
    busy = value;
    update();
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

  async function preview(which) {
    if (busy) return;
    if (!target.value) {
      showError('请先选择目标窗口。');
      return;
    }
    cancelVoice('正在生成预览，录音已停止。');
    let payload;
    if (which === 'natural') {
      const text = instruction.value.trim();
      if (!text) {
        showError('请先输入或转写一句中文指令。');
        return;
      }
      payload = { op: 'preview', id: target.value, instruction: text };
    } else {
      const action = actionSelect.value;
      if (!keySelect.value || !action) {
        showError('请先选择控件和动作。');
        return;
      }
      if (TEXT_ACTIONS.has(action) && !textInput.value.trim()) {
        showError('请填写要输入或选择的文字。');
        return;
      }
      payload = { op: 'preview', id: target.value, key: keySelect.value, action };
      if (textInput.value.trim()) payload.text = textInput.value.trim();
    }
    setBusy(true);
    invalidate();
    clearError();
    setStatus('正在生成预览…');
    try {
      const result = await call('desktop', payload);
      if (typeof result.ticket !== 'string' || !result.ticket) throw new Error('预览未返回有效票据。');
      ticket = result.ticket;
      previewSummary.textContent = typeof result.summary === 'string' ? result.summary : '';
      renderSteps(result.steps);
      previewBox.hidden = false;
      setStatus('预览已生成，确认后才会执行。');
    } catch (failure) {
      ticket = null;
      showError(failure);
      previewBox.hidden = true;
      previewSummary.textContent = '';
      previewSteps.replaceChildren();
    } finally {
      setBusy(false);
    }
  }

  async function applyPreview() {
    if (busy || !ticket) return;
    setBusy(true);
    clearError();
    setStatus('正在执行并回读…');
    try {
      const result = await call('desktop', { op: 'apply', ticket });
      ticket = null;
      if (result.verified !== true) {
        showError('执行后回读未通过：' + (result.detail || '未知原因'));
      } else {
        setStatus('已执行并回读通过：' + (result.detail || '完成'));
      }
    } catch (failure) {
      ticket = null;
      showError(failure);
      previewBox.hidden = true;
      previewSummary.textContent = '';
      previewSteps.replaceChildren();
    } finally {
      setBusy(false);
    }
  }

  async function stopDesktop() {
    if (stopping) return;
    stopping = true;
    cancelVoice('停止桌面操控，录音已停止。');
    invalidate('正在停止…');
    clearError();
    update();
    if (hasPilot && (pilotRunning || pilotStarting)) await stopPilot();
    try {
      await call('desktop', { op: 'stop' });
      setStatus('已停止。');
      previewBox.hidden = true;
      previewSummary.textContent = '';
      previewSteps.replaceChildren();
      if (!panel.open) toast('已停止桌面操控。');
    } catch (failure) {
      if (panel.open) showError(failure);
      else toast(failure && failure.message ? failure.message : '停止失败');
    } finally {
      stopping = false;
      update();
    }
  }

  function setVoiceStatus(message) {
    voiceStatus.textContent = message ? String(message) : '';
  }

  async function startVoice() {
    if (busy || voiceActive || voiceBusy) return;
    const epoch = ++voiceEpoch;
    voiceBusy = true;
    update();
    setVoiceStatus('正在打开麦克风…');
    try {
      await call('voice', { op: 'start' });
      if (epoch !== voiceEpoch) return;
      voiceActive = true;
      setVoiceStatus('录音中…松开转写。');
      update();
      if (!voicePressed) await finishVoice(epoch);
    } catch (failure) {
      if (epoch === voiceEpoch) setVoiceStatus(failure && failure.message ? failure.message : '语音不可用。');
    } finally {
      voiceBusy = false;
      update();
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
      if (epoch !== voiceEpoch) return;
      const transcript = typeof result.text === 'string' ? result.text.trim() : '';
      if (!transcript) {
        setVoiceStatus('没有识别到文字。');
        return;
      }
      instruction.value = transcript;
      invalidate('已转写，请核对后预览。');
      setVoiceStatus('已转写，请预览。');
    } catch (failure) {
      if (epoch === voiceEpoch) setVoiceStatus(failure && failure.message ? failure.message : '识别失败。');
    } finally {
      voiceBusy = false;
      update();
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

  function openPanel() {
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
    if (!target.value) void loadTargets();
    else if (!controls.length) void inspectTarget();
    void refreshPilotStatus();
  }

  function closePanel() {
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
    pilotConfirm.disabled = pilotConfigBusy;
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
      if (typeof result.confirmEach === 'boolean') pilotConfirm.checked = result.confirmEach;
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

  function bindPilotSwitch(checkbox, field, onMessage, offMessage) {
    if (!checkbox) return;
    checkbox.addEventListener('change', () => {
      if (!hasPilot || pilotConfigBusy) return;
      const wanted = checkbox.checked;
      pilotConfigBusy = true;
      updatePilot();
      void (async () => {
        try {
          const result = await callPilot({ op: 'config', [field]: wanted });
          const actual = typeof result[field] === 'boolean' ? result[field] : wanted;
          checkbox.checked = actual;
          if (mode === 'smart' && panel.open && !pilotRunning && !pilotStarting) {
            setPilotStatus(actual ? onMessage : offMessage);
          }
        } catch (failure) {
          checkbox.checked = !wanted;
          showPilotError(failure);
        } finally {
          pilotConfigBusy = false;
          updatePilot();
        }
      })();
    });
  }

  entry.addEventListener('click', () => (panel.open ? closePanel() : openPanel()));
  if (closeButton) closeButton.addEventListener('click', closePanel);
  panel.addEventListener('close', () => {
    entry.setAttribute('aria-expanded', 'false');
    cancelVoice('面板已关闭，录音已停止。');
    invalidate();
    update();
  });
  listButton.addEventListener('click', () => void loadTargets());
  inspectButton.addEventListener('click', () => void inspectTarget());
  target.addEventListener('change', () => {
    cancelVoice('切换窗口，录音已停止。');
    invalidate('已切换窗口，请重新预览。');
    void inspectTarget();
  });
  keySelect.addEventListener('change', () => {
    syncActions();
    invalidate('已切换控件，请重新预览。');
  });
  actionSelect.addEventListener('change', () => invalidate('已切换动作，请重新预览。'));
  textInput.addEventListener('input', () => invalidate('草稿已变更，请重新预览。'));
  instruction.addEventListener('input', () => invalidate('草稿已变更，请重新预览。'));
  previewManual.addEventListener('click', () => void preview('manual'));
  previewNatural.addEventListener('click', () => void preview('natural'));
  applyButton.addEventListener('click', () => void applyPreview());
  for (const button of modeButtons) {
    button.addEventListener('click', () => setMode(button.dataset.controlMode));
  }
  for (const button of stopButtons) button.addEventListener('click', () => void stopDesktop());
  petButton.addEventListener('click', () => {
    if (busy) return;
    void (async () => {
      const op = petVisible ? 'hide' : 'show';
      try {
        await call('pet', { op });
        petVisible = op === 'show';
        petButton.textContent = petVisible ? '收起 Neral 娘' : '唤出 Neral 娘';
        petButton.setAttribute('aria-pressed', String(petVisible));
        setStatus(petVisible ? '已唤出 Neral 娘。' : '已收起 Neral 娘。');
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
    bindPilotSwitch(pilotConfirm, 'confirmEach',
      '执行前确认已开启：每次任务开始前先询问。',
      '执行前确认已关闭：任务会直接执行，可随时点“停止”。');
    bindPilotSwitch(pilotHotkey, 'hotkey',
      '全局语音热键已开启：Ctrl+Alt+Space 说话、Ctrl+Alt+Q 停止。',
      '全局语音热键已关闭。');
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
  if (typeof onEvent === 'function' && hasPilot) {
    try {
      unwatchEvents = onEvent((event) => {
        if (event && event.type === 'pilot') handlePilotEvent(event);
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
