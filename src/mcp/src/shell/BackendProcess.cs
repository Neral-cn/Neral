// 后端进程管理：启动内置 Node 启动器、解析 READY 行、区分"自建服务"与"附着已有服务"、优雅停机。
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading.Tasks;

namespace NeralDesktop
{
    internal sealed class BackendStartResult
    {
        public string Url;
        public bool Attached;
        public int Pid;
        public string Error;
    }

    internal sealed class BackendProcess
    {
        private readonly ShellConfig config;
        private readonly ShellLog log;
        private readonly ShellLog nodeLog;
        private Process process;
        private bool owner;
        private volatile bool stopping;
        private TaskCompletionSource<string> readySource;

        public BackendProcess(ShellConfig config, ShellLog log, ShellLog nodeLog)
        {
            this.config = config;
            this.log = log;
            this.nodeLog = nodeLog;
        }

        public event EventHandler UnexpectedExit;

        public bool OwnsProcess { get { return owner; } }

        public int ProcessId { get { return process == null ? 0 : SafeId(); } }

        private int SafeId()
        {
            try { return process.Id; } catch { return 0; }
        }

        public async Task<BackendStartResult> StartAsync()
        {
            BackendStartResult result = new BackendStartResult();
            if (!File.Exists(config.NodeExe))
            {
                result.Error = "缺少内置运行时 app\\runtime\\node.exe，请保持整个 Neral 目录完整。\nMissing bundled runtime app\\runtime\\node.exe.";
                return result;
            }
            if (!File.Exists(config.LauncherPath))
            {
                result.Error = "缺少桌面启动器 app\\web\\desktop-launcher.mjs。\nMissing desktop launcher app\\web\\desktop-launcher.mjs.";
                return result;
            }

            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = config.NodeExe;
            info.Arguments = "\"" + config.LauncherPath + "\"";
            info.WorkingDirectory = config.WebRoot;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WindowStyle = ProcessWindowStyle.Hidden;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = new UTF8Encoding(false);
            info.StandardErrorEncoding = new UTF8Encoding(false);
            info.EnvironmentVariables["NERAL_DATA"] = config.DataDir;
            info.EnvironmentVariables["NERAL_BACKEND_ROOT"] = config.BackendRoot;
            info.EnvironmentVariables["NERAL_BUNDLED"] = "1";
            info.EnvironmentVariables["PORT"] = config.RequestedPort.ToString(CultureInfo.InvariantCulture);
            info.EnvironmentVariables["NERAL_DESKTOP_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);

            readySource = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            process = new Process();
            process.StartInfo = info;
            process.EnableRaisingEvents = true;
            process.OutputDataReceived += OnOutput;
            process.ErrorDataReceived += OnError;
            process.Exited += OnExited;

            try
            {
                process.Start();
            }
            catch (Exception error)
            {
                result.Error = "无法启动内置运行时：" + error.Message;
                return result;
            }
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            log.Write("已启动内置 Node 进程 pid=" + process.Id);

            Task<string> readyTask = readySource.Task;
            Task delay = Task.Delay(TimeSpan.FromSeconds(150));
            Task finished = await Task.WhenAny(readyTask, delay).ConfigureAwait(true);
            if (finished != readyTask)
            {
                result.Error = "Neral 服务启动超时（150 秒）。请查看日志：\n" + config.NodeLogPath;
                await Task.Run((Action)Shutdown);
                return result;
            }
            string line = readyTask.Result;
            if (string.IsNullOrEmpty(line))
            {
                // 启动器在就绪前退出：把日志尾部直接带进提示，避免用户只看到一句"启动失败"。
                result.Error = "Neral 服务启动失败（内置运行时提前退出）。\nThe Neral service failed to start (bundled runtime exited early).\n\n日志 / Log: "
                    + config.NodeLogPath + "\n" + nodeLog.Tail(12);
                return result;
            }
            string[] parts = line.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 3)
            {
                result.Error = "启动器返回了无法解析的就绪信息：" + line + "\nUnparseable ready line from the launcher.\n\n日志 / Log: "
                    + config.NodeLogPath + "\n" + nodeLog.Tail(12);
                await Task.Run((Action)Shutdown);
                return result;
            }
            result.Url = parts[1];
            result.Attached = parts[2].EndsWith("1", StringComparison.Ordinal);
            result.Pid = process.Id;
            owner = !result.Attached;
            log.Write("就绪 " + result.Url + " attached=" + (result.Attached ? "1" : "0") + " owner=" + (owner ? "1" : "0"));
            if (result.Attached)
            {
                // 附着模式：启动器已自行退出，外壳不拥有任何服务进程，关闭窗口时不得停止已有服务。
                try { if (!process.HasExited) process.StandardInput.Close(); } catch { }
            }
            return result;
        }

        private void OnOutput(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            nodeLog.Write("[out] " + e.Data);
            if (e.Data.StartsWith("NERAL_DESKTOP_READY ", StringComparison.Ordinal))
            {
                TaskCompletionSource<string> source = readySource;
                if (source != null) source.TrySetResult(e.Data);
            }
        }

        private void OnError(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            nodeLog.Write("[err] " + e.Data);
        }

        private void OnExited(object sender, EventArgs e)
        {
            int code = -1;
            try
            {
                process.WaitForExit(); // Drain redirected output, including the ready line of an attaching helper.
                code = process.ExitCode;
            }
            catch { }
            nodeLog.Write("[exit] code=" + code);
            TaskCompletionSource<string> source = readySource;
            if (source != null) source.TrySetResult(string.Empty);
            if (!stopping && owner)
            {
                EventHandler handler = UnexpectedExit;
                if (handler != null) handler(this, EventArgs.Empty);
            }
        }

        /// <summary>只停止外壳自己启动的服务；附着已有服务时不做任何事。</summary>
        public void Shutdown()
        {
            if (process == null) return;
            stopping = true;
            try
            {
                if (process.HasExited) return;
            }
            catch
            {
                return;
            }
            log.Write("正在优雅停止自建服务 pid=" + SafeId());
            try { process.StandardInput.Close(); } catch { }
            bool exited;
            try { exited = process.WaitForExit(8000); }
            catch { exited = true; }
            if (!exited)
            {
                log.Write("优雅停机超时，强制结束进程树 pid=" + SafeId());
                KillTree(SafeId());
                try { process.WaitForExit(3000); } catch { }
            }
            log.Write("服务已停止");
        }

        private static void KillTree(int pid)
        {
            if (pid <= 0) return;
            try
            {
                ProcessStartInfo info = new ProcessStartInfo();
                info.FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe");
                info.Arguments = "/PID " + pid.ToString(CultureInfo.InvariantCulture) + " /T /F";
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                Process killer = Process.Start(info);
                if (killer != null) killer.WaitForExit(5000);
            }
            catch
            {
                // 强制结束失败时由用户或测试脚本处理。
            }
        }
    }
}
