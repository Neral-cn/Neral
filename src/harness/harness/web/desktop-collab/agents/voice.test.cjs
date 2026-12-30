// voice.test.cjs：voice.cjs 封装层单元测试（不碰麦克风）。
// 真实 WAV 闭环（合成语音 -> Voice.exe 识别）由 native/voice-test.cjs 覆盖；
// 这里验证协议形状、中文错误文案、输入通道与进程生命周期。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createVoice, describeError, MESSAGES } = require('./voice.cjs');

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

// 失败响应约定：ok:false + 稳定机读码 + 中文可读 message。
function assertFailure(result, code) {
  assert.equal(result.ok, false);
  assert.equal(result.error, code);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length > 0, 'message 不能为空');
  assert.match(result.message, /[\u4e00-\u9fa5]/, 'message 必须是中文，便于用户改字：' + result.message);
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
  assertFailure(await api.voice(null), 'request_invalid');
  assertFailure(await api.voice([1]), 'request_invalid');
  assertFailure(await api.voice({ op: 'bogus' }), 'op_unknown');
  assertFailure(await api.voice({}), 'op_unknown');
  api.dispose();
});

test('中文文案：已覆盖全部机读码，未知码有兜底', () => {
  for (const code of Object.keys(MESSAGES)) {
    const text = describeError(code);
    assert.match(text, /[\u4e00-\u9fa5]/, code + ' 必须有中文说明');
  }
  assert.match(MESSAGES.low_confidence, /再说一次/);
  assert.match(MESSAGES.unmatched_command, /没听出要做什么/);
  assert.match(describeError('some_unknown_code'), /[\u4e00-\u9fa5]/);
});

test('status/start/cancel 生命周期（mic:false 禁麦模式，自动化绝不打开麦克风）', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });

  const status0 = await api.voice({ op: 'status' });
  assert.equal(status0.ok, true);
  assert.equal(status0.listening, false);
  assert.equal(status0.input, 'none', '初始输入通道必须是 none');

  // start(mic:false)：Voice.exe 走 SetInputToNull，麦克风绝不打开；
  // 立即 cancel 结束（无输入立即收敛）。
  const start = await api.voice({ op: 'start', mic: false });
  assert.equal(start.ok, true);
  assert.equal(start.listening, true);

  // 采样监听态：输入通道必须是 null，绝不是 mic。
  const during = await api.voice({ op: 'status' });
  assert.equal(during.listening, true);
  assert.notEqual(during.input, 'mic', '禁麦模式绝不允许进入 mic 输入通道');

  const cancel = await api.voice({ op: 'cancel' });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.stopped, true);

  const status2 = await api.voice({ op: 'status' });
  assert.equal(status2.listening, false);
  assert.notEqual(status2.input, 'mic');

  // 未监听时 finish 应拒绝（不是 listening 且无结果），并给中文说明。
  const finish = await api.voice({ op: 'finish' });
  assertFailure(finish, 'not_listening');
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
  assert.equal(typeof viaHandle.input, 'string');
  assertFailure(await api.handle({ op: 'bogus' }), 'op_unknown');
  api.dispose();
});

test('文法模式：默认 hybrid，可显式切 commands / dictation（mic:false 下不碰麦）', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  assert.equal((await api.voice({ op: 'status' })).grammar, 'hybrid', '默认必须是 hybrid');

  const startDictation = await api.voice({ op: 'start', mic: false, grammar: 'dictation' });
  assert.equal(startDictation.ok, true);
  const dictStatus = await api.voice({ op: 'status' });
  assert.equal(dictStatus.grammar, 'dictation');
  assert.notEqual(dictStatus.input, 'mic');
  await api.voice({ op: 'cancel' });

  const startCommands = await api.voice({ op: 'start', mic: false, grammar: 'commands' });
  assert.equal(startCommands.ok, true);
  const cmdStatus = await api.voice({ op: 'status' });
  assert.equal(cmdStatus.grammar, 'commands');
  assert.notEqual(cmdStatus.input, 'mic');
  await api.voice({ op: 'cancel' });

  // 未知值退化为默认 hybrid（不会留空或报错）。
  const startHybrid = await api.voice({ op: 'start', mic: false, grammar: 'bogus' });
  assert.equal(startHybrid.ok, true);
  assert.equal((await api.voice({ op: 'status' })).grammar, 'hybrid');
  await api.voice({ op: 'cancel' });
  api.dispose();
});

test('dispose 后调用拒绝；子进程随 EOF 退出', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  const status = await api.voice({ op: 'status' });
  assert.equal(status.ok, true);
  api.dispose();
  assertFailure(await api.voice({ op: 'status' }), 'disposed');
  // 给子进程 EOF 退出留时间（Windows 进程回收异步），避免后续测试锁 exe。
  await new Promise(r => setTimeout(r, 400));
});

test('recognizeWav 参数校验（不碰麦克风）', async () => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  assertFailure(await api.recognizeWav('relative.wav'), 'wav_path_invalid');
  const nope = path.join(os.tmpdir(), 'missing-' + Date.now() + '.wav');
  assertFailure(await api.recognizeWav(nope), 'wav_missing');
  // 参数校验失败不得拉起识别进程，输入通道保持 none。
  assert.equal((await api.voice({ op: 'status' })).input, 'none');
  api.dispose();
});

test('启动中取消会隔离旧进程，下一轮可以重新开始且结果只能取一次', async t => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  t.after(() => api.dispose());
  assert.deepEqual(await api.voice({ op: 'cancel' }), { ok: true, stopped: true });
  const starting = api.voice({ op: 'start', mic: false });
  assert.equal((await api.voice({ op: 'cancel' })).stopped, true);
  assertFailure(await starting, 'cancelled');
  assert.equal((await api.voice({ op: 'start', mic: false })).listening, true);
  assertFailure(await api.voice({ op: 'finish' }), 'no_speech');
  assertFailure(await api.voice({ op: 'finish' }), 'not_listening');
  assert.equal((await api.voice({ op: 'status' })).input, 'none');
  assert.equal((await api.voice({ op: 'cancel' })).stopped, true);
});

test('异常 mic 参数不能触发默认采集', async t => {
  buildFixture();
  const api = createVoice({ dir: NATIVE });
  t.after(() => api.dispose());
  assertFailure(await api.voice({ op: 'start', mic: 'false' }), 'request_invalid');
  assert.equal((await api.voice({ op: 'status' })).input, 'none');
});
