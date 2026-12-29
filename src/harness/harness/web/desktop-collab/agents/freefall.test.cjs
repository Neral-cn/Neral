'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createFreefall, ENDPOINT, PROTOCOL, CLIENT_NAME } = require('./freefall.cjs');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

// 假窗口刻意复刻真实约束：没 show() 就不能获得焦点，失焦后滚轮不再生效。
function fakeWindow(options = {}) {
  const listeners = new Map();
  const sent = [];
  const order = [];
  let shown = false;
  let focused = false;
  let destroyed = false;
  let scrollY = 0;
  let readyCalls = 0;
  const win = {
    on(event, handler) { listeners.set(event, [...(listeners.get(event) || []), handler]); },
    removeListener(event, handler) {
      listeners.set(event, (listeners.get(event) || []).filter(item => item !== handler));
    },
    emit(event) { for (const handler of listeners.get(event) || []) handler(); },
    show() { shown = true; order.push('show'); },
    focus() { focused = shown; order.push('focus'); },
    blur() { focused = false; win.emit('blur'); },
    isDestroyed() { return destroyed; },
    destroy() { destroyed = true; },
    webContents: {
      focus() { order.push('content-focus'); },
      async executeJavaScript(code) {
        if (code.includes('readyState')) {
          readyCalls += 1;
          if (options.readyAfter !== undefined) return readyCalls > options.readyAfter;
          return options.ready !== false;
        }
        if (code.includes('requestAnimationFrame')) return true;
        return scrollY;
      },
      sendInputEvent(event) {
        sent.push(event);
        if (event.type === 'mouseWheel' && focused && !options.ignoreWheel) {
          scrollY += Math.abs(event.deltaY);
        }
        options.onInject?.(win, event);
      },
    },
  };
  return {
    win,
    sent,
    order,
    wheel: () => sent.filter(event => event.type === 'mouseWheel'),
    scroll: () => scrollY,
    destroyed: () => destroyed,
  };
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
    message(payload) { this.onmessage?.({ data: JSON.stringify(payload) }); }
    fail() { this.onerror?.(); }
  }
  FakeSocket.created = created;
  return FakeSocket;
}

const sessionCreated = (extra = {}) => ({
  type: 'session.created', id: 'b1', session: 's1', ts: 1,
  data: { session: 's1', brain: '0.4.0', provider: 'demo', ...extra },
});

function baseOptions(extra = {}) {
  return {
    platform: 'win32',
    env: {},
    timeoutMs: 50,
    probePort: async () => false,
    sleep: async () => {},
    createWindow: () => fakeWindow().win,
    ...extra,
  };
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
});

test('status 端口可达时只声明可达，不冒充已授权', async () => {
  const ff = createFreefall(baseOptions({ WebSocketImpl: fakeSocket(), probePort: async () => true }));
  const value = await ff.status();
  assert.equal(value.available, true);
  assert.equal(value.running, false);
  assert.ok(value.detail.includes(ENDPOINT));
  assert.match(value.detail, /只表示端口可达/);
});

test('专用窗口自检：先 show 再聚焦，滚动自己的窗口，结束即销毁', async () => {
  const window = fakeWindow();
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(value.running, false);
  assert.equal(value.available, false, '没有控制协议时不能声称已接通 Freefall');
  assert.equal(window.scroll() > 0, true, '确实滚动了专用窗口');
  assert.equal(window.wheel().length >= 1, true);
  assert.deepEqual([...new Set(window.order)], ['show', 'focus', 'content-focus'], '必须先显示再聚焦');
  assert.equal(window.destroyed(), true, '自检结束必须销毁专用窗口');
  assert.match(value.detail, /专用窗口滚动到/);
  assert.match(value.detail, /失焦后注入被拒绝/);
  assert.match(value.detail, /不自动安装/);
});

test('页面未进入可滚动状态时不注入，并如实说明', async () => {
  const window = fakeWindow({ ready: false });
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(window.sent.length, 0, '布局没准备好就不该注入');
  assert.match(value.detail, /未在限时内进入可滚动状态/);
  assert.deepEqual(window.order, [], '未就绪时不应显示窗口');
  assert.equal(window.destroyed(), true);
});

test('布局晚到也能滚动：按轮询等到可滚动后再注入', async () => {
  const window = fakeWindow({ readyAfter: 3 });
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(window.scroll() > 0, true);
  assert.match(value.detail, /专用窗口滚动到/);
});

test('滚轮不生效时多轮重试，仍不生效才判失败', async () => {
  const stuck = fakeWindow({ ignoreWheel: true });
  const failed = await createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => stuck.win })).test();
  assert.equal(stuck.wheel().length >= 2, true, '必须重试多轮');
  assert.match(failed.detail, /未滚动/);
  assert.equal(stuck.destroyed(), true);
});

test('窗口失焦撤销后拒绝注入，不换窗口重试', async () => {
  const window = fakeWindow({ onInject: () => {} });
  window.win.on('blur', () => {}); // 先挂一个空监听，确认不影响模块自己的撤销逻辑
  const ff = createFreefall(baseOptions({
    WebSocketImpl: null,
    createWindow: () => {
      const created = fakeWindow({ onInject: self => self.emit('blur') });
      return created.win;
    },
  }));
  const value = await ff.test();
  assert.equal(value.available, false);
  assert.match(value.detail, /失焦/);
});

test('滚动过程中失焦立即停止并判定失败', async () => {
  const window = fakeWindow({ onInject: (self, event) => { if (event.type === 'mouseWheel') self.emit('blur'); } });
  const ff = createFreefall(baseOptions({ WebSocketImpl: null, createWindow: () => window.win }));
  const value = await ff.test();
  assert.equal(window.wheel().length, 1);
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
  assert.equal((await ff.status()).available, true, '握手成功后的 status 才可为 true');
  await ff.stop();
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

test('运行中不假报 available，stop 未收尾前不开始新一轮', async () => {
  const Silent = fakeSocket();
  const ff = createFreefall(baseOptions({
    WebSocketImpl: Silent, timeoutMs: 300, probePort: async () => true, createWindow: () => fakeWindow().win,
  }));
  const first = ff.test();
  await tick();
  await tick();

  const during = await ff.status();
  assert.equal(during.running, true);
  assert.equal(during.available, false, '握手未完成时不能报 available:true');

  const stopped = ff.stop();
  const blocked = await ff.test();
  assert.equal(blocked.running, true, 'stop 未收尾时旧一轮仍算运行中');
  assert.equal(blocked.available, false);
  assert.match(blocked.detail, /已有自检在进行/);

  const settled = await stopped;
  assert.equal(settled.running, false);
  assert.equal(settled.available, false);
  assert.match(settled.detail, /已停止/);

  const aborted = await first;
  assert.equal(aborted.running, false);
  assert.match(aborted.detail, /中止/);

  const again = await ff.test();
  assert.equal(again.running, false, 'stop 完成后可以开始新一轮');
  assert.equal(Silent.created.length >= 2, true);
});

test('stop 关闭窗口与通道，可重复调用', async () => {
  const window = fakeWindow();
  const Silent = fakeSocket();
  const ff = createFreefall(baseOptions({
    WebSocketImpl: Silent, timeoutMs: 200, probePort: async () => true, createWindow: () => window.win,
  }));
  const running = ff.test();
  await new Promise(resolve => setTimeout(resolve, 260));
  await ff.stop();
  assert.equal(Silent.created[0].closed, true);
  await running;
  assert.equal(window.destroyed(), true, 'stop 之后不得留下专用窗口');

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
