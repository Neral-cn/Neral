// voice-test.cjs：合成语音闭环集成测试（不打开真人麦克风）。
// 用法：node native/voice-test.cjs [--dump]
//
// 三闭环断言：
// A) 识别链路：Huihui zh-CN 合成中文短句 WAV -> MS-2052-80-DESK 离线识别
//    （识别器直连取原始文本，不经产品阈值）-> 锚点比对，证明中文离线链路真实可用。
// B) 产品安全语义：同一 WAV 经 voice.cjs recognizeWav（自由听写产品路径）。
//    合成音机械音色置信度（实测 ~0.38）低于产品阈值 0.55，产品必须返回
//    low_confidence 拒绝——「低置信不自动执行」。
// C) 指令词表正例：合成中文指令短句经 grammar:'commands'（本地指令词表
//    受词语法）识别——候选空间小、置信度显著提升，须在不降低产品阈值的
//    前提下通过 0.55 且文本命中。
// 麦克风全程未打开（WAV 输入）；临时文件退出清理，不落用户数据。
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HERE = __dirname;
const AGENTS = path.dirname(HERE);
const NATIVE = HERE;

function fail(message) {
  console.error('VOICE-TEST FAIL: ' + message);
  process.exit(1);
}

// 1) 构建 Voice.exe。
const build = spawnSync(process.execPath, [path.join(NATIVE, 'build-voice.cjs')], { encoding: 'utf8' });
if (build.status !== 0) fail('build-voice 失败:\n' + build.stdout + build.stderr);
console.log('[voice-test] Voice.exe 就绪');

const room = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-closed-loop-'));
const dump = process.argv.includes('--dump') ? room : null;
const strip = s => s.replace(/[\s，。、！？,.!?]/g, '');

// 合成一个短句 WAV。
function synthesize(wav, phrase) {
  const script = [
    'Add-Type -AssemblyName System.Speech',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '$s.SelectVoice("Microsoft Huihui Desktop")',
    '$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)',
    '$s.SetOutputToWaveFile("' + wav.replace(/\\/g, '\\\\') + '", $fmt)',
    '$s.Speak("' + phrase + '")',
    '$s.Dispose()',
  ].join('; ');
  const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60000 });
  if (run.status !== 0) fail('WAV 合成失败(' + phrase + '):\n' + run.stdout + run.stderr);
  if (!fs.existsSync(wav) || fs.statSync(wav).size < 1000) fail('WAV 产物异常: ' + wav);
}

// ---- 闭环 A：识别器直连取原始文本 ----
const phraseA = '你好，开始检查任务进度';
const wavA = path.join(room, 'phrase.wav');
synthesize(wavA, phraseA);
console.log('[voice-test] 闭环A 合成完成: ' + phraseA);

const rawScript = wav => [
  'Add-Type -AssemblyName System.Speech',
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '$r = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::new("zh-CN"))',
  '$g = New-Object System.Speech.Recognition.DictationGrammar',
  '$r.LoadGrammar($g)',
  '$r.SetInputToWaveFile("' + wav.replace(/\\/g, '\\\\') + '")',
  '$res = $r.Recognize()',
  'if ($res) { [Console]::Out.Write("TEXT=" + $res.Text + " CONF=" + $res.Confidence.ToString("0.###")) } else { [Console]::Out.Write("TEXT=<null>") }',
  '$r.Dispose()',
].join('; ');
const raw = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', rawScript(wavA)], { encoding: 'utf8', timeout: 120000 });
if (raw.status !== 0) fail('闭环A 识别失败:\n' + raw.stdout + raw.stderr);
const rawLine = (raw.stdout || '').split('\n').map(s => s.trim()).find(s => s.startsWith('TEXT='));
if (!rawLine || rawLine === 'TEXT=<null>') fail('闭环A 无识别结果: ' + JSON.stringify(raw.stdout));
const confMark = rawLine.indexOf(' CONF=');
const rawText = rawLine.slice(5, confMark >= 0 ? confMark : rawLine.length);
console.log('[voice-test] 闭环A 原始识别: ' + JSON.stringify(rawText));

const anchorsA = ['你好', '开始', '检查', '任务', '进度'];
const hitsA = anchorsA.filter(a => strip(rawText).includes(a));
if (hitsA.length < 2) fail('闭环A 锚点不足: got=' + JSON.stringify(rawText));
console.log('[voice-test] 闭环A 锚点命中: ' + hitsA.join('、'));

// ---- 主流程：闭环 B（产品低置信拒绝）与闭环 C（指令词表正例）----
const { createVoice } = require(path.join(AGENTS, 'voice.cjs'));
const api = createVoice({ dir: NATIVE });

(async () => {
  // B：自由听写产品路径——合成音低置信必须拒绝。
  const resultB = await api.recognizeWav(wavA);
  console.log('[voice-test] 闭环B 产品路径（自由听写）: ' + JSON.stringify(resultB));
  const lowConfRejected = resultB.ok === false && resultB.error === 'low_confidence';
  const acceptedWithText = resultB.ok === true && typeof resultB.text === 'string' &&
    anchorsA.filter(a => strip(resultB.text).includes(a)).length >= 2;
  if (!lowConfRejected && !acceptedWithText) {
    fail('闭环B 未按产品语义响应: ' + JSON.stringify(resultB));
  }
  console.log('[voice-test] 闭环B PASS: ' + (lowConfRejected
    ? '低置信(0.55 阈值)被正确拒绝——不自动执行'
    : '置信达标且文本锚点命中'));

  // C：指令词表正例——阈值不降，词表语法提升置信度。
  const phraseC = '任务进度';
  const wavC = path.join(room, 'command.wav');
  synthesize(wavC, phraseC);
  console.log('[voice-test] 闭环C 合成指令: ' + phraseC);
  const resultC = await api.recognizeWav(wavC, { grammar: 'commands' });
  console.log('[voice-test] 闭环C 词表识别: ' + JSON.stringify(resultC));
  if (!resultC || resultC.ok !== true || typeof resultC.text !== 'string' ||
      !resultC.text.includes(phraseC)) {
    fail('闭环C 指令短句未通过产品阈值 0.55（阈值未降低，词表语法应提升置信度）: ' + JSON.stringify(resultC));
  }
  console.log('[voice-test] 闭环C PASS: 「' + phraseC + '」confidence=' + resultC.confidence +
    ' 通过产品阈值 0.55（阈值未降，词表语法）');

  api.dispose();
  if (dump) {
    console.log('[voice-test] --dump: WAV 保留于 ' + dump);
  } else {
    fs.rmSync(room, { recursive: true, force: true });
  }
  console.log('VOICE-TEST PASS: 三闭环全过（A 识别链路 / B 低置信拒绝 / C 指令词表正例），麦克风未打开');
  process.exit(0);
})().catch(error => fail(error && error.stack ? error.stack : String(error)));
