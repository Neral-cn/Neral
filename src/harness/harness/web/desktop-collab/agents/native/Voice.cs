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
        private const double MinConfidence = 0.55;          // 低置信不产出
        private const int NoInputTimeoutMs = 6000;         // 开麦后无语音自动停
        private const int MaxSessionMs = 30000;             // 单次按住说话总上限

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
            if (useMic) state.Engine.SetInputToDefaultAudioDevice();
            // WAV 模式不调用 SetInputToDefaultAudioDevice：麦克风保持关闭。
            return state;
        }

        [STAThread]
        private static void Main()
        {
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
            TextWriter stdout = Console.Out;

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
                catch { stdout.WriteLine("{\"ok\":false,\"error\":\"request_invalid\"}"); stdout.Flush(); continue; }
                if (request == null) { stdout.WriteLine("{\"ok\":false,\"error\":\"request_not_object\"}"); stdout.Flush(); continue; }

                object opObj;
                string op = request.TryGetValue("op", out opObj) ? opObj as string : null;
                if (string.IsNullOrEmpty(op)) { stdout.WriteLine("{\"ok\":false,\"error\":\"op_required\"}"); stdout.Flush(); continue; }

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
                stdout.WriteLine(response);
                stdout.Flush();
            }

            // EOF 收尾：停识别、关引擎（麦克风随引擎释放）。
            if (state.Listening) state.StopListen();
            try { if (state.Engine != null) state.Engine.Dispose(); } catch { }
            Environment.Exit(0);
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
                state.Engine.RecognizeAsync(RecognizeMode.Single); // 麦克风此刻才打开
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
                    return "{\"ok\":false,\"error\":\"not_listening\"}";
                if (!state.ResultArrived.WaitOne(MaxSessionMs))
                {
                    state.StopListen();
                    return "{\"ok\":false,\"error\":\"recognize_timeout\"}";
                }
                if (state.TimeoutTimer != null) { state.TimeoutTimer.Dispose(); state.TimeoutTimer = null; }
                state.Listening = false;
                if (!state.GotResult || string.IsNullOrEmpty(state.RecognizedText))
                    return "{\"ok\":false,\"error\":\"no_speech\"}";
                if (state.Confidence < MinConfidence)
                    return JsonObject("ok", "false", "error", JsonString("low_confidence"),
                        "confidence", JsonNumber(state.Confidence));
                return JsonObject("ok", "true", "text", JsonString(state.RecognizedText),
                    "confidence", JsonNumber(state.Confidence));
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
                return JsonObject("ok", "true", "listening", state.Listening ? "true" : "false");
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
                    wavState.Engine.SetInputToWaveFile(wav);
                    // 同步识别：带总超时（WAV 不会有实时拖长）。
                    RecognitionResult result = wavState.Engine.Recognize(TimeSpan.FromMilliseconds(20000));
                    if (result == null || string.IsNullOrEmpty(result.Text))
                        return "{\"ok\":false,\"error\":\"no_speech\"}";
                    if (result.Confidence < MinConfidence)
                        return JsonObject("ok", "false", "error", JsonString("low_confidence"),
                            "confidence", JsonNumber(result.Confidence));
                    return JsonObject("ok", "true", "text", JsonString(result.Text),
                        "confidence", JsonNumber(result.Confidence));
                }
                finally
                {
                    try { wavState.Engine.Dispose(); } catch { }
                }
            }

            return "{\"ok\":false,\"error\":\"op_unknown\"}";
        }
    }
}
