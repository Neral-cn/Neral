'use strict';

// Freefall 0.4.0 的「大脑循环」参考实现（Neral 侧）。
//
// 一轮 = 截屏 → 模型 → 动作行 → 执行 → 再截屏，直到模型说 done 或到步数上限。
// 动作行文法照上游 clients/core/src/lines.rs 的 Windows 子集；
// 提示词结构照 src/freefall/brain/prompt.py：只许输出命令行、坐标是截图像素、左上原点。
//
// 不做的事：不伪造模型结果；未配置 API 就明确失败；不自动重试；不落盘、不外发。

const path = require('node:path');
const { spawn } = require('node:child_process');

const BINARY = 'Pilot.exe';
const CALL_TIMEOUT_MS = 30_000;
const MAX_CAPTURE_EDGE = 1280;
const MAX_TYPE_CHARS = 2000;
const MAX_WAIT_MS = 10_000;
const MAX_OUTPUT = 8 * 1024 * 1024; // 截图 base64 可能较大

const NOT_CONFIGURED = '未配置模型 API';

// 与上游一致的按键别名（取 Windows 常用部分）。
const KEY_ALIASES = {
  command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd',
  alt: 'option', opt: 'option',
  ctrl: 'control', ctl: 'control',
  enter: 'return', ret: 'return',
  esc: 'escape', bksp: 'backspace', del: 'forwarddelete',
  pgup: 'pageup', pgdn: 'pagedown', page_up: 'pageup', page_down: 'pagedown',
  arrowleft: 'left', arrowright: 'right', arrowup: 'up', arrowdown: 'down',
  spacebar: 'space', minus: '-', equal: '=', equals: '=',
  comma: ',', period: '.', slash: '/', backslash: '\\',
  semicolon: ';', quote: "'", backtick: '`', grave: '`', plus: '+',
};

// 动词别名，与上游 canonical() 一致。
const VERB_ALIASES = {
  doubleclick: 'double', double_click: 'double', dblclick: 'double',
  rightclick: 'click', right_click: 'click',
  mouse_move: 'move', hover: 'move',
  key: 'press', hotkey: 'press', keypress: 'press',
  sleep: 'wait', finish: 'done', write: 'type', typewrite: 'type',
};

function tokens(text) {
  return String(text).split(/[\s,]+/).filter(Boolean);
}

// 整数解析：允许小数，四舍五入；不接受科学计数法。
function int(tok) {
  if (tok == null) throw new Error('缺少数字');
  if (!/^-?\d+(?:\.\d+)?$/.test(tok)) throw new Error('不是数字：' + tok);
  return Math.round(Number(tok));
}

function keyName(key) {
  const lower = String(key).toLowerCase();
  return KEY_ALIASES[lower] || lower;
}

// cmd+shift+t / ctrl + t / cmd++（cmd 与 +）
function combo(rest) {
  if (!rest.includes('+')) {
    const first = tokens(rest)[0];
    if (!first) throw new Error('缺少按键');
    return [keyName(first)];
  }
  const text = String(rest).split(/\s+/).join('');
  const keys = text.split('+').map(keyName);
  if (text.endsWith('++')) {
    keys.length -= 2;
    keys.push('+');
  }
  if (keys.some((k) => !k)) throw new Error('组合键里有空键');
  return keys;
}

// 去掉包裹引号并处理 \\ \" \n \t 转义。
function unquote(value) {
  const text = String(value).trim();
  if (text.length < 2) throw new Error('缺少引号包裹的文本');
  const open = text[0];
  const close = open === '"' ? '"' : open === "'" ? "'" : null;
  if (!close || text[text.length - 1] !== close) throw new Error('文本必须用引号包裹');
  const body = text.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = body[i + 1];
    if (next == null) throw new Error('转义不完整');
    if (next === 'n') out += '\n';
    else if (next === 't') out += '\t';
    else if (next === '"' || next === "'" || next === '\\') out += next;
    else out += '\\' + next;
    i += 1;
  }
  if (out.length === 0) throw new Error('文本为空');
  if ([...out].length > MAX_TYPE_CHARS) throw new Error('文本过长');
  return out;
}

