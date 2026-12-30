'use strict';

// Freefall 0.4.0 的「大脑循环」（Neral 侧集成版）。
//
// 一轮 = 截屏 → 模型 → 动作行 → 执行 → 再截屏，直到模型说 done、stop 或到步数上限。
// 提示词与动作行文法统一用 pilot-prompt.cjs（上游 prompt.py / lines.rs 的翻译）；
// 执行器是 Pilot.exe：同一进程逐行 JSON，坐标是最近一次 capture 的图像像素，
// 由执行器自己按当次截图换算到屏幕，所以这里不做任何缩放。

const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildSystemPrompt, parseActionLines } = require('./pilot-prompt.cjs');

const BINARY = 'Pilot.exe';
const CALL_TIMEOUT_MS = 30_000;
const MAX_CAPTURE_EDGE = 1280;
const MAX_LINE_BYTES = 32 * 1024 * 1024; // 单行截图 base64 的上限
const WHEEL_DELTA = 120;
const SCROLL_PIXELS_PER_NOTCH = 100;

const NOT_CONFIGURED = '未配置模型 API';

// 上游按键名 → Pilot.exe 认识的名字（其余名字两边一致）。
const PILOT_KEYS = Object.freeze({
  cmd: 'win', rightcmd: 'win',
  option: 'alt', rightoption: 'alt',
  control: 'ctrl', rightcontrol: 'ctrl',
  forwarddelete: 'delete',
});

function pilotKeys(keys) {
  return keys.map((key) => PILOT_KEYS[key] || key).join('+');
}

// 上游 scroll 的 DY 是像素（大于 0 向下）；Windows 滚轮一格是 120，向上为正。
function wheelDelta(action) {
  const pixels = action.dy || action.dx || 0;
  if (!pixels) return 0;
  const notches = Math.trunc(pixels / SCROLL_PIXELS_PER_NOTCH) || Math.sign(pixels);
  return -notches * WHEEL_DELTA;
}

// 一句话说明这一步要做什么：事件里的 detail。输入只说字符数，不回显内容。
function describe(action) {
  const at = Number.isFinite(action.x) && Number.isFinite(action.y) ? `（${action.x}, ${action.y}）` : '';
  switch (action.action) {
    case 'move':
      return '移动鼠标到' + at;
    case 'click': {
      const button = action.button === 'middle' ? '中键' : '左键';
      const times = (action.count || 1) > 1 ? ` ${action.count} 次` : ' 一次';
      return button + '点击' + at + times;
    }
    case 'double_click':
      return '双击' + at;
    case 'right_click': {
      const times = (action.count || 1) > 1 ? ` ${action.count} 次` : ' 一次';
      return '右键点击' + at + times;
    }
    case 'drag':
      return `从（${action.x1}, ${action.y1}）拖到（${action.x2}, ${action.y2}）`;
    case 'scroll':
      return `在${at}滚动 ${action.dy || action.dx || 0} 像素`;
    case 'type':
      return `输入 ${[...action.text].length} 个字符`;
    case 'key':
      return '按键 ' + action.keys.join('+');
    default:
      return action.action;
  }
}

// 把一条动作翻成 Pilot.exe 的请求。坐标原样传递（图像像素）。
function toRequest(action) {
  switch (action.action) {
    case 'move':
      return { op: 'move', x: action.x, y: action.y };
    case 'click':
      return { op: 'click', x: action.x, y: action.y, button: action.button || 'left', count: action.count || 1 };
    case 'double_click':
      return { op: 'click', x: action.x, y: action.y, button: 'left', count: 2 };
    case 'right_click':
      return { op: 'click', x: action.x, y: action.y, button: 'right', count: action.count || 1 };
    case 'drag':
      return { op: 'drag', x: action.x1, y: action.y1, toX: action.x2, toY: action.y2 };
    case 'scroll':
      return { op: 'scroll', x: action.x, y: action.y, delta: wheelDelta(action) };
    case 'type':
      return { op: 'type', text: action.text };
    case 'key':
      return { op: 'key', keys: pilotKeys(action.keys) };
    default:
      return null;
  }
}

