// Neral · Windows 本机受限执行器（.NET Framework，csc 编译，无第三方依赖）。
//
// 协议：stdin 读一行 UTF-8 JSON，stdout 写一行 UTF-8 JSON。
//   { "op": "list" }              -> { "ok": true, "targets": [ { "id": "...", "title": "..." } ] }
//   { "op": "apply", "id": "...", "text": "..." } -> { "ok": true, "verified": true }
//  任何失败 -> { "ok": false, "error": "中文原因" }
//
// 边界：只允许用户已经打开的「系统记事本」窗口，以及与本程序同目录的 NeralFixture.exe
// 测试窗口。只向空编辑框插入文字并 WM_GETTEXT 读回，不发送任何全局键鼠、
// 不使用剪贴板、不截屏、不启动程序；文档内容既不读出口，也不出现在任何返回里。

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace Neral.Target
{
    internal static class Json
    {
        public static object Parse(string text)
        {
            int index = 0;
            object value = ReadValue(text, ref index);
            SkipSpace(text, ref index);
            if (index != text.Length) throw new FormatException("trailing");
            return value;
        }

        private static void SkipSpace(string s, ref int i)
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        }

        private static object ReadValue(string s, ref int i)
        {
            SkipSpace(s, ref i);
            if (i >= s.Length) throw new FormatException("eof");
            char c = s[i];
            if (c == '{') return ReadObject(s, ref i);
            if (c == '[') return ReadArray(s, ref i);
            if (c == '"') return ReadString(s, ref i);
            if (c == 't') { Expect(s, ref i, "true"); return true; }
            if (c == 'f') { Expect(s, ref i, "false"); return false; }
            if (c == 'n') { Expect(s, ref i, "null"); return null; }
            return ReadNumber(s, ref i);
        }

        private static void Expect(string s, ref int i, string word)
        {
            if (string.CompareOrdinal(s, i, word, 0, word.Length) != 0) throw new FormatException("literal");
            i += word.Length;
        }

        private static Dictionary<string, object> ReadObject(string s, ref int i)
        {
            var map = new Dictionary<string, object>(StringComparer.Ordinal);
            i++;
            SkipSpace(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return map; }
            while (true)
            {
                SkipSpace(s, ref i);
                if (i >= s.Length || s[i] != '"') throw new FormatException("key");
                string key = ReadString(s, ref i);
                SkipSpace(s, ref i);
                if (i >= s.Length || s[i] != ':') throw new FormatException("colon");
                i++;
                map[key] = ReadValue(s, ref i);
                SkipSpace(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == '}') { i++; return map; }
                throw new FormatException("object");
            }
        }

        private static List<object> ReadArray(string s, ref int i)
        {
            var list = new List<object>();
            i++;
            SkipSpace(s, ref i);
            if (i < s.Length && s[i] == ']') { i++; return list; }
            while (true)
            {
                list.Add(ReadValue(s, ref i));
                SkipSpace(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == ']') { i++; return list; }
                throw new FormatException("array");
            }
        }

        private static string ReadString(string s, ref int i)
        {
            i++;
            var builder = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return builder.ToString();
                if (c != '\\') { builder.Append(c); continue; }
                if (i >= s.Length) throw new FormatException("escape");
                char e = s[i++];
                switch (e)
                {
                    case '"': builder.Append('"'); break;
                    case '\\': builder.Append('\\'); break;
                    case '/': builder.Append('/'); break;
                    case 'b': builder.Append('\b'); break;
                    case 'f': builder.Append('\f'); break;
                    case 'n': builder.Append('\n'); break;
                    case 'r': builder.Append('\r'); break;
                    case 't': builder.Append('\t'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new FormatException("unicode");
                        builder.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        i += 4;
                        break;
                    default: throw new FormatException("escape");
                }
            }
            throw new FormatException("string");
        }

        private static double ReadNumber(string s, ref int i)
        {
            int start = i;
            while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
            if (start == i) throw new FormatException("number");
            return double.Parse(s.Substring(start, i - start), CultureInfo.InvariantCulture);
        }

        public static string Write(object value)
        {
            var builder = new StringBuilder();
            WriteValue(builder, value);
            return builder.ToString();
        }

        private static void WriteValue(StringBuilder builder, object value)
        {
            if (value == null) { builder.Append("null"); return; }
            if (value is bool) { builder.Append((bool)value ? "true" : "false"); return; }
            if (value is double) { builder.Append(((double)value).ToString("R", CultureInfo.InvariantCulture)); return; }
            if (value is int) { builder.Append(((int)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is string) { WriteString(builder, (string)value); return; }
            var map = value as IDictionary<string, object>;
            if (map != null)
            {
                builder.Append('{');
                bool first = true;
                foreach (var pair in map)
                {
                    if (!first) builder.Append(',');
                    first = false;
                    WriteString(builder, pair.Key);
                    builder.Append(':');
                    WriteValue(builder, pair.Value);
                }
                builder.Append('}');
                return;
            }
            var list = value as IEnumerable<object>;
            if (list != null)
            {
                builder.Append('[');
                bool first = true;
                foreach (var item in list)
                {
                    if (!first) builder.Append(',');
                    first = false;
                    WriteValue(builder, item);
                }
                builder.Append(']');
                return;
            }
            WriteString(builder, Convert.ToString(value, CultureInfo.InvariantCulture));
        }

        private static void WriteString(StringBuilder builder, string text)
        {
            builder.Append('"');
            foreach (char c in text)
            {
                switch (c)
                {
                    case '"': builder.Append("\\\""); break;
                    case '\\': builder.Append("\\\\"); break;
                    case '\n': builder.Append("\\n"); break;
                    case '\r': builder.Append("\\r"); break;
                    case '\t': builder.Append("\\t"); break;
                    default:
                        if (c < 0x20) builder.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else builder.Append(c);
                        break;
                }
            }
            builder.Append('"');
        }
    }

    internal sealed class TargetInfo
    {
        public IntPtr Hwnd;
        public uint Pid;
        public long Created;
        public string Path;
        public string Title;
        public string Kind;
        public string Id;
    }

    internal static class Native
    {
        public const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const int GWL_STYLE = -16;
        public const long ES_MULTILINE = 0x0004;
        public const long ES_READONLY = 0x0800;
        public const uint WM_SETTEXT = 0x000C;
        public const uint WM_GETTEXT = 0x000D;
        public const uint WM_GETTEXTLENGTH = 0x000E;
        public const long ES_PASSWORD = 0x0020;

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
        [DllImport("user32.dll")]
        public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLengthW(IntPtr hwnd);
        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")]
        public static extern bool IsWindowEnabled(IntPtr hwnd);
        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        public static extern IntPtr GetWindowLongPtr64(IntPtr hwnd, int index);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        public static extern IntPtr GetWindowLong32(IntPtr hwnd, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageW(IntPtr hwnd, uint message, IntPtr wParam, string lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageW(IntPtr hwnd, uint message, IntPtr wParam, StringBuilder lParam);
        [DllImport("user32.dll")]
        public static extern IntPtr SendMessageW(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(int access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        public static long Style(IntPtr hwnd)
        {
            IntPtr value = IntPtr.Size == 8 ? GetWindowLongPtr64(hwnd, GWL_STYLE) : GetWindowLong32(hwnd, GWL_STYLE);
            return value.ToInt64();
        }
    }

    internal static class Program
    {
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

        [STAThread]
        private static int Main()
        {
            string line;
            try
            {
                using (var reader = new StreamReader(Console.OpenStandardInput(), Utf8, false, 4096, false))
                    line = reader.ReadLine();
            }
            catch
            {
                Return(Failure("无法读取标准输入"));
                return 0;
            }

            object response;
            try
            {
                response = Handle(line);
            }
            catch (Exception)
            {
                // 任何异常都收敛成固定文案，绝不带出窗口或文档内容。
                response = Failure("执行器内部错误");
            }
            Return(response);
            return 0;
        }

        private static void Return(object value)
        {
            string text = Json.Write(value);
            byte[] bytes = Utf8.GetBytes(text + "\n");
            using (var stdout = Console.OpenStandardOutput())
            {
                stdout.Write(bytes, 0, bytes.Length);
                stdout.Flush();
            }
        }

        private static Dictionary<string, object> Failure(string reason)
        {
            return new Dictionary<string, object> { { "ok", false }, { "error", reason } };
        }

        private static object Handle(string line)
        {
            if (string.IsNullOrEmpty(line)) return Failure("缺少请求");
            Dictionary<string, object> request;
            try
            {
                request = Json.Parse(line) as Dictionary<string, object>;
            }
            catch
            {
                return Failure("请求不是合法 JSON");
            }
            if (request == null) return Failure("请求必须是 JSON 对象");

            object opValue;
            request.TryGetValue("op", out opValue);
            string op = opValue as string;
            if (op == "list")
            {
                return List();
            }
            if (op == "apply")
            {
                object idValue, textValue;
                request.TryGetValue("id", out idValue);
                request.TryGetValue("text", out textValue);
                string id = idValue as string;
                string text = textValue as string;
                if (string.IsNullOrEmpty(id)) return Failure("缺少目标 id");
                if (text == null) return Failure("缺少要写入的文本");
                if (!IsSingleLinePlain(text)) return Failure("只接受单行纯文本");
                return Apply(id, text);
            }
            return Failure("未知操作");
        }

        // 单行纯文本：不允许换行、制表符、其它控制字符，长度 1..2000。
        private static bool IsSingleLinePlain(string text)
        {
            if (text.Length == 0 || text.Length > 2000) return false;
            foreach (char c in text)
            {
                if (c < 0x20 || c == 0x7f) return false;
            }
            return true;
        }

        private static string SelfPath()
        {
            try { return Path.GetFullPath(System.Reflection.Assembly.GetEntryAssembly().Location); }
            catch { return string.Empty; }
        }

        private static object List()
        {
            var targets = new List<object>();
            foreach (TargetInfo info in EnumerateTargets())
            {
                targets.Add(new Dictionary<string, object> { { "id", info.Id }, { "title", info.Title } });
            }
            return new Dictionary<string, object> { { "ok", true }, { "targets", targets } };
        }

        private static bool IsSystemNotepad(string path)
        {
            string name = Path.GetFileName(path).ToLowerInvariant();
            if (name != "notepad.exe" && name != "notepad") return false;
            string full = path.ToLowerInvariant();
            string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows).ToLowerInvariant();
            if (windows.Length > 0 && (full == windows + "\\notepad.exe" ||
                full == windows + "\\system32\\notepad.exe" || full == windows + "\\syswow64\\notepad.exe")) return true;
            string apps = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles).ToLowerInvariant();
            return apps.Length > 0 && full.StartsWith(apps + "\\windowsapps\\microsoft.windowsnotepad_", StringComparison.Ordinal)
                && full.EndsWith("__8wekyb3d8bbwe\\notepad\\notepad.exe", StringComparison.Ordinal);
        }

        private static bool IsLocalFixture(string path)
        {
            if (Path.GetFileName(path).ToLowerInvariant() != "neralfixture.exe") return false;
            string self = SelfPath();
            if (self.Length == 0) return false;
            string selfDir = Path.GetDirectoryName(self);
            string fixtureDir = Path.GetDirectoryName(path);
            if (string.IsNullOrEmpty(selfDir) || string.IsNullOrEmpty(fixtureDir)) return false;
            return string.Equals(Path.GetFullPath(selfDir), Path.GetFullPath(fixtureDir), StringComparison.OrdinalIgnoreCase);
        }

        private static long CreationTime(uint pid)
        {
            IntPtr handle = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) return 0;
            try
            {
                long created, exited, kernel, user;
                if (!Native.GetProcessTimes(handle, out created, out exited, out kernel, out user)) return 0;
                return created;
            }
            finally
            {
                Native.CloseHandle(handle);
            }
        }

        private static string ProcessPath(uint pid)
        {
            IntPtr handle = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) return null;
            try
            {
                var builder = new StringBuilder(1024);
                int size = builder.Capacity;
                if (!Native.QueryFullProcessImageNameW(handle, 0, builder, ref size)) return null;
                return builder.ToString(0, size);
            }
            finally
            {
                Native.CloseHandle(handle);
            }
        }

        private static string Title(IntPtr hwnd)
        {
            int length = Native.GetWindowTextLengthW(hwnd);
            if (length <= 0) return string.Empty;
            var builder = new StringBuilder(length + 1);
            Native.GetWindowTextW(hwnd, builder, builder.Capacity);
            return builder.ToString();
        }

        // id 绑定窗口句柄、进程、进程创建时间与目标身份（路径哈希），换进程或重启即失效。
        private static string MakeId(IntPtr hwnd, uint pid, long created, string path)
        {
            uint hash = 2166136261;
            foreach (char c in path.ToLowerInvariant())
            {
                hash ^= c;
                hash *= 16777619;
            }
            return string.Format(CultureInfo.InvariantCulture, "{0:x8}-{1:x8}-{2:x}-{3:x}-{4:x8}",
                pid, (int)(created & 0xffffffff), hwnd.ToInt64(), (int)(created >> 32), hash);
        }

        private static List<TargetInfo> EnumerateTargets()
        {
            var found = new List<TargetInfo>();
            Native.EnumWindows(delegate(IntPtr hwnd, IntPtr unused)
            {
                if (!Native.IsWindowVisible(hwnd) || !Native.IsWindowEnabled(hwnd)) return true;
                uint pid;
                Native.GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0) return true;
                string path = ProcessPath(pid);
                if (path == null) return true;
                string kind = null;
                if (IsSystemNotepad(path)) kind = "notepad";
                else if (IsLocalFixture(path)) kind = "fixture";
                if (kind == null) return true;
                string title = Title(hwnd);
                if (title.Length == 0) return true;
                List<Candidate> fields = EditableFields(hwnd);
                if (fields.Count != 1 || Native.SendMessageW(fields[0].Hwnd, Native.WM_GETTEXTLENGTH,
                    IntPtr.Zero, IntPtr.Zero) != IntPtr.Zero) return true;
                long created = CreationTime(pid);
                if (created == 0) return true;
                found.Add(new TargetInfo
                {
                    Hwnd = hwnd, Pid = pid, Created = created, Path = path,
                    Title = title, Kind = kind, Id = MakeId(hwnd, pid, created, path + "|" + title)
                        + "-" + fields[0].Hwnd.ToInt64().ToString("x"),
                });
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private static TargetInfo FindTarget(string id)
        {
            foreach (TargetInfo info in EnumerateTargets())
            {
                if (string.Equals(info.Id, id, StringComparison.Ordinal)) return info;
            }
            return null;
        }

        private sealed class Candidate
        {
            public IntPtr Hwnd;
        }

        private static string ClassName(IntPtr hwnd)
        {
            var builder = new StringBuilder(256);
            int length = Native.GetClassNameW(hwnd, builder, builder.Capacity);
            return length > 0 ? builder.ToString(0, length) : string.Empty;
        }

        // 只认真正的文本编辑控件类：Edit、RichEdit/富文本、WinForms 的 ...EDIT... 类。
        // 组合框里的 Edit 是单行、没有 ES_MULTILINE，会被后面的样式检查筛掉。
        private static bool IsEditClass(IntPtr hwnd)
        {
            string name = ClassName(hwnd).ToUpperInvariant();
            if (name.Length == 0) return false;
            return name.StartsWith("EDIT", StringComparison.Ordinal)
                || name.StartsWith("RICHEDIT", StringComparison.Ordinal)
                || name.Contains("RICHEDIT")
                || name.Contains("EDIT");
        }

        private static List<Candidate> EditableFields(IntPtr hwnd)
        {
            var result = new List<Candidate>();
            if (!Native.IsWindow(hwnd)) return result;
            Native.EnumChildWindows(hwnd, delegate(IntPtr child, IntPtr unused)
            {
                if (!Native.IsWindowVisible(child) || !Native.IsWindowEnabled(child)) return true;
                  uint parentPid, childPid;
                  Native.GetWindowThreadProcessId(hwnd, out parentPid);
                  Native.GetWindowThreadProcessId(child, out childPid);
                  if (childPid == 0 || childPid != parentPid || !IsEditClass(child)) return true;
                long style = Native.Style(child);
                if ((style & Native.ES_MULTILINE) == 0) return true;     // 必须多行
                if ((style & Native.ES_READONLY) != 0) return true;      // 必须可编辑
                if ((style & Native.ES_PASSWORD) != 0) return true;      // 绝不碰密码框
                result.Add(new Candidate { Hwnd = child });
                return true;
            }, IntPtr.Zero);
            return result;
        }

        private static string CurrentText(Candidate candidate)
        {
            IntPtr length = Native.SendMessageW(candidate.Hwnd, Native.WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero);
            int chars = length.ToInt64() > 0 ? (int)Math.Min(length.ToInt64(), 65536) : 0;
            if (chars <= 0) return string.Empty;
            var builder = new StringBuilder(chars + 1);
            Native.SendMessageW(candidate.Hwnd, Native.WM_GETTEXT, new IntPtr(builder.Capacity), builder);
            return builder.ToString();
        }

        private static object Apply(string id, string text)
        {
            TargetInfo target = FindTarget(id);
            if (target == null) return Failure("目标窗口已不存在或已不是同一进程，请重新 list");

            // 再核对一次绑定：句柄仍属同一 pid，进程创建时间未变，路径未变。
            uint pid;
            Native.GetWindowThreadProcessId(target.Hwnd, out pid);
            if (pid != target.Pid) return Failure("目标窗口已更换进程");
            if (CreationTime(pid) != target.Created) return Failure("目标进程已重启，绑定失效");
            string path = ProcessPath(pid);
            if (path == null || !string.Equals(path, target.Path, StringComparison.OrdinalIgnoreCase))
                return Failure("目标进程路径已变化");

            List<Candidate> candidates = EditableFields(target.Hwnd);
            if (candidates.Count == 0) return Failure("目标窗口里没有可编辑的多行文本框");
            if (candidates.Count > 1) return Failure("目标窗口存在多个可编辑文本框，无法唯一确定");

            Candidate field = candidates[0];
            if (Native.SendMessageW(field.Hwnd, Native.WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero) != IntPtr.Zero)
                return Failure("目标文本框已有内容，拒绝覆盖");
            if (!id.EndsWith("-" + field.Hwnd.ToInt64().ToString("x"), StringComparison.Ordinal)
                || Title(target.Hwnd) != target.Title) return Failure("目标标签页已变化");

            // Clear any selection and insert with undo support. Never replace a document.
            Native.SendMessageW(field.Hwnd, 0x00B1, IntPtr.Zero, IntPtr.Zero); // EM_SETSEL
            if (Native.SendMessageW(field.Hwnd, Native.WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero) != IntPtr.Zero)
                return Failure("文档已变化，取消写入");
            Native.SendMessageW(field.Hwnd, 0x00C2, new IntPtr(1), text); // EM_REPLACESEL

            // 读回校验：只比较是否相等，绝不把内容放回响应。
            string after = CurrentText(field);
            if (!string.Equals(after, text, StringComparison.Ordinal)) return Failure("写入后读回不一致");
            return new Dictionary<string, object> { { "ok", true }, { "verified", true } };
        }
    }
}