// 解析一行动作。返回 {ok:true, action} 或 {ok:false, error}。
function parseLine(line) {
  const text = String(line == null ? '' : line).trim().replace(/^[-*•]\s+/, '').replace(/^`+|`+$/g, '');
  if (!text) return { ok: false, error: '空行' };

  const head = text.match(/^([A-Za-z_]+)\b([\s\S]*)$/);
  if (!head) return { ok: false, error: '无法识别动词：' + text.slice(0, 40) };
  const rawVerb = head[1].toLowerCase();
  const verb = VERB_ALIASES[rawVerb] || rawVerb;
  const rest = head[2].replace(/^[:：]\s*/, '').trim();

  try {
    switch (verb) {
      case 'move': {
        const t = tokens(rest);
        return { ok: true, action: { type: 'move', x: int(t[0]), y: int(t[1]) } };
      }
      case 'click': {
        const right = rawVerb === 'rightclick' || rawVerb === 'right_click';
        const t = tokens(rest);
        const x = int(t[0]);
        const y = int(t[1]);
        let button = right ? 'right' : 'left';
        let count = 1;
        for (const tok of t.slice(2)) {
          const lower = tok.toLowerCase();
          if (lower === 'left' || lower === 'right' || lower === 'middle') button = lower;
          else if (/^x[1-3]$/.test(lower)) count = Number(lower.slice(1));
          else return { ok: false, error: '未知点击选项：' + tok };
        }
        return { ok: true, action: { type: 'click', x, y, button, count } };
      }
      case 'double': {
        const t = tokens(rest);
        return { ok: true, action: { type: 'double', x: int(t[0]), y: int(t[1]) } };
      }
      case 'drag': {
        const t = tokens(rest);
        return {
          ok: true,
          action: { type: 'drag', x1: int(t[0]), y1: int(t[1]), x2: int(t[2]), y2: int(t[3]) },
        };
      }
      case 'scroll': {
        const t = tokens(rest);
        return {
          ok: true,
          action: { type: 'scroll', x: int(t[0]), y: int(t[1]), dx: int(t[2]), dy: int(t[3]) },
        };
      }
      case 'type': {
        return { ok: true, action: { type: 'type', text: unquote(rest) } };
      }
      case 'press': {
        return { ok: true, action: { type: 'key', keys: combo(rest) } };
      }
      case 'wait': {
        const ms = int(tokens(rest)[0]);
        if (ms < 0 || ms > MAX_WAIT_MS) return { ok: false, error: '等待时间超出范围' };
        return { ok: true, action: { type: 'wait', ms } };
      }
      case 'done': {
        const quoted = rest.startsWith('"') || rest.startsWith("'");
        let summary = '';
        if (quoted) {
          try { summary = unquote(rest); } catch { summary = ''; }
        }
        return { ok: true, action: { type: 'done', summary } };
      }
      default:
        return { ok: false, error: '未知动词：' + rawVerb };
    }
  } catch (error) {
    return { ok: false, error: String(error.message || error) };
  }
}

// 把模型输出切成动作序列；任何一行不合法就整批拒绝（不猜、不跳过）。
function parseActions(text) {
  const lines = String(text == null ? '' : text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('//'));
  if (lines.length === 0) return { ok: false, error: '模型没有给出动作' };
  const actions = [];
  for (const line of lines) {
    const parsed = parseLine(line);
    if (!parsed.ok) return { ok: false, error: parsed.error + '（' + line.slice(0, 60) + '）' };
    actions.push(parsed.action);
  }
  return { ok: true, actions };
}

// 截图缩放换算：模型按图像像素给坐标，执行器要屏幕像素。
function scalePoint(shot, x, y) {
  const screen = shot && shot.screen;
  if (!screen || typeof screen !== 'object') return { x, y };
  const sw = Number(screen.width);
  const sh = Number(screen.height);
  const iw = Number(shot.width);
  const ih = Number(shot.height);
  if (!(sw > 0 && sh > 0 && iw > 0 && ih > 0)) return { x, y };
  if (sw === iw && sh === ih) return { x, y };
  return {
    x: Math.round((x * sw) / iw),
    y: Math.round((y * sh) / ih),
  };
}

// 系统提示：照 prompt.py 的形状，强调只输出命令行、坐标是截图像素。
function systemPrompt() {
  return [
    '你是一个操作 Windows 电脑的智能体。用户说一句话，你看截图，然后输出命令行让它发生。',
    '',
    '只输出命令行：一行一条，不要解释、不要编号、不要 markdown、不要代码块。',
    '',
    '命令（坐标是截图像素，原点在左上）：',
    'move X Y',
    'click X Y [left|right|middle] [xN]',
    'double X Y',
    'drag X1 Y1 X2 Y2',
    'scroll X Y DX DY',
    'type "text"',
    'press KEY[+KEY]',
    'wait MS',
    'done "简要总结"',
    '',
    '规则：',
    '- 每一步只看当前截图，不要凭记忆猜位置。',
    '- 完成后输出 done。',
    '- 不确定时先截图观察，不要盲点。',
    '- 绝不输入密码、令牌等敏感内容。',
  ].join('\n');
}

