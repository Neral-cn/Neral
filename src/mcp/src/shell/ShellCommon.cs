// Neral 桌面外壳公共部分：日志、配置、Win32 辅助、WebView2 运行时检测。
// 目标框架 .NET Framework 4.8（Windows 10/11 自带），用系统自带 csc.exe 编译，无外部 SDK 依赖。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace NeralDesktop
{
    internal sealed class ShellLog
    {
        private readonly object gate = new object();
        private readonly string path;

        public ShellLog(string path)
        {
            this.path = path;
        }

        public string Path { get { return path; } }

        public void Write(string message)
        {
            if (string.IsNullOrEmpty(path)) return;
            try
            {
                lock (gate)
                {
                    FileInfo info = new FileInfo(path);
                    if (info.Exists && info.Length > 4L * 1024L * 1024L) File.WriteAllText(path, string.Empty);
                    File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture)
                        + " " + message + Environment.NewLine);
                }
            }
            catch
            {
                // 日志失败不能影响启动。
            }
        }

        public string Tail(int lines)
        {
            try
            {
                string[] all = File.ReadAllLines(path);
                int start = Math.Max(0, all.Length - lines);
                StringBuilder builder = new StringBuilder();
                for (int index = start; index < all.Length; index++) builder.AppendLine(all[index]);
                return builder.ToString();
            }
            catch
            {
                return string.Empty;
            }
        }
    }

    internal sealed class ShellConfig
    {
        public string ExeDir;
        public string AppRoot;
        public string NodeExe;
        public string WebRoot;
        public string LauncherPath;
        public string BackendRoot;
        public string DataDir;
        public string LogDir;
        public string LogPath;
        public string NodeLogPath;
        public string ProfileDir;
        public string WindowStatePath;
        public string InviteInboxDir;
        public int RequestedPort;
        public int DebugPort;
        public string InstanceKey;

        public static ShellConfig Load()
        {
            ShellConfig config = new ShellConfig();
            config.ExeDir = Path.GetDirectoryName(System.Windows.Forms.Application.ExecutablePath);
            config.AppRoot = Path.Combine(config.ExeDir, "app");
            config.NodeExe = Path.Combine(config.AppRoot, "runtime", "node.exe");
            config.WebRoot = Path.Combine(config.AppRoot, "web");
            config.LauncherPath = Path.Combine(config.WebRoot, "desktop-launcher.mjs");
            config.BackendRoot = Path.Combine(config.AppRoot, "backend");

            string data = Environment.GetEnvironmentVariable("NERAL_DATA");
            if (string.IsNullOrEmpty(data))
            {
                string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
                if (string.IsNullOrEmpty(localAppData)) localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                data = Path.Combine(localAppData, "Neral", "host-data");
            }
            config.DataDir = Path.GetFullPath(data.TrimEnd('\\', '/'));

            string logDir = Environment.GetEnvironmentVariable("NERAL_DESKTOP_LOG_DIR");
            if (string.IsNullOrEmpty(logDir))
            {
                string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
                if (string.IsNullOrEmpty(localAppData)) localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                logDir = Path.Combine(localAppData, "Neral", "logs");
            }
            config.LogDir = Path.GetFullPath(logDir);
            config.LogPath = Path.Combine(config.LogDir, "neral-desktop.log");
            config.NodeLogPath = Path.Combine(config.LogDir, "neral-desktop-node.log");

            string profile = Environment.GetEnvironmentVariable("NERAL_DESKTOP_PROFILE");
            config.ProfileDir = string.IsNullOrEmpty(profile)
                ? Path.Combine(config.DataDir, "desktop-webview2")
                : Path.GetFullPath(profile);
            config.WindowStatePath = Path.Combine(config.ProfileDir, "window.state");
            config.InviteInboxDir = Path.Combine(config.DataDir, "invite-inbox");

            string port = Environment.GetEnvironmentVariable("PORT");
            int parsed;
            config.RequestedPort = int.TryParse(port, out parsed) && parsed > 0 && parsed <= 65535 ? parsed : 4290;

            string debug = Environment.GetEnvironmentVariable("NERAL_DESKTOP_DEBUG_PORT");
            config.DebugPort = int.TryParse(debug, out parsed) && parsed > 0 && parsed <= 65535 ? parsed : 0;

            config.InstanceKey = "NeralDesktop_" + ShortHash(config.DataDir.ToLowerInvariant());
            return config;
        }

        private static string ShortHash(string value)
        {
            using (SHA1 sha = SHA1.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
                StringBuilder builder = new StringBuilder();
                for (int index = 0; index < 10; index++) builder.Append(hash[index].ToString("x2"));
                return builder.ToString();
            }
        }
    }

    internal static class Native
    {
        public const int SW_RESTORE = 9;
        public const int SW_SHOW = 5;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetPropW(IntPtr hWnd, string name);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool SetPropW(IntPtr hWnd, string name, IntPtr value);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int command);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool PostMessageW(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        // Windows「在 Windows 中显示动画」/ 客户端区域动画设置；关闭时原生启动标志保持静态。
        private const uint SPI_GETCLIENTAREAANIMATION = 0x1042;
        private const uint SPI_GETANIMATION = 0x0048;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, out int pvParam, uint fWinIni);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, ref ANIMATIONINFO pvParam, uint fWinIni);

        [StructLayout(LayoutKind.Sequential)]
        private struct ANIMATIONINFO
        {
            public uint cbSize;
            public int iMinAnimate;
        }

        /// <summary>系统是否允许窗口/客户端区域动画。读取失败时按允许处理，避免误把动画吞掉。</summary>
        public static bool ClientAreaAnimationsEnabled()
        {
            int clientArea = 1;
            if (SystemParametersInfo(SPI_GETCLIENTAREAANIMATION, 0, out clientArea, 0)) return clientArea != 0;
            ANIMATIONINFO info = new ANIMATIONINFO();
            info.cbSize = (uint)Marshal.SizeOf(typeof(ANIMATIONINFO));
            if (SystemParametersInfo(SPI_GETANIMATION, info.cbSize, ref info, 0)) return info.iMinAnimate != 0;
            return true;
        }

        public const string InstanceProperty = "NeralDesktopInstance";

        // 窗口属性值是进程内的数值/指针，跨进程读取字符串指针会崩溃；因此只存 32 位指纹。
        private static IntPtr TagValue(string instanceKey)
        {
            uint hash = 2166136261u;
            foreach (char character in instanceKey)
            {
                hash ^= character;
                hash *= 16777619u;
            }
            if (hash == 0) hash = 1;
            return new IntPtr(unchecked((int)hash));
        }

        /// <summary>找到同一数据目录的外壳窗口并置前；找不到返回 false。</summary>
        public static bool ActivateExisting(string instanceKey)
        {
            IntPtr expected = TagValue(instanceKey);
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                if (GetPropW(hWnd, InstanceProperty) == expected)
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            if (found == IntPtr.Zero) return false;
            if (IsIconic(found)) ShowWindow(found, SW_RESTORE);
            else ShowWindow(found, SW_SHOW);
            // 前台锁定时 SetForegroundWindow 会被拒绝；临时附加前台线程输入后再置前。
            IntPtr foreground = GetForegroundWindow();
            uint foregroundPid;
            uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out foregroundPid);
            uint currentThread = GetCurrentThreadId();
            bool attached = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);
            SetForegroundWindow(found);
            if (attached) AttachThreadInput(currentThread, foregroundThread, false);
            return true;
        }

        public static void TagWindow(IntPtr hWnd, string instanceKey)
        {
            SetPropW(hWnd, InstanceProperty, TagValue(instanceKey));
        }
    }

    internal static class WebView2Runtime
    {
        private const string ClientKey = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

        /// <summary>返回已安装的 WebView2 运行时版本；未安装返回 null。</summary>
        public static string Detect()
        {
            string[] roots = new string[]
            {
                "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\" + ClientKey,
                "SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\" + ClientKey,
            };
            foreach (string root in roots)
            {
                foreach (Microsoft.Win32.RegistryHive hive in new Microsoft.Win32.RegistryHive[] { Microsoft.Win32.RegistryHive.LocalMachine, Microsoft.Win32.RegistryHive.CurrentUser })
                {
                    string version = ReadVersion(hive, root);
                    if (!string.IsNullOrEmpty(version)) return version;
                }
            }
            return null;
        }

        private static string ReadVersion(Microsoft.Win32.RegistryHive hive, string subKey)
        {
            try
            {
                using (Microsoft.Win32.RegistryKey baseKey = Microsoft.Win32.RegistryKey.OpenBaseKey(hive, Microsoft.Win32.RegistryView.Registry64))
                using (Microsoft.Win32.RegistryKey key = baseKey.OpenSubKey(subKey))
                {
                    if (key == null) return null;
                    object value = key.GetValue("pv");
                    if (value == null) return null;
                    string version = Convert.ToString(value, CultureInfo.InvariantCulture);
                    if (string.IsNullOrEmpty(version) || version == "0.0.0.0") return null;
                    string location = Convert.ToString(key.GetValue("location"), CultureInfo.InvariantCulture);
                    if (!string.IsNullOrEmpty(location))
                    {
                        string executable = Path.Combine(location, version, "msedgewebview2.exe");
                        if (!File.Exists(executable)) return null;
                    }
                    return version;
                }
            }
            catch
            {
                return null;
            }
        }
    }

    /// <summary>
    /// 只接受产品自身的专属邀请链接：neral://invite?host=…&code=…&transport=…
    /// 拒绝其它 neral: 路径、额外参数、凭据、片段和超长输入，避免把任意协议参数交给网页。
    /// </summary>
    internal static class NeralLink
    {
        public const int MaxLength = 20000;

        public static bool TryNormalize(string raw, out string normalized)
        {
            normalized = null;
            if (string.IsNullOrEmpty(raw)) return false;
            string value = raw.Trim();
            if (value.Length >= 2 && value[0] == '"' && value[value.Length - 1] == '"') value = value.Substring(1, value.Length - 2).Trim();
            if (value.Length == 0 || value.Length > MaxLength) return false;
            if (!value.StartsWith("neral://invite?", StringComparison.OrdinalIgnoreCase)) return false;
            if (value.IndexOf('#') >= 0) return false;
            foreach (char character in value)
            {
                if (char.IsControl(character) || char.IsWhiteSpace(character)) return false;
            }
            string query = value.Substring("neral://invite?".Length);
            string host = null;
            string code = null;
            string transport = null;
            foreach (string pair in query.Split('&'))
            {
                int equals = pair.IndexOf('=');
                if (equals <= 0) return false;
                string key = pair.Substring(0, equals);
                string encoded = pair.Substring(equals + 1);
                if (encoded.Length == 0) return false;
                string decoded;
                try { decoded = Uri.UnescapeDataString(encoded); }
                catch { return false; }
                if (string.Equals(key, "host", StringComparison.Ordinal))
                {
                    if (host != null) return false;
                    host = decoded;
                }
                else if (string.Equals(key, "code", StringComparison.Ordinal))
                {
                    if (code != null) return false;
                    code = decoded;
                }
                else if (string.Equals(key, "transport", StringComparison.Ordinal))
                {
                    if (transport != null) return false;
                    transport = decoded;
                }
                else return false;
            }
            if (host == null || code == null || transport == null) return false;
            if (!IsToken(host, "neral-", 1, 120)) return false;
            if (!IsToken(code, null, 1, 400)) return false;
            if (transport.Length > 18000 || !IsBase64Url(transport)) return false;
            normalized = "neral://invite?host=" + Uri.EscapeDataString(host)
                + "&code=" + Uri.EscapeDataString(code)
                + "&transport=" + Uri.EscapeDataString(transport);
            return true;
        }

        private static bool IsToken(string value, string prefix, int min, int max)
        {
            if (value == null || value.Length < min || value.Length > max) return false;
            if (prefix != null && !value.StartsWith(prefix, StringComparison.Ordinal)) return false;
            foreach (char character in value)
            {
                bool allowed = (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z')
                    || (character >= '0' && character <= '9') || character == '-' || character == '_' || character == '.';
                if (!allowed) return false;
            }
            return true;
        }

        private static bool IsBase64Url(string value)
        {
            foreach (char character in value)
            {
                bool allowed = (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z')
                    || (character >= '0' && character <= '9') || character == '-' || character == '_';
                if (!allowed) return false;
            }
            return true;
        }
    }

    /// <summary>第二个实例把邀请链接写入数据目录的收件箱，由已运行实例原子取走。</summary>
    internal static class InviteInbox
    {
        public static void Publish(ShellConfig config, string link)
        {
            try
            {
                Directory.CreateDirectory(config.InviteInboxDir);
                string name = DateTime.UtcNow.Ticks.ToString("D19", CultureInfo.InvariantCulture)
                    + "-" + Guid.NewGuid().ToString("N") + ".neral";
                string path = Path.Combine(config.InviteInboxDir, name);
                string temporary = path + ".tmp";
                File.WriteAllText(temporary, link, new UTF8Encoding(false));
                File.Move(temporary, path);
            }
            catch
            {
                // 协议链接写入失败不能影响正常启动或窗口激活。
            }
        }

        public static List<string> Drain(ShellConfig config)
        {
            List<string> links = new List<string>();
            try
            {
                if (!Directory.Exists(config.InviteInboxDir)) return links;
                string[] files = Directory.GetFiles(config.InviteInboxDir, "*.neral");
                Array.Sort(files, StringComparer.Ordinal);
                foreach (string file in files)
                {
                    try
                    {
                        string raw = File.ReadAllText(file, Encoding.UTF8);
                        string normalized = null;
                        if (NeralLink.TryNormalize(raw, out normalized)) links.Add(normalized);
                    }
                    catch
                    {
                        // 损坏的收件箱文件直接丢弃。
                    }
                    try { File.Delete(file); } catch { }
                }
            }
            catch
            {
                // 收件箱读取失败时等待下一次轮询。
            }
            return links;
        }
    }
}