// 按 {baseUrl, apiKey, model} 构造 provider；缺任何一项都返回 null（不伪造）。
// baseUrl：OpenAI 兼容填到 /v1（请求 root + /chat/completions）；Anthropic 填站点根（请求 root + /v1/messages）。
function createProvider({ baseUrl, apiKey, model } = {}, fetchImpl = globalThis.fetch) {
  if (!baseUrl || !apiKey || !model) return null;
  const root = String(baseUrl).replace(/\/+$/, '');
  const anthropic = /anthropic/i.test(root) || /claude/i.test(model);

  async function complete({ system, prompt, image }) {
    if (anthropic) {
      const response = await fetchImpl(root + '/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1024,
          system,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              ...(image ? [{ type: 'image', source: { type: 'base64', media_type: image.mime, data: image.data } }] : []),
            ],
          }],
        }),
      });
      if (!response.ok) throw new Error('模型返回 ' + response.status);
      const data = await response.json();
      const part = Array.isArray(data.content) ? data.content.find((c) => c && c.type === 'text') : null;
      return part ? String(part.text || '') : '';
    }

    const response = await fetchImpl(root + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: image
              ? [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: 'data:' + image.mime + ';base64,' + image.data } },
              ]
              : prompt,
          },
        ],
      }),
    });
    if (!response.ok) throw new Error('模型返回 ' + response.status);
    const data = await response.json();
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    return choice && choice.message ? String(choice.message.content || '') : '';
  }

  // 端点元信息只留协议、主机、端口：授权文案要如实说明截图发给谁，
  // 但不能把路径、查询串或密钥带进界面。
  let endpoint = null;
  try {
    const url = new URL(root);
    endpoint = {
      protocol: url.protocol.replace(':', '') || 'https',
      host: url.hostname,
      port: url.port || (url.protocol === 'https:' ? '443' : '80'),
    };
  } catch {
    endpoint = null;
  }

  return { name: anthropic ? 'anthropic' : 'openai', model, endpoint, complete };
}

// 从环境变量构造默认 provider。
function envProvider(env = process.env, fetchImpl = globalThis.fetch) {
  return createProvider({
    baseUrl: env.NERAL_PILOT_BASE_URL,
    apiKey: env.NERAL_PILOT_API_KEY,
    model: env.NERAL_PILOT_MODEL,
  }, fetchImpl);
}

// 启动一个 Pilot.exe 进程并保持：逐行请求、逐行响应。
// 截图的缩放映射与停止状态都存在进程里，所以一次任务必须用同一个进程。
function openPilot(dir, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
  const child = spawn(path.join(dir, BINARY), [], {
    cwd: dir,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR || process.env.SystemRoot },
  });
  let buffer = Buffer.alloc(0);
  let failure = null;
  const waiters = [];
  const fail = (error) => {
    if (failure) return;
    failure = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  child.stdout.on('data', (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    let index;
    while ((index = buffer.indexOf(0x0a)) >= 0) {
      const line = buffer.subarray(0, index).toString('utf8').replace(/^\uFEFF/, '').trim();
      buffer = buffer.subarray(index + 1);
      if (!line) continue;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
    }
    if (buffer.length > MAX_LINE_BYTES) {
      try { child.kill(); } catch { /* 已退出 */ }
      fail(new Error('执行器输出过大'));
    }
  });
  child.on('error', (error) => fail(error));
  child.on('close', (code) => fail(new Error('执行器退出码 ' + code)));
  child.stdin.on('error', () => {});

  function send(payload) {
    return new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* 已退出 */ }
        fail(new Error('执行器超时'));
      }, timeoutMs);
      waiters.push({
        resolve: (line) => {
          clearTimeout(timer);
          try { resolve(JSON.parse(line)); } catch { reject(new Error('执行器输出无法解析')); }
        },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(JSON.stringify(payload) + '\n');
    });
  }
  function close() {
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    try { child.kill(); } catch { /* 已退出 */ }
  }
  return { send, close };
}

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

