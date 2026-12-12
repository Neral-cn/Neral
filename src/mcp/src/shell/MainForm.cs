// Neral 桌面主窗口：WebView2 承载应用前端，限制导航/弹窗/下载，并管理后端生命周期。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NeralDesktop
{
    internal sealed class MainForm : Form
    {
        private readonly ShellConfig config;
        private readonly ShellLog log;
        private readonly ShellLog nodeLog;
        private readonly BackendProcess backend;
        private readonly Icon appIcon;
        private WebView2 webView;
        private SplashView splash;
        private CoreWebView2Environment environment;
        private Uri appOrigin;
        private string origin = string.Empty;
        private bool firstNavigationDone;
        private bool shuttingDown;
        private bool shutdownComplete;
        private readonly List<string> pendingLinks = new List<string>();
        private Timer inboxTimer;

        public MainForm(ShellConfig config, ShellLog log, ShellLog nodeLog, Icon appIcon, string initialLink)
        {
            this.config = config;
            this.log = log;
            this.nodeLog = nodeLog;
            this.appIcon = appIcon;
            if (!string.IsNullOrEmpty(initialLink)) pendingLinks.Add(initialLink);
            this.backend = new BackendProcess(config, log, nodeLog);
            this.backend.UnexpectedExit += OnBackendUnexpectedExit;

            Text = "Neral";
            MinimumSize = new Size(900, 600);
            Size = new Size(1280, 800);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(247, 243, 238);
            if (appIcon != null) Icon = appIcon;
            RestoreWindowState();

            splash = new SplashView();
            Controls.Add(splash);
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            try { Native.TagWindow(Handle, config.InstanceKey); } catch { }
            DrainInbox();
            inboxTimer = new Timer();
            inboxTimer.Interval = 700;
            inboxTimer.Tick += delegate { DrainInbox(); };
            inboxTimer.Start();
            BeginStart();
        }

        /// <summary>取走第二个实例投递的专属邀请链接，并在页面可导航后交给现有窗口。</summary>
        private void DrainInbox()
        {
            List<string> links = InviteInbox.Drain(config);
            if (links.Count == 0) return;
            foreach (string link in links) log.Write("收到专属邀请链接");
            pendingLinks.AddRange(links);
            FlushLinks();
        }

        private void FlushLinks()
        {
            if (!firstNavigationDone || webView == null || webView.CoreWebView2 == null || appOrigin == null) return;
            if (pendingLinks.Count == 0) return;
            string link = pendingLinks[pendingLinks.Count - 1];
            pendingLinks.Clear();
            try
            {
                webView.CoreWebView2.Navigate(appOrigin.AbsoluteUri.TrimEnd('/') + "/#/join?invite=" + Uri.EscapeDataString(link));
                log.Write("已把专属邀请链接交给现有窗口");
            }
            catch (Exception error)
            {
                log.Write("打开专属邀请链接失败：" + error.Message);
            }
        }

        private async void BeginStart()
        {
            try
            {
                // 后端启动与 WebView2 环境创建互不依赖：并行执行，缩短冷启动时间。
                Task<BackendStartResult> backendTask = backend.StartAsync();
                Task webTask = CreateWebViewAsync();
                BackendStartResult started = await backendTask;
                if (shuttingDown) { ObserveFailure(webTask); return; }
                if (!string.IsNullOrEmpty(started.Error))
                {
                    ObserveFailure(webTask);
                    ShowFatal(started.Error);
                    return;
                }
                origin = started.Url.TrimEnd('/');
                Uri parsedOrigin;
                if (!Uri.TryCreate(origin, UriKind.Absolute, out parsedOrigin) ||
                    parsedOrigin.Scheme != Uri.UriSchemeHttp || !UriPolicy.IsLoopback(parsedOrigin) ||
                    parsedOrigin.UserInfo.Length != 0)
                {
                    ObserveFailure(webTask);
                    ShowFatal("启动器返回了无效的应用地址：" + started.Url + "\nThe launcher returned an invalid app address: " + started.Url);
                    return;
                }
                appOrigin = parsedOrigin;
                log.Write("应用地址 " + origin + " 附着=" + started.Attached);
                await webTask;
                if (shuttingDown) return;
                webView.CoreWebView2.Navigate(origin + "/");
            }
            catch (Exception error)
            {
                if (!shuttingDown) ShowFatal("启动失败：" + error.Message + "\nStartup failed: " + error.Message);
            }
        }

        /// <summary>提前返回时也要观察并行任务，避免未处理异常静默丢失。</summary>
        private void ObserveFailure(Task task)
        {
            task.ContinueWith(delegate(Task completed)
            {
                if (completed.IsFaulted) log.Write("WebView2 初始化失败：" + completed.Exception.InnerException.Message);
            }, TaskScheduler.Default);
        }

        private async Task CreateWebViewAsync()
        {
            Directory.CreateDirectory(config.ProfileDir);
            CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions();
            if (config.DebugPort > 0)
            {
                // 仅用于 QA 自动化：通过 CDP 驱动真实 WebView2 窗口。默认不启用。
                options.AdditionalBrowserArguments = "--remote-debugging-port=" + config.DebugPort.ToString(CultureInfo.InvariantCulture)
                    + " --remote-debugging-address=127.0.0.1";
                log.Write("已启用 QA 调试端口 " + config.DebugPort);
            }
            environment = await CoreWebView2Environment.CreateAsync(null, config.ProfileDir, options);
            if (shuttingDown) return;
            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            Controls.Add(webView);
            splash.BringToFront();
            await webView.EnsureCoreWebView2Async(environment);
            CoreWebView2 core = webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsPinchZoomEnabled = false;
            core.Settings.IsSwipeNavigationEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.AreDefaultScriptDialogsEnabled = true;
            core.NavigationStarting += OnNavigationStarting;
            core.FrameNavigationStarting += OnFrameNavigationStarting;
            core.NavigationCompleted += OnNavigationCompleted;
            core.NewWindowRequested += OnNewWindowRequested;
            core.DownloadStarting += OnDownloadStarting;
            core.DocumentTitleChanged += OnDocumentTitleChanged;
            core.WindowCloseRequested += OnWindowCloseRequested;
            core.PermissionRequested += OnPermissionRequested;
            core.ProcessFailed += OnProcessFailed;
            log.Write("WebView2 控制器就绪，运行时 " + environment.BrowserVersionString);
        }

        /// <summary>
        /// 只允许应用自己的来源（协议 + 主机 + 端口完全一致）。
        /// 不能用字符串前缀比较：例如 http://127.0.0.1:4290@evil.com/ 也会以应用地址开头，
        /// 但它的真实主机是 evil.com。
        /// </summary>
        private bool IsSameOrigin(string uri)
        {
            if (appOrigin == null || string.IsNullOrEmpty(uri)) return false;
            Uri parsed;
            if (!Uri.TryCreate(uri, UriKind.Absolute, out parsed)) return false;
            if (!string.Equals(parsed.Scheme, appOrigin.Scheme, StringComparison.OrdinalIgnoreCase)) return false;
            if (parsed.Port != appOrigin.Port) return false;
            return string.Equals(parsed.Host, appOrigin.Host, StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsInAppScheme(string uri)
        {
            return uri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase)
                || uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
                || uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsHttpScheme(string uri)
        {
            return UriPolicy.IsHttp(uri);
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            string uri = e.Uri ?? string.Empty;
            if (IsSameOrigin(uri) || IsInAppScheme(uri)) return;
            e.Cancel = true;
            if (IsHttpScheme(uri) && e.IsUserInitiated) OpenExternal(uri);
            else log.Write("已拦截导航 " + uri);
        }

        private void OnFrameNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            string uri = e.Uri ?? string.Empty;
            if (IsSameOrigin(uri) || IsInAppScheme(uri)) return;
            e.Cancel = true;
            log.Write("已拦截框架导航 " + uri);
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (!e.IsSuccess)
            {
                log.Write("导航失败 " + e.WebErrorStatus);
                if (!firstNavigationDone)
                {
                    splash.SetCaption("无法连接 Neral 服务（" + e.WebErrorStatus + "）。\r\nCannot reach the Neral service.", true);
                }
                return;
            }
            if (!firstNavigationDone)
            {
                firstNavigationDone = true;
                splash.Visible = false;
                splash.SendToBack();
                log.Write("首次导航完成");
            }
            FlushLinks();
        }

        private async void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            string uri = e.Uri ?? string.Empty;
            if (IsHttpScheme(uri) && !IsSameOrigin(uri))
            {
                e.Handled = true;
                if (e.IsUserInitiated) OpenExternal(uri);
                return;
            }
            if (!IsSameOrigin(uri) && !IsInAppScheme(uri))
            {
                e.Handled = true;
                log.Write("已拦截新窗口 " + uri);
                return;
            }
            CoreWebView2Deferral deferral = e.GetDeferral();
            try
            {
                PopupForm popup = await PopupForm.CreateAsync(environment, appIcon, log, this);
                if (popup != null) BindPopupNavigation(popup.CoreWebView2);
                if (popup == null)
                {
                    e.Handled = true;
                    return;
                }
                popup.Show(this);
                e.NewWindow = popup.CoreWebView2;
            }
            catch (Exception error)
            {
                log.Write("新窗口创建失败：" + error.Message);
                e.Handled = true;
            }
            finally
            {
                deferral.Complete();
            }
        }

        private void OnDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e)
        {
            // 不接管下载：交给 WebView2 自带的"另存为"对话框，文件名由浏览器按 download 属性推断。
            // 这里只做记录，便于排查下载与导出问题。
            try
            {
                CoreWebView2DownloadOperation operation = e.DownloadOperation;
                log.Write("开始下载 uri=" + operation.Uri + " mime=" + operation.MimeType + " disposition=" + operation.ContentDisposition);
            }
            catch
            {
                // 记录失败不影响下载。
            }
        }

        private void OnDocumentTitleChanged(object sender, object e)
        {
            try
            {
                string title = webView.CoreWebView2.DocumentTitle;
                Text = string.IsNullOrEmpty(title) ? "Neral" : title;
            }
            catch
            {
                // 标题读取失败不影响使用。
            }
        }

        private void OnWindowCloseRequested(object sender, object e)
        {
            log.Write("页面请求关闭窗口");
            BeginShutdown();
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            if (e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead && IsSameOrigin(e.Uri))
            {
                e.State = CoreWebView2PermissionState.Allow;
                return;
            }
            e.State = CoreWebView2PermissionState.Deny;
            log.Write("已拒绝权限请求 " + e.PermissionKind);
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            log.Write("WebView2 进程失败 " + e.ProcessFailedKind);
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                MessageBox.Show(this,
                    "Neral 窗口进程意外退出，请重新启动应用。\nThe Neral window process exited unexpectedly. Please restart the app.",
                    "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
                BeginShutdown();
            }
        }

        private void OnBackendUnexpectedExit(object sender, EventArgs e)
        {
            if (IsDisposed || shuttingDown) return;
            try
            {
                BeginInvoke(new Action(delegate
                {
                    MessageBox.Show(this,
                        "Neral 服务意外退出，应用将关闭。\nThe Neral service exited unexpectedly and the app will close.",
                        "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    BeginShutdown();
                }));
            }
            catch
            {
                // 窗口已销毁时忽略。
            }
        }

        private void OpenExternal(string uri)
        {
            try
            {
                System.Diagnostics.ProcessStartInfo info = new System.Diagnostics.ProcessStartInfo();
                info.FileName = uri;
                info.UseShellExecute = true;
                System.Diagnostics.Process.Start(info);
                log.Write("已在系统浏览器打开 " + uri);
            }
            catch (Exception error)
            {
                log.Write("打开外部链接失败：" + error.Message);
            }
        }

        private void ShowFatal(string message)
        {
            log.Write("致命错误：" + message.Replace("\r\n", " | "));
            MessageBox.Show(this, message, "Neral", MessageBoxButtons.OK, MessageBoxIcon.Error);
            BeginShutdown();
        }

        private void BindPopupNavigation(CoreWebView2 core)
        {
            core.NavigationStarting += OnNavigationStarting;
            core.FrameNavigationStarting += OnFrameNavigationStarting;
            core.PermissionRequested += OnPermissionRequested;
        }

        private async void BeginShutdown()
        {
            if (shuttingDown) return;
            shuttingDown = true;
            SaveWindowState();
            await Task.Run((Action)backend.Shutdown);
            shutdownComplete = true;
            Close();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!shutdownComplete)
            {
                log.Write("收到窗口关闭请求，原因 " + e.CloseReason);
                e.Cancel = true;
                BeginShutdown();
                return;
            }
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (inboxTimer != null) { inboxTimer.Stop(); inboxTimer.Dispose(); inboxTimer = null; } } catch { }
                try { if (webView != null) webView.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }

        private void SaveWindowState()
        {
            try
            {
                Directory.CreateDirectory(config.ProfileDir);
                Rectangle bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                StringBuilder builder = new StringBuilder();
                builder.AppendLine("x=" + bounds.X.ToString(CultureInfo.InvariantCulture));
                builder.AppendLine("y=" + bounds.Y.ToString(CultureInfo.InvariantCulture));
                builder.AppendLine("w=" + bounds.Width.ToString(CultureInfo.InvariantCulture));
                builder.AppendLine("h=" + bounds.Height.ToString(CultureInfo.InvariantCulture));
                builder.AppendLine("max=" + (WindowState == FormWindowState.Maximized ? "1" : "0"));
                File.WriteAllText(config.WindowStatePath, builder.ToString());
            }
            catch
            {
                // 窗口状态保存失败不影响使用。
            }
        }

        private void RestoreWindowState()
        {
            try
            {
                if (!File.Exists(config.WindowStatePath)) return;
                string[] lines = File.ReadAllLines(config.WindowStatePath);
                int x = 0, y = 0, w = 0, h = 0, max = 0;
                foreach (string line in lines)
                {
                    string[] parts = line.Split('=');
                    if (parts.Length != 2) continue;
                    int value;
                    if (!int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out value)) continue;
                    if (parts[0] == "x") x = value;
                    else if (parts[0] == "y") y = value;
                    else if (parts[0] == "w") w = value;
                    else if (parts[0] == "h") h = value;
                    else if (parts[0] == "max") max = value;
                }
                if (w < 640 || h < 480) return;
                Rectangle candidate = new Rectangle(x, y, w, h);
                bool visible = false;
                foreach (Screen screen in Screen.AllScreens)
                {
                    if (screen.WorkingArea.IntersectsWith(candidate)) { visible = true; break; }
                }
                if (!visible) return;
                StartPosition = FormStartPosition.Manual;
                Bounds = candidate;
                if (max == 1) WindowState = FormWindowState.Maximized;
            }
            catch
            {
                // 窗口状态读取失败时使用默认位置。
            }
        }
    }

    /// <summary>
    /// 原生启动占位：六辐 Neral 加载标志 + 启动/错误文字。只在 WebView2 首次导航完成前显示。
    /// 系统关闭窗口动画时保持静态标志，不做旋转/闪烁；短请求不会额外停留，导航一完成即隐藏。
    /// </summary>
    internal sealed class SplashView : Control
    {
        private const float ViewBox = 220f;
        private const float RayInner = 33f;
        private const float RayOuter = 84f;
        private const float RayWidth = 18f;
        private const float CoreRadius = 14f;
        private const int InkR = 31;
        private const int InkG = 31;
        private const int InkB = 29;

        private readonly bool animate;
        private readonly Timer timer;
        private readonly object gate = new object();
        private readonly System.Diagnostics.Stopwatch clock = new System.Diagnostics.Stopwatch();
        private Rectangle iconBounds;
        private string caption = "正在启动 Neral…\r\nStarting Neral…";
        private bool isError;
        private Font captionFont;
        private float captionDpi;

        public SplashView()
        {
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint
                | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            Dock = DockStyle.Fill;
            BackColor = Color.FromArgb(247, 243, 238);
            animate = Native.ClientAreaAnimationsEnabled();
            timer = new Timer();
            timer.Interval = 42;
            timer.Tick += OnTick;
        }

        public void SetCaption(string text, bool error)
        {
            lock (gate)
            {
                caption = text ?? string.Empty;
                isError = error;
            }
            UpdateAnimation();
            if (IsHandleCreated) Invalidate();
        }

        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            UpdateAnimation();
        }

        private void UpdateAnimation()
        {
            if (timer == null) return;
            bool running = animate && Visible && !isError;
            if (running) clock.Start();
            else clock.Stop();
            timer.Enabled = running;
        }

        private void OnTick(object sender, EventArgs e)
        {
            if (!iconBounds.IsEmpty) Invalidate(iconBounds);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;

            float dpi = g.DpiX / 96f;
            if (dpi <= 0f) dpi = 1f;
            float icon = 84f * dpi;
            float cx = ClientSize.Width / 2f;
            float cy = ClientSize.Height / 2f - 18f * dpi;
            float scale = icon / ViewBox;
            float inner = RayInner * scale;
            float outer = RayOuter * scale;
            float width = RayWidth * scale;
            float core = CoreRadius * scale;
            float radius = outer + width / 2f + 2f;
            iconBounds = Rectangle.FromLTRB((int)Math.Floor(cx - radius), (int)Math.Floor(cy - radius),
                (int)Math.Ceiling(cx + radius), (int)Math.Ceiling(cy + radius));

            // 射线随整体旋转；每条按 1/6 周期错峰明暗（1 ↔ 0.16），与 CSS 版一致。
            float rotation = clock.IsRunning ? (float)(clock.ElapsedMilliseconds % 4800) * 360f / 4800f : 0f;
            for (int index = 0; index < 6; index++)
            {
                double angle = Math.PI / 180.0 * (rotation + index * 60.0);
                float x1 = cx + (float)(Math.Sin(angle) * inner);
                float y1 = cy - (float)(Math.Cos(angle) * inner);
                float x2 = cx + (float)(Math.Sin(angle) * outer);
                float y2 = cy - (float)(Math.Cos(angle) * outer);
                float opacity = 1f;
                if (clock.IsRunning)
                {
                    double wave = Math.Cos(2.0 * Math.PI * (rotation / 360.0 - index / 6.0));
                    opacity = 0.58f + 0.42f * (float)wave;
                    if (opacity < 0.16f) opacity = 0.16f;
                    if (opacity > 1f) opacity = 1f;
                }
                int alpha = (int)Math.Round(255 * opacity);
                using (Pen pen = new Pen(Color.FromArgb(alpha, InkR, InkG, InkB), width))
                {
                    pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                    pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                    g.DrawLine(pen, x1, y1, x2, y2);
                }
            }
            using (Brush coreBrush = new SolidBrush(Color.FromArgb(InkR, InkG, InkB)))
            {
                g.FillEllipse(coreBrush, cx - core, cy - core, core * 2f, core * 2f);
            }

            float textTop = cy + outer + 26f * dpi;
            if (e.ClipRectangle.Bottom < textTop) return;
            string text;
            bool error;
            lock (gate)
            {
                text = caption;
                error = isError;
            }
            EnsureFont(dpi);
            Color ink = error ? Color.FromArgb(130, 62, 41) : Color.FromArgb(60, 52, 44);
            using (Brush textBrush = new SolidBrush(ink))
            using (StringFormat format = new StringFormat())
            {
                format.Alignment = StringAlignment.Center;
                format.LineAlignment = StringAlignment.Near;
                RectangleF area = new RectangleF(12f * dpi, textTop, ClientSize.Width - 24f * dpi, 140f * dpi);
                g.DrawString(text, captionFont, textBrush, area, format);
            }
        }

        private void EnsureFont(float dpi)
        {
            if (captionFont != null && Math.Abs(captionDpi - dpi) < 0.01f) return;
            Font previous = captionFont;
            captionFont = new Font("Microsoft YaHei UI", 12f, FontStyle.Regular, GraphicsUnit.Point);
            captionDpi = dpi;
            if (previous != null) previous.Dispose();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Stop();
                timer.Tick -= OnTick;
                timer.Dispose();
                if (captionFont != null) { captionFont.Dispose(); captionFont = null; }
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class PopupForm : Form
    {
        private readonly WebView2 webView;
        private readonly ShellLog log;

        private PopupForm(WebView2 webView, Icon icon, ShellLog log)
        {
            this.webView = webView;
            this.log = log;
            Text = "Neral";
            Size = new Size(1024, 720);
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(247, 243, 238);
            if (icon != null) Icon = icon;
            webView.Dock = DockStyle.Fill;
            Controls.Add(webView);
        }

        public CoreWebView2 CoreWebView2 { get { return webView.CoreWebView2; } }

        public static async Task<PopupForm> CreateAsync(CoreWebView2Environment environment, Icon icon, ShellLog log, IWin32Window owner)
        {
            if (environment == null) return null;
            WebView2 view = new WebView2();
            PopupForm form = new PopupForm(view, icon, log);
            await view.EnsureCoreWebView2Async(environment);
            CoreWebView2 core = view.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsPinchZoomEnabled = false;
            core.Settings.IsSwipeNavigationEnabled = false;
            core.WindowCloseRequested += delegate(object sender, object e) { form.Close(); };
            core.DocumentTitleChanged += delegate(object sender, object e)
            {
                try { form.Text = string.IsNullOrEmpty(core.DocumentTitle) ? "Neral" : core.DocumentTitle; } catch { }
            };
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
            {
                // 弹出窗口内不再派生新窗口：外部链接交给系统浏览器，其余直接拦截。
                e.Handled = true;
                string uri = e.Uri ?? string.Empty;
                Uri parsed;
                if (e.IsUserInitiated && UriPolicy.IsHttp(uri) && Uri.TryCreate(uri, UriKind.Absolute, out parsed) && !UriPolicy.IsLoopback(parsed))
                {
                    try
                    {
                        System.Diagnostics.ProcessStartInfo info = new System.Diagnostics.ProcessStartInfo();
                        info.FileName = uri;
                        info.UseShellExecute = true;
                        System.Diagnostics.Process.Start(info);
                    }
                    catch { }
                }
                else
                {
                    log.Write("弹出窗口已拦截新窗口 " + uri);
                }
            };
            core.DownloadStarting += delegate(object sender, CoreWebView2DownloadStartingEventArgs e)
            {
                e.Handled = true;
                e.Cancel = true;
                log.Write("弹出窗口中的下载已取消：" + e.DownloadOperation.Uri);
            };
            return form;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (webView != null) webView.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }

    /// <summary>窗口与弹出窗口共用的地址判定，避免各写一份前缀比较。</summary>
    internal static class UriPolicy
    {
        public static bool IsHttp(string uri)
        {
            return !string.IsNullOrEmpty(uri)
                && (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                    || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase));
        }

        public static bool IsLoopback(Uri uri)
        {
            if (uri == null) return false;
            string host = uri.Host;
            return string.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
                || string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
                || string.Equals(host, "::1", StringComparison.OrdinalIgnoreCase)
                || string.Equals(host, "[::1]", StringComparison.OrdinalIgnoreCase);
        }
    }
}
