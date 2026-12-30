// voice.cjs：Swarm 语音封装——离线中文按住说话（Voice.exe 子进程）。
//
// createVoice({dir})：dir 为运行时绝对目录（含 Voice.exe）。
// 返回 { voice(req), dispose() }，对接统一接口 window.neralAgents.voice：
//   {op:'start'}   -> {ok:true,listening:true}   立即返回，麦克风此刻才打开
//   {op:'finish'}  -> {ok:true,text,confidence,source,executable,action?,object?,payload?}
//                    默认 hybrid（自由听写 + 受限指令并行）：
//                    - 文本永远可当听写用（source: 'dictation' | 'commands'）
//                    - executable:true 才代表抽出了桌面动作，宿主才可「预览→授权」
//                    - 抽不出动作时 executable:false，闲聊不会被提升成可执行指令
//   {op:'cancel'}  -> {ok:true,stopped:true}      取消并关麦
//   {op:'status'}  -> {ok:true,listening:bool,input:'none|mic|null|wav',grammar}
// 失败 {ok:false,error,message}：error 是稳定机读码（兼容旧调用），
// message 是中文可读说明（含"听到什么/置信度多少"），便于用户改字重说。
//
// 文法模式（start / recognizeWav 的 grammar 参数）：
// - 不传（默认 hybrid）：听写 + 受限指令并行，两条文法竞争，最高置信者胜出；
// - 'commands'：只留受限指令文法（严格通道，抽不出动作即拒绝）；
// - 'dictation'：只留听写（纯听写回归路径，不带任何意图）。
//
// 安全边界：
// - 只有显式 start 且未传 mic:false 才开麦；finish/cancel/超时/退出关麦。
// - 不落盘、不联网（Voice.exe 为 System.Speech 桌面引擎，全离线）。
// - 低置信返回错误（0.55 阈值固定，任何路径都不下调），绝不产出可执行结果；
//   即使置信度高，也只回报 action/object/payload，执行权在宿主授权环节。
// - Voice.exe 崩溃/缺失：报错不重试拉起麦克风；dispose 保证子进程退出。
'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const OPS = new Set(['start', 'finish', 'cancel', 'status']);

// 中文可读错误（与 native/Voice.cs 的文案保持一致；机读码不变）。
const MESSAGES = Object.freeze({
  request_invalid: '语音请求格式不对，请重试',
  op_unknown: '不认识的语音操作',
  busy: '上一条语音还在处理，请稍等再说',
  no_zh_recognizer: '未找到 Windows 中文语音识别器，请在语言设置中安装中文语音包',
  cancelled: '语音已取消',
  voice_timeout: '语音服务没有响应，请重试',
  voice_write_failed: '语音服务连接中断，请重试',
  voice_unreachable: '语音服务没有响应，请重试',
  voice_exited: '语音服务意外退出，请重试',
  bad_response: '语音服务返回了无法解析的结果，请重试',
  disposed: '语音服务已关闭，请重新打开',
  wav_path_invalid: '音频路径不合法（需要绝对路径）',
  wav_missing: '找不到要识别的音频文件',
  no_speech: '没有听到说话声，请按住说话键再说一次',
  not_listening: '现在没有在录音，请先按住说话键再松开',
  recognize_timeout: '识别超时，请靠近麦克风、说短一点再说一次',
  unmatched_command: '听到了声音，但没听出要做什么；可以说“暂停任务”“查看进度”这样的短句',
  low_confidence: '没听清，请再说一次',
});

function describeError(code) {
  return MESSAGES[code] || '语音识别失败，请再说一次';
}

// 补齐中文 message（子进程已带 message 时保留它，更具体）。
function withMessage(response) {
  if (!response || typeof response !== 'object') return response;
  if (response.ok === true || typeof response.message === 'string') return response;
  return { ...response, message: describeError(response.error) };
}

function fail(code, extra) {
  return { ok: false, error: code, message: describeError(code), ...(extra || {}) };
}

