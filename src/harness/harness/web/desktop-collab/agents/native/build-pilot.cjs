'use strict';
// 用 Windows 自带的 .NET Framework csc 编译 Pilot.exe（截屏 + SendInput 注入）。
// 输出 native/Pilot.exe，属于构建产物，不提交。
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const here = __dirname;
const source = path.join(here, 'Pilot.cs');
const output = path.join(here, 'Pilot.exe');

function findCsc() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\Windows';
  for (const flavour of ['Framework64', 'Framework']) {
    const candidate = path.join(windir, 'Microsoft.NET', flavour, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function main() {
  if (!fs.existsSync(source)) {
    console.error('[pilot] 缺少源文件: ' + source);
    process.exit(2);
  }
  const csc = findCsc();
  if (!csc) {
    console.error('[pilot] 找不到 .NET Framework csc.exe（需要 Windows 自带的 v4.0.30319）。');
    process.exit(2);
  }

  const args = [
    '/nologo', '/target:exe', '/platform:anycpu', '/codepage:65001', '/utf8output',
    '/optimize+', '/warn:4', '/out:' + output,
    '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll',
    source,
  ];

  try {
    const stdout = execFileSync(csc, args, { cwd: here, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    if (stdout.trim()) console.log(stdout.trim());
  } catch (error) {
    console.error('[pilot] 编译失败：');
    console.error((String(error.stdout || '') + String(error.stderr || '') + String(error.message || '')).trim());
    process.exit(1);
  }

  console.log('[pilot] 已生成 ' + path.relative(process.cwd(), output) + '（' + fs.statSync(output).size + ' 字节）');
  console.log('[pilot] Pilot.exe 是构建产物，不提交；协议：stdin 逐行 JSON，stdout 逐行 JSON。');
}

main();
