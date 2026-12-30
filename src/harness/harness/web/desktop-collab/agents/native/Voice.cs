// Voice.exe：Swarm 语音子进程——离线中文按住说话（zh-CN MS-2052-80-DESK）。
//
// 行协议（stdin/stdout 各一行 UTF-8 JSON）：
//   {op:"start"}                -> {ok:true,listening:true}   立即开始监听
//   {op:"finish"}               -> {ok:true,text:"..",confidence:0.x}
//   {op:"cancel"}               -> {ok:true,stopped:true}
//   {op:"status"}               -> {ok:true,listening:true|false}
//   {op:"recognize",wav:"<abs>"}-> {ok:true,text:"..",confidence:0.x}  WAV 离线识别
//   失败                        -> {ok:false,error:"..."}
//
// 安全边界：
// - 麦克风只能在收到显式 start 后打开（用户按住说话）；finish/cancel/超时/EOF 关闭。
// - 不落盘（音频只在内存/流上识别）、不联网（System.Speech 桌面引擎离线）。
// - 超时自动停（无语音超时 + 单次按住说话总上限）。
// - 低置信（< MIN_CONFIDENCE）返回 ok:false,error:"low_confidence"，绝不产出可执行结果。
// .NET Framework 4，csc 单文件编译，C# 5 兼容。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

namespace NeralVoice
{
    internal static class Program
    {
        private const double MinConfidence = 0.55;          // 低置信不产出（产品阈值，任何路径都不得下调）
        private const int NoInputTimeoutMs = 6000;         // 开麦后无语音自动停
        private const int MaxSessionMs = 30000;             // 单次按住说话总上限

        // ---- 中文可读错误（便于用户改字；error 码保持不变供程序判定）----
        private static string ChineseMessage(string code, string heard, double confidence)
        {
            switch (code)
            {
                case "low_confidence":
                    return string.Format(CultureInfo.InvariantCulture,
                        "没听清（听到「{0}」，置信度 {1:0.##} 低于 {2:0.##}），请再说一次",
                        heard == null ? "空" : heard, confidence, MinConfidence);
                case "no_speech":
                    return "没有听到说话声，请按住说话键再说一次";
                case "not_listening":
                    return "现在没有在录音，请先按住说话键再松开";
                case "recognize_timeout":
                    return "识别超时，请靠近麦克风、说短一点再说一次";
                case "unmatched_command":
                    return string.Format(CultureInfo.InvariantCulture,
                        "听到「{0}」，但没听出要做什么；可以说“暂停任务”“查看进度”这样的短句",
                        heard == null ? "空" : heard);
                case "wav_missing":
                    return "找不到要识别的音频文件";
                case "wav_path_invalid":
                    return "音频路径不合法（需要绝对路径）";
                case "disposed":
                    return "语音服务已关闭，请重新打开";
                case "busy":
                    return "上一条语音还在处理，请稍等再说";
                case "voice_timeout":
                case "voice_exited":
                case "voice_unreachable":
                    return "语音服务没有响应，请重试";
                default:
                    return "语音识别失败，请再说一次";
            }
        }

        // 失败响应统一带 message（中文可读）；heard 便于用户知道被听成了什么。
        private static string Fail(string code, string heard, double confidence)
        {
            return JsonObject(
                "ok", "false",
                "error", JsonString(code),
                "confidence", JsonNumber(confidence),
                "heard", JsonString(heard == null ? string.Empty : heard),
                "message", JsonString(ChineseMessage(code, heard, confidence)));
        }

        // ---- 极简 JSON ----
        private static object ParseJson(string s)
        {
            int pos = 0;
            object value = ParseValue(s, ref pos);
            SkipWhitespace(s, ref pos);
            if (pos != s.Length) throw new FormatException("trailing");
            return value;
        }

        private static void SkipWhitespace(string s, ref int pos)
        {
            while (pos < s.Length && char.IsWhiteSpace(s[pos])) pos++;
        }

