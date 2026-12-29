'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const freefall = require('./freefall.cjs');

const { createFreefall, ENDPOINT, PROTOCOL, CLIENT_NAME } = freefall;

function fakeWindow(options = {}) {
  const listeners = new Map();
  const sent = [];
  let scrollY = 0;
  let destroyed = false;
  let focused = false;
  const win = {
    on(event, handler) { listeners.set(event, [...(listeners.get(event) || []), handler]); },
    removeListener(event, handler) {
      listeners.set(event, (listeners.get(event) || []).filter(item => item !== handler));
    },
    emit(event) { for (const handler of listeners.get(event) || []) handler(); },
    focus() { focused = true; options.onFocus?.(win); },
    blur() { focused = false; win.emit('blur'); },
    isDestroyed() { return destroyed; },
    destroy() { destroyed = true; },
    webContents: {
      async executeJavaScript(code) { return code.includes('readyState') ? 'complete' : scrollY; },
      sendInputEvent(event) {
        sent.push(event);
        if (focused) scrollY += Math.abs(event.deltaY);
        options.onInject?.(win, event);
      },
    },
  };
  return { win, sent, scroll: () => scrollY, destroyed: () => destroyed };
}

function fakeSocket(behaviour) {
  const created = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      created.push(this);
      // 构造后由微任务触发，此时本模块已挂好 onopen / onmessage 处理器。
      queueMicrotask(() => {
        this.onopen?.();
        behaviour?.(this);
      });
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.onclose?.(); }
    open() { this.onopen?.(); }
    message(payload) { this.onmessage?.({ data: JSON.stringify(payload) }); }
    fail() { this.onerror?.(); }
  }
  FakeSocket.created = created;
  return FakeSocket;
}

const sessionCreated = (extra = {}) => ({
  type: 'session.created', id: 'b1', session: 's1', ts: 1, data: { session: 's1', brain: '0.4.0', provider: 'demo', ...extra },
});

function baseOptions(extra = {}) {
  return { platform: 'win32', env: {}, timeoutMs: 50, probePort: async () => false, ...extra };
}

test('status 在运行时没有 WebSocket 时明确说明阻碍', async () => {
  const ff = createFreefall(baseOptions({ WebSocketImpl: null }));
  const value = await ff.status();
  assert.deepEqual(Object.keys(value).sort(), ['available', 'detail', 'running']);
  assert.equal(value.available, false);
  assert.equal(value.running, false);
  assert.match(value.detail, /WebSocket/);
});

test('status 在控制通道未监听时报告端口与安装情况，且不自动安装', async () => {
  const ff = createFreefall(baseOptions({ WebSocketImpl: fakeSocket() }));
  const value = await ff.status();
  assert.equal(value.available, false);
  assert.ok(value.detail.includes(ENDPOINT));
  assert.match(value.detail, /未检测到/);
  assert.match(value.detail, /预览版/);
  assert.match(value.detail, /不自动安装/);
  assert.match(value.detail, /未检测到 Freefall 安装目录/);
  assert.equal(fakeSocket().created.length, 0);
});

test('status 端口可达时只声明可达，不冒充已授权', async () => {
  const ff = createFreefall(baseOptions({ WebSocketImpl: fakeSocket(), probePort: async () => true }));
  const value = await ff.status();
  assert.equal(value.available, true);
  assert.equal(value.running, false);
  assert.ok(value.detail.includes(ENDPOINT));
  assert.match(value.detail, /只表示端口可达/);
});

test('专用窗口自检：只滚动自己的窗口，结束即销毁', async () => {
  const window = fakeWindow();
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(value.running, false);
  assert.equal(value.available, false, '没有控制协议时不能声称已接通 Freefall');
  assert.equal(window.scroll() > 0, true);
  assert.equal(window.sent.length, 1, '只有一次滚动；失焦后的注入在发送前就被拒绝');
  assert.equal(window.sent[0].type, 'mouseWheel');
  assert.equal(window.destroyed(), true, '自检结束必须销毁专用窗口');
  assert.match(value.detail, /专用窗口滚动到/);
  assert.match(value.detail, /失焦后注入被拒绝/);
  assert.match(value.detail, /不自动安装/);
});

test('窗口失焦撤销后拒绝注入，不换窗口重试', async () => {
  const window = fakeWindow({ onFocus: self => self.emit('blur') });
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(value.available, false);
  assert.equal(window.sent.length, 0, '失焦后不得再注入');
  assert.match(value.detail, /撤销/);
  assert.equal(window.destroyed(), true);
});

