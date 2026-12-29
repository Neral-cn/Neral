// NeralFixture：Embedded Freefall 集成的 WinForms 临时测试窗。
// 进程名 NeralFixture.exe，与 Pi 的 Target.exe 同目录（由 fixture-test.cjs 复制布置）。
//
// 行协议：每次通过 stdin 传一行 UTF-8 JSON，stdout 回一行 JSON。
//   {op:"list"}                    -> {ok:true,targets:[{id,title}]}
//   {op:"apply",id:<int>,text:...}  -> {ok:true,verified:true}（首次写入并回读验证）
//                                     再次对同一 id apply -> {ok:false,error:"already_applied"}
//   窗已关闭后任何 op            -> {ok:false,error:"window_closed"}
//
// 安全边界：只操作自己创建的 NeralFixture 窗口（进程内 Form 实例），
// 不枚举/不触碰任何其他进程的窗口；id 必须是 list 返回的 id。
// .NET Framework WinForms，csc 单文件编译（C# 5，匿名委托不用 lambda），无外部依赖。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace NeralFixture
{
    internal static class Program
    {
        private const string WindowTitle = "NeralFixture 测试窗";

        // 可变状态集中在一个类：UI 线程匿名委托直接读写字段，无 ref 捕获问题。
        private class State
        {
            public Form Form;
            public TextBox Box;
            public int WindowId;
            public bool Created;
            public volatile bool Closed;
            public bool Applied;
        }

        // ---- 极简 JSON（本协议形状足够） ----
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

        // ---- 主循环 ----
        [STAThread]
        private static void Main()
        {
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
            TextWriter stdout = Console.Out;

            var state = new State();

            // UI 操作队列：stdin 读线程投递，专用 UI 线程消费（WinForms 单线程要求）。
            var uiQueue = new Queue<Action>();
            var uiLock = new object();
            var uiWork = new AutoResetEvent(false);
            var uiStop = new ManualResetEvent(false);

            var uiThread = new Thread(UiPump);
            uiThread.IsBackground = true;
            uiThread.Start(new object[] { uiQueue, uiLock, uiWork, uiStop });

            Action<Action> post = delegate(Action a)
            {
                lock (uiLock) uiQueue.Enqueue(a);
                uiWork.Set();
            };

            var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            while (true)
            {
                string line = reader.ReadLine();
                if (line == null) break;
                string trimmed = line.Trim();
                if (trimmed.Length == 0) continue;

                string response = Handle(trimmed, state, post);
                stdout.WriteLine(response);
                stdout.Flush();
            }

            uiStop.Set();
            uiWork.Set();
            if (state.Form != null && !state.Form.IsDisposed)
            {
                try { state.Form.Close(); } catch { }
            }
            Environment.Exit(0);
        }

        private static void UiPump(object arg)
        {
            object[] parts = (object[])arg;
            var uiQueue = (Queue<Action>)parts[0];
            var uiLock = (object)parts[1];
            var uiWork = (AutoResetEvent)parts[2];
            var uiStop = (ManualResetEvent)parts[3];
            while (!uiStop.WaitOne(0))
            {
                Action item = null;
                lock (uiLock)
                {
                    if (uiQueue.Count > 0) item = uiQueue.Dequeue();
                }
                if (item == null) { uiWork.WaitOne(50); continue; }
                try { item(); }
                catch { /* 单项失败不终止泵 */ }
            }
        }

        private static string Handle(string trimmed, State state, Action<Action> post)
        {
            Dictionary<string, object> request;
            try { request = ParseJson(trimmed) as Dictionary<string, object>; }
            catch { return "{\"ok\":false,\"error\":\"request_invalid\"}"; }
            if (request == null) return "{\"ok\":false,\"error\":\"request_not_object\"}";

            object opObj;
            string op = request.TryGetValue("op", out opObj) ? opObj as string : null;
            if (string.IsNullOrEmpty(op)) return "{\"ok\":false,\"error\":\"op_required\"}";
            if (state.Closed) return "{\"ok\":false,\"error\":\"window_closed\"}";

            if (op == "list")
            {
                if (!state.Created)
                {
                    var made = new ManualResetEvent(false);
                    var holder = new Exception[1];
                    post(delegate
                    {
                        try
                        {
                            var form = new Form();
                            form.Text = WindowTitle;
                            form.Width = 480;
                            form.Height = 320;
                            form.StartPosition = FormStartPosition.Manual;
                            form.Location = new System.Drawing.Point(80, 80);
                            form.ShowInTaskbar = false;
                            var box = new TextBox();
                            box.Multiline = true;
                            box.Dock = DockStyle.Fill;
                            box.ScrollBars = ScrollBars.Vertical;
                            form.Controls.Add(box);
                            form.FormClosed += delegate { state.Closed = true; };
                            state.WindowId = unchecked((int)form.Handle.ToInt64());
                            state.Form = form;
                            state.Box = box;
                            state.Created = true;
                        }
                        catch (Exception ex) { holder[0] = ex; }
                        finally { made.Set(); }
                    });
                    if (!made.WaitOne(5000) || holder[0] != null || !state.Created)
                        return "{\"ok\":false,\"error\":\"window_create_failed\"}";
                }
                string target = JsonObject("id", state.WindowId.ToString(CultureInfo.InvariantCulture),
                    "title", JsonString(WindowTitle));
                return JsonObject("ok", "true", "targets", "[" + target + "]");
            }

            if (op == "apply")
            {
                if (!state.Created) return "{\"ok\":false,\"error\":\"no_window\"}";
                object idObj;
                if (!request.TryGetValue("id", out idObj) || !(idObj is long) ||
                    (long)idObj != state.WindowId)
                    return "{\"ok\":false,\"error\":\"id_invalid\"}";
                if (state.Form == null || state.Form.IsDisposed)
                    return "{\"ok\":false,\"error\":\"window_closed\"}";
                object textObj;
                string text = request.TryGetValue("text", out textObj) ? textObj as string : null;
                if (text == null) return "{\"ok\":false,\"error\":\"text_required\"}";
                if (state.Applied) return "{\"ok\":false,\"error\":\"already_applied\"}";

                var done = new ManualResetEvent(false);
                var readBack = new string[1];
                var applyError = new Exception[1];
                post(delegate
                {
                    try
                    {
                        state.Form.Show();
                        state.Form.Activate();
                        Application.DoEvents();
                        state.Box.Clear();
                        state.Box.AppendText(text);
                        Application.DoEvents();
                        readBack[0] = state.Box.Text;
                    }
                    catch (Exception ex) { applyError[0] = ex; }
                    finally { done.Set(); }
                });
                if (!done.WaitOne(5000)) return "{\"ok\":false,\"error\":\"apply_timeout\"}";
                if (applyError[0] != null) return "{\"ok\":false,\"error\":\"apply_failed\"}";
                if (!string.Equals(readBack[0], text, StringComparison.Ordinal))
                    return "{\"ok\":false,\"error\":\"verify_failed\"}";
                state.Applied = true;
                return "{\"ok\":true,\"verified\":true}";
            }

            return "{\"ok\":false,\"error\":\"op_unknown\"}";
        }
    }
}
