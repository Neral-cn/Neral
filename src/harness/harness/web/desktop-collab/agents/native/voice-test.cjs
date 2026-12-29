// voice-test.cjs：合成语音闭环集成测试（不打开真人麦克风）。
// 用法：node native/voice-test.cjs [--dump]
//
// 双闭环断言：
// A) 语义闭环：System.Speech 合成器（Microsoft Huihui zh-CN）把中文短语合成
//    WAV -> zh-CN MS-2052-80-DESK 离线识别（PowerShell 直连取原始文本，
//    不经 Voice.exe 的产品阈值）-> 与原短语锚点比对。证明本机离线
//    合成->识别链路对中文真实可用。
// B) 产品安全闭环：同一 WAV 经 voice.cjs recognizeWav（Voice.exe 产品路径）。
//    合成音的机械音色使听写置信度（实测 ~0.38）低于产品阈值 0.55，
//    产品必须返回 low_confidence 拒绝——这正是「低置信不自动执行」的产品
//    语义；真实人声置信度显著更高，走 ok:true 路径。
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

// 2) 合成中文 WAV（Huihui zh-CN）。
const room = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-closed-loop-'));
const wav = path.join(room, 'phrase.wav');
const phrase = '你好，开始检查任务进度';
const dump = process.argv.includes('--dump') ? room : null;

const synthScript = [
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  '$s.SelectVoice("Microsoft Huihui Desktop")',
  '$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)',
  '$s.SetOutputToWaveFile("' + wav.replace(/\\/g, '\\\\') + '", $fmt)',
  '$s.Speak("' + phrase + '")',
  '$s.Dispose()',
].join('; ');
const synth = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', synthScript], { encoding: 'utf8', timeout: 60000 });
if (synth.status !== 0) fail('WAV 合成失败:\n' + synth.stdout + synth.stderr);
if (!fs.existsSync(wav) || fs.statSync(wav).size < 1000) fail('WAV 产物异常: ' + wav);
console.log('[voice-test] 合成完成: ' + phrase + '（' + fs.statSync(wav).size + ' 字节）');

// 3) 闭环 A：识别器直连取原始文本（UTF-8 输出避免控制台乱码）。
const rawScript = [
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
const raw = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', rawScript], { encoding: 'utf8', timeout: 120000 });
if (raw.status !== 0) fail('原始识别失败:\n' + raw.stdout + raw.stderr);
const rawLine = (raw.stdout || '').split('\n').map(s => s.trim()).find(s => s.startsWith('TEXT='));
if (!rawLine || rawLine === 'TEXT=<null>') fail('原始识别无结果: ' + JSON.stringify(raw.stdout));
const confMatch = /CONF=([\d.]+)/.exec(rawLine);
const rawConf = confMatch ? Number(confMatch[1]) : null;
const rawText = rawLine.slice(5, rawLine.indexOf(' CONF=') >= 0 ? rawLine.indexOf(' CONF=') : rawLine.length);
console.log('[voice-test] 闭环A 原始识别: ' + JSON.stringify(rawText) + ' confidence=' + rawConf);

const strip = s => s.replace(/[\s，。、！？,.!?]/g, '');
const got = strip(rawText);
const anchors = ['你好', '开始', '检查', '任务', '进度'];
const hits = anchors.filter(a => got.includes(a));
if (hits.length < 2) {
  if (dump) console.log('[voice-test] --dump: WAV 保留于 ' + dump);
  fail('闭环A 文本锚点不足: got=' + JSON.stringify(got) + ' 命中=' + hits.join(','));
}
console.log('[voice-test] 闭环A 锚点命中: ' + hits.join('、'));

// 4) 闭环 B：产品路径（Voice.exe 阈值）——合成音低置信必须被拒绝。
const { createVoice } = require(path.join(AGENTS, 'voice.cjs'));
const api = createVoice({ dir: NATIVE });

(async () => {
  const result = await api.recognizeWav(wav);
  api.dispose();
  console.log('[voice-test] 闭环B 产品路径: ' + JSON.stringify(result));

  if (dump) {
    console.log('[voice-test] --dump: WAV 保留于 ' + dump);
  } else {
    fs.rmSync(room, { recursive: true, force: true });
  }

  // 产品语义：低置信（合成音 < 0.55）必须拒绝且给出 confidence——
  // 绝不产出可自动执行的结果。若合成音置信恰好达标（引擎版本差异），
  // 则要求文本锚点同样成立，两种结果都证明链路正确。
  const lowConfRejected = result.ok === false && result.error === 'low_confidence';
  const acceptedWithText = result.ok === true && typeof result.text === 'string' &&
    anchors.filter(a => strip(result.text).includes(a)).length >= 2;
  if (!lowConfRejected && !acceptedWithText) {
    fail('闭环B 未按产品语义响应: ' + JSON.stringify(result));
  }
  console.log(acceptedWithText
    ? 'VOICE-TEST PASS: 合成->识别闭环通过（置信达标，文本锚点命中），麦克风未打开'
    : 'VOICE-TEST PASS: 合成->离线识别链路通（闭环A 文本命中），产品阈值正确拒绝低置信合成音，麦克风未打开');
  process.exit(0);
})().catch(error => fail(error && error.stack ? error.stack : String(error)));
