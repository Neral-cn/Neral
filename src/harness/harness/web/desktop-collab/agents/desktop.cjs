'use strict';

// 本机桌面执行器（Neral 侧）。负责调用 agents/native/Desktop.exe，并守住
// 预览令牌、系统确认、每步复核与 stop 这几道关。
//
// 约束：只走 stdin/stdout 一行 JSON，用绝对路径启动，过滤环境变量；
// 不自动重试，不落盘，不外发。真正的窗口操作在 Desktop.exe 里完成。

const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createPlanner, summarize } = require('./planner.cjs');

const BINARY = 'Desktop.exe';
const TIMEOUT_MS = 8000;
const MAX_OUTPUT = 256 * 1024;
const TICKET_MS = 60_000;
const MAX_STEPS = 8;

// 单次调用：一条 stdin JSON，读回一条 stdout JSON。
// 环境只留 SystemRoot/WINDIR，避免把用户的 Path、令牌、代理设置带进子进程。
function invoke(dir, payload, { timeoutMs = TIMEOUT_MS, onChild } = {}) {
  return new Promise((resolve, reject) => {
    const program = path.join(dir, BINARY);
    const child = spawn(program, [], {
      cwd: dir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR || process.env.SystemRoot,
      },
    });
    // 交回句柄，让上层 stop() 能真正终止子进程。
    if (typeof onChild === 'function') {
      try { onChild(child); } catch { /* 监听方异常不影响执行 */ }
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      reject(new Error('timeout'));
    }, timeoutMs);
    const chunks = [];
    let size = 0;
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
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
      if (size > MAX_OUTPUT) return reject(new Error('output'));
      if (code !== 0) return reject(new Error('exit'));
      try {
        const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
        if (!text) throw new Error('empty');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('runtime'));
      }
    });
    child.stdin.end(JSON.stringify(payload) + '\n');
  });
}

// 凭证与危险词的本地兜底检查。不依赖外部 guard.py 是否存在。
const SECRET_HINTS = [
  /密码|口令|私钥|密钥|令牌|验证码|信用卡|银行卡|身份证|护照号|社保号/,
  /password|passwd|secret|token|api[\s_-]?key|private[\s_-]?key|otp|cvv|ssn/i,
];
const DANGER_HINTS = [
  // 只拦「写入/点击」会造成的实际风险，不拦读取类描述。
  /格式化|删除全部|清空磁盘|注册表|计划任务|开机启动|关闭防火墙|卸载/,
  /rm\s+-rf|del\s+\/[sS]|format\s+[a-zA-Z]:|shutdown|reg\s+add|netsh|powershell\s+-enc/i,
];

function looksSensitive(text) {
  const value = String(text || '');
  return SECRET_HINTS.some((hint) => hint.test(value)) || DANGER_HINTS.some((hint) => hint.test(value));
}

function fail(error) {
  return { ok: false, error: String(error) };
}

