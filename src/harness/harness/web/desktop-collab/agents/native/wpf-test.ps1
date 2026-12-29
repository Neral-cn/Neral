# Neral · Swarm 执行器跨应用验证（WPF）
# 用法：powershell -ExecutionPolicy Bypass -File native/wpf-test.ps1 -Desktop <Desktop.exe 绝对路径>
#
# 只新建一个由本脚本编译、启动、关闭的临时 WPF 应用（进程名 NeralWpfFixture），
# 用它验证 Desktop.exe 的真实 setValue / toggle / invoke / scroll 动作；
# 不查找、不操作任何既有窗口，结束后关闭自己的窗口并删除临时目录。

param(
  [Parameter(Mandatory = $true)][string]$Desktop
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

if (-not [System.IO.Path]::IsPathRooted($Desktop)) { throw "Desktop 必须是绝对路径" }
if (-not (Test-Path -LiteralPath $Desktop)) { throw "找不到 Desktop.exe: $Desktop" }

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path -LiteralPath $csc)) { throw "找不到系统 csc.exe" }

function Resolve-Assembly([string]$name) {
  foreach ($bucket in @('GAC_MSIL', 'GAC_32', 'GAC_64')) {
    $root = Join-Path $env:WINDIR "Microsoft.NET\assembly\$bucket\$name"
    if (Test-Path -LiteralPath $root) {
      foreach ($version in Get-ChildItem -LiteralPath $root -Directory) {
        $candidate = Join-Path $version.FullName "$name.dll"
        if (Test-Path -LiteralPath $candidate) { return $candidate }
      }
    }
  }
  $framework = Join-Path ${env:ProgramFiles(x86)} 'Reference Assemblies\Microsoft\Framework'
  if (Test-Path -LiteralPath $framework) {
    foreach ($dir in Get-ChildItem -LiteralPath $framework -Directory) {
      foreach ($sub in @($dir.FullName, (Join-Path $dir.FullName '.NETFramework'))) {
        if (Test-Path -LiteralPath $sub) {
          foreach ($entry in Get-ChildItem -LiteralPath $sub -Directory) {
            $candidate = Join-Path $entry.FullName "$name.dll"
            if (Test-Path -LiteralPath $candidate) { return $candidate }
          }
        }
      }
    }
  }
  throw "找不到程序集 $name.dll"
}

$temp = Join-Path $env:TEMP ('neral-wpf-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null

$fixtureSource = @'
using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;

internal static class NeralWpfFixture
{
    [STAThread]
    private static void Main()
    {
        var app = new Application();
        var panel = new StackPanel();
        panel.Margin = new Thickness(16);

        var box = new TextBox();
        box.Width = 300;
        box.Height = 26;
        AutomationProperties.SetAutomationId(box, "wpf-input");
        panel.Children.Add(box);

        var check = new CheckBox();
        check.Content = "WPF 开关";
        check.Margin = new Thickness(0, 12, 0, 0);
        AutomationProperties.SetAutomationId(check, "wpf-toggle");
        panel.Children.Add(check);

        var button = new Button();
        button.Content = "WPF 运行";
        button.Width = 120;
        button.Margin = new Thickness(0, 12, 0, 0);
        AutomationProperties.SetAutomationId(button, "wpf-run");
        panel.Children.Add(button);

        var scroll = new ScrollViewer();
        scroll.Height = 140;
        scroll.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
        scroll.Margin = new Thickness(0, 12, 0, 0);
        AutomationProperties.SetAutomationId(scroll, "wpf-scroll");
        var tall = new StackPanel();
        for (int index = 0; index < 40; index++) tall.Children.Add(new TextBlock { Text = "行 " + index });
        scroll.Content = tall;
        panel.Children.Add(scroll);

        var window = new Window();
        window.Title = "Neral WPF Fixture";
        window.Width = 360;
        window.Height = 320;
        window.Content = panel;
        app.Run(window);
    }
}
'@

$sourcePath = Join-Path $temp 'NeralWpfFixture.cs'
Set-Content -LiteralPath $sourcePath -Value $fixtureSource -Encoding UTF8

$exePath = Join-Path $temp 'NeralWpfFixture.exe'
$references = @('System.dll', (Resolve-Assembly 'PresentationFramework'), (Resolve-Assembly 'PresentationCore'), (Resolve-Assembly 'WindowsBase'), (Resolve-Assembly 'System.Xaml'))
$args = @('-nologo', '-target:winexe', '-platform:anycpu', '-codepage:65001', '-utf8output', "-out:$exePath") +
  ($references | ForEach-Object { "-r:$_" }) + @($sourcePath)
& $csc @args | Out-Null
if ($LASTEXITCODE -ne 0) { throw "WPF 测试窗编译失败" }

function Invoke-Desktop([hashtable]$request) {
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = $Desktop
  $start.UseShellExecute = $false
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.CreateNoWindow = $true
  $start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $process = [System.Diagnostics.Process]::Start($start)
  $bytes = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $request -Compress -Depth 5) + "`n")
  $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
  $process.StandardInput.BaseStream.Flush()
  $process.StandardInput.Close()
  $line = $process.StandardOutput.ReadLine()
  if (-not $process.WaitForExit(20000)) { try { $process.Kill() } catch { } ; throw "Desktop.exe 超时" }
  if ([string]::IsNullOrWhiteSpace($line)) { throw "Desktop.exe 没有输出" }
  return $line
}