        private static object ParseValue(string s, ref int pos)
        {
            SkipWhitespace(s, ref pos);
            if (pos >= s.Length) throw new FormatException("empty");
            char c = s[pos];
            if (c == '{') return ParseObject(s, ref pos);
            if (c == '[') return ParseArray(s, ref pos);
            if (c == '"') return ParseString(s, ref pos);
            if (string.CompareOrdinal(s, pos, "true", 0, 4) == 0) { pos += 4; return true; }
            if (string.CompareOrdinal(s, pos, "false", 0, 5) == 0) { pos += 5; return false; }
            if (string.CompareOrdinal(s, pos, "null", 0, 4) == 0) { pos += 4; return null; }
            int start = pos;
            while (pos < s.Length && "-+.eE0123456789".IndexOf(s[pos]) >= 0) pos++;
            string num = s.Substring(start, pos - start);
            if (num.IndexOf('.') >= 0 || num.IndexOf('e') >= 0 || num.IndexOf('E') >= 0)
                return double.Parse(num, CultureInfo.InvariantCulture);
            return long.Parse(num, CultureInfo.InvariantCulture);
        }

        private static Dictionary<string, object> ParseObject(string s, ref int pos)
        {
            var result = new Dictionary<string, object>();
            pos++;
            SkipWhitespace(s, ref pos);
            if (pos < s.Length && s[pos] == '}') { pos++; return result; }
            while (true)
            {
                SkipWhitespace(s, ref pos);
                string key = ParseString(s, ref pos);
                SkipWhitespace(s, ref pos);
                if (pos >= s.Length || s[pos] != ':') throw new FormatException("colon");
                pos++;
                result[key] = ParseValue(s, ref pos);
                SkipWhitespace(s, ref pos);
                if (pos >= s.Length) throw new FormatException("object end");
                if (s[pos] == ',') { pos++; continue; }
                if (s[pos] == '}') { pos++; return result; }
                throw new FormatException("object sep");
            }
        }

        private static List<object> ParseArray(string s, ref int pos)
        {
            var result = new List<object>();
            pos++;
            SkipWhitespace(s, ref pos);
            if (pos < s.Length && s[pos] == ']') { pos++; return result; }
            while (true)
            {
                result.Add(ParseValue(s, ref pos));
                SkipWhitespace(s, ref pos);
                if (pos >= s.Length) throw new FormatException("array end");
                if (s[pos] == ',') { pos++; continue; }
                if (s[pos] == ']') { pos++; return result; }
                throw new FormatException("array sep");
            }
        }

        private static string ParseString(string s, ref int pos)
        {
            if (s[pos] != '"') throw new FormatException("string");
            pos++;
            var sb = new StringBuilder();
            while (pos < s.Length)
            {
                char c = s[pos];
                if (c == '"') { pos++; return sb.ToString(); }
                if (c == '\\')
                {
                    pos++;
                    if (pos >= s.Length) throw new FormatException("escape end");
                    char e = s[pos];
                    if (e == '"') sb.Append('"');
                    else if (e == '\\') sb.Append('\\');
                    else if (e == '/') sb.Append('/');
                    else if (e == 'n') sb.Append('\n');
                    else if (e == 'r') sb.Append('\r');
                    else if (e == 't') sb.Append('\t');
                    else if (e == 'b') sb.Append('\b');
                    else if (e == 'f') sb.Append('\f');
                    else if (e == 'u')
                    {
                        if (pos + 4 >= s.Length) throw new FormatException("unicode end");
                        sb.Append((char)Convert.ToInt32(s.Substring(pos + 1, 4), 16));
                        pos += 4;
                    }
                    else throw new FormatException("bad escape");
                    pos++;
                }
                else { sb.Append(c); pos++; }
            }
            throw new FormatException("string end");
        }

        private static string JsonString(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c == '\b') sb.Append("\\b");
                else if (c == '\f') sb.Append("\\f");
                else if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        private static string JsonObject(params string[] flatPairs)
        {
            var parts = new List<string>();
            for (int i = 0; i + 1 < flatPairs.Length; i += 2)
                parts.Add(JsonString(flatPairs[i]) + ":" + flatPairs[i + 1]);
            return "{" + string.Join(",", parts.ToArray()) + "}";
        }

        private static string JsonNumber(double d)
        {
            return d.ToString("0.###", CultureInfo.InvariantCulture);
        }

