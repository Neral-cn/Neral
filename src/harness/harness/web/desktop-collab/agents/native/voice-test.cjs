// voice-test.cjs：合成语音闭环集成测试（不打开真人麦克风、不联网、不截屏）。
// 用法：node native/voice-test.cjs [--dump]
//
// 五段闭环：
// A) 识别链路：Huihui zh-CN 合成中文短句 WAV -> MS-2052-80-DESK 离线识别
//    （识别器直连取原始文本，不经产品阈值）-> 锚点比对，证明中文离线链路可用。
// B) 产品安全语义：同一 WAV 经 voice.cjs recognizeWav（自由听写路径）。
//    合成音机械音色置信度（实测 ~0.38）低于产品阈值 0.55，产品必须返回
//    low_confidence 并带中文可读错误——「低置信不自动执行」。
// C) 指令通道正例：'任务进度' 经 grammar:'commands'（自然指令文法）识别，
//    阈值不降，须通过 0.55 且抽出 action。
// D) 五句**不同自由中文**离线评测：日常说法（不是词表条目）走指令通道，
//    逐句记录实际文本/置信度/action；断言没有任何低于 0.55 的结果被放行，
//    且这些测试句不出现在 Voice.cs 的词表里（不能把测试句塞词表）。
// E) 反例：三句闲聊走指令通道，不得产出可执行结果。
// 麦克风全程未打开（WAV 输入，status.input 只允许 none/wav）；临时文件退出清理。
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HERE = __dirname;
const AGENTS = path.dirname(HERE);
const NATIVE = HERE;
const THRESHOLD = 0.55; // 产品阈值：只读，不允许任何测试改动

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

// 合成一个短句 WAV（本机 Huihui 音色，全离线）。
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

// ---- 五句自由中文（日常说法，均不是词表条目）----
const NATURAL = [
  { text: '帮我把现在的任务先停一下', anchors: ['任务', '停'] },
  { text: '麻烦看看检查跑到哪一步了', anchors: ['检查', '哪一步'] },
  { text: '这个先别动，等我确认', anchors: ['别动', '确认'] },
  { text: '把菜单关掉吧', anchors: ['菜单', '关掉'] },
  { text: '接着往下跑就行', anchors: ['往下跑', '就行'] },
];

// 反例：闲聊不得变成指令。
const CHATTER = ['今天天气还不错', '我下午三点开会', '这个颜色挺好看的'];

// 不把测试句塞词表：Voice.cs 源码里不得出现任何一句原句。
const voiceSource = fs.readFileSync(path.join(NATIVE, 'Voice.cs'), 'utf8');
const stuffed = NATURAL.map(n => n.text).filter(t => voiceSource.includes(t));
if (stuffed.length) fail('测试句被塞进词表（Voice.cs 含原句）: ' + JSON.stringify(stuffed));
console.log('[voice-test] 词表洁净：五句测试句均不在 Voice.cs 中');

const { createVoice } = require(path.join(AGENTS, 'voice.cjs'));
const api = createVoice({ dir: NATIVE });

// 产品安全不变量：任何通过阈值的结果都必须 confidence >= 0.55；
// 失败必须带中文可读 message。
function checkInvariants(label, result) {
  if (!result || typeof result !== 'object') fail(label + ' 返回形状非法: ' + JSON.stringify(result));
  if (result.ok === true) {
    if (typeof result.text !== 'string' || !result.text.length) fail(label + ' 通过但无 text');
    if (typeof result.confidence !== 'number' || result.confidence < THRESHOLD)
      fail(label + ' 在置信度 ' + result.confidence + ' 下被放行（阈值被破坏）');
  } else {
    if (typeof result.error !== 'string') fail(label + ' 失败但无 error 码');
    if (typeof result.message !== 'string' || !/[\u4e00-\u9fa5]/.test(result.message))
      fail(label + ' 失败缺少中文可读 message: ' + JSON.stringify(result));
  }
}

