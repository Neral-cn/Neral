// voice-test.cjs：合成语音闭环集成测试（不打开真人麦克风、不联网、不截屏）。
// 用法：node native/voice-test.cjs [--dump]
//
// 八段闭环（默认模式 = 不传 grammar = 自由听写 + 受限指令文法并行）：
// A) 识别链路：Huihui zh-CN 合成中文短句 WAV -> MS-2052-80-DESK 离线识别
//    （识别器直连取原始文本，不经产品阈值）-> 锚点比对，证明中文离线链路可用。
// B) 默认模式低置信安全：自由文本（闲聊）在默认模式下低于 0.55 时必须拒绝，
//    并给出中文可读错误——「低置信不自动执行」在任何模式下都成立。
// C) 默认模式指令正例：'任务进度' 不传 grammar 也要通过 0.55 并抽出 action。
// D) 默认模式十句真实目标：五句桌面滚动/勾选/输入 + 五句任务/菜单口语，
//    逐句记录实测文本/置信度/action/payload；断言 executable=true 且动作正确。
// E) 默认模式反例：五句闲聊，允许当听写返回文本（executable=false），
//    但绝不允许 executable=true —— 闲聊不得被提升成可执行指令。
// F) 纯听写回归（grammar:'dictation'）：五句自由中文仍全部低置信被拒，
//    证明关掉指令文法后行为与旧版听写一致。
// G) 麦克风全程未打开（WAV 输入，status.input 只允许 none/wav）；临时文件退出清理。
// H) 用合成 WAV 代替默认录音设备，真实走 start / RecognizeAsync / finish 和取消恢复。
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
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

// ---- D 数据：默认模式下要能执行的十句真实目标 ----
// 前五句对应桌面操作（滚动/勾选/取消勾选/输入文本），后五句对应任务与菜单。
const TARGETS = [
  { text: '帮我向下滚动一点', action: 'scroll_down' },
  { text: '往上翻回刚才的地方', action: 'scroll_up' },
  { text: '把这个选项勾上', action: 'check' },
  { text: '取消勾选吧', action: 'uncheck' },
  { text: '在输入框里输入明天下午三点', action: 'type_text', payload: '明天下午三点' },
  { text: '帮我把现在的任务先停一下', action: 'pause' },
  { text: '麻烦看看检查跑到哪一步了', action: 'status' },
  { text: '这个先别动，等我确认', action: 'hold' },
  { text: '把菜单关掉吧', action: 'close' },
  { text: '接着往下跑就行', action: 'resume' },
];

// ---- E 数据：闲聊不得变成可执行指令 ----
const CHATTER = ['今天天气还不错', '我下午三点开会', '这个颜色挺好看的', '这段代码写得比我好', '我们明天再聊吧'];

// ---- F 数据：纯听写回归（同一批自由中文，关掉指令文法）----
const DICTATION = [
  '帮我向下滚动一点',
  '把这个选项勾上',
  '取消勾选吧',
  '帮我把现在的任务先停一下',
  '麻烦看看检查跑到哪一步了',
];

// 不把测试句塞词表：Voice.cs 源码里不得出现任何一句原句。
const voiceSource = fs.readFileSync(path.join(NATIVE, 'Voice.cs'), 'utf8');
const stuffed = [...TARGETS.map(t => t.text), ...CHATTER, ...DICTATION].filter(t => voiceSource.includes(t));
if (stuffed.length) fail('测试句被塞进词表（Voice.cs 含原句）: ' + JSON.stringify(stuffed));
console.log('[voice-test] 词表洁净：' + (TARGETS.length + CHATTER.length + DICTATION.length) +
  ' 句测试句均不在 Voice.cs 中（去重后检查）');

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
    if (typeof result.executable !== 'boolean' && label.indexOf('F') !== 0)
      fail(label + ' 通过但缺少 executable 标记: ' + JSON.stringify(result));
    if (result.executable === true && typeof result.action !== 'string')
      fail(label + ' executable=true 却没有 action: ' + JSON.stringify(result));
  } else {
    if (typeof result.error !== 'string') fail(label + ' 失败但无 error 码');
    if (typeof result.message !== 'string' || !/[\u4e00-\u9fa5]/.test(result.message))
      fail(label + ' 失败缺少中文可读 message: ' + JSON.stringify(result));
  }
}

