// build-voice.cjs：用 .NET Framework csc 把 Voice.cs 编译为 native/Voice.exe。
// 用法：node native/build-voice.cjs
// 依赖 System.Speech（.NET Framework 内置），引用 DLL 从 GAC/框架目录解析。
// 产物 Voice.exe 不提交（git 不入库，仅供 voice.cjs 运行时调用）。
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const here = __dirname;
const source = path.join(here, 'Voice.cs');
const out = path.join(here, 'Voice.exe');

// 定位 Framework64 最新 v4 csc。
const frameworkRoot = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64');
let csc = null;
try {
  const versions = fs.readdirSync(frameworkRoot).filter(v => /^v4/.test(v)).sort();
  for (const version of versions.reverse()) {
    const candidate = path.join(frameworkRoot, version, 'csc.exe');
    if (fs.existsSync(candidate)) { csc = candidate; break; }
  }
} catch { /* 走默认 */ }
csc = csc || path.join(frameworkRoot, 'v4.0.30319', 'csc.exe');
if (!fs.existsSync(csc)) {
  console.error('build-voice FAIL: 未找到 .NET Framework csc: ' + csc);
  process.exit(1);
}
if (!fs.existsSync(source)) {
  console.error('build-voice FAIL: 缺少 Voice.cs: ' + source);
  process.exit(1);
}

// System.Speech.dll 是引用程序集之外的 GAC 程序集：框架编译目录没有实体，
// csc 也不做 GAC 简名解析（只有 VS/MSBuild 才会）。从 GAC_MSIL 定位绝对路径。
const gacSpeech = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'System.Speech');
let speechDll = null;
try {
  for (const versionDir of fs.readdirSync(gacSpeech)) {
    const candidate = path.join(gacSpeech, versionDir, 'System.Speech.dll');
    if (fs.existsSync(candidate)) { speechDll = candidate; break; }
  }
} catch { /* GAC 布局变化时为空 */ }
if (!speechDll) {
  console.error('build-voice FAIL: GAC_MSIL 未找到 System.Speech.dll');
  process.exit(1);
}
const build = spawnSync(csc, [
  '/nologo', '/target:winexe', '/out:' + out,
  '/r:' + speechDll, '/r:System.dll',
  source,
], { encoding: 'utf8' });

if (build.status !== 0) {
  console.error('build-voice FAIL: csc 编译失败');
  console.error(build.stdout);
  console.error(build.stderr);
  process.exit(1);
}
if (!fs.existsSync(out)) {
  console.error('build-voice FAIL: 编译后未见 ' + out);
  process.exit(1);
}
console.log('[voice] Voice.exe 构建完成: ' + out);
