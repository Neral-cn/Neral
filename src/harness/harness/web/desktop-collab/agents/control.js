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

export function initControl() {
  const panel = document.getElementById('control-panel');
  if (!panel || panel.dataset.controlReady === 'true') return;
  panel.dataset.controlReady = 'true';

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
  let toastTimer = 0;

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
    if (next === mode) return;
    cancelVoice('切换操作方式，录音已停止。');
    mode = next;
    for (const button of modeButtons) {
      const active = button.dataset.controlMode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    }
    for (const pane of panes) pane.hidden = pane.dataset.controlPane !== mode;
    invalidate('已切换操作方式，请重新预览。');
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
  }

  function closePanel() {
    cancelVoice('面板已关闭，录音已停止。');
    invalidate();
    if (panel.open) panel.close();
    entry.setAttribute('aria-expanded', 'false');
    update();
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
    button.addEventListener('click', () => setMode(button.dataset.controlMode === 'natural' ? 'natural' : 'manual'));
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

  window.addEventListener('pagehide', () => {
    cancelVoice('窗口关闭，录音已停止。');
    try { unwatchPet?.(); } catch { /* 忽略。 */ }
  });

  setMode('manual');
  update();
}
