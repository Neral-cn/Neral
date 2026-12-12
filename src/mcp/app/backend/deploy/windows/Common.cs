using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class LocalInstall
{
    public const string Marker = "neral-installed.marker";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    public static string DefaultBase
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Neral"); }
    }

    public static string Argument(string[] args, string key)
    {
        var position = Array.IndexOf(args, key);
        return position < 0 || position + 1 == args.Length ? null : args[position + 1];
    }

    public static bool IsUnder(string folder, string other)
    {
        var prefix = Path.GetFullPath(folder).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        return (Path.GetFullPath(other).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar)
            .StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    public static string ActivePackage(string app)
    {
        var marker = Path.Combine(app, Marker);
        if (!File.Exists(marker)) throw new IOException("Neral 安装记录缺失。");
        Guid package;
        if (!Guid.TryParse(File.ReadAllText(Path.Combine(app, "active"), Encoding.UTF8).Trim(), out package))
            throw new IOException("Neral 版本记录无效。");
        return Path.Combine(app, "versions", package.ToString("D"));
    }

    public static string Data(string folder)
    {
        var config = Path.Combine(folder, "data-path");
        if (!File.Exists(config)) return Path.Combine(folder, "Data");
        var path = File.ReadAllText(config, Encoding.UTF8).Trim();
        if (!Path.IsPathRooted(path)) throw new IOException("项目数据目录无效。");
        return Path.GetFullPath(path);
    }

    public static void Put(string path, string value)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, value, new UTF8Encoding(false));
            if (File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    public static string Quote(string input)
    {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in input)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') quoted.Append('\\', 2 * slashes + 1);
            else quoted.Append('\\', slashes);
            slashes = 0;
            quoted.Append(c);
        }
        quoted.Append('\\', 2 * slashes);
        return quoted.Append('"').ToString();
    }

    public static async Task<Dictionary<string, object>> Control(string package, string home,
        string password, params string[] args)
    {
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(package, "node.exe"),
            WorkingDirectory = package,
            Arguments = String.Join(" ", new[] { Quote(Path.Combine(package, "scripts", "host-control.mjs")) }
                .Concat(args.Select(Quote))),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        start.EnvironmentVariables["NERAL_DATA"] = Data(home);
        start.EnvironmentVariables["NODE_NO_WARNINGS"] = "1";
        using (var child = Process.Start(start))
        {
            var input = child.StandardInput.BaseStream;
            if (password != null)
            {
                var bytes = Encoding.UTF8.GetBytes(Json.Serialize(new Dictionary<string, string> { { "password", password } }));
                await input.WriteAsync(bytes, 0, bytes.Length);
            }
            input.Close();
            var output = child.StandardOutput.ReadToEndAsync();
            var diagnostics = child.StandardError.ReadToEndAsync();
            await Task.Run(() => child.WaitForExit());
            var text = (await output).Trim();
            var stderr = await diagnostics;
            if (text.Length == 0) throw new IOException("Neral 进程没有返回状态。" + (stderr.Length > 0 ? " 请检查主机日志。" : ""));
            var result = Json.Deserialize<Dictionary<string, object>>(text);
            if (child.ExitCode != 0) throw new IOException(Value(result, "message") ?? "Neral 进程执行失败。");
            return result;
        }
    }

    public static string Value(Dictionary<string, object> result, string key)
    {
        object value;
        return result.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : null;
    }

    public static string Encode(Dictionary<string, object> data) { return Json.Serialize(data); }
}
