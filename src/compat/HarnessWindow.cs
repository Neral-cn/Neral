using System;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

public class HarnessWindow : Form {
    readonly TextBox address = new TextBox();
    readonly Button connect = new Button();
    readonly Label status = new Label();
    readonly Panel panel = new Panel();
    readonly string directory;
    public WebView2 View { get; private set; }

    [STAThread] static void Main() {
        Application.EnableVisualStyles();
        Application.Run(new HarnessWindow(Path.Combine(
            Environment.GetEnvironmentVariable("NERAL_HOST_DATA") ??
            Environment.GetEnvironmentVariable("NERAL_DATA") ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Neral","host-data"),
            "harness-webview2")));
    }
    public HarnessWindow(string folder) {
        directory = folder;
        Text = "Neral  ·  连接 Harness 团队";
        Font = new Font("Microsoft YaHei UI", 10);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(670,230);
        MinimumSize = Size;
        BackColor = Color.FromArgb(248,246,240);
        panel.Dock = DockStyle.Fill;
        Controls.Add(panel);
        var title = new Label { Text="粘贴 Harness 项目邀请或团队地址", AutoSize=true, Left=26, Top=22, Font=new Font(Font.FontFamily,14,FontStyle.Bold) };
        address.SetBounds(28,70,610,32);
        address.MaxLength=2048;
        address.UseSystemPasswordChar=true;
        status.SetBounds(26,112,612,48);
        status.Text="异网请先接入团队的 Tailscale 网络。已有账号可直接使用团队地址。";
        connect.SetBounds(497,166,140,39);
        connect.Text="连接团队";
        connect.Click += async (sender,e) => {
            Uri target = Parse(address.Text.Trim());
            if (target == null) {
                status.Text="请输入 HTTPS 团队根地址或完整邀请。neral: 邀请请用原来的加入项目入口。";
                return;
            }
            if (MessageBox.Show(this,"请与管理员核对团队地址后再登录。\n\n"+target.GetLeftPart(UriPartial.Authority),
                "确认连接",MessageBoxButtons.OKCancel) == DialogResult.OK) await OpenTeam(target);
        };
        panel.Controls.AddRange(new Control[]{title,address,status,connect});
        AcceptButton=connect;
    }
    public static Uri Parse(string raw) {
        Uri u;
        if (!Regex.IsMatch(raw,@"\Ahttps?://[a-zA-Z0-9.-]+(:[0-9]{1,5})?/?(#/join\?token=[a-zA-Z0-9_-]{43})?\z",RegexOptions.IgnoreCase)
            || !Uri.TryCreate(raw,UriKind.Absolute,out u) || u.Port==0
            || (u.Scheme!="https" && u.Host!="127.0.0.1" && u.Host!="localhost")
            || (u.Fragment!="" && !u.Fragment.StartsWith("#/join?token=",StringComparison.Ordinal))) return null;
        return u;
    }
    public async Task OpenTeam(Uri target) {
        connect.Enabled=address.Enabled=false;
        status.Text="正在检查团队主机和网络连接…";
        string origin=target.GetLeftPart(UriPartial.Authority);
        try {
            using (var client=new HttpClient(new HttpClientHandler { AllowAutoRedirect=false, UseCookies=false })) {
                client.Timeout=TimeSpan.FromSeconds(15);
                client.MaxResponseContentBufferSize=1048576;
                string html=await client.GetStringAsync(origin+"/");
                if (!html.Contains("name=\"neral-selfhosted\" content=\"1\"")) {
                    status.Text="该地址没有返回 Harness 协作页，请向管理员确认团队地址。";
                    return;
                }
            }
            string profile;
            using (var sha=SHA256.Create()) profile=Path.Combine(directory,BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(origin))).Replace("-","").Substring(0,24));
            var env=await CoreWebView2Environment.CreateAsync(null,profile);
            if (IsDisposed) return;
            var browser=new WebView2 { Dock=DockStyle.Fill };
            View=browser;
            Controls.Add(browser);
            await browser.EnsureCoreWebView2Async(env);
            var core=browser.CoreWebView2;
            core.Settings.AreHostObjectsAllowed=false;
            core.Settings.IsWebMessageEnabled=false;
            core.NewWindowRequested += (s,e) => { e.Handled=true; };
            core.NavigationStarting += (s,e) => {
                Uri next;
                e.Cancel=!Uri.TryCreate(e.Uri,UriKind.Absolute,out next) ||
                    next.Scheme!=target.Scheme || next.Host!=target.Host || next.Port!=target.Port || next.UserInfo!="";
            };
            core.NavigationCompleted += (s,e) => {
                if (!e.IsSuccess && e.WebErrorStatus!=CoreWebView2WebErrorStatus.OperationCanceled && !IsDisposed)
                    MessageBox.Show(this,"团队页面加载失败，请检查主机和 Tailscale 网络后按 Ctrl+R 重试。");
            };
            address.Clear();
            AcceptButton=null;
            panel.Hide();
            Text="Neral  ·  Harness  |  "+origin;
            WindowState=FormWindowState.Maximized;
            browser.BringToFront();
            core.Navigate(target.AbsoluteUri);
        } catch (Exception) {
            if (View!=null) { View.Dispose(); View=null; }
            panel.Show();
            status.Text="无法连接。请确认主机已启动、Tailscale 在线、HTTPS 证书有效且已安装 WebView2。";
        } finally {
            if (!IsDisposed) connect.Enabled=address.Enabled=true;
        }
    }
}