        // ---- 识别状态（集中对象，避免委托捕获 ref） ----
        private class VoiceState
        {
            public SpeechRecognitionEngine Engine;
            public volatile bool Listening;
            public string RecognizedText;
            public double Confidence;
            public volatile bool GotResult;
            public ManualResetEvent ResultArrived;
            public Timer TimeoutTimer;
            public bool UsingMic;
            // 输入通道：none | null | mic | wav。产品语义要求"麦克风只在显式 start
            // 且 mic 未禁用时打开"，状态里暴露出来便于测试断言从未开麦。
            public string InputMode = "none";
            // 当前会话使用的文法名（commands=自然指令文法；null=自由听写）。
            public string Grammar;

            public void StopListen()
            {
                Listening = false;
                try { if (Engine != null) Engine.RecognizeAsyncStop(); } catch { }
                try { if (Engine != null) Engine.RecognizeAsyncCancel(); } catch { }
            }
        }

        // zh-CN MS-2052-80-DESK：InstalledRecognizers() 全量后按 culture 过滤。
        private static RecognizerInfo FindZhRecognizer()
        {
            foreach (RecognizerInfo info in SpeechRecognitionEngine.InstalledRecognizers())
            {
                if (info != null && info.Culture != null &&
                    string.Equals(info.Culture.TwoLetterISOLanguageName, "zh", StringComparison.OrdinalIgnoreCase))
                    return info;
            }
            return null;
        }

        private static VoiceState BuildEngine(bool useMic)
        {
            var state = new VoiceState();
            state.UsingMic = useMic;
            state.ResultArrived = new ManualResetEvent(false);
            RecognizerInfo info = FindZhRecognizer();
            if (info == null) throw new InvalidOperationException("no_zh_recognizer");
            state.Engine = new SpeechRecognitionEngine(info);
            var dictation = new DictationGrammar();
            dictation.Name = "dictation";
            state.Engine.LoadGrammar(dictation);
            state.Engine.BabbleTimeout = TimeSpan.FromMilliseconds(NoInputTimeoutMs);
            state.Engine.InitialSilenceTimeout = TimeSpan.FromMilliseconds(NoInputTimeoutMs);
            state.Engine.RecognizeCompleted += delegate(object s, RecognizeCompletedEventArgs e)
            {
                try
                {
                    if (e.Error == null && e.Result != null)
                    {
                        state.RecognizedText = e.Result.Text;
                        state.Confidence = e.Result.Confidence;
                        state.GotResult = true;
                    }
                }
                finally { state.Listening = false; state.ResultArrived.Set(); }
            };
            if (useMic) { state.Engine.SetInputToDefaultAudioDevice(); state.InputMode = "mic"; }
            // WAV 模式不调用 SetInputToDefaultAudioDevice：麦克风保持关闭。
            return state;
        }

        [STAThread]
        private static void Main()
        {
            // 显式 UTF-8 输出流：Console.Out 的编码受控制台代码页影响，
            // winexe 无控制台时默认非 UTF8 会把中文写成替换符。
            var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))
            {
                AutoFlush = false,
            };

            var state = new VoiceState(); // 引擎惰性建在 start/recognize

            var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            while (true)
            {
                string line = reader.ReadLine();
                if (line == null) break;
                string trimmed = line.Trim();
                if (trimmed.Length == 0) continue;

                string response;
                Dictionary<string, object> request;
                try { request = ParseJson(trimmed) as Dictionary<string, object>; }
                catch { Emit(stdout, "{\"ok\":false,\"error\":\"request_invalid\"}"); continue; }
                if (request == null) { Emit(stdout, "{\"ok\":false,\"error\":\"request_not_object\"}"); continue; }

                object opObj;
                string op = request.TryGetValue("op", out opObj) ? opObj as string : null;
                if (string.IsNullOrEmpty(op)) { Emit(stdout, "{\"ok\":false,\"error\":\"op_required\"}"); continue; }

                try
                {
                    response = Handle(op, request, state);
                }
                catch (Exception ex)
                {
                    string safe = ex.Message == null ? "error" : ex.Message;
                    if (safe.Length > 120) safe = safe.Substring(0, 120);
                    response = JsonObject("ok", "false", "error", JsonString(safe));
                    if (state.Listening) state.StopListen();
                }
                Emit(stdout, response);
            }

