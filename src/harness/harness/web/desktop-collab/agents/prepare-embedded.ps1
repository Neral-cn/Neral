param([string]$Archive = "$env:TEMP\neral-python-3.13.14.zip")
$ErrorActionPreference = 'Stop'
$dest = Join-Path $PSScriptRoot 'embedded-runtime'
if (!(Test-Path -LiteralPath $Archive)) {
  Invoke-WebRequest 'https://www.python.org/ftp/python/3.13.14/python-3.13.14-embed-amd64.zip' -OutFile $Archive -UseBasicParsing
}
if ((Get-FileHash -LiteralPath $Archive).Hash -ne '90b4e5b9898b72d744650524bff92377c367f44bd5fbd09e3148656c080ad907') {throw 'Python archive checksum mismatch'}
Expand-Archive -LiteralPath $Archive -DestinationPath $dest -Force
Copy-Item "$PSScriptRoot\embedded-src\*" -Destination $dest -Recurse -Force
node "$PSScriptRoot\native\build.cjs"
if ($LASTEXITCODE) {throw 'Target build failed'}
Copy-Item "$PSScriptRoot\native\Target.exe" -Destination $dest -Force

# 编译并复制桌面执行器与语音执行器（源与构建脚本由队友提供，本脚本只调用并校验产物）
foreach ($pair in @(
  @{ Script = 'build-desktop.cjs'; Exe = 'Desktop.exe' },
  @{ Script = 'build-voice.cjs'; Exe = 'Voice.exe' }
)) {
  $scriptPath = Join-Path $PSScriptRoot ('native\' + $pair.Script)
  $exePath = Join-Path $PSScriptRoot ('native\' + $pair.Exe)
  if (!(Test-Path -LiteralPath $scriptPath)) { throw ('缺少构建脚本：' + $scriptPath) }
  node $scriptPath
  if ($LASTEXITCODE) { throw ($pair.Exe + ' 构建失败') }
  if (!(Test-Path -LiteralPath $exePath)) { throw ('构建结束但没有 ' + $exePath) }
  Copy-Item $exePath -Destination $dest -Force
}
