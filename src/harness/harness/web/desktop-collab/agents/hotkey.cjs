// hotkey.cjs：Freefall→C# 全局热键——Skydive 式闭环的「按住说话」入口。
//
// createHotkey({ onTalk, onStop, keys })：用 Electron globalShortcut 注册两个
// 全局快捷键：
//   - 说话（开始）：默认 'Control+Alt+Space'，触发 onTalk()
//   - 停止：默认 'Control+Alt+Q'，触发 onStop()
// keys 参数可覆盖：{ talk?: 'Control+Alt+Space', stop?: 'Control+Alt+Q' }。
//
// 返回 { ok, error?, dispose() }：
//   - 注册成功 {ok:true, dispose}
//   - 任一键注册失败 {ok:false, error}，已注册的键在返回前全部注销（不留半开）。
// dispose() 幂等注销全部。
//
// 不吞键：globalShortcut 是系统级拦截（这正是 Skydive 语义——在其他应用里
// 按下也要触发），注册期间该组合键不再传递给前台应用；dispose 后恢复。
// 这与桌宠的「不注册全局快捷键」原则不同：本模块只在用户显式开启语音
// 闭环时注册，退出/关闭必须 dispose。
// accelerator 格式由 Electron 定义（Control/Ctrl/CommandOrControl+Alt+Space 等），
// 本模块不额外发明格式；非法格式的失败原样经 {ok:false,error} 上报。
'use strict';

const DEFAULT_KEYS = Object.freeze({ talk: 'Control+Alt+Space', stop: 'Control+Alt+Q' });

function createHotkey({ onTalk, onStop, keys, globalShortcut } = {}) {
  if (typeof onTalk !== 'function') return { ok: false, error: 'onTalk_required' };
  if (typeof onStop !== 'function') return { ok: false, error: 'onStop_required' };
  const shortcut = globalShortcut; // 测试注入；运行时由接线方传 electron.remote/Main 的实例
  if (!shortcut || typeof shortcut.register !== 'function' || typeof shortcut.unregister !== 'function') {
    return { ok: false, error: 'globalShortcut_unavailable' };
  }
  if (keys !== undefined && (typeof keys !== 'object' || Array.isArray(keys))) {
    return { ok: false, error: 'keys_invalid' };
  }
  const merged = { ...DEFAULT_KEYS, ...(keys || {}) };
  if (typeof merged.talk !== 'string' || !merged.talk.trim() || typeof merged.stop !== 'string' || !merged.stop.trim()) {
    return { ok: false, error: 'keys_invalid' };
  }
  if (merged.talk === merged.stop) return { ok: false, error: 'keys_conflict' };

  // 逐个注册；失败时注销已成功的键（不留半开状态），返回错误。
  const registered = [];
  const tryRegister = (accelerator, handler, label) => {
    try {
      const ok = shortcut.register(accelerator, handler);
      // Electron register 失败抛异常；个别封装返回 false——都按失败处理。
      if (ok === false) throw new Error('register_returned_false');
    } catch (error) {
      for (const done of registered) {
        try { shortcut.unregister(done); } catch { /* 已失效 */ }
      }
      return { ok: false, error: 'register_failed:' + label + ':' + accelerator };
    }
    registered.push(accelerator);
    return null;
  };

  const talkFail = tryRegister(merged.talk, onTalk, 'talk');
  if (talkFail) return talkFail;
  const stopFail = tryRegister(merged.stop, onStop, 'stop');
  if (stopFail) return stopFail;

  let disposed = false;
  return {
    ok: true,
    keys: { ...merged },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const accelerator of registered) {
        try { shortcut.unregister(accelerator); } catch { /* 已失效 */ }
      }
      registered.length = 0;
    },
  };
}

module.exports = { createHotkey, DEFAULT_KEYS };
