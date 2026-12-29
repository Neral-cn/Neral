// Neral · Pilot 的本机测试窗（WinForms，csc 编译，不提交 exe）。
// 用法：PilotFixture.exe <state.json>        启动窗口并把控件坐标/点击次数/文本写进 state.json
//       PilotFixture.exe --esc               发送两次“无标记”的 Esc，模拟用户连按两次
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal static class PilotFixture
{
    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT { public int type; public INPUTUNION u; }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("shcore.dll")]
    private static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    // 与 Pilot.exe 一致：坐标一律用物理像素，否则缩放显示器上会出现换算偏差。
    private static void EnableDpiAwareness()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { /* 旧系统 */ }
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch { /* 旧系统 */ }
        try { SetProcessDPIAware(); } catch { /* 保持默认 */ }
    }

    private static string statePath;
    private static Button button;
    private static TextBox box;
    private static int clicks;

    [STAThread]
    private static void Main(string[] args)
    {
        EnableDpiAwareness();
        if (args.Length > 0 && args[0] == "--esc")
        {
            Escape();
            return;
        }
        statePath = args.Length > 0 ? args[0] : Path.Combine(Path.GetTempPath(), "neral-pilot-state.json");

        Application.EnableVisualStyles();
        var form = new Form();
        form.Text = "Neral Pilot Fixture";
        form.StartPosition = FormStartPosition.Manual;
        form.Location = new Point(120, 120);
        form.ClientSize = new Size(420, 260);
        // 测试窗必须压在所有窗口之上，否则全屏截图里看不到它，模型会点到别的程序。
        form.TopMost = true;

        button = new Button();
        button.Text = "点击我";
        button.Location = new Point(40, 40);
        button.Size = new Size(150, 44);
        button.Click += delegate { clicks += 1; Save(); };
        form.Controls.Add(button);

        box = new TextBox();
        box.Location = new Point(40, 120);
        box.Size = new Size(320, 26);
        box.TextChanged += delegate { Save(); };
        form.Controls.Add(box);

        form.Shown += delegate { Save(); };
        Application.Run(form);
    }

    private static void Save()
    {
        if (statePath == null) return;
        try
        {
            Point origin = button.FindForm() != null ? button.FindForm().PointToScreen(Point.Empty) : Point.Empty;
            string json = "{"
                + "\"button\":{\"x\":" + (origin.X + button.Left) + ",\"y\":" + (origin.Y + button.Top)
                + ",\"width\":" + button.Width + ",\"height\":" + button.Height + "},"
                + "\"input\":{\"x\":" + (origin.X + box.Left) + ",\"y\":" + (origin.Y + box.Top)
                + ",\"width\":" + box.Width + ",\"height\":" + box.Height + "},"
                + "\"clicks\":" + clicks + ","
                + "\"text\":\"" + Escape(box.Text) + "\""
                + "}";
            File.WriteAllText(statePath, json, new UTF8Encoding(false));
        }
        catch { /* 测试窗写入失败不影响主流程 */ }
    }

    private static string Escape(string value)
    {
        var builder = new StringBuilder();
        foreach (char c in value)
        {
            if (c == (char)34 || c == (char)92) builder.Append((char)92).Append(c);
            else if (c < 0x20) builder.Append(' ');
            else builder.Append(c);
        }
        return builder.ToString();
    }

    // 两次无标记 Esc：Pilot 的钩子应把它当作“用户连按两次”。
    private static void Escape()
    {
        for (int index = 0; index < 2; index += 1)
        {
            var down = new INPUT { type = 1 };
            down.u.ki = new KEYBDINPUT { wVk = 0x1B, dwExtraInfo = IntPtr.Zero };
            var up = new INPUT { type = 1 };
            up.u.ki = new KEYBDINPUT { wVk = 0x1B, dwFlags = 0x0002, dwExtraInfo = IntPtr.Zero };
            SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
            System.Threading.Thread.Sleep(120);
        }
    }
}
