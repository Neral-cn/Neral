// Neral · Windows 通用 UI Automation 执行器（.NET Framework，系统 csc 编译，无第三方依赖）。
//
// 协议：stdin 读一行 UTF-8 JSON，stdout 写一行 UTF-8 JSON。
//   { "op": "list" }                       -> { "ok": true, "targets": [ { "id", "title", "app" } ] }
//   { "op": "inspect", "id": "..." }       -> { "ok": true, "controls": [ { "key", "name", "role", "actions" } ] }
//   { "op": "apply", "id": "...", "key": "...", "action": "...", "text": "..." }
//                                          -> { "ok": true, "verified": bool, "detail": "中文说明" }
// 任何失败 -> { "ok": false, "error": "中文原因" }
//
// 边界：只处理用户可见的普通应用窗口（Win32/WPF/浏览器/办公软件），排除终端、系统安全界面
// 与密码框；只通过 UI Automation 的 Pattern 执行动作，不发送全局键鼠、不读写剪贴板、不截屏；
// 任何响应都不包含输入框内容。

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace Neral.Desktop
{
    internal static class Json
    {
        public static object Parse(string text)
        {
            int index = 0;
            object value = ReadValue(text, ref index);
            Skip(text, ref index);
            if (index != text.Length) throw new FormatException("trailing");
            return value;
        }

        private static void Skip(string s, ref int i)
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        }

        private static object ReadValue(string s, ref int i)
        {
            Skip(s, ref i);
            if (i >= s.Length) throw new FormatException("eof");
            char c = s[i];
            if (c == '{') return ReadObject(s, ref i);
            if (c == '[') return ReadArray(s, ref i);
            if (c == '"') return ReadString(s, ref i);
            if (c == 't') { Word(s, ref i, "true"); return true; }
            if (c == 'f') { Word(s, ref i, "false"); return false; }
            if (c == 'n') { Word(s, ref i, "null"); return null; }
            return ReadNumber(s, ref i);
        }

        private static void Word(string s, ref int i, string word)
        {
            if (string.CompareOrdinal(s, i, word, 0, word.Length) != 0) throw new FormatException("literal");
            i += word.Length;
        }

        private static Dictionary<string, object> ReadObject(string s, ref int i)
        {
            var map = new Dictionary<string, object>(StringComparer.Ordinal);
            i++;
            Skip(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return map; }
            while (true)
            {
                Skip(s, ref i);
                if (i >= s.Length || s[i] != '"') throw new FormatException("key");
                string key = ReadString(s, ref i);
                Skip(s, ref i);
                if (i >= s.Length || s[i] != ':') throw new FormatException("colon");
                i++;
                map[key] = ReadValue(s, ref i);
                Skip(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == '}') { i++; return map; }
                throw new FormatException("object");
            }
        }

        private static List<object> ReadArray(string s, ref int i)
        {
            var list = new List<object>();
            i++;
            Skip(s, ref i);
            if (i < s.Length && s[i] == ']') { i++; return list; }
            while (true)
            {
                list.Add(ReadValue(s, ref i));
                Skip(s, ref i);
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
            if (value is int) { builder.Append(((int)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is double) { builder.Append(((double)value).ToString("R", CultureInfo.InvariantCulture)); return; }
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
        public string App;
        public string Id;
    }

    internal static class Native
    {
        public const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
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
        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(int access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        public static string ClassName(IntPtr hwnd)
        {
            var builder = new StringBuilder(256);
            int length = GetClassNameW(hwnd, builder, builder.Capacity);
            return length > 0 ? builder.ToString(0, length) : string.Empty;
        }

        public static bool IsCloaked(IntPtr hwnd)
        {
            try
            {
                int cloaked;
                if (DwmGetWindowAttribute(hwnd, 14 /* DWMWA_CLOAKED */, out cloaked, sizeof(int)) != 0) return false;
                return cloaked != 0;
            }
            catch { return false; }
        }
    }

    internal static class Program
    {
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
        private const int MaxControls = 400;

        private static readonly HashSet<string> BlockedProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "windowsterminal", "openconsole", "conhost", "cmd", "powershell", "pwsh", "wsl", "bash",
            "mintty", "alacritty", "wezterm", "hyper", "tabby", "warp", "git-bash", "cmder",
            "logonui", "lockscreen", "consent", "useraccountcontrol", "credentialuibroker",
            "taskmgr", "securityhealthui", "smartscreen", "msmpeng", "ngciso",
        };

        private static readonly HashSet<string> BlockedClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "CredentialDialogXamlHost", "Shell_TrayWnd", "Progman", "WorkerW",
            "LockScreenBackstopFrame", "Windows.UI.Core.CoreWindow",
        };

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
            try { response = Handle(line); }
            catch { response = Failure("执行器内部错误"); }
            Return(response);
            return 0;
        }

        private static void Return(object value)
        {
            byte[] bytes = Utf8.GetBytes(Json.Write(value) + "\n");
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
            try { request = Json.Parse(line) as Dictionary<string, object>; }
            catch { return Failure("请求不是合法 JSON"); }
            if (request == null) return Failure("请求必须是 JSON 对象");

            object opValue;
            request.TryGetValue("op", out opValue);
            string op = opValue as string;
            if (op == "list") return List();
            if (op == "inspect") return Inspect(request);
            if (op == "apply") return Apply(request);
            return Failure("未知操作");
        }

        private static string Text(Dictionary<string, object> request, string key)
        {
            object value;
            request.TryGetValue(key, out value);
            return value as string;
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
            finally { Native.CloseHandle(handle); }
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
            finally { Native.CloseHandle(handle); }
        }

        private static string WindowTitle(IntPtr hwnd)
        {
            int length = Native.GetWindowTextLengthW(hwnd);
            if (length <= 0) return string.Empty;
            var builder = new StringBuilder(length + 1);
            Native.GetWindowTextW(hwnd, builder, builder.Capacity);
            return builder.ToString();
        }

        private static uint PathHash(string path)
        {
            uint hash = 2166136261;
            foreach (char c in path.ToLowerInvariant())
            {
                hash ^= c;
                hash *= 16777619;
            }
            return hash;
        }

        // id 绑定：进程号、进程创建时间、窗口句柄、镜像路径哈希。任一变化即视为另一个目标。
        private static string MakeId(IntPtr hwnd, uint pid, long created, string path)
        {
            return string.Format(CultureInfo.InvariantCulture, "{0:x8}-{1:x8}-{2:x}-{3:x8}",
                pid, (int)(created & 0xffffffff), hwnd.ToInt64(), PathHash(path));
        }

        private static bool Blocked(uint pid, string path, IntPtr hwnd)
        {
            string name = Path.GetFileNameWithoutExtension(path);
            if (BlockedProcesses.Contains(name)) return true;
            if (string.IsNullOrEmpty(path)) return true;
            if (BlockedClasses.Contains(Native.ClassName(hwnd))) return true;
            if (pid == (uint)System.Diagnostics.Process.GetCurrentProcess().Id) return true;
            return false;
        }

        private static List<TargetInfo> Enumerate()
        {
            var found = new List<TargetInfo>();
            Native.EnumWindows(delegate(IntPtr hwnd, IntPtr unused)
            {
                if (!Native.IsWindowVisible(hwnd) || !Native.IsWindowEnabled(hwnd)) return true;
                if (Native.IsCloaked(hwnd)) return true;
                string title = WindowTitle(hwnd);
                if (title.Length == 0) return true;
                uint pid;
                Native.GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0) return true;
                string path = ProcessPath(pid);
                if (string.IsNullOrEmpty(path)) return true;
                if (Blocked(pid, path, hwnd)) return true;
                long created = CreationTime(pid);
                if (created == 0) return true;
                found.Add(new TargetInfo
                {
                    Hwnd = hwnd, Pid = pid, Created = created, Path = path, Title = title,
                    App = Path.GetFileNameWithoutExtension(path),
                    Id = MakeId(hwnd, pid, created, path),
                });
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private static TargetInfo FindTarget(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            foreach (TargetInfo info in Enumerate())
                if (string.Equals(info.Id, id, StringComparison.Ordinal)) return info;
            return null;
        }

        private static object List()
        {
            var targets = new List<object>();
            foreach (TargetInfo info in Enumerate())
            {
                targets.Add(new Dictionary<string, object>
                {
                    { "id", info.Id }, { "title", info.Title }, { "app", info.App },
                });
            }
            return new Dictionary<string, object> { { "ok", true }, { "targets", targets } };
        }

        private sealed class ControlInfo
        {
            public AutomationElement Element;
            public string Key;
            public string Name;
            public string Role;
            public List<string> Actions = new List<string>();
            public bool IsPassword;
            // 开关类控件的当前状态；读不到就保持 null（响应里省略该字段）。
            public bool? Checked;
        }

        // 三态：明确 false 才可操作；true 或读取异常都按敏感处理，绝不写入。
        private static bool Sensitive(AutomationElement element)
        {
            try { return element.Current.IsPassword; }
            catch { return true; }
        }

        private static string KeyOf(AutomationElement element, int ordinal)
        {
            try
            {
                int[] runtime = element.GetRuntimeId();
                if (runtime != null && runtime.Length > 0)
                {
                    var builder = new StringBuilder("r");
                    foreach (int part in runtime) builder.Append(part.ToString("x", CultureInfo.InvariantCulture)).Append('.');
                    return builder.ToString(0, builder.Length - 1);
                }
            }
            catch { /* 退回组合键 */ }
            string automationId = string.Empty;
            try { automationId = element.Current.AutomationId ?? string.Empty; } catch { }
            string role = string.Empty;
            try { role = element.Current.ControlType.ProgrammaticName; } catch { }
            return string.Format(CultureInfo.InvariantCulture, "k{0:x8}.{1}.{2}", PathHash(automationId + "|" + role), role, ordinal);
        }

        private static ControlInfo Describe(AutomationElement element, int ordinal)
        {
            if (Sensitive(element)) return null;
            var info = new ControlInfo { Element = element, Key = KeyOf(element, ordinal), IsPassword = true };
            try
            {
                info.Name = element.Current.Name ?? string.Empty;
                info.Role = element.Current.ControlType.ProgrammaticName ?? string.Empty;
            }
            catch { return null; }
            // 文本类控件的 Name 常直接等于内容：一律不回传，只保留标签（LabeledBy）或空串。
            if (info.Role == "ControlType.Edit" || info.Role == "ControlType.Document" || info.Role == "ControlType.Text")
            {
                string label = string.Empty;
                try
                {
                    AutomationElement labelled = element.Current.LabeledBy;
                    if (labelled != null) label = labelled.Current.Name ?? string.Empty;
                }
                catch { label = string.Empty; }
                info.Name = label;
            }
            if (info.Name.Length > 120) info.Name = info.Name.Substring(0, 120);

            object pattern;
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) info.Actions.Add("invoke");
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                var value = pattern as ValuePattern;
                if (value != null && !value.Current.IsReadOnly) info.Actions.Add("setValue");
            }
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) info.Actions.Add("select");
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
            {
                info.Actions.Add("toggle");
                var toggle = pattern as TogglePattern;
                if (toggle != null)
                {
                    try
                    {
                        ToggleState state = toggle.Current.ToggleState;
                        if (state == ToggleState.On) info.Checked = true;
                        else if (state == ToggleState.Off) info.Checked = false;
                    }
                    catch { info.Checked = null; }
                }
            }
            if (element.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern))
            {
                var scroll = pattern as ScrollPattern;
                if (scroll != null && scroll.Current.VerticallyScrollable) { info.Actions.Add("scrollUp"); info.Actions.Add("scrollDown"); }
            }
            info.IsPassword = false;
            return info.Actions.Count > 0 ? info : null;
        }

        // 真正读一遍控件树：UIA/COM 出错时抛出，由 Controls 决定是否重试。
        private static List<ControlInfo> ReadControls(AutomationElement root)
        {
            var list = new List<ControlInfo>();
            // 不吞异常：跨进程 UIA 失败（RPC 延迟、provider 忙、ElementNotAvailable）
            // 必须让调用方知道，不能伪装成“没有控件”。
            AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            int ordinal = 0;
            foreach (AutomationElement element in all)
            {
                ordinal++;
                if (list.Count >= MaxControls) break;
                try
                {
                    if (!element.Current.IsControlElement) continue;
                    if (element.Current.IsOffscreen) continue;
                }
                catch { continue; }
                ControlInfo info;
                try { info = Describe(element, ordinal); }
                catch { info = null; }
                if (info != null) list.Add(info);
            }
            return list;
        }

        // null 表示 UIA 暂不可用（已重试过）；空列表表示目标窗口确实没有可操作控件。
        private static List<ControlInfo> Controls(AutomationElement root)
        {
            List<ControlInfo> last = null;
            for (int attempt = 0; attempt < 2; attempt += 1)
            {
                try
                {
                    List<ControlInfo> list = ReadControls(root);
                    if (list.Count > 0) return list;
                    // 树为空：可能是惰性代理（Chromium）或正忙，等一会儿再看一次。
                    last = list;
                }
                catch
                {
                    last = null;
                }
                if (attempt == 0) Thread.Sleep(150);
            }
            return last;
        }

        private static object Inspect(Dictionary<string, object> request)
        {
            string id = Text(request, "id");
            if (string.IsNullOrEmpty(id)) return Failure("缺少目标 id");
            TargetInfo target = FindTarget(id);
            if (target == null) return Failure("目标窗口已不存在或已更换进程，请重新 list");
            AutomationElement root;
            try { root = AutomationElement.FromHandle(target.Hwnd); }
            catch { return Failure("无法访问目标窗口的 UI Automation 树"); }
            if (root == null) return Failure("无法访问目标窗口的 UI Automation 树");

            List<ControlInfo> found = Controls(root);
            if (found == null) return Failure("UI Automation 暂时不可用（目标忙或无响应），请重试");

            var controls = new List<object>();
            foreach (ControlInfo info in found)
            {
                var actions = new List<object>();
                foreach (string action in info.Actions) actions.Add(action);
                var entry = new Dictionary<string, object>
                {
                    { "key", info.Key }, { "name", info.Name }, { "role", info.Role }, { "actions", actions },
                };
                if (info.Checked.HasValue) entry["checked"] = info.Checked.Value;
                controls.Add(entry);
            }
            return new Dictionary<string, object> { { "ok", true }, { "controls", controls } };
        }

        private static bool WaitFor(Func<bool> predicate, int attempts, int delayMs)
        {
            for (int i = 0; i < attempts; i++)
            {
                try { if (predicate()) return true; } catch { return false; }
                Thread.Sleep(delayMs);
            }
            return false;
        }

        private static object Apply(Dictionary<string, object> request)
        {
            string id = Text(request, "id");
            string key = Text(request, "key");
            string action = Text(request, "action");
            string text = Text(request, "text");
            if (string.IsNullOrEmpty(id)) return Failure("缺少目标 id");
            if (string.IsNullOrEmpty(key)) return Failure("缺少控件 key");
            if (string.IsNullOrEmpty(action)) return Failure("缺少 action");
            bool? expectedChecked = null;
            object expectedRaw;
            if (request.TryGetValue("expectedChecked", out expectedRaw))
            {
                if (!(expectedRaw is bool)) return Failure("expectedChecked 必须是布尔值");
                expectedChecked = (bool)expectedRaw;
            }
            if (text != null && text.Length > 2000) return Failure("文本超过 2000 字符");
            if (text != null && text.IndexOf('\0') >= 0) return Failure("文本包含空字符");

            TargetInfo target = FindTarget(id);
            if (target == null) return Failure("目标窗口已不存在或已更换进程，请重新 list");

            AutomationElement root;
            try { root = AutomationElement.FromHandle(target.Hwnd); }
            catch { return Failure("无法访问目标窗口的 UI Automation 树"); }

            List<ControlInfo> found = Controls(root);
            if (found == null) return Failure("UI Automation 暂时不可用（目标忙或无响应），请重试");

            ControlInfo control = null;
            foreach (ControlInfo candidate in found)
            {
                if (string.Equals(candidate.Key, key, StringComparison.Ordinal)) { control = candidate; break; }
            }
            if (control == null) return Failure("控件不存在或已失效，请重新 inspect");
            if (!control.Actions.Contains(action)) return Failure("该控件不支持 " + action);

            try
            {
                object pattern;
                switch (action)
                {
                    case "invoke":
                    {
                        if (!control.Element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return Failure("控件不支持 invoke");
                        ((InvokePattern)pattern).Invoke();
                        return Ok(false, "已触发 invoke；该控件没有可回读的状态");
                    }
                    case "setValue":
                    {
                        if (text == null) return Failure("setValue 需要 text");
                        if (!control.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return Failure("控件不支持 setValue");
                        var value = (ValuePattern)pattern;
                        if (value.Current.IsReadOnly) return Failure("控件为只读，拒绝写入");
                        value.SetValue(text);
                        bool matched = WaitFor(delegate { return string.Equals(value.Current.Value, text, StringComparison.Ordinal); }, 10, 30);
                        if (!matched) return Failure("写入后回读不一致");
                        return Ok(true, "已写入并回读一致");
                    }
                    case "select":
                    {
                        if (!control.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) return Failure("控件不支持 select");
                        var selection = (SelectionItemPattern)pattern;
                        selection.Select();
                        bool selected = WaitFor(delegate { return selection.Current.IsSelected; }, 10, 30);
                        return selected ? Ok(true, "已选中并回读确认") : Failure("选择后回读仍为未选中");
                    }
                    case "toggle":
                    {
                        if (!control.Element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) return Failure("控件不支持 toggle");
                        var toggle = (TogglePattern)pattern;
                        ToggleState before = toggle.Current.ToggleState;
                        // 可选：先核对当前状态，与预期不符就拒绝切换，避免误改用户设置。
                        if (expectedChecked.HasValue)
                        {
                            bool? current = before == ToggleState.On ? true : before == ToggleState.Off ? false : (bool?)null;
                            if (current == null) return Failure("无法读取开关当前状态，拒绝切换");
                            if (current.Value != expectedChecked.Value) return Failure("开关当前状态与预期不符，拒绝切换");
                        }
                        toggle.Toggle();
                        bool changed = WaitFor(delegate { return toggle.Current.ToggleState != before; }, 10, 30);
                        return changed ? Ok(true, "状态已翻转并回读确认") : Failure("切换后回读状态未变化");
                    }
                    case "scrollUp":
                    case "scrollDown":
                    {
                        if (!control.Element.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) return Failure("控件不支持滚动");
                        var scroll = (ScrollPattern)pattern;
                        if (!scroll.Current.VerticallyScrollable) return Failure("控件不可垂直滚动");
                        double before = scroll.Current.VerticalScrollPercent;
                        scroll.Scroll(ScrollAmount.NoAmount,
                            action == "scrollDown" ? ScrollAmount.LargeIncrement : ScrollAmount.LargeDecrement);
                        bool moved = WaitFor(delegate { return Math.Abs(scroll.Current.VerticalScrollPercent - before) > 0.01; }, 10, 30);
                        return moved ? Ok(true, "已滚动并回读位置变化") : Ok(false, "滚动已发出，位置未变化（可能已在边界）");
                    }
                    default:
                        return Failure("未知 action");
                }
            }
            catch (ElementNotAvailableException) { return Failure("控件在执行过程中消失"); }
            catch (InvalidOperationException) { return Failure("控件状态不支持该操作"); }
            catch { return Failure("执行动作失败"); }
        }

        private static Dictionary<string, object> Ok(bool verified, string detail)
        {
            return new Dictionary<string, object>
            {
                { "ok", true }, { "verified", verified }, { "detail", detail },
            };
        }
    }
}
