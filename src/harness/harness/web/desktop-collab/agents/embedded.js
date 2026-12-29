// 内置离线 Freefall：只通过 window.neralAgents.embedded 读写。
// 不联网、不截屏、不读麦克风、不自动操作；用户刷新、预览、确认后才 apply。
const MAX_TEXT = 500;
const UNAVAILABLE = '本地窗口未提供内置操作接口';

export function initEmbedded() {
  const root = document.getElementById('embedded-freefall');
  if (!root || root.dataset.embeddedReady === 'true') return;
  root.dataset.embeddedReady = 'true';

  const byId = (id) => document.getElementById(id);
  const listButton = byId('embedded-list');
  const target = byId('target');
  const text = byId('text');
  const previewButton = byId('preview');
  const applyButton = byId('apply');
  const cancelButton = byId('embedded-cancel');
  const previewBox = byId('embedded-preview');
  const previewTitle = byId('embedded-preview-title');
  const previewText = byId('embedded-preview-text');
  const status = byId('embedded-status');
  const error = byId('embedded-error');
  if (![listButton, target, text, previewButton, applyButton, previewBox, previewTitle, previewText, status, error].every(Boolean)) {
    return;
  }
  const panel = document.getElementById('team-panel');
  const section = root.closest('.team-section');
  const contextActive = () => (!panel || panel.open) && (!section || section.hidden === false);

  let ticket = null;
  let busy = false;

  function embeddedApi() {
    const fn = window.neralAgents && window.neralAgents.embedded;
    if (typeof fn !== 'function') throw new Error(UNAVAILABLE);
    return fn;
  }

  function setStatus(message) {
    status.textContent = message ? String(message) : '';
  }

  function showError(message) {
    error.textContent = String(message || '操作失败');
    error.hidden = false;
    setStatus('');
  }

  function clearError() {
    error.textContent = '';
    error.hidden = true;
  }

  function placeholder(message, selected = true) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = message;
    option.disabled = true;
    option.selected = selected;
    return option;
  }

  function forgetPreview() {
    if(ticket) void window.neralAgents.embedded({op:'cancel'}).catch(()=>{});
    ticket = null;
    previewTitle.textContent = '';
    previewText.textContent = '';
    previewBox.hidden = true;
  }

  function invalidate(message) {
    forgetPreview();
    if (message) setStatus(message);
    update();
  }

  function update() {
    const draft = text.value.trim();
    const valid = Boolean(target.value) && draft.length > 0 && draft.length <= MAX_TEXT;
    listButton.disabled = busy;
    target.disabled = busy;
    text.disabled = busy;
    previewButton.disabled = busy || !valid;
    applyButton.disabled = busy || !ticket;
    if (cancelButton) cancelButton.disabled = busy || !ticket;
  }

  async function run(work) {
    if (busy) return;
    busy = true;
    clearError();
    update();
    try {
      await work();
    } catch (failure) {
      showError(failure && failure.message ? failure.message : '操作失败');
      forgetPreview();
    } finally {
      busy = false;
      update();
    }
  }

  async function loadTargets() {
    if (busy) return;
    invalidate();
    setStatus('正在读取已打开的空白记事本…');
    target.replaceChildren(placeholder('正在读取…'));
    await run(async () => {
      const result = await embeddedApi()({ op: 'list' });
      if (!result || result.ok !== true) throw new Error(result?.error || '读取记事本失败');
      if (!contextActive()) return;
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
        target.append(placeholder('未找到已打开的空白记事本'));
        setStatus('未找到已打开的空白记事本，请先打开一个后刷新。');
        return;
      }
      target.prepend(placeholder('请选择记事本窗口'));
      target.selectedIndex = 0;
      setStatus(`找到 ${target.options.length} 个目标，请选择后预览。`);
    });
  }

  async function preview() {
    if (busy || !target.value) return;
    const draft = text.value;
    if (!draft || draft.length > MAX_TEXT) {
      showError(`请输入 1 到 ${MAX_TEXT} 字的单行文字`);
      update();
      return;
    }
    await run(async () => {
      forgetPreview();
      setStatus('正在预览…');
      const result = await embeddedApi()({ op: 'preview', id: target.value, text: draft });
      if (!result || result.ok !== true) throw new Error(result?.error || '预览失败');
      if (!contextActive()) {
        forgetPreview();
        return;
      }
      if (typeof result.ticket !== 'string' || !result.ticket) throw new Error('预览未返回有效票据');
      ticket = result.ticket;
      previewTitle.textContent = typeof result.title === 'string' && result.title
        ? result.title
        : (target.options[target.selectedIndex]?.textContent || '');
      previewText.textContent = typeof result.text === 'string' ? result.text : draft;
      previewBox.hidden = false;
      setStatus('请核对目标与正文，再点击“确认写入”。');
    });
  }

  async function apply() {
    if (busy || !ticket) return;
    await run(async () => {
      setStatus('正在等待系统确认…');
      const result = await embeddedApi()({ op: 'apply', ticket });
      if (!result || result.ok !== true) throw new Error(result?.error || '写入失败');
      if (!contextActive()) {
        ticket = null;
        previewBox.hidden = true;
        return;
      }
      if (result.verified !== true) throw new Error('写入未通过系统校验');
      forgetPreview();
      text.value = '';
      setStatus('已写入并通过校验。');
    });
  }

  listButton.addEventListener('click', () => void loadTargets());
  target.addEventListener('change', () => invalidate('目标已变更，请重新预览。'));
  text.addEventListener('input', () => invalidate('草稿已变更，请重新预览。'));
  previewButton.addEventListener('click', () => void preview());
  applyButton.addEventListener('click', () => void apply());
  cancelButton?.addEventListener('click', () => {
    if (!busy) invalidate('预览已取消。');
  });

  if (panel) panel.addEventListener('close', () => {
    text.value = '';
    target.replaceChildren(placeholder('请刷新记事本'));
    invalidate('面板已关闭，预览已作废。');
  });
  if (section && typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (section.hidden) invalidate('已离开 Freefall 页，预览已作废。');
    }).observe(section, { attributes: true, attributeFilter: ['hidden'] });
  }

  update();
}
