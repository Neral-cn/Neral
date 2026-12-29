'use strict';
// 用 .NET Framework 自带的 csc 编译本机受限执行器：node native/build.cjs -> native/Target.exe
// 不引入 NuGet、不修改依赖、不下载任何东西；生成的 exe 不入库（见仓库忽略规则）。
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const here = __dirname;
const source = path.join(here, 'Target.cs');
const output = path.join(here, 'Target.exe');

function frameworkDirs() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const versions = ['v4.0.30319'];
  const dirs = [];
  for (const flavour of ['Framework64', 'Framework']) {
    for (const version of versions) dirs.push(path.join(windir, 'Microsoft.NET', flavour, version));
  }
  return dirs;
}

function findCsc() {
  for (const dir of frameworkDirs()) {
    const candidate = path.join(dir, 'csc.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function main() {
  if (!fs.existsSync(source)) {
    console.error('[target] 缺少源文件: ' + source);
    process.exit(2);
  }
  const csc = findCsc();
  if (!csc) {
    console.error('[target] 找不到 .NET Framework 的 csc.exe；需要 Windows 自带的 v4.0.30319（不需要安装 SDK）。');
    process.exit(2);
  }

  const args = [
    '/nologo',
    '/target:exe',
    '/platform:anycpu',
    '/codepage:65001',
    '/optimize+',
    '/warn:4',
    '/utf8output',
    '/out:' + output,
    // 只用 BCL 与 user32/kernel32：不依赖 UI Automation 参考程序集。
    '/r:System.dll',
    '/r:System.Core.dll',
    source,
  ];

  try {
    const stdout = execFileSync(csc, args, { cwd: here, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    if (stdout.trim()) console.log(stdout.trim());
  } catch (error) {
    const detail = String(error.stdout || '') + String(error.stderr || '') + String(error.message || '');
    console.error('[target] 编译失败：');
    console.error(detail.trim());
    process.exit(1);
  }

  const size = fs.statSync(output).size;
  console.log('[target] 已生成 ' + path.relative(process.cwd(), output) + '（' + size + ' 字节）');
  console.log('[target] Target.exe 是构建产物，不提交；运行时只用 stdin/stdout 一行 JSON。');
}

main();