test('滚动过程中失焦立即停止并判定失败', async () => {
  const window = fakeWindow({ onInject: self => self.emit('blur') });
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(window.sent.length, 1);
  assert.match(value.detail, /失焦/);
});

test('真实协议握手：只发 session.create（dry-run），不发画面或任务', async () => {
  const Socket = fakeSocket(self => self.message(sessionCreated()));
  const ff = createFreefall(baseOptions({
    WebSocketImpl: Socket,
    probePort: async () => true,
    createWindow: () => fakeWindow().win,
  }));
  const value = await ff.test();
  assert.equal(value.available, true);
  assert.equal(value.running, false);
  assert.match(value.detail, /dry-run 握手/);
  assert.match(value.detail, /brain 0\.4\.0/);

  const socket = Socket.created[0];
  assert.equal(socket.url, ENDPOINT);
  assert.equal(socket.sent.length, 1, '握手后不再发送任何帧');
  const [frame] = socket.sent;
  assert.equal(frame.type, 'session.create');
  assert.equal(frame.data.mode, 'dry-run');
  assert.deepEqual(frame.data.modes, ['dry-run']);
  assert.equal(frame.data.platform, 'windows');
  assert.equal(frame.data.client, CLIENT_NAME);
  assert.equal(frame.data.capture, undefined, '不设置 capture，且从不发画面帧');
  assert.ok(PROTOCOL === 'v1');
  assert.equal(socket.closed, true, '握手后立即断开');
});

test('脑端拒绝或字段不符时不冒充接通', async () => {
  const refusing = fakeSocket(self => self.message({ type: 'error', data: { message: 'no model key' } }));
  const first = await createFreefall(baseOptions({
    WebSocketImpl: refusing, probePort: async () => true, createWindow: () => fakeWindow().win,
  })).test();
  assert.equal(first.available, false);
  assert.match(first.detail, /拒绝握手/);

  const malformed = fakeSocket(self => self.message({ type: 'session.created', data: { brain: '0.4.0' } }));
  const second = await createFreefall(baseOptions({
    WebSocketImpl: malformed, probePort: async () => true, createWindow: () => fakeWindow().win,
  })).test();
  assert.equal(second.available, false);
  assert.match(second.detail, /字段不符/);
});

test('握手超时不挂起，并说明原因', async () => {
  const Silent = fakeSocket();
  const ff = createFreefall(baseOptions({
    WebSocketImpl: Silent, timeoutMs: 30, probePort: async () => true, createWindow: () => fakeWindow().win,
  }));
  const value = await ff.test();
  assert.equal(value.available, false);
  assert.match(value.detail, /握手超时/);
  assert.equal(Silent.created[0].closed, true);
});

test('stop 中止进行中的自检并关闭通道，可重复调用', async () => {
  const Silent = fakeSocket();
  const ff = createFreefall(baseOptions({
    WebSocketImpl: Silent, timeoutMs: 200, probePort: async () => true, createWindow: () => fakeWindow().win,
  }));
  const running = ff.test();
  await new Promise(resolve => setTimeout(resolve, 10));
  const stopped = await ff.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.available, false);
  assert.match(stopped.detail, /已停止/);
  assert.equal(Silent.created[0].closed, true);

  const value = await running;
  assert.equal(value.running, false);
  assert.match(value.detail, /中止/);

  const again = await ff.stop();
  assert.equal(again.running, false);
  assert.equal((await ff.status()).running, false);
});

test('只注入自己的窗口：源码里没有系统级输入与安装命令', () => {
  const source = fs.readFileSync(path.join(__dirname, 'freefall.cjs'), 'utf8');
  for (const forbidden of [
    'child_process', 'spawn(', 'execFile', 'execSync', 'SendInput', 'robotjs',
    '@nut-tree', 'shell.open', 'powershell', 'msiexec', 'reg add',
  ]) {
    assert.equal(source.includes(forbidden), false, '不应出现 ' + forbidden);
  }
  assert.equal(source.split('sendInputEvent').length - 1, 1, '唯一的注入点');
  assert.match(source, /dry-run/);
  assert.match(source, /失焦|撤销/);
});

test('返回结构稳定：三个键与布尔类型', async () => {
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => null }));
  for (const value of [await ff.status(), await ff.test(), await ff.stop()]) {
    assert.deepEqual(Object.keys(value).sort(), ['available', 'detail', 'running']);
    assert.equal(typeof value.available, 'boolean');
    assert.equal(typeof value.running, 'boolean');
    assert.equal(typeof value.detail, 'string');
    assert.ok(value.detail.length > 0);
  }
});
