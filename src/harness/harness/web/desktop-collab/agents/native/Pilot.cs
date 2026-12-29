// Neral · Pilot：Freefall Windows 客户端（frame.rs / keys.rs / hooks.rs / safety.rs）的 C# 移植。
// .NET Framework，csc 编译，无第三方依赖。
//
// 协议：stdin 一行 UTF-8 JSON，stdout 一行 UTF-8 JSON。
//   capture{maxEdge=1920} -> {ok,width,height,mime:"image/jpeg",data,screen:{x,y,width,height}}
//   click{x,y,button,count} move{x,y} drag{x,y,toX,toY} scroll{x,y,delta}
//   type{text} key{keys:"ctrl+c"} stop status{ok,held,stopped}
//   失败一律 {ok:false,error}
// 坐标为最近一次 capture 的图像像素。
//
// 保留的上游行为：每字符 15ms 间隔；所有注入事件带 EVENT_TAG；用户按住 Shift/Ctrl/Alt/Win
// 时拒绝注入；每个动作前重判是否已停止；连按两次 Esc 停止；用户其它输入（非本程序标记）
// 视为接管并停止。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Neral.Pilot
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

    internal static class Win32
    {
        public const int INPUT_MOUSE = 0;
        public const int INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const int WH_KEYBOARD_LL = 13;
        public const int WH_MOUSE_LL = 14;
        public const int WM_KEYDOWN = 0x0100;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int WM_LBUTTONDOWN = 0x0201;
        public const int WM_RBUTTONDOWN = 0x0204;
        public const int WM_MBUTTONDOWN = 0x0207;
        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;
        public const int VK_ESCAPE = 0x1B;
        public const int VK_SHIFT = 0x10;
        public const int VK_CONTROL = 0x11;
        public const int VK_MENU = 0x12;
        public const int VK_LWIN = 0x5B;
        public const int VK_RWIN = 0x5C;
        // 与上游 clients/core/src/safety.rs 的 EVENT_TAG 一致。
        public const long EVENT_TAG = 0x05C7D1FE;

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Explicit)]
        public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public int type; public INPUTUNION u; }

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT { public int ptX; public int ptY; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }

        public delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT point);
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }
        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int type, HookProc callback, IntPtr module, uint thread);
        [DllImport("user32.dll")]
        public static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        public static extern int GetMessage(out MSG message, IntPtr window, uint min, uint max);
        [StructLayout(LayoutKind.Sequential)]
        public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
        [DllImport("kernel32.dll")]
        public static extern IntPtr GetModuleHandle(string name);
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int value);
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        // 截图、换算、注入必须统一用物理像素。DPI-unaware 时 GetSystemMetrics 给逻辑尺寸，
        // CopyFromScreen 却按物理像素拷贝，显示器有缩放时截图内容和坐标映射会错位。
        public static void EnableDpiAwareness()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { /* 旧系统没有这个入口 */ }
            try { if (SetProcessDpiAwareness(2) == 0) return; } catch { /* 旧系统没有 shcore */ }
            try { SetProcessDPIAware(); } catch { /* 保持系统默认 */ }
        }

        public static bool ModifierHeld()
        {
            int[] keys = { 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, VK_LWIN, VK_RWIN };
            foreach (int key in keys)
            {
                if ((GetAsyncKeyState(key) & 0x8000) != 0) return true;
            }
            return false;
        }
    }

    internal static class Program
    {
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
        private const int TYPE_GAP_MS = 15;          // 与上游 keys.rs 的 TYPE_GAP_MS 一致
        private const int ESC_WINDOW_MS = 600;       // 两次 Esc 的判定窗口

        private static volatile bool stopped;
        private static volatile bool takeover;
        private static long lastEscapeTick;
        private static IntPtr keyboardHook;
        private static IntPtr mouseHook;
        private static Win32.HookProc keyboardProc;
        private static Win32.HookProc mouseProc;

        // 最近一次 capture 的映射：图像像素 -> 屏幕像素。
        private static int captureOriginX;
        private static int captureOriginY;
        private static double captureScale = 1.0;
        private static bool captured;

        [STAThread]
        private static int Main()
        {
            Win32.EnableDpiAwareness();
            StartHooks();
            using (var reader = new StreamReader(Console.OpenStandardInput(), Utf8, false, 4096, false))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    object response;
                    try { response = Handle(line); }
                    catch (Exception error) { response = Fail("执行失败：" + error.GetType().Name); }
                    Return(response);
                }
            }
            StopHooks();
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

        private static Dictionary<string, object> Fail(string reason)
        {
            return new Dictionary<string, object> { { "ok", false }, { "error", reason } };
        }

        private static Dictionary<string, object> Ok(params object[] pairs)
        {
            var map = new Dictionary<string, object> { { "ok", true } };
            for (int i = 0; i + 1 < pairs.Length; i += 2) map[(string)pairs[i]] = pairs[i + 1];
            return map;
        }

        private static double Number(Dictionary<string, object> request, string key, double fallback, bool required)
        {
            object value;
            if (!request.TryGetValue(key, out value) || value == null)
            {
                if (required) throw new ArgumentException("缺少参数 " + key);
                return fallback;
            }
            if (value is double) return (double)value;
            if (value is bool) throw new ArgumentException(key + " 必须是数字");
            throw new ArgumentException(key + " 必须是数字");
        }

        private static string Text(Dictionary<string, object> request, string key)
        {
            object value;
            request.TryGetValue(key, out value);
            return value as string;
        }

        private static object Handle(string line)
        {
            if (string.IsNullOrEmpty(line)) return Fail("缺少请求");
            Dictionary<string, object> request;
            try { request = Json.Parse(line) as Dictionary<string, object>; }
            catch { return Fail("请求不是合法 JSON"); }
            if (request == null) return Fail("请求必须是 JSON 对象");

            string op = Text(request, "op");
            if (op == null) return Fail("缺少 op");

            if (op == "status")
            {
                return Ok("held", Win32.ModifierHeld(), "stopped", stopped || takeover);
            }
            if (op == "stop")
            {
                stopped = true;
                return Ok("stopped", true);
            }

            // 其余动作都先重判是否已停止。
            if (stopped || takeover) return Fail("已停止");

            switch (op)
            {
                case "capture": return Capture(Number(request, "maxEdge", 1920, false));
                case "move": return Move(Number(request, "x", 0, true), Number(request, "y", 0, true));
                case "click": return Click(request);
                case "drag": return Drag(request);
                case "scroll": return Scroll(request);
                case "type": return Type(Text(request, "text"));
                case "key": return Key(Text(request, "keys"));
                default: return Fail("未知操作");
            }
        }

        // ---------- 截屏 ----------

        private static object Capture(double maxEdge)
        {
            int originX = Win32.GetSystemMetrics(Win32.SM_XVIRTUALSCREEN);
            int originY = Win32.GetSystemMetrics(Win32.SM_YVIRTUALSCREEN);
            int width = Win32.GetSystemMetrics(Win32.SM_CXVIRTUALSCREEN);
            int height = Win32.GetSystemMetrics(Win32.SM_CYVIRTUALSCREEN);
            if (width <= 0 || height <= 0) return Fail("无法读取屏幕尺寸");
            if (maxEdge < 64 || maxEdge > 4096) return Fail("maxEdge 必须在 64 到 4096 之间");

            double scale = Math.Min(1.0, maxEdge / Math.Max(width, height));
            Bitmap full = null, output = null;
            try
            {
                full = new Bitmap(width, height, PixelFormat.Format24bppRgb);
                using (var graphics = Graphics.FromImage(full))
                {
                    graphics.CopyFromScreen(originX, originY, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                }
                if (scale < 0.999)
                {
                    int targetWidth = Math.Max(1, (int)Math.Round(width * scale));
                    int targetHeight = Math.Max(1, (int)Math.Round(height * scale));
                    output = new Bitmap(targetWidth, targetHeight, PixelFormat.Format24bppRgb);
                    using (var graphics = Graphics.FromImage(output))
                    {
                        graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                        graphics.DrawImage(full, 0, 0, targetWidth, targetHeight);
                    }
                    return Encode(output, originX, originY, width, height, (double)width / targetWidth);
                }
                return Encode(full, originX, originY, width, height, 1.0);
            }
            finally
            {
                if (full != null) full.Dispose();
                if (output != null) output.Dispose();
            }
        }

        private static object Encode(Bitmap bitmap, int originX, int originY, int screenWidth, int screenHeight, double scale)
        {
            byte[] bytes;
            using (var stream = new MemoryStream())
            {
                var codec = Array.Find(ImageCodecInfo.GetImageEncoders(), item => item.FormatID == ImageFormat.Jpeg.Guid);
                if (codec != null)
                {
                    var parameters = new EncoderParameters(1);
                    parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 80L);
                    bitmap.Save(stream, codec, parameters);
                }
                else
                {
                    bitmap.Save(stream, ImageFormat.Jpeg);
                }
                bytes = stream.ToArray();
            }
            if (bytes.Length == 0) return Fail("截屏为空");

            captureOriginX = originX;
            captureOriginY = originY;
            captureScale = scale;
            captured = true;

            return Ok(
                "width", bitmap.Width,
                "height", bitmap.Height,
                "mime", "image/jpeg",
                "data", Convert.ToBase64String(bytes),
                "screen", new Dictionary<string, object>
                {
                    { "x", originX }, { "y", originY }, { "width", screenWidth }, { "height", screenHeight },
                });
        }

        // ---------- 坐标换算 ----------

        private static void ToScreen(double x, double y, out int screenX, out int screenY)
        {
            if (!captured)
            {
                // 没有 capture 时按原样当屏幕坐标处理（与“图像像素”一致的比例 1）。
                screenX = (int)Math.Round(x);
                screenY = (int)Math.Round(y);
                return;
            }
            screenX = captureOriginX + (int)Math.Round(x * captureScale);
            screenY = captureOriginY + (int)Math.Round(y * captureScale);
        }

        // ---------- 注入 ----------

        private static void CheckUsable()
        {
            if (stopped || takeover) throw new InvalidOperationException("已停止");
            if (Win32.ModifierHeld()) throw new InvalidOperationException("用户正按住修饰键，拒绝注入");
        }

        private static Win32.INPUT MouseInput(uint flags, int data)
        {
            var input = new Win32.INPUT { type = Win32.INPUT_MOUSE };
            input.u.mi = new Win32.MOUSEINPUT
            {
                dx = 0, dy = 0, mouseData = unchecked((uint)data), dwFlags = flags, time = 0,
                dwExtraInfo = new IntPtr(Win32.EVENT_TAG),
            };
            return input;
        }

        private static void Send(Win32.INPUT[] inputs)
        {
            if (Win32.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Win32.INPUT))) != inputs.Length)
                throw new InvalidOperationException("系统拒绝了输入注入");
        }

        private static object Move(double x, double y)
        {
            CheckUsable();
            int screenX, screenY;
            ToScreen(x, y, out screenX, out screenY);
            if (!Win32.SetCursorPos(screenX, screenY)) return Fail("无法移动指针");
            Send(new[] { MouseInput(Win32.MOUSEEVENTF_MOVE, 0) });
            return Ok("x", screenX, "y", screenY);
        }

        private static object Click(Dictionary<string, object> request)
        {
            double x = Number(request, "x", 0, true);
            double y = Number(request, "y", 0, true);
            string button = Text(request, "button") ?? "left";
            int count = (int)Number(request, "count", 1, false);
            if (count < 1 || count > 3) return Fail("count 必须在 1 到 3 之间");

            uint down, up;
            switch (button)
            {
                case "left": down = Win32.MOUSEEVENTF_LEFTDOWN; up = Win32.MOUSEEVENTF_LEFTUP; break;
                case "right": down = Win32.MOUSEEVENTF_RIGHTDOWN; up = Win32.MOUSEEVENTF_RIGHTUP; break;
                case "middle": down = Win32.MOUSEEVENTF_MIDDLEDOWN; up = Win32.MOUSEEVENTF_MIDDLEUP; break;
                default: return Fail("button 只能是 left/right/middle");
            }

            int screenX, screenY;
            ToScreen(x, y, out screenX, out screenY);
            for (int index = 0; index < count; index++)
            {
                CheckUsable();
                if (!Win32.SetCursorPos(screenX, screenY)) return Fail("无法移动指针");
                Send(new[] { MouseInput(Win32.MOUSEEVENTF_MOVE, 0) });
                Send(new[] { MouseInput(down, 0), MouseInput(up, 0) });
                Thread.Sleep(12);
            }
            return Ok("x", screenX, "y", screenY, "count", count);
        }

        private static object Drag(Dictionary<string, object> request)
        {
            double x = Number(request, "x", 0, true);
            double y = Number(request, "y", 0, true);
            double toX = Number(request, "toX", 0, true);
            double toY = Number(request, "toY", 0, true);
            CheckUsable();
            int fromScreenX, fromScreenY, toScreenX, toScreenY;
            ToScreen(x, y, out fromScreenX, out fromScreenY);
            ToScreen(toX, toY, out toScreenX, out toScreenY);

            if (!Win32.SetCursorPos(fromScreenX, fromScreenY)) return Fail("无法移动指针");
            Send(new[] { MouseInput(Win32.MOUSEEVENTF_MOVE, 0), MouseInput(Win32.MOUSEEVENTF_LEFTDOWN, 0) });
            const int steps = 12;
            for (int index = 1; index <= steps; index++)
            {
                CheckUsable();
                int sx = fromScreenX + (toScreenX - fromScreenX) * index / steps;
                int sy = fromScreenY + (toScreenY - fromScreenY) * index / steps;
                Win32.SetCursorPos(sx, sy);
                Send(new[] { MouseInput(Win32.MOUSEEVENTF_MOVE, 0) });
                Thread.Sleep(10);
            }
            Send(new[] { MouseInput(Win32.MOUSEEVENTF_LEFTUP, 0) });
            return Ok("from", new Dictionary<string, object> { { "x", fromScreenX }, { "y", fromScreenY } },
                "to", new Dictionary<string, object> { { "x", toScreenX }, { "y", toScreenY } });
        }

        private static object Scroll(Dictionary<string, object> request)
        {
            double x = Number(request, "x", 0, true);
            double y = Number(request, "y", 0, true);
            double delta = Number(request, "delta", 0, true);
            CheckUsable();
            int screenX, screenY;
            ToScreen(x, y, out screenX, out screenY);
            Win32.SetCursorPos(screenX, screenY);
            Send(new[] { MouseInput(Win32.MOUSEEVENTF_MOVE, 0) });
            Send(new[] { MouseInput(Win32.MOUSEEVENTF_WHEEL, (int)delta) });
            return Ok("x", screenX, "y", screenY, "delta", delta);
        }

        private static Win32.INPUT KeyInput(ushort vk, bool up)
        {
            var input = new Win32.INPUT { type = Win32.INPUT_KEYBOARD };
            input.u.ki = new Win32.KEYBDINPUT
            {
                wVk = vk, wScan = 0, dwFlags = up ? Win32.KEYEVENTF_KEYUP : 0, time = 0,
                dwExtraInfo = new IntPtr(Win32.EVENT_TAG),
            };
            return input;
        }

        private static Win32.INPUT UnicodeInput(char ch, bool up)
        {
            var input = new Win32.INPUT { type = Win32.INPUT_KEYBOARD };
            input.u.ki = new Win32.KEYBDINPUT
            {
                wVk = 0, wScan = ch, dwFlags = Win32.KEYEVENTF_UNICODE | (up ? Win32.KEYEVENTF_KEYUP : 0),
                time = 0, dwExtraInfo = new IntPtr(Win32.EVENT_TAG),
            };
            return input;
        }

        // 每字符一次注入、间隔 15ms，与上游一致。
        private static object Type(string text)
        {
            if (text == null) return Fail("缺少 text");
            if (text.Length == 0) return Fail("text 不能为空");
            if (text.Length > 1000) return Fail("一次最多 1000 个字符");

            foreach (char ch in text)
            {
                CheckUsable();
                if (ch == '\r' || ch == '\n' || ch == '\t') return Fail("只接受单行可打印文本");
                Send(new[] { UnicodeInput(ch, false), UnicodeInput(ch, true) });
                Thread.Sleep(TYPE_GAP_MS);
            }
            return Ok("length", text.Length);
        }

        private static ushort? VirtualKey(char ch)
        {
            switch (ch)
            {
                case ' ': return 0x20;
                case '\t': return 0x09;
                case '.': return 0xBE;
                case ',': return 0xBC;
                case '-': return 0xBD;
                case '/': return 0xBF;
                case ';': return 0xBA;
                case '\'': return 0xDE;
                case '[': return 0xDB;
                case ']': return 0xDD;
                case '\\': return 0xDC;
                case '`': return 0xC0;
                case '=': return 0xBB;
            }
            if (ch >= 'a' && ch <= 'z') return (ushort)(ch - 'a' + 0x41);
            if (ch >= 'A' && ch <= 'Z') return (ushort)(ch - 'A' + 0x41);
            if (ch >= '0' && ch <= '9') return (ushort)(ch - '0' + 0x30);
            return null;
        }

        private static ushort ModifierKey(string name)
        {
            switch (name)
            {
                case "ctrl": case "control": return 0x11;
                case "shift": return 0x10;
                case "alt": case "menu": return 0x12;
                case "win": case "meta": case "super": return 0x5B;
                default: throw new ArgumentException("未知修饰键 " + name);
            }
        }

        private static ushort NamedKey(string name)
        {
            switch (name)
            {
                case "esc": case "escape": return 0x1B;
                case "enter": case "return": return 0x0D;
                case "tab": return 0x09;
                case "space": return 0x20;
                case "backspace": return 0x08;
                case "delete": case "del": return 0x2E;
                case "up": return 0x26;
                case "down": return 0x28;
                case "left": return 0x25;
                case "right": return 0x27;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": return 0x21;
                case "pagedown": return 0x22;
                case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
                case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
                case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
            }
            if (name.Length == 1)
            {
                ushort? key = VirtualKey(name[0]);
                if (key.HasValue) return key.Value;
            }
            throw new ArgumentException("未知按键 " + name);
        }

        private static object Key(string keys)
        {
            if (string.IsNullOrEmpty(keys)) return Fail("缺少 keys");
            string[] parts = keys.Split('+');
            if (parts.Length == 0 || parts.Length > 4) return Fail("keys 格式应为 ctrl+shift+c");

            var modifiers = new List<ushort>();
            string baseName = parts[parts.Length - 1].Trim().ToLowerInvariant();
            for (int index = 0; index < parts.Length - 1; index += 1)
            {
                string name = parts[index].Trim().ToLowerInvariant();
                if (name.Length == 0) return Fail("keys 里有空修饰键");
                modifiers.Add(ModifierKey(name));
            }
            ushort key;
            try { key = NamedKey(baseName); }
            catch (ArgumentException error) { return Fail(error.Message); }

            CheckUsable();
            var press = new List<Win32.INPUT>();
            foreach (ushort modifier in modifiers) press.Add(KeyInput(modifier, false));
            press.Add(KeyInput(key, false));
            press.Add(KeyInput(key, true));
            for (int index = modifiers.Count - 1; index >= 0; index -= 1) press.Add(KeyInput(modifiers[index], true));
            Send(press.ToArray());
            return Ok("keys", keys);
        }

        // ---------- 钩子：Esc 两次停止、用户接管 ----------

        private static void StartHooks()
        {
            if (keyboardHook != IntPtr.Zero) return;
            keyboardProc = KeyboardHook;
            mouseProc = MouseHook;
            var thread = new Thread(() =>
            {
                IntPtr module = Win32.GetModuleHandle(null);
                keyboardHook = Win32.SetWindowsHookEx(Win32.WH_KEYBOARD_LL, keyboardProc, module, 0);
                mouseHook = Win32.SetWindowsHookEx(Win32.WH_MOUSE_LL, mouseProc, module, 0);
                Win32.MSG message;
                while (Win32.GetMessage(out message, IntPtr.Zero, 0, 0) != 0) { }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        private static void StopHooks()
        {
            if (keyboardHook != IntPtr.Zero) { Win32.UnhookWindowsHookEx(keyboardHook); keyboardHook = IntPtr.Zero; }
            if (mouseHook != IntPtr.Zero) { Win32.UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
        }

        private static IntPtr KeyboardHook(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0)
            {
                var info = (Win32.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Win32.KBDLLHOOKSTRUCT));
                bool ours = info.dwExtraInfo.ToInt64() == Win32.EVENT_TAG;
                int message = wParam.ToInt32();
                bool down = message == Win32.WM_KEYDOWN || message == Win32.WM_SYSKEYDOWN;
                if (!ours && down)
                {
                    if (info.vkCode == Win32.VK_ESCAPE)
                    {
                        long now = Environment.TickCount;
                        if (now - lastEscapeTick <= ESC_WINDOW_MS) { stopped = true; }
                        lastEscapeTick = now;
                    }
                    else
                    {
                        takeover = true;   // 用户接管：任何非本程序的按键都算
                    }
                }
            }
            return Win32.CallNextHookEx(keyboardHook, code, wParam, lParam);
        }

        private static IntPtr MouseHook(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0)
            {
                var info = (Win32.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Win32.MSLLHOOKSTRUCT));
                bool ours = info.dwExtraInfo.ToInt64() == Win32.EVENT_TAG;
                int message = wParam.ToInt32();
                if (!ours && (message == Win32.WM_LBUTTONDOWN || message == Win32.WM_RBUTTONDOWN || message == Win32.WM_MBUTTONDOWN))
                {
                    takeover = true;
                }
            }
            return Win32.CallNextHookEx(mouseHook, code, wParam, lParam);
        }
    }
}