            // EOF 收尾：停识别、关引擎（麦克风随引擎释放）。
            if (state.Listening) state.StopListen();
            try { if (state.Engine != null) state.Engine.Dispose(); } catch { }
            stdout.Flush();
            Environment.Exit(0);
        }

        private static void Emit(StreamWriter stdout, string response)
        {
            lock (stdout)
            {
                stdout.WriteLine(response);
                stdout.Flush();
            }
        }

        private static string Handle(string op, Dictionary<string, object> request, VoiceState state)
        {
            if (op == "start")
            {
                if (state.Engine == null)
                {
                    var fresh = BuildEngine(true);
                    state.Engine = fresh.Engine;
                    state.ResultArrived = fresh.ResultArrived;
                    // 复用 fresh 的事件已挂到同一引擎：直接接管状态。
                }
                if (state.Listening) return "{\"ok\":true,\"listening\":true}";
                state.ResultArrived.Reset();
                state.RecognizedText = null;
                state.Confidence = 0;
                state.GotResult = false;
                // mic:false 为禁麦模式：不设音频输入、不启动识别，仅进入
                // listening 状态机（finish 将返回 no_speech，cancel 正常）。
                // 自动化测试验证 start/cancel/finish 生命周期，绝不打开麦克风
                //（引擎无输入时 RecognizeAsync 会抛错，因此跳过采集启动）。
                object micObj;
                bool mic = !request.TryGetValue("mic", out micObj) || !(micObj is bool) || (bool)micObj;
                // 文法先于采集就绪：mic 路径若先 RecognizeAsync 再载文法，会漏掉开头的话。
                // grammar:'commands' = 自然指令文法（受限，置信度高）；未传则自由听写。
                object grammarObj;
                string grammarName = request.TryGetValue("grammar", out grammarObj) ? grammarObj as string : null;
                state.Grammar = grammarName;
                if (grammarName == "commands") LoadCommandsGrammar(state.Engine, true);
                if (mic)
                {
                    // 引擎若由 BuildEngine(true) 创建，输入已是默认麦克风；避免重复设置。
                    if (state.InputMode != "mic")
                    {
                        state.Engine.SetInputToDefaultAudioDevice(); // 显式 start + mic 未禁用：这一刻才开麦
                        state.InputMode = "mic";
                    }
                    state.Engine.RecognizeAsync(RecognizeMode.Single);
                }
                else
                {
                    state.Engine.SetInputToNull(); // 显式清输入：麦克风保持关闭
                    state.InputMode = "null";
                    // 无输入模式：立刻置结果事件，finish 走 no_speech 语义。
                    state.GotResult = false;
                    state.ResultArrived.Set();
                }
                state.Listening = true;
                if (state.TimeoutTimer != null) state.TimeoutTimer.Dispose();
                VoiceState captured = state;
                state.TimeoutTimer = new Timer(delegate
                {
                    try { if (captured.Listening) captured.StopListen(); }
                    catch { }
                }, null, MaxSessionMs, Timeout.Infinite);
                return "{\"ok\":true,\"listening\":true}";
            }

            if (op == "finish")
            {
                if (!state.Listening && !state.GotResult)
                    return Fail("not_listening", null, 0);
                if (!state.ResultArrived.WaitOne(MaxSessionMs))
                {
                    state.StopListen();
                    return Fail("recognize_timeout", null, 0);
                }
                if (state.TimeoutTimer != null) { state.TimeoutTimer.Dispose(); state.TimeoutTimer = null; }
                state.Listening = false;
                if (!state.GotResult || string.IsNullOrEmpty(state.RecognizedText))
                    return Fail("no_speech", null, 0);
                // 低置信：不产出可执行结果，返回中文可读错误（含听到的文字，便于改字）。
                if (state.Confidence < MinConfidence)
                    return Fail("low_confidence", state.RecognizedText, state.Confidence);
                return Accepted(state.RecognizedText, state.Confidence, state.Grammar == "commands");
            }

            if (op == "cancel")
            {
                if (state.Listening) state.StopListen();
                if (state.TimeoutTimer != null) { state.TimeoutTimer.Dispose(); state.TimeoutTimer = null; }
                state.ResultArrived.Reset();
                state.RecognizedText = null;
                state.GotResult = false;
                return "{\"ok\":true,\"stopped\":true}";
            }

            if (op == "status")
            {
                return JsonObject("ok", "true", "listening", state.Listening ? "true" : "false",
                    "input", JsonString(state.InputMode));
            }

            if (op == "recognize")
            {
                object wavObj;
                string wav = request.TryGetValue("wav", out wavObj) ? wavObj as string : null;
                if (string.IsNullOrEmpty(wav) || !Path.IsPathRooted(wav))
                    return "{\"ok\":false,\"error\":\"wav_path_invalid\"}";
                if (!File.Exists(wav)) return "{\"ok\":false,\"error\":\"wav_missing\"}";
                // WAV 离线识别（测试路径）：一次性引擎，不碰麦克风。
                VoiceState wavState = BuildEngine(false);
                try
                {
                    // grammar:'commands' 自然指令文法（与麦克风路径同一套文法）。
                    object grammarObj;
                    string grammarName = request.TryGetValue("grammar", out grammarObj) ? grammarObj as string : null;
                    bool commandMode = grammarName == "commands";
                    if (commandMode) LoadCommandsGrammar(wavState.Engine, true);
                    wavState.InputMode = "wav";
                    wavState.Engine.SetInputToWaveFile(wav);
                    // 同步识别：带总超时（WAV 不会有实时拖长）。
                    RecognitionResult result = wavState.Engine.Recognize(TimeSpan.FromMilliseconds(20000));
                    if (result == null || string.IsNullOrEmpty(result.Text))
                        return Fail("no_speech", null, 0);
                    if (result.Confidence < MinConfidence)
                        return Fail("low_confidence", result.Text, result.Confidence);
                    return Accepted(result.Text, result.Confidence, commandMode);
                }
                finally
                {
                    try { wavState.Engine.Dispose(); } catch { }
                }
            }

            return "{\"ok\":false,\"error\":\"op_unknown\"}";
        }

        // 自然指令文法：把"指令"拆成 前导词/对象/副词/动作/尾词 的组合路径，
        // 覆盖日常口语里"先做某事 / 别做某事 / 看一眼状态"这类说法，
        // 而不是把整句写进词表。受语文法把候选空间压小，置信度显著高于自由听写，
        // 产品阈值 MinConfidence 保持不变（绝不因词表而降低）。
        // 词表只含通用词（动作、对象、语气词），不含任何具体测试句。
        private static void LoadCommandsGrammar(SpeechRecognitionEngine engine, bool replaceDictation)
        {
            CultureInfo zh = engine.RecognizerInfo.Culture;

            var lead = new Choices(new string[]
            {
                "请", "麻烦", "帮我", "帮我把", "把", "给我", "能不能", "你", "那个"
            });
            var obj = new Choices(new string[]
            {
                "任务", "检查", "进度", "菜单", "会话", "窗口", "全部", "这个", "那个",
                "现在的任务", "当前任务", "正在跑的任务", "现在的检查", "这个东西"
            });
            var adv = new Choices(new string[]
            {
                "先", "快", "马上", "赶紧", "再", "别", "不要", "稍微", "都", "接着"
            });
            var verb = new Choices(new string[]
            {
                "停", "停下", "停止", "暂停", "开始", "启动", "跑", "继续", "接着跑",
                "往下跑", "打开", "关闭", "关掉", "关", "看看", "看一下", "查看",
                "确认", "确定", "取消", "返回", "重来", "动", "碰", "改", "执行"
            });
            var tail = new Choices(new string[]
            {
                "一下", "吧", "呢", "了", "就行", "好吗", "谢谢", "啊",
                "到哪一步了", "到哪了", "怎么样了", "等我确认", "可以吗", "就行吧", "谢谢啊"
            });
            var status = new Choices(new string[]
            {
                "任务进度", "检查进度", "当前进度", "任务状态", "进度", "检查状态"
            });

            // A 对象在动作前：[lead][obj][adv]{0,2} verb [tail]
            var a = new GrammarBuilder();
            a.Culture = zh;
            a.Append(lead, 0, 1);
            a.Append(obj, 0, 1);
            a.Append(adv, 0, 2);
            a.Append(verb);
            a.Append(tail, 0, 1);

            // B 动作在对象前：[lead][adv]{0,2} verb [obj][tail]
            var b = new GrammarBuilder();
            b.Culture = zh;
            b.Append(lead, 0, 1);
            b.Append(adv, 0, 2);
            b.Append(verb);
            b.Append(obj, 0, 1);
            b.Append(tail, 0, 1);

            // C 最短指令：verb [tail]
            var c = new GrammarBuilder();
            c.Culture = zh;
            c.Append(verb);
            c.Append(tail, 0, 1);

            // D 状态名词短语：任务进度 / 检查进度
            var d = new GrammarBuilder();
            d.Culture = zh;
            d.Append(status);

            var top = new Choices();
            top.Add(a);
            top.Add(b);
            top.Add(c);
            top.Add(d);
            var root = new GrammarBuilder();
            root.Culture = zh;
            root.Append(top);

            var grammar = new Grammar(root);
            grammar.Name = "commands";
            if (replaceDictation)
            {
                // 指令通道：卸载听写，只保留受语文法（候选空间小 → 置信度高）。
                try { engine.UnloadAllGrammars(); } catch { }
            }
            engine.LoadGrammar(grammar);
        }

        // 意图抽取：在通过阈值的文本上做确定性匹配（不改置信度，仅用于回报，
        // 供宿主做「预览 → 授权」；命中不到动作就拒绝，避免把闲聊当指令）。
        private static readonly string[,] Actions = new string[,]
        {
            { "取消", "cancel" }, { "算了", "cancel" }, { "不用了", "cancel" },
            { "别动", "hold" }, { "别碰", "hold" }, { "等我确认", "hold" },
            { "停下来", "stop" }, { "停下", "stop" }, { "停止", "stop" },
            { "暂停", "pause" }, { "先停", "pause" }, { "停", "stop" },
            { "确认", "confirm" }, { "确定", "confirm" }, { "同意", "confirm" },
            { "继续", "resume" }, { "接着跑", "resume" }, { "往下跑", "resume" },
            { "接着", "resume" }, { "开始", "start" }, { "启动", "start" },
            { "执行", "start" }, { "重来", "restart" },
            { "打开菜单", "menu_open" }, { "关闭菜单", "menu_close" }, { "关掉菜单", "menu_close" },
            { "打开", "open" }, { "关闭", "close" }, { "关掉", "close" },
            { "到哪一步", "status" }, { "到哪了", "status" }, { "进度", "status" },
            { "状态", "status" }, { "查看", "status" }, { "看看", "status" }, { "看一下", "status" },
            { "返回", "back" }, { "退回去", "back" }
        };

        private static readonly string[] Objects =
        {
            "现在的任务", "当前任务", "正在跑的任务", "现在的检查",
            "任务", "检查", "进度", "菜单", "会话", "窗口", "全部"
        };

        private static string Strip(string text)
        {
            var sb = new StringBuilder(text.Length);
            foreach (char c in text)
                if (!char.IsWhiteSpace(c) && !char.IsPunctuation(c) && !char.IsSymbol(c)) sb.Append(c);
            return sb.ToString();
        }

        private static string IntentOf(string text, out string objectName)
        {
            string flat = Strip(text);
            objectName = null;
            foreach (string candidate in Objects)
            {
                if (flat.IndexOf(candidate, StringComparison.Ordinal) >= 0) { objectName = candidate; break; }
            }
            int bestIndex = -1;
            int bestLength = 0;
            string bestIntent = null;
            for (int i = 0; i < Actions.GetLength(0); i++)
            {
                string word = Actions[i, 0];
                int index = flat.IndexOf(word, StringComparison.Ordinal);
                if (index < 0) continue;
                if (bestIndex < 0 || index < bestIndex || (index == bestIndex && word.Length > bestLength))
                {
                    bestIndex = index;
                    bestLength = word.Length;
                    bestIntent = Actions[i, 1];
                }
            }
            return bestIntent;
        }

        // 通过阈值的结果：text/confidence 保持原形状（兼容日常语音调用），
        // 指令通道额外给 action/object 供宿主预览授权；抽不出动作则拒绝。
        private static string Accepted(string text, double confidence, bool commandMode)
        {
            if (!commandMode)
                return JsonObject("ok", "true", "text", JsonString(text),
                    "confidence", JsonNumber(confidence));

            string objectName;
            string action = IntentOf(text, out objectName);
            if (action == null)
                return Fail("unmatched_command", text, confidence);

            var parts = new List<string>
            {
                JsonString("ok") + ":true",
                JsonString("text") + ":" + JsonString(text),
                JsonString("confidence") + ":" + JsonNumber(confidence),
                JsonString("action") + ":" + JsonString(action),
            };
            if (objectName != null)
                parts.Add(JsonString("object") + ":" + JsonString(objectName));
            return "{" + string.Join(",", parts.ToArray()) + "}";
        }
    }
}
