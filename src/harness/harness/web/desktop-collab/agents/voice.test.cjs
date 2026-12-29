// voice.test.cjs：voice.cjs 封装层单元测试（不碰麦克风）。
// 真实 WAV 闭环（合成语音 -> Voice.exe 识别）由 native/voice-test.cjs 覆盖；
// 这里验证协议形状、错误路径与进程生命周期。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createVoice } = require('./voice.cjs');

const HERE = __dirname;
const NATIVE = path.join(HERE, 'native');

// Voice.exe 全局编译一次：csc 覆写要求文件无进程占用；测试间共享同一产物，
// 避免并发/顺序重编译互相锁死。
let built = false;
function buildFixture() {
  if (built) return;
  const exe = path.join(NATIVE, 'Voice.exe');
  if (!fs.existsSync(exe)) {
    const build = spawnSync(process.execPath, [path.join(NATIVE, 'build-voice.cjs')], { encoding: 'utf8' });
    if (build.status !== 0) throw new Error('build-voice failed:\n' + build.stdout + build.stderr);
  }
  built = true;
}

test('createVoice 参数校验', () => {
  assert.throws(() => createVoice({}), /dir required/);
  assert.throws(() => createVoice({ dir: 'relative' }), /dir required/);
  const missing = path.join(os.tmpdir(), 'no-voice-' + Date.now());
  fs.mkdirSync(missing, { recursive: true });
  assert.throws(() => createVoice({ dir: missing }), /voice_exe_missing/);
});

test('协议：未知 op / 坏请求拒绝，不碰子进程', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  assert.deepEqual(await api.voice(null), { ok: false, error: 'request_invalid' });
  assert.deepEqual(await api.voice([1]), { ok: false, error: 'request_invalid' });
  assert.deepEqual(await api.voice({ op: 'bogus' }), { ok: false, error: 'op_unknown' });
  assert.deepEqual(await api.voice({}), { ok: false, error: 'op_unknown' });
  api.dispose();
});

test('status/start/cancel 生命周期（mic:false 禁麦模式，自动化绝不打开麦克风）', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });

  const status0 = await api.voice({ op: 'status' });
  assert.equal(status0.ok, true);
  assert.equal(status0.listening, false);

  // start(mic:false)：Voice.exe 走 SetInputToNull，麦克风绝不打开；
  // 立即 cancel 结束（无输入立即收敛）。
  const start = await api.voice({ op: 'start', mic: false });
  assert.equal(start.ok, true);
  assert.equal(start.listening, true);

  const cancel = await api.voice({ op: 'cancel' });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.stopped, true);

  const status2 = await api.voice({ op: 'status' });
  assert.equal(status2.listening, false);

  // 未监听时 finish 应拒绝（不是 listening 且无结果）。
  const finish = await api.voice({ op: 'finish' });
  assert.equal(finish.ok, false);
  assert.equal(finish.error, 'not_listening');
  api.dispose();
});

test('handle(req) 是 voice(req) 的约定别名', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  assert.equal(typeof api.handle, 'function');
  const viaHandle = await api.handle({ op: 'status' });
  const viaVoice = await api.voice({ op: 'status' });
  assert.deepEqual(viaHandle, viaVoice);
  assert.equal(viaHandle.ok, true);
  assert.equal(typeof viaHandle.listening, 'boolean');
  const bad = await api.handle({ op: 'bogus' });
  assert.deepEqual(bad, { ok: false, error: 'op_unknown' });
  api.dispose();
});

test('dispose 后调用拒绝；子进程随 EOF 退出', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  const status = await api.voice({ op: 'status' });
  assert.equal(status.ok, true);
  api.dispose();
  const after = await api.voice({ op: 'status' });
  assert.equal(after.ok, false);
  assert.equal(after.error, 'disposed');
  // 给子进程 EOF 退出留时间（Windows 进程回收异步），避免后续测试锁 exe。
  await new Promise(r => setTimeout(r, 400));
});

test('recognizeWav 参数校验（不碰麦克风）', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  assert.deepEqual(await api.recognizeWav('relative.wav'), { ok: false, error: 'wav_path_invalid' });
  const nope = path.join(os.tmpdir(), 'missing-' + Date.now() + '.wav');
  assert.deepEqual(await api.recognizeWav(nope), { ok: false, error: 'wav_missing' });
  api.dispose();
});