// 从环境变量构造默认 provider；缺任何一项都返回 null（不伪造）。
function envProvider(env = process.env, fetchImpl = globalThis.fetch) {
  const base = env.NERAL_PILOT_BASE_URL;
  const apiKey = env.NERAL_PILOT_API_KEY;
  const model = env.NERAL_PILOT_MODEL;
  if (!base || !apiKey || !model) return null;
  const root = String(base).replace(/\/+$/, '');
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

  return { name: anthropic ? 'anthropic' : 'openai', model, complete };
}

// 调 Pilot.exe：一条 stdin JSON，读回一条 stdout JSON。
function invokePilot(dir, payload, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(dir, BINARY), [], {
      cwd: dir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR || process.env.SystemRoot },
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      reject(new Error('执行器超时'));
    }, timeoutMs);
    const chunks = [];
    let size = 0;
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        try { child.kill(); } catch { /* 已退出 */ }
        return;
      }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (size > MAX_OUTPUT) return reject(new Error('输出过大'));
      if (code !== 0) return reject(new Error('执行器退出码 ' + code));
      try {
        const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
        if (!text) throw new Error('空输出');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('执行器输出无法解析'));
      }
    });
    child.stdin.end(JSON.stringify(payload) + '\n');
  });
}

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

// 一句话说明这一步要做什么：每步确认框的文案，也是事件里的 detail。
// 坐标取换算后的屏幕像素；输入只说字符数，不回显内容。
function describe(action, request) {
  const at = request && Number.isFinite(request.x) && Number.isFinite(request.y)
    ? `（${request.x}, ${request.y}）`
    : '';
  switch (action.type) {
    case 'move':
      return '移动鼠标到' + at;
    case 'click': {
      const button = action.button === 'right' ? '右键' : action.button === 'middle' ? '中键' : '左键';
      const times = (action.count || 1) > 1 ? ` ${action.count} 次` : ' 一次';
      return button + '点击' + at + times;
    }
    case 'double':
      return '双击' + at;
    case 'drag':
      return '从' + at + `拖到（${request.toX}, ${request.toY}）`;
    case 'scroll': {
      const amount = request.delta > 0 ? `向下 ${request.delta}` : `向上 ${Math.abs(request.delta)}`;
      return '在' + at + '滚动' + amount;
    }
    case 'type':
      return `输入 ${[...action.text].length} 个字符`;
    case 'key':
      return '按键 ' + action.keys.join('+');
    default:
      return action.type;
  }
}