function Get-Field($object, [string]$name) {
  $property = $object.PSObject.Properties[$name]
  if ($null -eq $property) { return '' }
  return $property.Value
}

function Assert-True($condition, [string]$message) {
  if (-not $condition) { throw $message }
}

$fixture = $null
try {
  $fixture = Start-Process -FilePath $exePath -PassThru
  $target = $null
  for ($attempt = 0; $attempt -lt 40 -and -not $target; $attempt++) {
    Start-Sleep -Milliseconds 250
    $raw = Invoke-Desktop @{ op = 'list' }
    $listed = $raw | ConvertFrom-Json
    Assert-True ($listed.ok -eq $true) "list 失败"
    $target = $listed.targets | Where-Object { $_.app -eq 'NeralWpfFixture' } | Select-Object -First 1
  }
  Assert-True ($null -ne $target) "WPF 测试窗没有出现在 list 里"
  Assert-True ($target.title -eq 'Neral WPF Fixture') "目标标题不符: $($target.title)"

  $inspected = (Invoke-Desktop @{ op = 'inspect'; id = $target.id }) | ConvertFrom-Json
  Assert-True ($inspected.ok -eq $true) "inspect 失败: $(Get-Field $inspected 'error')"
  $controls = @($inspected.controls)

  $setValue = $controls | Where-Object { $_.actions -contains 'setValue' } | Select-Object -First 1
  $toggle = $controls | Where-Object { $_.actions -contains 'toggle' } | Select-Object -First 1
  $invoke = $controls | Where-Object { $_.actions -contains 'invoke' } | Select-Object -First 1
  $scroll = $controls | Where-Object { $_.actions -contains 'scrollDown' } | Select-Object -First 1
  Assert-True ($null -ne $setValue) "缺少可 setValue 的 WPF 控件"
  Assert-True ($null -ne $toggle) "缺少可 toggle 的 WPF 控件"
  Assert-True ($null -ne $invoke) "缺少可 invoke 的 WPF 控件"
  Assert-True ($null -ne $scroll) "缺少可滚动的 WPF 控件"

  $marker = 'neral-wpf-' + [Guid]::NewGuid().ToString('N')
  $written = (Invoke-Desktop @{ op = 'apply'; id = $target.id; key = $setValue.key; action = 'setValue'; text = $marker }) | ConvertFrom-Json
  Assert-True ($written.ok -eq $true) "setValue 失败: $(Get-Field $written 'error')"
  Assert-True ($written.verified -eq $true) "setValue 必须回读一致"

  $toggled = (Invoke-Desktop @{ op = 'apply'; id = $target.id; key = $toggle.key; action = 'toggle' }) | ConvertFrom-Json
  Assert-True ($toggled.ok -eq $true) "toggle 失败: $(Get-Field $toggled 'error')"
  Assert-True ($toggled.verified -eq $true) "toggle 必须回读状态变化"

  $clicked = (Invoke-Desktop @{ op = 'apply'; id = $target.id; key = $invoke.key; action = 'invoke' }) | ConvertFrom-Json
  Assert-True ($clicked.ok -eq $true) "invoke 失败: $(Get-Field $clicked 'error')"

  $scrolled = (Invoke-Desktop @{ op = 'apply'; id = $target.id; key = $scroll.key; action = 'scrollDown' }) | ConvertFrom-Json
  Assert-True ($scrolled.ok -eq $true) "scrollDown 失败: $(Get-Field $scrolled 'error')"

  # 再确认一次：任何响应都不含写入内容
  $after = (Invoke-Desktop @{ op = 'inspect'; id = $target.id }) | ConvertFrom-Json
  foreach ($control in @($after.controls)) {
    Assert-True ($control.name -ne $marker) "控件名称回传了明文内容"
    Assert-True (-not ($control.name -like "*$marker*")) "控件名称包含明文内容"
  }

  Write-Output "[wpf] PASS  list / inspect / setValue / toggle / invoke / scrollDown（WPF 第二类应用）"
} finally {
  if ($null -ne $fixture -and -not $fixture.HasExited) { try { $fixture.Kill() } catch { } }
  Start-Sleep -Milliseconds 300
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
