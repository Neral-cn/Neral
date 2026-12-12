using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Setup
{
    private const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Neral";
    private const string ProtocolPath = @"Software\Classes\neral";

    private static void VerifyLocation(string app, string home)
    {
        if (LocalInstall.IsUnder(app, home) || LocalInstall.IsUnder(LocalInstall.Data(home), app)
            || LocalInstall.IsUnder(app, LocalInstall.Data(home)))
            throw new IOException("应用目录必须与项目数据目录分开。");
        if (Directory.Exists(app) && (File.GetAttributes(app) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("应用安装路径不能是链接或重解析点。");
    }

    private static string ResolveApp(string[] args, string home, bool test)
    {
        var provided = LocalInstall.Argument(args, "--app-root");
        if (provided != null) return Path.GetFullPath(provided);
        if (!test)
            using (var key = Registry.CurrentUser.OpenSubKey(RegistryPath))
            {
                var recorded = key == null ? null : key.GetValue("InstallLocation") as string;
                if (!String.IsNullOrWhiteSpace(recorded)) return Path.GetFullPath(recorded);
            }
        return Path.Combine(home, "App");
    }

    private static void CopyPayload(string destination)
    {
        using (var content = Assembly.GetExecutingAssembly().GetManifestResourceStream("NeralPayload"))
        {
            if (content == null) throw new IOException("这个维护程序仅供卸载。请使用 NeralSetup.exe 安装。");
            using (var archive = new ZipArchive(content, ZipArchiveMode.Read))
            {
                foreach (var entry in archive.Entries)
                {
                    var output = Path.GetFullPath(Path.Combine(destination, entry.FullName));
                    if (!LocalInstall.IsUnder(destination, output) || String.Equals(output, destination, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("安装程序包含无效路径。");
                    if (String.IsNullOrEmpty(entry.Name)) Directory.CreateDirectory(output);
                    else
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(output));
                        using (var input = entry.Open())
                        using (var file = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                            input.CopyTo(file);
                    }
                }
            }
        }
        foreach (var required in new[] { "Neral.exe", "node.exe", "NeralUninstall.exe",
            Path.Combine("src", "api", "server.mjs"), Path.Combine("src", "web", "index.html") })
            if (!File.Exists(Path.Combine(destination, required))) throw new IOException("安装包缺少必要文件 " + required);
        LocalInstall.Put(Path.Combine(destination, LocalInstall.Marker), "neral-payload");
    }

    private static void StopExisting(string package, string home)
    {
        var stopped = LocalInstall.Value(LocalInstall.Control(package, home, null, "stop").GetAwaiter().GetResult(), "state");
        if (stopped == "running" || stopped == "starting" || stopped == "stopping")
            throw new IOException("Neral 主机正在运行。请关闭后重试。");
    }

    private static void WriteShortcut(string target, string workingDirectory)
    {
        var programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        var shortcutPath = Path.Combine(programs, "Neral.lnk");
        var type = Type.GetTypeFromProgID("WScript.Shell");
        if (type == null) return;
        var shell = Activator.CreateInstance(type);
        var shortcut = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { shortcutPath });
        var link = shortcut.GetType();
        link.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { target });
        link.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDirectory });
        link.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Neral 项目工作台" });
        link.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
    }

    private static void Register(string app, string home, string package)
    {
        var maintenance = Path.Combine(home, "Maintenance");
        Directory.CreateDirectory(maintenance);
        var uninstall = Path.Combine(maintenance, "NeralUninstall.exe");
        File.Copy(Path.Combine(package, "NeralUninstall.exe"), uninstall, true);
        using (var key = Registry.CurrentUser.CreateSubKey(RegistryPath))
        {
            key.SetValue("DisplayName", "Neral");
            key.SetValue("DisplayVersion", File.ReadAllText(Path.Combine(package, "VERSION"), Encoding.UTF8).Trim());
            key.SetValue("InstallLocation", app);
            key.SetValue("UninstallString", LocalInstall.Quote(uninstall) + " --uninstall");
            key.SetValue("NoModify", 1);
        }
        var launcher = Path.Combine(package, "Neral.exe");
        using (var key = Registry.CurrentUser.CreateSubKey(ProtocolPath))
        {
            key.SetValue(null, "URL:Neral Invitation");
            key.SetValue("URL Protocol", "");
            using (var command = key.CreateSubKey(@"shell\open\command"))
                command.SetValue(null, LocalInstall.Quote(launcher) + " --invite \"%1\"");
        }
        WriteShortcut(launcher, package);
    }

    private static void Install(string app, string home, bool test)
    {
        VerifyLocation(app, home);
        if (Directory.Exists(app) && Directory.EnumerateFileSystemEntries(app).Any() && !File.Exists(Path.Combine(app, LocalInstall.Marker)))
            throw new IOException("所选目录已有其他文件。请选择空目录。");
        Directory.CreateDirectory(app);
        LocalInstall.Put(Path.Combine(app, LocalInstall.Marker), "neral-installation");
        var id = Guid.NewGuid().ToString("D");
        var destination = Path.Combine(app, "versions", id);
        Directory.CreateDirectory(destination);
        var ready = false;
        try
        {
            CopyPayload(destination);
            if (File.Exists(Path.Combine(app, "active"))) StopExisting(LocalInstall.ActivePackage(app), home);
            LocalInstall.Put(Path.Combine(app, "active"), id);
            ready = true;
            if (!test) Register(app, home, destination);
        }
        finally
        {
            if (!ready && Directory.Exists(destination)) Directory.Delete(destination, true);
        }
    }

    private static void Uninstall(string app, string home, bool test)
    {
        VerifyLocation(app, home);
        if (!File.Exists(Path.Combine(app, LocalInstall.Marker))) return;
        if (File.Exists(Path.Combine(app, "active"))) StopExisting(LocalInstall.ActivePackage(app), home);
        var versions = Path.Combine(app, "versions");
        if (Directory.Exists(versions))
        {
            if ((File.GetAttributes(versions) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("版本目录是链接，需要先核对安装目录。");
            foreach (var folder in Directory.GetDirectories(versions))
            {
                Guid id;
                if (Guid.TryParse(Path.GetFileName(folder), out id) &&
                    (File.GetAttributes(folder) & FileAttributes.ReparsePoint) == 0 &&
                    File.Exists(Path.Combine(folder, LocalInstall.Marker))) Directory.Delete(folder, true);
            }
            if (!Directory.EnumerateFileSystemEntries(versions).Any()) Directory.Delete(versions);
        }
        File.Delete(Path.Combine(app, "active"));
        File.Delete(Path.Combine(app, LocalInstall.Marker));
        if (!Directory.EnumerateFileSystemEntries(app).Any()) Directory.Delete(app);
        if (!test)
        {
            Registry.CurrentUser.DeleteSubKeyTree(RegistryPath, false);
            Registry.CurrentUser.DeleteSubKeyTree(ProtocolPath, false);
            var shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Neral.lnk");
            if (File.Exists(shortcut)) File.Delete(shortcut);
        }
    }

    private static void OfferRemoveData(string home)
    {
        var data = LocalInstall.Data(home);
        if (!Directory.Exists(data)) return;
        var message = "是否另行删除当前项目数据目录？\n\n" + data
            + "\n\n选择“否”会保留项目数据。位于其他位置的备份保留。";
        if (MessageBox.Show(message, "项目数据", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
            MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
        if (String.Equals(data.TrimEnd(Path.DirectorySeparatorChar), home.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)
            || !LocalInstall.IsUnder(home, data) || !File.Exists(Path.Combine(data, "neral.sqlite"))
            || !File.Exists(Path.Combine(data, "host.key"))
            || (File.GetAttributes(data) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("此路径不属于可由卸载器删除的项目数据目录，项目数据已保留。");
        Directory.Delete(data, true);
    }

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        var quiet = args.Contains("--quiet");
        var testRoot = LocalInstall.Argument(args, "--test-root");
        var test = testRoot != null;
        var home = Path.GetFullPath(testRoot ?? LocalInstall.DefaultBase);
        var app = ResolveApp(args, home, test);
        try
        {
            if (args.Contains("--uninstall"))
            {
                if (!quiet && MessageBox.Show("卸载 Neral 应用？项目数据和备份会保留。", "Neral",
                    MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return 2;
                Uninstall(app, home, test);
                if (!quiet) OfferRemoveData(home);
                return 0;
            }
            if (!quiet && !File.Exists(Path.Combine(app, LocalInstall.Marker)))
            {
                var selection = MessageBox.Show("将 Neral 安装到 " + app + "？选择“否”可指定其他安装位置。", "Neral",
                    MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
                if (selection == DialogResult.Cancel) return 2;
                if (selection == DialogResult.No)
                    using (var chooser = new FolderBrowserDialog { Description = "选择用于存放 Neral 应用的上级目录" })
                    {
                        if (chooser.ShowDialog() != DialogResult.OK) return 2;
                        app = Path.Combine(chooser.SelectedPath, "Neral App");
                    }
            }
            Install(app, home, test);
            if (!quiet && MessageBox.Show("Neral 已安装。打开主机启动器？", "Neral", MessageBoxButtons.YesNo,
                MessageBoxIcon.Information) == DialogResult.Yes)
            {
                var package = LocalInstall.ActivePackage(app);
                Process.Start(new ProcessStartInfo { FileName = Path.Combine(package, "Neral.exe"), WorkingDirectory = package });
            }
            return 0;
        }
        catch (Exception error)
        {
            if (quiet) Console.Error.WriteLine(error.Message);
            else MessageBox.Show(error.Message, "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