function createPilot({ dir, confirm, emit, provider, maxSteps = 12, invoke } = {}) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) throw new TypeError('dir must be an absolute path');
  if (typeof confirm !== 'function') throw new TypeError('confirm required');
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new TypeError('maxSteps must be a positive integer');

  const send = typeof invoke === 'function' ? invoke : (payload) => invokePilot(dir, payload);
  const model = provider === undefined ? envProvider() : provider;
  const steps = Math.min(maxSteps, 24);

  let running = false;
  let stopped = false;
  let disposed = false;

  function state(name) {
    if (typeof emit === 'function') {
      try { emit(name); } catch { /* 监听方异常不影响执行 */ }
    }
  }

  // 事件对象：window 转发给界面用。状态字符串与事件对象并行发送，互不替代。
  function event(phase, extra) {
    if (typeof emit !== 'function') return;
    try {
      emit({ type: 'pilot', phase, ...(extra || {}) });
    } catch { /* 监听方异常不影响执行 */ }
  }

  async function capture(maxEdge = MAX_CAPTURE_EDGE) {
    const shot = await send({ op: 'capture', maxEdge });
    if (!shot || shot.ok !== true) throw new Error(String((shot && shot.error) || '截图失败'));
    if (!Number.isFinite(Number(shot.width)) || !Number.isFinite(Number(shot.height))) {
      throw new Error('截图缺少尺寸');
    }
    return shot;
  }

  // 把一条动作翻成 Pilot.exe 的请求；坐标按最近一次截图换算到屏幕像素。
  function toRequest(action, shot) {
    switch (action.type) {
      case 'move': {
        const p = scalePoint(shot, action.x, action.y);
        return { op: 'move', x: p.x, y: p.y };
      }
      case 'click':
      case 'double': {
        const p = scalePoint(shot, action.x, action.y);
        return {
          op: 'click',
          x: p.x,
          y: p.y,
          button: action.button || 'left',
          count: action.type === 'double' ? 2 : (action.count || 1),
        };
      }
      case 'drag': {
        const from = scalePoint(shot, action.x1, action.y1);
        const to = scalePoint(shot, action.x2, action.y2);
        return { op: 'drag', x: from.x, y: from.y, toX: to.x, toY: to.y };
      }
      case 'scroll': {
        const p = scalePoint(shot, action.x, action.y);
        return { op: 'scroll', x: p.x, y: p.y, delta: action.dy || action.dx };
      }
      case 'type':
        return { op: 'type', text: action.text };
      case 'key':
        return { op: 'key', keys: action.keys };
      default:
        return null;
    }
  }

  async function run(instruction) {
    if (typeof instruction !== 'string' || !instruction.trim()) {
      return { ok: false, error: '请说一句要做的事' };
    }
    if (instruction.length > 500) return { ok: false, error: '指令不超过 500 字' };
    if (!model || typeof model.complete !== 'function') {
      return { ok: false, error: NOT_CONFIGURED };
    }
    if (running) return { ok: false, error: '已有任务在运行，请先停止' };

    running = true;
    stopped = false;
    const trail = [];
    const system = systemPrompt();

    try {
      state('listen');
      event('start', { step: 0, detail: instruction.trim() });
      let shot = await capture();
      event('screenshot', { step: 0, detail: `${shot.width}x${shot.height}` });
      if (stopped) { state('idle'); event('stopped', { step: 0 }); return { ok: false, error: '已停止' }; }

      for (let step = 0; step < steps; step += 1) {
        if (stopped) break;

        state('think');
        event('thinking', { step });
        let reply;
        try {
          reply = await model.complete({
            system,
            prompt: [
              '用户要求：' + instruction.trim(),
              '',
              '已执行步骤：' + (trail.length ? trail.join('；') : '无'),
              '',
              '这是当前截图。请给出下一步命令行。',
            ].join('\n'),
            image: { mime: shot.mime || 'image/png', data: shot.data },
            step,
          });
        } catch (error) {
          // 模型失败不重试，直接停下。
          state('blocked');
          event('error', { step, detail: '模型调用失败' });
          return { ok: false, error: '模型调用失败：' + String(error.message || error) };
        }
        if (stopped) break;

        const parsed = parseActions(reply);
        if (!parsed.ok) {
          state('blocked');
          event('error', { step, detail: '模型输出无法解析' });
          return { ok: false, error: '模型输出无法解析：' + parsed.error };
        }

        for (const action of parsed.actions) {
          if (stopped) break;
          if (action.type === 'done') {
            event('done', { step, detail: action.summary || '' });
            state('done');
            return { ok: true, done: true, summary: action.summary || '', steps: trail.length, trail };
          }
          if (action.type === 'wait') {
            await sleep(action.ms);
            continue;
          }

          const request = toRequest(action, shot);
          if (!request) {
            state('blocked');
            event('error', { step, detail: '不支持的动作：' + action.type });
            return { ok: false, error: '不支持的动作：' + action.type };
          }

          // 每一步都要确认：弹不弹窗由 window 决定，拒绝就停，不重试、不继续。
          state('wait');
          let verdict = false;
          try {
            verdict = await confirm({
              summary: describe(action, request),
              title: 'Neral Pilot',
            });
          } catch {
            verdict = false;
          }
          if (!verdict) {
            state('idle');
            event('stopped', { step, action: action.type, detail: '已取消' });
            return { ok: false, error: '已取消' };
          }
          if (stopped) break;

          event('action', { step, action: action.type, detail: describe(action, request) });
          const result = await send(request);
          if (!result || result.ok !== true) {
            state('blocked');
            event('error', { step, action: action.type, detail: String((result && result.error) || '动作执行失败') });
            return { ok: false, error: String((result && result.error) || '动作执行失败') };
          }
          event('result', { step, action: action.type });
          trail.push(action.type === 'type' ? 'type' : action.type);
        }

        if (stopped) break;
        // 执行完再截屏，给下一轮看最新画面。
        shot = await capture();
        event('screenshot', { step: step + 1, detail: `${shot.width}x${shot.height}` });
      }

      if (stopped) {
        state('idle');
        event('stopped', { detail: '已停止' });
        return { ok: false, error: '已停止' };
      }
      state('blocked');
      event('error', { detail: `已达到 ${steps} 步上限` });
      return { ok: false, error: `已达到 ${steps} 步上限，未完成` };
    } catch (error) {
      state('blocked');
      event('error', { detail: '本机操作未完成' });
      return { ok: false, error: '本机操作未完成：' + String(error.message || error) };
    } finally {
      running = false;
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
      return {
        ok: true,
        state: running ? 'running' : 'idle',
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
    try { if (typeof send.close === 'function') send.close(); } catch { /* 已关闭 */ }
    state('idle');
  }

  return { handle, dispose };
}

module.exports = {
  createPilot,
  parseLine,
  parseActions,
  scalePoint,
  describe,
  envProvider,
  systemPrompt,
  invokePilot,
  NOT_CONFIGURED,
  MAX_TYPE_CHARS,
  MAX_WAIT_MS,
};
