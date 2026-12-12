// Neral 桌面外壳入口：单实例、WebView2 运行时检测、启动主窗口。
using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

namespace NeralDesktop
{
    internal static class Program
    {
        private static MemoryStream iconStream;

        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            ShellConfig config = ShellConfig.Load();
            try { Directory.CreateDirectory(config.LogDir); } catch { }
            ShellLog log = new ShellLog(config.LogPath);
            ShellLog nodeLog = new ShellLog(config.NodeLogPath);
            // Windows 通过 neral: 协议启动时会把这个链接作为参数传入。只接受产品自己的邀请格式。
            string pendingLink = null;
            if (args != null)
            {
                foreach (string argument in args)
                {
                    string normalized = null;
                    if (NeralLink.TryNormalize(argument, out normalized)) { pendingLink = normalized; break; }
                    if (!string.IsNullOrEmpty(argument) && argument.StartsWith("neral:", StringComparison.OrdinalIgnoreCase))
                        log.Write("已拒绝非预期协议参数：" + argument);
                }
            }
            log.Write("=== Neral 桌面版启动 exe=" + Application.ExecutablePath);
            log.Write("数据目录 " + config.DataDir + " 端口 " + config.RequestedPort + " WebView2 配置目录 " + config.ProfileDir);

            bool createdNew;
            using (Mutex mutex = new Mutex(true, config.InstanceKey, out createdNew))
            {
                if (!createdNew)
                {
                    log.Write("已有同数据目录实例在运行，尝试激活现有窗口");
                    // 把邀请链接放进收件箱，交由已运行窗口在准备就绪后打开；随后激活它。
                    if (pendingLink != null) InviteInbox.Publish(config, pendingLink);
                    if (Native.ActivateExisting(config.InstanceKey)) return 0;
                    MessageBox.Show(
                        "Neral 已在运行，请使用任务栏中的现有窗口。\nNeral is already running. Please use the existing window.",
                        "Neral", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 0;
                }

                string runtime = WebView2Runtime.Detect();
                if (string.IsNullOrEmpty(runtime))
                {
                    log.Write("未检测到 WebView2 运行时");
                    MessageBox.Show(
                        "未检测到 Microsoft Edge WebView2 运行时，Neral 桌面版无法启动。\r\n"
                        + "请先安装 Microsoft Edge WebView2 Runtime（微软官方免费组件，支持 Windows 10/11），然后重新打开 Neral。\r\n\r\n"
                        + "Microsoft Edge WebView2 Runtime was not found. Please install it from Microsoft (free, supports Windows 10/11) and open Neral again.",
                        "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 2;
                }
                log.Write("WebView2 运行时 " + runtime);

                Icon icon = LoadIcon();
                MainForm form = new MainForm(config, log, nodeLog, icon, pendingLink);
                Application.Run(form);
                log.Write("=== Neral 桌面版退出");
                return 0;
            }
        }

        private static Icon LoadIcon()
        {
            try
            {
                Assembly assembly = Assembly.GetExecutingAssembly();
                using (Stream source = assembly.GetManifestResourceStream("Neral.ico"))
                {
                    if (source != null)
                    {
                        iconStream = new MemoryStream();
                        source.CopyTo(iconStream);
                        iconStream.Position = 0;
                        return new Icon(iconStream);
                    }
                }
            }
            catch
            {
                // 回退到 EXE 关联图标。
            }
            try { return Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { return null; }
        }
    }
}
