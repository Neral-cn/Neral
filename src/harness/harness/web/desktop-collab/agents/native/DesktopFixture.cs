// Neral · Swarm 执行器的本机测试窗（.NET Framework WinForms，csc 编译，不提交 exe）。
// 只在临时目录里由 desktop-test.cjs 编译并启动，用来验证 list / inspect / apply 的真实动作。
using System;
using System.Drawing;
using System.Windows.Forms;

internal static class Fixture
{
    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        var form = new Form();
        form.Text = "Neral Swarm Fixture";
        form.ClientSize = new Size(520, 560);
        form.StartPosition = FormStartPosition.CenterScreen;

        // 单行文本框：UIA 暴露 Edit + ValuePattern，用于验证 setValue。
        var name = new TextBox();
        name.Location = new Point(16, 16);
        name.Size = new Size(300, 24);
        form.Controls.Add(name);

        // 多行文本框：UIA 暴露 Document + TextPattern，用于确认不会把内容当名称回传。
        var notes = new TextBox();
        notes.Multiline = true;
        notes.Location = new Point(16, 48);
        notes.Size = new Size(480, 88);
        notes.ScrollBars = ScrollBars.Vertical;
        form.Controls.Add(notes);

        var button = new Button();
        button.Text = "运行自检";
        button.Location = new Point(16, 146);
        button.Size = new Size(140, 32);
        form.Controls.Add(button);

        var toggle = new CheckBox();
        toggle.Text = "启用开关";
        toggle.Location = new Point(170, 151);
        toggle.Size = new Size(160, 24);
        form.Controls.Add(toggle);

        var list = new ListBox();
        list.Location = new Point(16, 196);
        list.Size = new Size(230, 250);
        for (int index = 1; index <= 40; index++) list.Items.Add("条目 " + index);
        form.Controls.Add(list);

        var area = new Panel();
        area.Location = new Point(262, 196);
        area.Size = new Size(234, 250);
        area.AutoScroll = true;
        var tall = new Label();
        tall.Text = "可滚动区域";
        tall.AutoSize = true;
        tall.Location = new Point(8, 600);
        area.Controls.Add(tall);
        form.Controls.Add(area);

        var secret = new TextBox();
        secret.Location = new Point(16, 460);
        secret.Size = new Size(230, 24);
        secret.UseSystemPasswordChar = true;
        secret.Text = "fixture-secret";
        form.Controls.Add(secret);

        var status = new Label();
        status.Text = "等待操作";
        status.AutoSize = true;
        status.Location = new Point(16, 500);
        form.Controls.Add(status);

        button.Click += delegate { status.Text = "已点击"; };
        Application.Run(form);
    }
}