function createDesktop({ dir, confirm, active, emit, invoke: invokeImpl, now: nowImpl } = {}) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) throw new TypeError('dir must be an absolute path');
  if (typeof confirm !== 'function') throw new TypeError('confirm required');
  if (typeof active !== 'function') throw new TypeError('active required');

  const planner = createPlanner();
  const clock = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const now = () => clock();
  // 单测注入用；正式调用不传，走真实 Desktop.exe。
  const send = typeof invokeImpl === 'function'
    ? invokeImpl
    : (payload) => invoke(dir, payload, { onChild: (child) => { running = child; } });

  let pending = null; // 待确认的预览：{ticket, id, title, steps, summary, expires}
  let running = null; // 正在执行的子进程，供 stop 终止
  let stopped = false;
  let generation = 0;
  let writing = false; // 并发闸门：同一时刻只允许一个写入流程

  // 失败一律 blocked，取消/停止一律 idle；所有提前返回都要带状态，
  // 否则界面会停在 wait/think，看起来仍在执行。
  function end(status, error) {
    state(status);
    return fail(error);
  }

  function state(name) {
    if (typeof emit === 'function') {
      try { emit(name); } catch { /* 监听方异常不影响执行 */ }
    }
  }

  function clearPending() {
    pending = null;
    generation += 1;
  }

  function alive(gen) {
    return gen === generation && !stopped && active();
  }

  async function call(payload) {
    let result;
    try {
      result = await send(payload);
    } finally {
      // 每次调用结束就松开句柄，避免 stop() 误杀已完成的进程。
      running = null;
    }
    if (!result || result.ok !== true) {
      throw new Error(String((result && result.error) || '执行器拒绝'));
    }
    return result;
  }

  // 目标必须仍存在，且 id/title/app 三项都与预览时一致。
  // 只比 id 不够：同名窗口换掉、或同一 id 换了程序，都得拒绝。
  async function verifyTarget(expect) {
    const list = await call({ op: 'list' });
    const targets = Array.isArray(list.targets) ? list.targets : [];
    const found = targets.find((item) => item.id === expect.id);
    if (!found) return false;
    if (found.title !== expect.title) return false;
    if ((found.app ?? null) !== (expect.app ?? null)) return false;
    return true;
  }

  // 读控件表；偶发读到空表时等 120ms 再读一次。
  // 空表既可能是窗口真的没有控件，也可能是 UIA 暂时读不到，重试能挡掉后者。
  async function inspectControls(id) {
    let last = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const inspected = await call({ op: 'inspect', id });
      const controls = Array.isArray(inspected.controls) ? inspected.controls : [];
      if (controls.length > 0) return controls;
      last = controls;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return last;
  }

  // 控件必须仍存在，且 key/name/role 与预览时一致、动作仍被支持。
  let lastControl = null;
  // 返回 null 表示控件仍可信；否则返回一句原因（调用方拼进「控件已变化」）。
  async function verifyControl(id, step) {
    lastControl = null;
    const controls = await inspectControls(id);
    const control = controls.find((item) => item.key === step.key);
    if (!control) return `控件不存在（key ${step.key}，当前 ${controls.length} 个控件）`;
    if (control.name !== step.name) return `名称已变（${step.name} → ${control.name}）`;
    if ((control.role ?? null) !== (step.role ?? null)) return '角色已变';
    const actions = Array.isArray(control.actions) ? control.actions : [];
    // 空动作表表示执行器未声明限制，按可用处理。
    if (actions.length > 0 && !actions.includes(step.action)) return '不再支持该动作';
    // 带方向的勾选：当前必须仍处于「需要翻转」的那一侧。
    // 若已经被改成目标态，说明界面在预览之后变过，不能再翻一次。
    if (step.expectedChecked != null) {
      if (typeof control.checked !== 'boolean') return '读不到勾选状态';
      if (control.checked === step.expectedChecked) return '勾选状态已变化';
    }
    lastControl = control;
    return null;
  }

  function normalizeSteps(id, controls, req) {
    // 手选：只走一步，动作与控件都点名。
    if (req.key != null || req.action != null) {
      const { key, action, text } = req;
      if (typeof key !== 'string' || !key) return fail('请选择控件');
      if (!['invoke', 'setValue', 'select', 'toggle', 'scrollUp', 'scrollDown'].includes(action)) {
        return fail('不支持的动作');
      }
      const control = controls.find((item) => item.key === key);
      if (!control) return fail('控件已变化，请重新查看窗口');
      const actions = Array.isArray(control.actions) ? control.actions : [];
      if (actions.length > 0 && !actions.includes(action)) return fail('该控件不支持这个动作');
      // role 记进内部步骤，用于执行前复核控件身份；不外露给前端。
      const step = { action, key, name: control.name, role: control.role ?? null };
      if (action === 'setValue') {
        const value = String(text == null ? '' : text);
        if (!value.trim()) return fail('请输入要写入的内容');
        if (value.length > 2000) return fail('内容过长');
        if (looksSensitive(value)) return fail('内容疑似包含密码、凭证或危险指令，已拒绝');
        step.text = value;
      }
      // 手选也可以带方向：true 勾选、false 取消勾选；不带就是切换。
      if (action === 'toggle' && typeof req.expectedChecked === 'boolean') {
        if (typeof control.checked !== 'boolean') {
          return fail('该控件读不到勾选状态，无法按方向执行；请改用切换');
        }
        if (control.checked === req.expectedChecked) {
          step.skip = true;
          step.reason = '已满足';
        } else {
          step.expectedChecked = req.expectedChecked;
        }
      }
      return { ok: true, steps: [step], summary: plannerSummary([step]) };
    }

    // 自然中文：交给 planner。
    const planned = planner.plan({ text: req.instruction, controls, target: id });
    if (!planned.ok) {
      return {
        ok: false,
        error: planned.error,
        ...(planned.ambiguous ? { ambiguous: planned.ambiguous } : {}),
      };
    }
    // planner 只认 key/name，这里补上 role 以便逐步复核。
    const steps = planned.steps.map((step) => {
      const control = controls.find((item) => item.key === step.key);
      return { ...step, role: control ? (control.role ?? null) : null };
    });
    return { ok: true, steps, summary: planned.summary };
  }

  function plannerSummary(steps) {
    // 复用 planner 的措辞：勾选类必须说清方向，不能一律写成「勾选」。
    return summarize(steps);
  }

  async function preview(req) {
    const id = req.id;
    if (typeof id !== 'string' || !id) return fail('请先选择窗口');
    state('think');

    const controls = await inspectControls(id);
    if (controls.length === 0) return fail('这个窗口没有可操作控件');

    const listed = await call({ op: 'list' });
    const target = (Array.isArray(listed.targets) ? listed.targets : []).find((item) => item.id === id);
    if (!target) return fail('目标窗口已变化，请重新选择');

    const normalized = normalizeSteps(id, controls, req);
    if (!normalized.ok) return normalized;
    if (normalized.steps.length > MAX_STEPS) return fail(`一次最多 ${MAX_STEPS} 步`);

    const ticket = randomUUID();
    pending = {
      ticket,
      id,
      title: target.title,
      app: target.app ?? null,
      steps: normalized.steps,
      summary: normalized.summary,
      expires: now() + TICKET_MS,
    };
    state('wait');
    return {
      ok: true,
      ticket,
      summary: normalized.summary,
      steps: normalized.steps.map((step) => ({
        action: step.action,
        key: step.key,
        name: step.name,
        ...(step.text != null ? { text: step.text } : {}),
      })),
    };
  }

  async function apply(req) {
    // 并发闸门：第二个写入流程直接拒绝，不排队、不重试。
    if (writing) return fail('已有执行在进行，请等待或先停止');
    const request = pending;
    if (!request || typeof req.ticket !== 'string' || req.ticket !== request.ticket) {
      return fail('请先预览再执行');
    }
    const gen = generation;
    // 令牌一次性：取走即作废，重复提交会被上面拦住。
    pending = null;

    if (now() >= request.expires) return end('blocked', '授权已过期，请重新预览');
    if (!alive(gen)) return end('idle', '已取消，请重新预览');

    writing = true;
    try {
      state('wait');
      let approved = false;
      try {
        approved = await confirm({ summary: request.summary, title: request.title });
      } catch {
        approved = false;
      }
      if (!approved) return end('idle', '已取消');
      // 系统确认是异步的，回来第一件事就是重判，期间可能已 stop 或过期。
      if (now() >= request.expires || !alive(gen)) return end('idle', '授权已失效，请重新预览');

      state('think');
      const results = [];
      const skipped = [];
      for (const step of request.steps) {
        if (!alive(gen)) return end('idle', '已停止');

        // 预览时已判定目标状态满足。
        if (step.skip) {
          // 没有方向的手选切换：沿用预览判定，直接跳过。
          if (step.expectedChecked == null) {
            skipped.push(step);
            continue;
          }
          // 有方向的勾选：多步指令里前一步可能已经改变了状态，按实时状态重判，
          // 仍然满足才跳过；需要翻转就回到正常流程执行。
          if (!await verifyTarget(request)) return end('blocked', '目标已变化，已停止');
          if (!alive(gen)) return end('idle', '已停止');
          const liveControls = await inspectControls(request.id);
          if (!alive(gen)) return end('idle', '已停止');
          const control = liveControls.find((item) => item.key === step.key);
          if (!control) return end('blocked', `控件已变化，已停止：控件不存在（key ${step.key}）`);
          if (control.name !== step.name) return end('blocked', '控件已变化，已停止：名称已变');
          if (typeof control.checked === 'boolean' && control.checked === step.expectedChecked) {
            skipped.push(step);
            continue;
          }
          step.skip = false;
        }

        // 每一动之前都重新确认目标与控件，任何一项变化就停下，
        // 绝不在已知发生变化的状态上继续执行。
        if (!await verifyTarget(request)) return end('blocked', '目标已变化，已停止');
        // 复核调用本身是异步的，返回后必须再看一眼是否已被 stop。
        if (!alive(gen)) return end('idle', '已停止');

        const changed = await verifyControl(request.id, step);
        if (changed) return end('blocked', '控件已变化，已停止：' + changed);
        // inspect 之后、写入之前再判一次：这一步是 stop 与写入之间唯一的缝。
        if (!alive(gen)) return end('idle', '已停止');
        if (now() >= request.expires) return end('blocked', '授权已过期，已停止');

        const payload = {
          op: 'apply',
          id: request.id,
          key: step.key,
          action: step.action,
          ...(step.text != null ? { text: step.text } : {}),
          // 执行器把 expectedChecked 当作「切换前置状态」校验（当前值必须等于它才翻），
          // 与 planner 的目标态语义相反；这里传刚刚复核读到的当前值，让执行器再核一次。
          ...(step.expectedChecked != null && lastControl && typeof lastControl.checked === 'boolean'
            ? { expectedChecked: lastControl.checked }
            : {}),
        };
        const result = await call(payload);
        results.push(result);
        if (result.verified !== true) {
          state('blocked');
          return fail(String(result.detail || '这一步未核实，已停止'));
        }
      }

      if (!alive(gen)) return end('idle', '已停止');
      state('done');
      const parts = [];
      if (results.length > 0) parts.push(`已完成 ${results.length} 步`);
      if (skipped.length > 0) parts.push(`跳过 ${skipped.length} 步（已是目标状态）`);
      return {
        ok: true,
        verified: true,
        detail: `${parts.join('，') || '无需执行'}：${request.summary}`,
      };
    } finally {
      writing = false;
      running = null;
    }
  }

  async function handle(req) {
    if (!req || typeof req !== 'object') return fail('请求无效');
    stopped = false;

    try {
      if (req.op === 'stop') {
        stopped = true;
        clearPending();
        if (running) {
          try { running.kill(); } catch { /* 已退出 */ }
          running = null;
        }
        state('idle');
        return { ok: true };
      }

      if (req.op === 'list') {
        state('listen');
        const result = await call({ op: 'list' });
        state('idle');
        return { ok: true, targets: Array.isArray(result.targets) ? result.targets : [] };
      }

      if (req.op === 'inspect') {
        if (typeof req.id !== 'string' || !req.id) return fail('请先选择窗口');
        state('listen');
        const result = await call({ op: 'inspect', id: req.id });
        state('idle');
        return { ok: true, controls: Array.isArray(result.controls) ? result.controls : [] };
      }

      if (req.op === 'preview') {
        if (!active()) return fail('请先回到工作台');
        return await preview(req);
      }

      if (req.op === 'apply') {
        if (!active()) return fail('请先回到工作台');
        return await apply(req);
      }

      return fail('未知操作');
    } catch (error) {
      state('blocked');
      const reason = error && error.message;
      if (reason === 'timeout') return fail('执行器超时，已停止，不会自动重试');
      return fail('本机操作未完成，请检查目标窗口与内置组件');
    }
  }

  function dispose() {
    stopped = true;
    clearPending();
    if (running) {
      try { running.kill(); } catch { /* 已退出 */ }
      running = null;
    }
    state('idle');
  }

  return { handle, dispose };
}

module.exports = {
  createDesktop,
  invoke,
  looksSensitive,
  BINARY,
  TICKET_MS,
  MAX_STEPS,
};
