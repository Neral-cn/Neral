'use strict';
// 顶部悬浮球的渲染层：球 → 输入条；输入 / 按住说话 / 停止。
// 通过 overlay-preload 暴露的 neralOverlay 调主进程；本文件不直接碰 Electron。
const api = window.neralOverlay;
const ball = document.getElementById('ball');
const panel = document.getElementById('panel');
const root = document.getElementById('root');
const form = document.getElementById('form');
const prompt = document.getElementById('prompt');
const mic = document.getElementById('mic');
const go = document.getElementById('go');
const stop = document.getElementById('stop');
const status = document.getElementById('status');

let expanded = false;
let running = false;
let recording = false;
let ignored = null;
let pointer = null;

function call(action, payload) {
  if (!api || typeof api.action !== 'function') return Promise.resolve({ ok: false, error: '本机接口不可用' });
  return api.action(action, payload).catch((error) => ({ ok: false, error: error && error.message ? error.message : String(error) }));
}

// 只有球（收起）或输入条（展开）拦截鼠标，其余透明区域点击穿透。
function interactiveAt(x, y) {
  const targets = expanded ? [form] : [ball];
  return targets.some((element) => {
    const rect = element.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  });
}
function syncIgnore() {
  if (!pointer) return;
  const next = !interactiveAt(pointer.x, pointer.y);
  if (next === ignored) return;
  ignored = next;
  void call('ignore', next);
}

function setStatus(text, tone) {
  if (!text) { status.hidden = true; status.textContent = ''; status.dataset.tone = ''; return; }
  status.hidden = false;
  status.textContent = text;
  status.dataset.tone = tone || '';
}

function expand() {
  if (expanded) return;
  expanded = true;
  root.dataset.open = 'true';
  panel.hidden = false;
  syncIgnore();
  prompt.focus();
}

function collapse() {
  if (!expanded || running) return;
  expanded = false;
  root.dataset.open = 'false';
  panel.hidden = true;
  setStatus('');
  pointer = null;
  ignored = true;
  void call('ignore', true);
}

function setRunning(value) {
  running = Boolean(value);
  root.dataset.state = running ? 'running' : 'idle';
  go.hidden = running;
  stop.hidden = !running;
  mic.disabled = running;
  prompt.disabled = running;
}

// 手动智能模式：只有明确在输入框里输入文字并提交（回车 / 箭头按钮）才走这里，仍会先弹整次任务授权。
async function run(text) {
  const instruction = String(text || '').trim();
  if (!instruction) { setStatus('请先输入要做什么', 'error'); prompt.focus(); return; }
  setRunning(true);
  setStatus('准备…');
  const result = await call('run', instruction);
  setRunning(false);
  if (!result || result.ok !== true) {
    const message = String((result && result.error) || '未完成');
    setStatus(message, message === '已取消' || message === '已停止' ? '' : 'error');
    prompt.focus();
    return;
  }
  setStatus(result.summary ? '完成：' + result.summary : '完成');
  prompt.value = '';
}

ball.addEventListener('click', () => expand());
form.addEventListener('submit', (event) => { event.preventDefault(); if (!running) void run(prompt.value); });
function resetLocal() {
  recording = false;
  mic.dataset.listening = 'false';
  setRunning(false);
}
async function stopEverything() {
  setStatus('正在停止…');
  resetLocal();
  await call('stop');
}
stop.addEventListener('click', () => { void stopEverything(); });
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (running || recording) { event.preventDefault(); void stopEverything(); return; }
  if (expanded) { event.preventDefault(); collapse(); }
});
window.addEventListener('blur', () => { if (!running) collapse(); });
window.addEventListener('pointermove', (event) => {
  pointer = { x: event.clientX, y: event.clientY };
  syncIgnore();
});
window.addEventListener('pointerleave', () => {
  pointer = null;
  ignored = true;
  void call('ignore', true);
});

// 按住说话：按下开始，松开结束；转写结果只送工作台本地预览，绝不自动启动 pilot。
function startVoice() {
  if (recording || running) return;
  recording = true;
  mic.dataset.listening = 'true';
  setStatus('在听…松开后转写进草稿');
  void call('voice-start').then((result) => {
    if (result && result.ok) return;
    recording = false;
    mic.dataset.listening = 'false';
    setStatus(String((result && result.error) || '语音暂不可用'), 'error');
  });
}
async function finishVoice() {
  if (!recording) return;
  recording = false;
  mic.dataset.listening = 'false';
  const result = await call('voice-finish');
  if (result && result.cancelled) { setStatus('已停止'); return; }
  const text = result && result.ok ? String(result.text || '').trim() : '';
  if (!text) { setStatus((result && result.error) || '没听清，再试一次', 'error'); return; }
  if (result && result.routed === 'draft') return; // 草稿已由主进程 overlay-draft 事件填入并设状态
  setStatus('语音转写未送达悬浮球', 'error');
}
mic.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  try { mic.setPointerCapture(event.pointerId); } catch { /* 捕获失败仍可按住 */ }
  startVoice();
});
mic.addEventListener('pointerup', () => { void finishVoice(); });
mic.addEventListener('pointercancel', () => { void finishVoice(); });

if (api && typeof api.onEvent === 'function') {
  api.onEvent((event) => {
    if (!event || typeof event !== 'object') return;
    // 运行态只能由真实停止或 pilot 终态改变；入口/草稿事件绝不收起停止按钮。
    if (event.type === 'overlay-focus') {
      if (running) { stop.focus(); return; }
      recording = false;
      mic.dataset.listening = 'false';
      if (!expanded) expand(); else prompt.focus();
      return;
    }
    if (event.type === 'overlay-draft') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (running) { setStatus('任务运行中，请先停止或等当前任务结束'); stop.focus(); return; }
      recording = false;
      mic.dataset.listening = 'false';
      if (!expanded) expand();
      if (text) prompt.value = text;
      try { prompt.focus(); prompt.setSelectionRange(prompt.value.length, prompt.value.length); } catch { /* 忽略 */ }
      if (event.error) setStatus(String(event.error), 'error');
      else if (text) setStatus('语音草稿已填入，修改后回车执行');
      return;
    }
    if (event.type !== 'pilot') return;
    switch (event.phase) {
      case 'start': setStatus('开始：' + String(event.detail || '')); break;
      case 'thinking': setStatus('正在看屏幕…'); break;
      case 'action': setStatus('第 ' + event.step + ' 步：' + String(event.detail || '')); break;
      case 'done': setStatus('完成：' + String(event.detail || '')); break;
      case 'error': setStatus('出错：' + String(event.detail || ''), 'error'); break;
      case 'stopped': resetLocal(); setStatus('已停止'); break;
      default: break;
    }
  });
}

ignored = true;
void call('ignore', true);
