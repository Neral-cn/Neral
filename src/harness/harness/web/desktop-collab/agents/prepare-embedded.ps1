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