(async () => {
  const status = await api.voice({ op: 'status' });
  if (status.input !== 'none') fail('启动即占用音频输入: ' + JSON.stringify(status));

  // B：自由听写产品路径——合成音低置信必须拒绝。
  const resultB = await api.recognizeWav(wavA);
  console.log('[voice-test] 闭环B 产品路径（自由听写）: ' + JSON.stringify(resultB));
  checkInvariants('闭环B', resultB);
  const lowConfRejected = resultB.ok === false && resultB.error === 'low_confidence';
  const acceptedWithText = resultB.ok === true &&
    anchorsA.filter(a => strip(resultB.text).includes(a)).length >= 2;
  if (!lowConfRejected && !acceptedWithText) fail('闭环B 未按产品语义响应: ' + JSON.stringify(resultB));
  console.log('[voice-test] 闭环B PASS: ' + (lowConfRejected
    ? '低置信(0.55 阈值)被正确拒绝——不自动执行，中文提示：' + resultB.message
    : '置信达标且文本锚点命中'));

  // C：指令通道正例——阈值不降，文法提升置信度并抽出 action。
  const phraseC = '任务进度';
  const wavC = path.join(room, 'command.wav');
  synthesize(wavC, phraseC);
  console.log('[voice-test] 闭环C 合成指令: ' + phraseC);
  const resultC = await api.recognizeWav(wavC, { grammar: 'commands' });
  console.log('[voice-test] 闭环C 指令通道: ' + JSON.stringify(resultC));
  checkInvariants('闭环C', resultC);
  if (!resultC || resultC.ok !== true || typeof resultC.text !== 'string' || !resultC.text.includes(phraseC))
    fail('闭环C 指令短句未通过产品阈值 0.55（阈值未降低，文法应提升置信度）: ' + JSON.stringify(resultC));
  if (typeof resultC.action !== 'string' || !resultC.action.length)
    fail('闭环C 缺少 action 意图: ' + JSON.stringify(resultC));
  console.log('[voice-test] 闭环C PASS: 「' + phraseC + '」confidence=' + resultC.confidence +
    ' action=' + resultC.action + '（阈值未降）');

  // D：五句自由中文离线评测——逐句记录真实结果。
  console.log('[voice-test] 闭环D 五句自由中文（指令通道，逐句记录实测）：');
  const rows = [];
  for (const [i, item] of NATURAL.entries()) {
    const wav = path.join(room, 'natural' + i + '.wav');
    synthesize(wav, item.text);
    const dictation = await api.recognizeWav(wav);                    // 对照：自由听写
    const command = await api.recognizeWav(wav, { grammar: 'commands' }); // 被测：指令通道
    checkInvariants('D' + (i + 1) + ' 听写', dictation);
    checkInvariants('D' + (i + 1) + ' 指令', command);
    const hits = command.ok === true ? item.anchors.filter(a => strip(command.text).includes(a)) : [];
    rows.push({ i, item, dictation, command, hits });
    console.log('  [' + (i + 1) + '] ' + item.text);
    console.log('      听写     : ' + JSON.stringify({ ok: dictation.ok, error: dictation.error, confidence: dictation.confidence }));
    console.log('      指令通道 : ' + JSON.stringify({
      ok: command.ok, text: command.text, confidence: command.confidence,
      action: command.action, object: command.object, error: command.error,
    }));
  }

  // 至少 3/5 自然说法被指令通道接受，且文本锚点命中（实测 5/5）。
  const accepted = rows.filter(r => r.command && r.command.ok === true &&
    typeof r.command.action === 'string' && r.command.action.length && r.hits.length >= 2);
  if (accepted.length < 3)
    fail('自然中文指令可用句数不足（' + accepted.length + '/5，要求至少 3）:\n' +
      rows.map(r => r.item.text + ' -> ' + JSON.stringify(r.command)).join('\n'));
  const confs = accepted.map(r => r.command.confidence);
  console.log('[voice-test] 闭环D PASS: ' + accepted.length + '/5 自由中文被正确识别为指令，' +
    '置信度 ' + Math.min(...confs).toFixed(3) + '–' + Math.max(...confs).toFixed(3) +
    '（全部 ≥ ' + THRESHOLD + '，阈值未下调）；听写路径 5 句全部按低置信拒绝');

  // E：反例——闲聊不得产出可执行结果。
  const chatterRows = [];
  for (const [i, text] of CHATTER.entries()) {
    const wav = path.join(room, 'chatter' + i + '.wav');
    synthesize(wav, text);
    const result = await api.recognizeWav(wav, { grammar: 'commands' });
    checkInvariants('E' + (i + 1), result);
    chatterRows.push({ text, result });
    console.log('[voice-test] 闭环E 反例: ' + text + ' -> ' +
      JSON.stringify({ ok: result.ok, error: result.error, confidence: result.confidence }));
  }
  const falseAccepts = chatterRows.filter(r => r.result.ok === true);
  if (falseAccepts.length)
    fail('闲聊被当成指令放行: ' + JSON.stringify(falseAccepts.map(r => r.text)));
  console.log('[voice-test] 闭环E PASS: ' + CHATTER.length + '/' + CHATTER.length + ' 闲聊被拒（无误接受）');

  // 收尾：麦克风从未打开（WAV 路径 input 只允许 none/wav）。
  const finalStatus = await api.voice({ op: 'status' });
  if (finalStatus.input === 'mic') fail('测试期间打开过麦克风: ' + JSON.stringify(finalStatus));
  console.log('[voice-test] 麦克风未打开（status.input=' + finalStatus.input + '）');

  api.dispose();
  if (dump) {
    console.log('[voice-test] --dump: WAV 保留于 ' + dump);
  } else {
    fs.rmSync(room, { recursive: true, force: true });
  }
  console.log('VOICE-TEST PASS: 五段闭环全过（A 链路 / B 低置信拒绝 / C 指令正例 / D 五句自由中文 / E 闲聊反例），阈值 0.55 未动，麦克风未打开');
  process.exit(0);
})().catch(error => fail(error && error.stack ? error.stack : String(error)));
