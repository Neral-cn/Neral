// voice.cjs：Swarm 语音封装——离线中文按住说话（Voice.exe 子进程）。
//
// createVoice({dir})：dir 为运行时绝对目录（含 Voice.exe）。
// 返回 { voice(req), dispose() }，对接统一接口 window.neralAgents.voice：
//   {op:'start'}   -> {ok:true,listening:true}   立即返回，麦克风此刻才打开
//   {op:'finish'}  -> {ok:true,text,confidence}  用户松开后取转写
//   {op:'cancel'}  -> {ok:true,stopped:true}      取消并关麦
//   {op:'status'}  -> {ok:true,listening:bool}
// 失败 {ok:false,error}。
//
// 安全边界：
// - 只有显式 start 才开麦（用户按住说话的宿主语义）；finish/cancel/超时/退出关麦。
// - 不落盘、不联网（Voice.exe 为 System.Speech 桌面引擎，全离线）。
// - 低置信返回错误，绝不产出可自动执行的结果。
// - Voice.exe 崩溃/缺失：报错不重试拉起麦克风；dispose 保证子进程退出。
'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const OPS = new Set(['start', 'finish', 'cancel', 'status']);

function createVoice({ dir } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new TypeError('dir required (absolute)');
  const exe = path.join(dir, 'Voice.exe');
  if (!fs.existsSync(exe)) throw new Error('voice_exe_missing: ' + exe);

  let child = null;
  let pending = null;   // { resolve, reject, timer }
  let disposed = false;

  function ensureChild() {
    if (disposed) throw new Error('disposed');
    if (child && child.exitCode === null) return child;
    if (child) child = null; // 上一个已退出：允许 finish 语义前重新拉起
    child = spawn(exe, [], { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let value;
        try { value = JSON.parse(line); }
        catch { value = { ok: false, error: 'bad_response' }; }
        const waiter = pending;
        pending = null;
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(value);
        }
      }
    });
    const die = error => {
      const waiter = pending;
      pending = null;
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: false, error });
      }
      child = null;
    };
    child.on('error', () => die('voice_unreachable'));
    child.on('close', () => { if (child) die('voice_exited'); });
    return child;
  }

  // 发送一行请求并等待一行响应；30s 兜底（finish 自身有识别超时）。
  function request(line) {
    return new Promise(resolve => {
      let proc;
      try { proc = ensureChild(); }
      catch (error) { return resolve({ ok: false, error: error.message }); }
      if (pending) {
        // 串行协议：上一次请求未回（如长识别）时拒绝并发。
        return resolve({ ok: false, error: 'busy' });
      }
      const timer = setTimeout(() => {
        pending = null;
        resolve({ ok: false, error: 'voice_timeout' });
      }, 30000);
      pending = { resolve, timer };
      try { proc.stdin.write(line + '\n'); }
      catch (error) {
        pending = null;
        clearTimeout(timer);
        resolve({ ok: false, error: 'voice_write_failed' });
      }
    });
  }

  return {
    // 约定接口别名：统一入口 window.neralAgents.desktop(req) 风格下，
    // handle(req) 与 voice(req) 等价（语音通道）。
    handle(req) {
      return this.voice(req);
    },

    // window.neralAgents.voice(req) -> Promise<{ok,text?,error?}>
    async voice(req) {
      if (!req || typeof req !== 'object' || Array.isArray(req)) return { ok: false, error: 'request_invalid' };
      const { op } = req;
      if (typeof op !== 'string' || !OPS.has(op)) return { ok: false, error: 'op_unknown' };
      // mic:false 禁麦模式（测试）与 grammar:'commands' 指令词表透传给子进程；
      // 阈值固定在子进程内，调用方不可调低。
      return request(JSON.stringify({ op, mic: req.mic, grammar: req.grammar }));
    },

    // WAV 离线识别（测试路径）：不经 window.neralAgents 暴露给用户流程，
    // 供 voice.test.cjs / voice-test.cjs 用合成语音做闭环测试，不碰麦克风。
    async recognizeWav(wavPath, options = {}) {
      if (typeof wavPath !== 'string' || !path.isAbsolute(wavPath)) return { ok: false, error: 'wav_path_invalid' };
      if (!fs.existsSync(wavPath)) return { ok: false, error: 'wav_missing' };
      return request(JSON.stringify({ op: 'recognize', wav: wavPath, grammar: options.grammar }));
    },

    dispose() {
      disposed = true;
      const waiter = pending;
      pending = null;
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: false, error: 'disposed' });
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

module.exports = { createVoice, OPS };