// 脱敏端点：只有协议、主机、端口、模型名。路径与密钥一律不进文案。
function endpointOf(model) {
  if (!model || typeof model !== 'object') return null;
  const base = model.endpoint || {};
  return {
    protocol: String(base.protocol || ''),
    host: String(base.host || ''),
    port: String(base.port || ''),
    model: String(model.model || ''),
    name: String(model.name || ''),
  };
}

// 配置指纹：授权时记下，之后每次调用模型前比对，防止中途被换掉。
function configFingerprint(endpoint) {
  if (!endpoint) return '';
  return [endpoint.protocol, endpoint.host, endpoint.port, endpoint.model, endpoint.name].join('|');
}

// 授权文案：必须在第一次截图与第一次模型调用之前展示，
// 并且把「截图发给谁、截多大范围、可能看到什么、怎么中断」说清楚。
function consentSummary(endpoint, steps) {
  const where = endpoint && endpoint.host
    ? `${endpoint.protocol || 'https'}://${endpoint.host}:${endpoint.port || '443'}`
    : '未知接收端';
  const model = endpoint && endpoint.model ? endpoint.model : '未指定';
  return [
    '智能模式：每一轮都会截取全屏，并发送给下面的模型服务。',
    `接收端：${where}，模型 ${model}`,
    '截图范围：全屏。画面里可能包含其他窗口、通知、聊天记录和输入框中的敏感内容。',
    `操作方式：模型给出动作后由本机逐步执行，最多 ${steps} 步；点「停止」可随时中断整次任务。`,
    '停止或拒绝之后不再截图，也不再调用模型。',
    '只有点「授权整次任务」之后才会截第一张图。',
  ].join('\n');
}

// 授权正文：用户必须有地方看到自己到底让它做什么，所以指令原文放在最前面，
// 再换行接机器可读的接收端与范围说明。
function consentText(instruction, endpoint, steps) {
  return '将在本机执行：' + String(instruction).trim() + '\n\n' + consentSummary(endpoint, steps);
}