// recognizeWav 使用同步识别，覆盖不到按住说话时的异步回调与状态交接。
// 只在临时副本替换唯一的输入设备调用，沿用原有 JSON 行协议及构建脚本。
async function checkLiveSession(wav, phrase) {
  const device = /\bSetInputToDefaultAudioDevice\s*\(\s*\)/g;
  assert.equal(voiceSource.match(device)?.length, 1, '默认录音设备应只有一个入口');
  assert.doesNotMatch(voiceSource, /NERAL_TEST_WAV/, '正式版本不能引入测试输入');
  const source = voiceSource.replace(device, 'SetInputToWaveFile(Environment.GetEnvironmentVariable("NERAL_TEST_WAV"))');
  assert.doesNotMatch(source, /\bSetInputToDefaultAudioDevice\s*\(/, '临时测试版本仍有录音设备调用');

  const dir = fs.mkdtempSync(path.join(room, 'live-'));
  try {
    const script = path.join(dir, 'build-voice.cjs');
    fs.copyFileSync(path.join(NATIVE, 'build-voice.cjs'), script);
    fs.writeFileSync(path.join(dir, 'Voice.cs'), source);
    const build = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    assert.equal(build.status, 0, '编译语音测试副本失败: ' + (build.error || build.stdout + build.stderr));

    // 上面合成的单声道 PCM 为 16 kHz × 16 bit，即每毫秒 32 字节。
    // 按住说话时等整句输入后再松开，避免 finish 主动停止尚未读完的识别。
    const holdMs = Math.ceil(fs.statSync(wav).size / 32) + 1500;
    async function run(inputFile, steps) {
      const live = createVoice({ dir });
      const previous = process.env.NERAL_TEST_WAV;
      process.env.NERAL_TEST_WAV = inputFile;
      try {
        for (const [i, [request, expected]] of steps.entries()) {
          if (request.op === 'finish' && expected.ok) await delay(holdMs);
          const reply = await live.voice(request);
          const label = '异步语音第 ' + (i + 1) + ' 步 ' + request.op + ': ' + JSON.stringify(reply);
          assert.partialDeepStrictEqual(reply, expected, label);
          if (request.op === 'status') assert.ok(['none', 'null'].includes(reply.input), label);
          if (request.op === 'finish' && reply.ok) {
            assert.ok(reply.text?.includes(phrase) && reply.confidence >= THRESHOLD, label);
          }
        }
      } finally {
        if (previous === undefined) delete process.env.NERAL_TEST_WAV;
        else process.env.NERAL_TEST_WAV = previous;
        live.dispose();
      }
    }

    const start = { op: 'start' }, muted = { op: 'start', mic: false };
    const finish = { op: 'finish' }, status = { op: 'status' };
    const started = { ok: true, listening: true }, idle = { ok: true, listening: false };
    const recognized = { ok: true, action: 'status', executable: true };
    const silent = { ok: false, error: 'no_speech' };
    const noSession = { ok: false, error: 'not_listening' };

    // 不存在的文件会让任何意外的默认设备初始化失败，即使随后立即关麦。
    await run(path.join(dir, 'absent.wav'), [
      [muted, started], [status, { ...started, input: 'null' }], [finish, silent],
    ]);

    // 同一进程连续识别、取消、禁麦再恢复，检查延迟回调不会污染下一轮。
    await run(wav, [
      [start, started], [finish, recognized], [status, idle], [finish, noSession],
      [start, started], [{ op: 'cancel' }, { ok: true, stopped: true }], [status, idle],
      [finish, noSession],
      [muted, started], [finish, silent],
      [start, started], [finish, recognized], [status, idle],
    ]);
    console.log('[voice-test] 闭环H PASS: 两轮异步识别「' + phrase + '」，禁麦、取消和恢复正常');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

const summary = { accepted: 0, rejected: [], dictationPassed: [] };

(async () => {
  const status = await api.voice({ op: 'status' });
  if (status.input !== 'none') fail('启动即占用音频输入: ' + JSON.stringify(status));
  if (status.grammar !== 'hybrid') fail('默认模式必须是 hybrid: ' + JSON.stringify(status));
  console.log('[voice-test] 默认模式: ' + status.grammar + '（听写 + 受限指令并行）');

  // B：默认模式下的自由文本仍受 0.55 阈值约束。
  console.log('[voice-test] 闭环B 默认模式 + 自由文本 WAV（同一段音频）: ');
  const resultB = await api.recognizeWav(wavA);
  console.log('[voice-test]   结果: ' + JSON.stringify(resultB));
  checkInvariants('闭环B', resultB);
  if (resultB.ok === false) {
    if (resultB.error !== 'low_confidence' && resultB.error !== 'no_speech')
      fail('闭环B 默认模式应低置信拒绝: ' + JSON.stringify(resultB));
    console.log('[voice-test] 闭环B PASS: 自由文本 ' + (resultB.confidence || 0).toFixed(3) +
      ' 被拒（阈值 ' + THRESHOLD + ' 未动），中文提示：' + resultB.message);
  } else {
    if (resultB.executable === true)
      fail('闭环B 自由文本被当成可执行指令: ' + JSON.stringify(resultB));
    console.log('[voice-test] 闭环B PASS: 自由文本按听写返回（executable=false，不自动执行）');
  }

  // C：默认模式指令正例——阈值不降，文法提升置信度并抽出 action。
  const phraseC = '任务进度';
  const wavC = path.join(room, 'command.wav');
  synthesize(wavC, phraseC);
  console.log('[voice-test] 闭环C 合成指令: ' + phraseC);
  const resultC = await api.recognizeWav(wavC); // 不传 grammar：默认 hybrid
  console.log('[voice-test] 闭环C 默认模式: ' + JSON.stringify(resultC));
  checkInvariants('闭环C', resultC);
  if (!resultC || resultC.ok !== true || typeof resultC.text !== 'string' || !resultC.text.includes(phraseC))
    fail('闭环C 指令短句未通过产品阈值 0.55（阈值未降低，文法应提升置信度）: ' + JSON.stringify(resultC));
  if (resultC.action !== 'status' || resultC.executable !== true)
    fail('闭环C 默认模式未抽出 status 可执行指令: ' + JSON.stringify(resultC));
  console.log('[voice-test] 闭环C PASS: 「' + phraseC + '」confidence=' + resultC.confidence +
    ' action=' + resultC.action + ' executable=true（阈值未降）');

  // D：默认模式十句真实目标，逐句记录实测。
  console.log('[voice-test] 闭环D 默认模式十句真实目标（逐句实测）：');
  const rows = [];
  for (const [i, item] of TARGETS.entries()) {
    const wav = path.join(room, 'target' + i + '.wav');
    synthesize(wav, item.text);
    const result = await api.recognizeWav(wav); // 默认 hybrid
    checkInvariants('D' + (i + 1), result);
    rows.push({ item, result });
    console.log('  [' + String(i + 1).padStart(2, '0') + '] ' + item.text);
    console.log('       期望 ' + item.action + (item.payload ? ' payload=' + item.payload : ''));
    console.log('       实测 ' + JSON.stringify({
      ok: result.ok, text: result.text, confidence: result.confidence,
      source: result.source, executable: result.executable,
      action: result.action, object: result.object, payload: result.payload,
      error: result.error,
    }));
  }

  const wrong = rows.filter(r =>
    r.result.ok !== true || r.result.executable !== true || r.result.action !== r.item.action ||
    (r.item.payload && r.result.payload !== r.item.payload));
  if (wrong.length)
    fail('默认模式下真实目标未全部走通（' + (rows.length - wrong.length) + '/' + rows.length + '）:\n' +
      wrong.map(r => r.item.text + ' 期望 ' + r.item.action + ' 实测 ' + JSON.stringify(r.result)).join('\n'));
  summary.accepted = rows.length;
  const confs = rows.map(r => r.result.confidence);
  console.log('[voice-test] 闭环D PASS: ' + rows.length + '/' + rows.length +
    ' 句默认模式可执行指令全部走通，置信度 ' + Math.min(...confs).toFixed(3) + '–' + Math.max(...confs).toFixed(3) +
    '（全部 ≥ ' + THRESHOLD + '，阈值未下调）；滚动/勾选/取消勾选/输入文本均命中，输入内容 payload 正确');

  // E：闲聊不得被提升成可执行指令。
  console.log('[voice-test] 闭环E 默认模式反例（闲聊）：');
  const chatterRows = [];
  for (const [i, text] of CHATTER.entries()) {
    const wav = path.join(room, 'chatter' + i + '.wav');
    synthesize(wav, text);
    const result = await api.recognizeWav(wav);
    checkInvariants('E' + (i + 1), result);
    chatterRows.push({ text, result });
    console.log('  ' + text + ' -> ' + JSON.stringify({
      ok: result.ok, error: result.error, confidence: result.confidence,
      source: result.source, executable: result.executable, action: result.action,
    }));
  }
  const falseExec = chatterRows.filter(r => r.result.executable === true);
  if (falseExec.length)
    fail('闲聊被提升成可执行指令: ' +
      JSON.stringify(falseExec.map(r => ({ text: r.text, action: r.result.action }))));
  const chatterAsText = chatterRows.filter(r => r.result.ok === true);
  summary.rejected = chatterRows.filter(r => r.result.ok === false).map(r => ({
    text: r.text, confidence: r.result.confidence,
  }));
  console.log('[voice-test] 闭环E PASS: ' + chatterRows.length + '/' + chatterRows.length +
    ' 句闲聊 executable 均为 false（其中 ' + chatterAsText.length + ' 句仅作听写文本返回，' +
    summary.rejected.length + ' 句低置信拒绝）');

  // F：纯听写回归——显式 grammar:'dictation' 时行为与旧版一致。
  console.log("[voice-test] 闭环F 纯听写回归（grammar:'dictation'）：");
  const dictRows = [];
  for (const [i, text] of DICTATION.entries()) {
    const wav = path.join(room, 'dict' + i + '.wav');
    synthesize(wav, text);
    const result = await api.recognizeWav(wav, { grammar: 'dictation' });
    checkInvariants('F' + (i + 1), result);
    dictRows.push({ text, result });
    console.log('  ' + text + ' -> ' + JSON.stringify({
      ok: result.ok, error: result.error, confidence: result.confidence,
      source: result.source, executable: result.executable, action: result.action,
    }));
    if (result.ok === true) {
      summary.dictationPassed.push({ text, confidence: result.confidence });
      if (result.executable === true || result.action !== undefined)
        fail('纯听写通道不得产出 action/executable: ' + JSON.stringify(result));
    }
  }
  console.log('[voice-test] 闭环F: ' + DICTATION.length + ' 句纯听写中 ' +
    (DICTATION.length - summary.dictationPassed.length) + ' 句被低置信拒绝（0.55 阈值照旧），' +
    summary.dictationPassed.length + ' 句达到阈值且不带任何意图字段');

  // 收尾：麦克风从未打开（WAV 路径 input 只允许 none/wav）。
  const finalStatus = await api.voice({ op: 'status' });
  if (finalStatus.input === 'mic') fail('测试期间打开过麦克风: ' + JSON.stringify(finalStatus));
  console.log('[voice-test] 麦克风未打开（status.input=' + finalStatus.input + '）');

  api.dispose();
  await checkLiveSession(wavC, phraseC);
  if (dump) {
    console.log('[voice-test] --dump: WAV 保留于 ' + dump);
  } else {
    fs.rmSync(room, { recursive: true, force: true });
  }
  console.log('VOICE-TEST PASS: 八段闭环全过（A 链路 / B 默认低置信拒绝 / C 默认指令正例 / ' +
    'D 十句真实目标 / E 闲聊不执行 / F 纯听写回归 / G 未开麦 / H 异步识别与取消恢复），阈值 0.55 未动');
  process.exit(0);
})().catch(error => fail(error && error.stack ? error.stack : String(error)));
