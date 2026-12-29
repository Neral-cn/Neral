using System;
using System.Windows.Forms;

public class Fixture {
  [STAThread]
  public static void Main() {
    var form = new Form { Text = "NeralFixture " + System.Diagnostics.Process.GetCurrentProcess().Id,
      ShowInTaskbar = false, Width=320, Height=140 };
    var editor = new TextBox { Multiline=true, Dock=DockStyle.Fill };
    form.Controls.Add(editor);
    var timer = new Timer { Interval=30 };
    string last = "";
    timer.Tick += delegate {
      if (editor.Text == last) return;
      last=editor.Text;
      Console.WriteLine(last == "Neral 中文 42" ? "MATCH" : "OTHER");
    };
    timer.Start();
    Application.Run(form);
  }
}