function createPilot({ dir, confirm, emit, provider, config, maxSteps = 12, invoke } = {}) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) throw new TypeError('dir must be an absolute path');
  if (typeof confirm !== 'function') throw new TypeError('confirm required');
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new TypeError('maxSteps must be a positive integer');

  // provider 优先；其次 config（对象，或每次任务时调用的函数，用来实时复用主界面配置）；
  // 最后环境变量。函数每次运行都重新读，主界面改了 API 不需要重启。
  function resolveModel() {
    if (provider !== undefined) return provider;
    try {
      const raw = typeof config === 'function' ? config() : config;
      // 有显式配置就以它为准：不完整就视为未配置，不回退环境变量。
      if (raw) return createProvider(raw);
    } catch {
      // 读不到配置按未配置处理，不伪造。
    }
    return envProvider();
  }
  const steps = Math.min(maxSteps, 24);

  let running = false;
  let stopped = false;
  let disposed = false;
  let step = 0;
  let session = null;

  function state(name) {
    if (typeof emit !== 'function') return;
    try { emit(name); } catch { /* 监听方异常不影响执行 */ }
  }
  // 事件对象：window 转发给界面。状态字符串与事件对象并行发送，互不替代。
  function event(phase, extra) {
    if (typeof emit !== 'function') return;
    try { emit({ type: 'pilot', phase, step, ...(extra || {}) }); } catch { /* 监听方异常不影响执行 */ }
  }
  function fail(error) {
    state('blocked');
    event('error', { detail: error });
    return { ok: false, error };
  }

  async function capture(send) {
    const shot = await send({ op: 'capture', maxEdge: MAX_CAPTURE_EDGE });
    if (!shot || shot.ok !== true) throw new Error(String((shot && shot.error) || '截图失败'));
    if (!Number.isFinite(Number(shot.width)) || !Number.isFinite(Number(shot.height))) {
      throw new Error('截图缺少尺寸');
    }
    shot.width = Math.round(Number(shot.width));
    shot.height = Math.round(Number(shot.height));
    return shot;
  }

  async function run(instruction) {
    if (typeof instruction !== 'string' || !instruction.trim()) {
      return { ok: false, error: '请说一句要做的事' };
    }
    if (instruction.length > 500) return { ok: false, error: '指令不超过 500 字' };
    const model = resolveModel();
    if (!model || typeof model.complete !== 'function') {
      return { ok: false, error: NOT_CONFIGURED };
    }
    if (running) return { ok: false, error: '已有任务在运行，请先停止' };

    running = true;
    stopped = false;
    step = 0;
    const trail = [];

    try {
      event('start', { detail: instruction.trim() });

      // 智能模式：先授权，后截图。授权文案要说清接收端与截图范围，
      // 拒绝或 stop 时一发图、一次模型调用都不许发生。
      const endpoint = endpointOf(model);
      const locked = configFingerprint(endpoint);
      state('wait');
      let verdict = false;
      try {
        verdict = await confirm({ summary: consentText(instruction, endpoint, steps), title: '授权整次任务？' });
      } catch {
        verdict = false;
      }
      if (!verdict) { state('idle'); event('stopped', { detail: '已取消' }); return { ok: false, error: '已取消' }; }
      if (stopped) { state('idle'); event('stopped'); return { ok: false, error: '已停止' }; }

      let send;
      if (typeof invoke === 'function') {
        send = invoke;
      } else {
        session = openPilot(dir);
        send = session.send;
      }

      state('listen');
      let shot = await capture(send);
      event('screenshot', { detail: `${shot.width}x${shot.height}` });
      if (stopped) { state('idle'); event('stopped'); return { ok: false, error: '已停止' }; }

      // 防呆：模型看不到“已生效但无视觉反馈”的变化时会反复做同一件事。
      // 截图与上一步完全一致、或同一动作连续重复时，在提示里点明，让它换思路或收尾。
      let previousImage = null;
      let previousSignature = '';
      let repeats = 0;

      for (step = 1; step <= steps; step += 1) {
        if (stopped) break;

        const unchanged = previousImage !== null && shot.data === previousImage;
        const hints = [];
        if (unchanged) hints.push('这张截图与上一步操作前完全相同：上一步可能没有产生可见效果，或该控件本来就没有可见反馈。不要盲目重复；如果任务已经完成，输出 done 动作。');
        if (repeats >= 2) hints.push(`你已经连续 ${repeats} 次做了同样的动作，仍没有进展。请换一种做法（例如换位置、先聚焦再输入），或输出 done/stop。`);

        state('think');
        event('thinking');

        // 配置绑定：授权时锁定的接收端，每次调用模型前都要重新核对。
        // 变了就停，绝不把截图发到新地址上。
        if (configFingerprint(endpointOf(resolveModel())) !== locked) {
          return fail('模型配置在运行中发生了变化，已停止，未再发送截图');
        }

        let reply;
        try {
          reply = await model.complete({
            system: buildSystemPrompt({ width: shot.width, height: shot.height }),
            prompt: [
              '用户要求：' + instruction.trim(),
              '',
              '已执行步骤：' + (trail.length ? trail.join('；') : '无'),
              '',
              '这是当前截图。请只输出下一步的一行动作。',
              '同一个按钮或控件不要连续点击多次：点击后画面没有明显变化，先判断任务是否已完成，完成就输出 done；要再操作就换控件或换方法。',
              ...(hints.length ? ['', ...hints] : []),
            ].join('\n'),
            image: { mime: shot.mime || 'image/jpeg', data: shot.data },
            step: step - 1,
          });
        } catch (error) {
          // 模型失败不重试，直接停下。
          return fail('模型调用失败：' + String(error.message || error));
        }
        if (stopped) break;

        const actions = parseActionLines(String(reply == null ? '' : reply), { width: shot.width, height: shot.height });
        if (!Array.isArray(actions)) {
          return fail(`模型输出无法解析：${actions.error}（第 ${actions.line} 行）`);
        }
        if (actions.length === 0) return fail('模型没有给出动作');

        for (const action of actions) {
          if (stopped) break;
          if (action.action === 'done') {
            state('done');
            event('done', { detail: action.summary || '' });
            return { ok: true, done: true, summary: action.summary || '', steps: trail.length, trail };
          }
          if (action.action === 'stop') {
            return fail('模型已停止：' + (action.reason || '原因未说明'));
          }
          if (action.action === 'wait') {
            await sleep(action.ms);
            continue;
          }

          const request = toRequest(action);
          if (!request) return fail('不支持的动作：' + action.action);

          // 同一动作用 10 像素容差判重：坐标的个位数抖动不算新动作。
          const signature = action.action + ':' + [action.x, action.y, action.x1, action.y1, action.x2, action.y2]
            .map((value) => (Number.isFinite(value) ? Math.round(value / 10) : '-')).join(',')
            + ':' + (action.text ? action.text.length : '') + ':' + (action.keys ? action.keys.join('+') : '')
            + ':' + (action.count || 1);
          repeats = signature === previousSignature ? repeats + 1 : 0;
          previousSignature = signature;

          const label = describe(action);
          event('action', { action: action.action, detail: label });
          previousImage = shot.data;
          const result = await send(request);
          if (!result || result.ok !== true) {
            const reason = String((result && result.error) || '动作执行失败');
            state('blocked');
            event('result', { action: action.action, detail: reason });
            return { ok: false, error: reason };
          }
          event('result', { action: action.action, detail: 'ok' });
          trail.push(label);
        }

        if (stopped) break;
        // 执行完再截屏，给下一轮看最新画面。
        shot = await capture(send);
        event('screenshot', { detail: `${shot.width}x${shot.height}` });
      }

      if (stopped) {
        state('idle');
        event('stopped');
        return { ok: false, error: '已停止' };
      }
      return fail(`已达到 ${steps} 步上限，未完成`);
    } catch (error) {
      return fail('本机操作未完成：' + String(error.message || error));
    } finally {
      running = false;
      if (session) {
        try { session.close(); } catch { /* 已关闭 */ }
        session = null;
      }
    }
  }

  async function handle(req) {
    if (!req || typeof req !== 'object') return { ok: false, error: '请求无效' };
    if (disposed) return { ok: false, error: '已释放' };

    if (req.op === 'stop') {
      stopped = true;
      if (!running) state('idle');
      return { ok: true };
    }

    if (req.op === 'status') {
      const model = resolveModel();
      return {
        ok: true,
        state: running ? 'running' : 'idle',
        step,
        configured: Boolean(model && typeof model.complete === 'function'),
        maxSteps: steps,
      };
    }

    if (req.op === 'run') {
      return run(req.instruction);
    }

    return { ok: false, error: '未知操作' };
  }

  function dispose() {
    disposed = true;
    stopped = true;
    if (session) {
      try { session.close(); } catch { /* 已关闭 */ }
      session = null;
    }
    try { if (typeof invoke?.close === 'function') invoke.close(); } catch { /* 已关闭 */ }
    state('idle');
  }

  return { handle, dispose };
}

module.exports = {
  createPilot,
  openPilot,
  createProvider,
  envProvider,
  toRequest,
  pilotKeys,
  wheelDelta,
  describe,
  endpointOf,
  configFingerprint,
  consentSummary,
  consentText,
  NOT_CONFIGURED,
};
