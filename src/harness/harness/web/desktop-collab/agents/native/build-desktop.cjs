'use strict';
// 用 Windows 自带的 .NET Framework csc 编译通用 UI Automation 执行器：
//   node native/build-desktop.cjs  ->  native/Desktop.exe（构建产物，不提交）
// 不下载 SDK、不改依赖；UI Automation 的程序集从系统 GAC 或参考程序集目录解析。
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const here = __dirname;
const source = path.join(here, 'Desktop.cs');
const output = path.join(here, 'Desktop.exe');
const REFS = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'];

function cscCandidates() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  return ['Framework64', 'Framework'].map(flavour => path.join(windir, 'Microsoft.NET', flavour, 'v4.0.30319', 'csc.exe'));
}

function findCsc() {
  for (const candidate of cscCandidates()) if (fs.existsSync(candidate)) return candidate;
  return null;
}

function gacPath(name) {
  const root = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'assembly', 'GAC_MSIL', name);
  if (!fs.existsSync(root)) return null;
  for (const version of fs.readdirSync(root)) {
    const candidate = path.join(root, version, name + '.dll');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// 参考程序集优先，其次 GAC；两者都缺才报错。
function findReference(name) {
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const base = path.join(programFilesX86, 'Reference Assemblies', 'Microsoft', 'Framework');
  const direct = [path.join(base, '.NETFramework'), base];
  for (const dir of direct) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      const candidate = path.join(dir, entry, name + '.dll');
      if (fs.existsSync(candidate)) return candidate;
    }
    const flat = path.join(dir, name + '.dll');
    if (fs.existsSync(flat)) return flat;
  }
  return gacPath(name);
}

function main() {
  if (!fs.existsSync(source)) {
    console.error('[desktop] 缺少源文件: ' + source);
    process.exit(2);
  }
  const csc = findCsc();
  if (!csc) {
    console.error('[desktop] 找不到 .NET Framework csc.exe（需要 Windows 自带的 v4.0.30319）。');
    process.exit(2);
  }

  const references = ['System.dll', 'System.Core.dll'];
  for (const name of REFS) {
    const resolved = findReference(name);
    if (!resolved) {
      console.error('[desktop] 找不到 ' + name + '.dll：需要系统 UI Automation 程序集（Windows 自带）。');
      process.exit(2);
    }
    references.push(resolved);
  }

  const args = [
    '/nologo',
    '/target:exe',
    '/platform:anycpu',
    '/codepage:65001',
    '/utf8output',
    '/optimize+',
    '/warn:4',
    '/out:' + output,
    ...references.map(reference => '/r:' + reference),
    source,
  ];

  try {
    const stdout = execFileSync(csc, args, { cwd: here, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    if (stdout.trim()) console.log(stdout.trim());
  } catch (error) {
    const detail = String(error.stdout || '') + String(error.stderr || '') + String(error.message || '');
    console.error('[desktop] 编译失败：');
    console.error(detail.trim());
    process.exit(1);
  }

  const size = fs.statSync(output).size;
  console.log('[desktop] 已生成 ' + path.relative(process.cwd(), output) + '（' + size + ' 字节）');
  console.log('[desktop] Desktop.exe 是构建产物，不提交；接口：stdin 一行 JSON，stdout 一行 JSON。');
}

main();
