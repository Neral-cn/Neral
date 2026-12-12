using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class Launcher : Form
{
    private readonly string home;
    private readonly string app;
    private readonly Label status = new Label { AutoSize = true };
    private readonly Label data = new Label { AutoSize = true, MaximumSize = new Size(450, 0) };
    private readonly Timer timer = new Timer { Interval = 1700 };
    private readonly FlowLayoutPanel controls = new FlowLayoutPanel { AutoSize = true, WrapContents = true, Width = 465 };
    private bool busy;

    private Launcher(string app, string home)
    {
        this.app = app;
        this.home = home;
        Text = "Neral 主机";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(480, 230);
        MinimumSize = new Size(420, 238);
        Font = new Font("Segoe UI", 10);
        var pane = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, Padding = new Padding(14),
            AutoScroll = true
        };
        pane.Controls.Add(new Label { Text = "Neral", Font = new Font(Font.FontFamily, 18), AutoSize = true });
        pane.Controls.Add(status);
        pane.Controls.Add(data);
        pane.Controls.Add(controls);
        Controls.Add(pane);
        Add("启动服务", () => Run("start", "正在启动服务…"));
        Add("停止服务", () => Run("stop", "正在关闭服务…"));
        Add("打开工作台", () => Run("open", "正在打开工作台…"));
        Add("备份", Backup);
        Add("恢复", Restore);
        Add("切换数据目录", SwitchData);
        timer.Tick += async delegate { if (!busy) await RefreshStatus(); };
        Shown += async delegate { await RefreshStatus(); timer.Start(); };
        FormClosed += delegate { timer.Dispose(); };
    }

    private void Add(string title, Func<Task> operation)
    {
        var control = new Button { Text = title, AutoSize = true };
        control.Click += async delegate
        {
            if (busy) return;
            busy = true;
            controls.Enabled = false;
            try { await operation(); }
            catch (Exception error)
            {
                status.Text = "操作失败";
                MessageBox.Show(this, error.Message, "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                busy = false;
                if (!IsDisposed) { controls.Enabled = true; data.Text = LocalInstall.Data(home); }
            }
        };
        controls.Controls.Add(control);
    }

    private Task<Dictionary<string, object>> Control(string password, params string[] args)
    {
        return LocalInstall.Control(LocalInstall.ActivePackage(app), home, password, args);
    }

    private async Task RefreshStatus()
    {
        busy = true;
        try
        {
            SetStatus(await Control(null, "status"));
            data.Text = "项目数据  " + LocalInstall.Data(home);
        }
        catch (Exception error) { status.Text = "状态读取失败  " + error.Message; }
        finally { busy = false; }
    }

    private static readonly Dictionary<string, string> States = new Dictionary<string, string>
    {
        { "stopped", "服务未启动" }, { "starting", "正在启动" }, { "running", "正常运行" },
        { "failed", "启动失败，请查看项目数据目录下的 logs/host.log" }, { "stopping", "正在关闭" },
        { "exited", "服务异常退出，请查看项目数据目录下的 logs/host.log" },
        { "port_occupied", "端口被其他服务占用" }, { "remote_unavailable", "当前设备无法连接邀请中的主机" },
        { "invitation_handed_off", "邀请已交给网络组件" }
    };

    private void SetStatus(Dictionary<string, object> result)
    {
        var key = LocalInstall.Value(result, "state");
        string name;
        status.Text = key != null && States.TryGetValue(key, out name) ? name : "操作已完成";
    }

    private async Task Run(string command, string pending)
    {
        status.Text = pending;
        SetStatus(await Control(null, command));
    }

    private string Password(string prompt)
    {
        using (var dialog = new Form
        {
            Text = "Neral 备份口令", Width = 425, Height = 150, StartPosition = FormStartPosition.CenterParent,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false
        })
        {
            var label = new Label { Text = prompt, Left = 12, Top = 10, AutoSize = true };
            var input = new TextBox { Left = 12, Top = 38, Width = 383, UseSystemPasswordChar = true };
            var ok = new Button { Text = "确定", Left = 235, Top = 70, DialogResult = DialogResult.OK };
            var cancel = new Button { Text = "取消", Left = 320, Top = 70, DialogResult = DialogResult.Cancel };
            dialog.Controls.AddRange(new Control[] { label, input, ok, cancel });
            dialog.AcceptButton = ok;
            dialog.CancelButton = cancel;
            return dialog.ShowDialog(this) == DialogResult.OK ? input.Text : null;
        }
    }

    private async Task Backup()
    {
        using (var dialog = new SaveFileDialog
        {
            Title = "创建加密备份", Filter = "Neral 备份|*.neralbackup", DefaultExt = "neralbackup",
            FileName = "Neral-" + DateTime.Now.ToString("yyyy-MM-dd-HHmm") + ".neralbackup", OverwritePrompt = true
        })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            var password = Password("设置备份口令（至少 12 个字符）");
            if (password == null) return;
            var repeated = Password("重新输入备份口令");
            if (repeated == null) return;
            if (password != repeated) throw new InvalidOperationException("两次口令不一致。");
            status.Text = "正在加密项目数据…";
            await Control(password, "backup", dialog.FileName);
            status.Text = "备份完成。成员设备上的文件正文仍保存在其原位置。";
        }
    }

    private async Task Restore()
    {
        using (var dialog = new OpenFileDialog { Title = "选择 Neral 备份", Filter = "Neral 备份|*.neralbackup" })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            var password = Password("输入备份口令");
            if (password == null) return;
            var target = Path.Combine(home, "Restored", DateTime.Now.ToString("yyyy-MM-dd-HHmm") + "-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            status.Text = "正在校验与恢复项目数据…";
            var result = await Control(password, "restore", dialog.FileName, target);
            status.Text = "数据已恢复至新目录";
            var message = "恢复项目 " + LocalInstall.Value(result, "projects") + " 个，原数据目录保留。"
                + Environment.NewLine + "恢复后的设备、Agent 和未使用邀请均需重新授权。"
                + Environment.NewLine + Environment.NewLine + target
                + Environment.NewLine + Environment.NewLine + "现在切换到恢复后的数据目录？";
            if (MessageBox.Show(this, message, "恢复完成", MessageBoxButtons.YesNo, MessageBoxIcon.Information,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            await SwitchTo(target);
        }
    }

    private async Task SwitchData()
    {
        using (var chooser = new FolderBrowserDialog { Description = "选择已初始化的 Neral 项目数据目录", SelectedPath = LocalInstall.Data(home) })
            if (chooser.ShowDialog(this) == DialogResult.OK) await SwitchTo(chooser.SelectedPath);
    }

    private async Task SwitchTo(string target)
    {
            if (!File.Exists(Path.Combine(target, "neral.sqlite")) || !File.Exists(Path.Combine(target, "host.key")))
                throw new IOException("目录缺少 Neral 数据库或主机身份。");
            var stopped = LocalInstall.Value(await Control(null, "stop"), "state");
            if (stopped == "running" || stopped == "starting" || stopped == "stopping")
                throw new IOException("原主机仍在运行，请停止后再切换。");
            LocalInstall.Put(Path.Combine(home, "data-path"), target);
            SetStatus(await Control(null, "status"));
    }

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try
        {
            var home = Path.GetFullPath(LocalInstall.Argument(args, "--test-root") ?? LocalInstall.DefaultBase);
            var package = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            var app = Directory.GetParent(Directory.GetParent(package).FullName).FullName;
            var invite = LocalInstall.Argument(args, "--invite");
            var cli = LocalInstall.Argument(args, "--control");
            if (cli != null)
            {
                Console.WriteLine(LocalInstall.Encode(LocalInstall.Control(LocalInstall.ActivePackage(app), home, null, cli)
                    .GetAwaiter().GetResult()));
                return 0;
            }
            if (invite != null)
            {
                var result = LocalInstall.Control(LocalInstall.ActivePackage(app), home, null, "invite", invite)
                    .GetAwaiter().GetResult();
                if (LocalInstall.Value(result, "state") == "remote_unavailable")
                    MessageBox.Show("当前设备还没有能够访问邀请主机的网络组件。", "Neral");
                return 0;
            }
            Application.Run(new Launcher(app, home));
            return 0;
        }
        catch (Exception error)
        {
            if (Array.IndexOf(args, "--control") >= 0) Console.Error.WriteLine(error.Message);
            else MessageBox.Show(error.Message, "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