function createVoice({ dir } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new TypeError('dir required (absolute)');
  const exe = path.join(dir, 'Voice.exe');
  if (!fs.existsSync(exe)) throw new Error('voice_exe_missing: ' + exe);

  let child = null;
  let pending = null;   // { resolve, timer }
  let disposed = false;

  // 协议无请求编号。超时或中断时退掉旧进程，避免它的迟到响应被下一轮接收。
  function disconnect(proc, error) {
    if (!proc || child !== proc) return;
    child = null;
    const waiter = pending;
    pending = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(fail(error));
    }
    if (proc.exitCode === null && !proc.killed) proc.kill();
  }

  function ensureChild() {
    if (disposed) throw new Error('disposed');
    if (child && child.exitCode === null) return child;
    if (child) child = null; // 上一个已退出：允许 finish 语义前重新拉起
    const proc = child = spawn(exe, [], { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let buffer = '';
    child.stdout.on('data', chunk => {
      if (child !== proc) return;
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let value;
        try { value = JSON.parse(line); }
        catch { value = fail('bad_response'); }
        const waiter = pending;
        pending = null;
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(withMessage(value));
        }
      }
    });
    proc.on('error', () => disconnect(proc, 'voice_unreachable'));
    proc.once('close', () => disconnect(proc, 'voice_exited'));
    proc.stdin.on('error', () => disconnect(proc, 'voice_write_failed'));
    return proc;
  }

  // 发送一行请求并等待一行响应；30s 兜底（finish 自身有识别超时）。
  function request(line) {
    return new Promise(resolve => {
      if (pending) {
        // 串行协议：上一次请求未回（如长识别）时拒绝并发。
        return resolve(fail('busy'));
      }
      let proc;
      try { proc = ensureChild(); }
      catch (error) {
        const code = String(error.message || '').startsWith('disposed') ? 'disposed' : 'voice_unreachable';
        return resolve(fail(code));
      }
      const timer = setTimeout(() => disconnect(proc, 'voice_timeout'), 30000);
      pending = { resolve, timer };
      try { proc.stdin.write(line + '\n'); }
      catch (error) {
        disconnect(proc, 'voice_write_failed');
      }
    });
  }

  return {
    // 约定接口别名：统一入口 window.neralAgents.desktop(req) 风格下，
    // handle(req) 与 voice(req) 等价（语音通道）。
    handle(req) {
      return this.voice(req);
    },

    // window.neralAgents.voice(req) -> Promise<{ok,text?,error?,message?}>
    async voice(req) {
      if (!req || typeof req !== 'object' || Array.isArray(req)) return fail('request_invalid');
      const { op } = req;
      if (typeof op !== 'string' || !OPS.has(op)) return fail('op_unknown');
      if (op === 'cancel' && !disposed && (!child || pending)) {
        // start/finish 占用串行通道时也能立即关麦。空闲取消不启动子进程。
        disconnect(child, 'cancelled');
        return { ok: true, stopped: true };
      }
      // mic:false 禁麦模式（测试）与 grammar 模式透传给子进程：
      // 不传 = hybrid（听写 + 受限指令并行），'commands' = 纯指令，'dictation' = 纯听写。
      // 阈值固定在子进程内（0.55），调用方不可调低。
      return request(JSON.stringify({ op, mic: req.mic, grammar: req.grammar }));
    },

    // WAV 离线识别（测试路径）：不经 window.neralAgents 暴露给用户流程，
    // 供 voice.test.cjs / voice-test.cjs 用合成语音做闭环测试，不碰麦克风。
    // 默认同样走 hybrid；显式 {grammar:'dictation'} 可复现旧纯听写行为。
    async recognizeWav(wavPath, options = {}) {
      if (typeof wavPath !== 'string' || !path.isAbsolute(wavPath)) return fail('wav_path_invalid');
      if (!fs.existsSync(wavPath)) return fail('wav_missing');
      return request(JSON.stringify({ op: 'recognize', wav: wavPath, grammar: options.grammar }));
    },

    dispose() {
      disposed = true;
      const waiter = pending;
      pending = null;
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(fail('disposed'));
      }
      if (child && child.exitCode === null) {
        try { child.stdin.end(); } catch { /* stdin 已关 */ }
        // 给子进程 1.5s 自行退出（EOF 路径含关麦），否则强杀。
        const dying = child;
        setTimeout(() => {
          try { if (dying.exitCode === null) dying.kill(); } catch { /* 已退出 */ }
        }, 1500).unref?.();
      }
      child = null;
    },
  };
}

module.exports = { createVoice, OPS, describeError, MESSAGES };
