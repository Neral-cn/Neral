// 协作版构建：把正式 selfhosted 服务打成 CommonJS bundle，复制 React 构建产物，
// 再用本机已有的 Electron / electron-builder 生成单文件 portable EXE。
//
// 关键点：
// - 不修改 selfhosted 源码；只在 esbuild 内存中替换桌面端路径解析和 Argon2 实现。
// - Electron 的 BoringSSL 不提供 crypto.argon2，因此优先用原生实现，遇到
//   ERR_CRYPTO_ARGON2_NOT_SUPPORTED 时回退到 @noble/hashes 的纯 JS Argon2id。
// - 输出只写入 desktop-collab/，不接触 desktop/out、exe版本库或已有发布记录。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const collab = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(collab, '..');
const desktop = path.join(web, 'desktop');
const requireDesktop = createRequire(path.join(desktop, 'package.json'));
const { build } = requireDesktop('esbuild');

const NOBLE_ARGON2 = path.join(desktop, 'node_modules', '@noble', 'hashes', 'argon2.js');
const DIST_SRC = path.join(web, 'dist');
const DIST_OUT = path.join(collab, 'dist');
const SERVER_OUT = path.join(collab, 'server.cjs');
const ENTRY = path.join(collab, '.server-entry.mjs');

function fail(message) {
  throw new Error('[collab] ' + message);
}

function patchServer(source) {
  // Windows 检出可能使用 CRLF，多行补丁按 LF 匹配。
  source = source.replaceAll('\r\n', '\n');
  const distNeedle = `  const dist = config.webRoot
    ? path.resolve(config.webRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');`;
  if (!source.includes(distNeedle)) fail('server.mjs 的 dist 解析片段与预期不一致');
  source = source.replace(distNeedle, `  const dist = config.webRoot
    ? path.resolve(config.webRoot)
    : path.join(__dirname, 'dist');`);

  const realRootNeedle = '  const distRoot = fs.realpathSync(dist);';
  if (!source.includes(realRootNeedle)) fail('server.mjs 的 distRoot realpath 片段与预期不一致');
  source = source.replace(realRootNeedle, `  let distRoot = dist;
  try { distRoot = fs.realpathSync(dist); } catch { /* asar/受限路径直接使用原路径 */ }`);

  const realFileNeedle = '        const real = fs.realpathSync(requested);';
  if (!source.includes(realFileNeedle)) fail('server.mjs 的静态文件 realpath 片段与预期不一致');
  source = source.replace(realFileNeedle, `        let real = requested;
        try { real = fs.realpathSync(requested); } catch { /* 使用请求路径 */ }`);

  const mainMarker = 'if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {';
  const mainIndex = source.indexOf(mainMarker);
  if (mainIndex < 0) fail('server.mjs 的 CLI 主入口片段与预期不一致');
  source = source.slice(0, mainIndex).trimEnd() + '\n';

  const urlImport = "import { fileURLToPath } from 'node:url';\n";
  if (!source.includes(urlImport)) fail('server.mjs 的 fileURLToPath 导入与预期不一致');
  source = source.replace(urlImport, '');
  return source;
}

function patchPasswords(source) {
  source = source.replaceAll('\r\n', '\n');
  const needle = "import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';";
  if (!source.includes(needle)) fail('passwords.mjs 的 crypto 导入与预期不一致');
  return source.replace(needle, `import * as __nodeCrypto from 'node:crypto';
import { argon2idAsync as __nobleArgon2id } from '@noble/hashes/argon2';

const { createHash, randomBytes, timingSafeEqual } = __nodeCrypto;
const __nativeArgon2 = __nodeCrypto.argon2;

function __deriveWithNoble(options, callback) {
  __nobleArgon2id(options.message, options.nonce, {
    t: options.passes,
    m: options.memory,
    p: options.parallelism,
    dkLen: options.tagLength,
  }).then((derived) => callback(null, Buffer.from(derived)), (error) => callback(error));
}

// Node 24 原生 crypto.argon2 优先；Electron 的 BoringSSL 会同步抛
// ERR_CRYPTO_ARGON2_NOT_SUPPORTED，此时回退到纯 JS 实现，哈希格式保持不变。
function argon2(algorithm, options, callback) {
  if (algorithm !== 'argon2id') {
    callback(new Error('仅支持 argon2id'));
    return;
  }
  let settled = false;
  const finish = (error, derived) => {
    if (settled) return;
    settled = true;
    callback(error, derived);
  };
  if (typeof __nativeArgon2 === 'function') {
    try {
      __nativeArgon2(algorithm, options, (error, derived) => {
        if (error && error.code === 'ERR_CRYPTO_ARGON2_NOT_SUPPORTED') {
          __deriveWithNoble(options, finish);
          return;
        }
        finish(error, derived);
      });
      return;
    } catch (error) {
      if (!error || error.code !== 'ERR_CRYPTO_ARGON2_NOT_SUPPORTED') {
        finish(error);
        return;
      }
    }
  }
  __deriveWithNoble(options, finish);
}`);
}

const serverPlugin = {
  name: 'neral-selfhosted-patches',
  setup(buildApi) {
    buildApi.onLoad({ filter: /selfhosted[\\/]server\.mjs$/ }, async (args) => ({
      contents: patchServer(await fs.promises.readFile(args.path, 'utf8')),
      loader: 'js',
      resolveDir: path.dirname(args.path),
    }));
    buildApi.onLoad({ filter: /selfhosted[\\/]passwords\.mjs$/ }, async (args) => ({
      contents: patchPasswords(await fs.promises.readFile(args.path, 'utf8')),
      loader: 'js',
      resolveDir: path.dirname(args.path),
    }));
  },
};

async function buildServer() {
  if (!fs.existsSync(path.join(DIST_SRC, 'index.html'))) {
    fail('缺少 harness/web/dist/index.html，请先在 harness/web 执行 npm.cmd run build');
  }
  if (!fs.existsSync(NOBLE_ARGON2)) {
    fail('缺少本机缓存的 @noble/hashes；请确认 harness/web/desktop/node_modules 完整');
  }
  const entrySource = [
    "// 由 desktop-collab/build-collab.mjs 生成。",
    "export { createSelfHostedServer } from '../selfhosted/server.mjs';",
    "export { loadConfig } from '../selfhosted/config.mjs';",
    "export { bootstrapAdmin } from '../selfhosted/admin.mjs';",
    "export { readHostAiConfig } from '../selfhosted/server.mjs';",
    '',
  ].join('\n');
  fs.writeFileSync(ENTRY, entrySource, 'utf8');
  try {
    await build({
      entryPoints: [ENTRY],
      outfile: SERVER_OUT,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      alias: { '@noble/hashes/argon2': NOBLE_ARGON2 },
      plugins: [serverPlugin],
      logLevel: 'info',
      legalComments: 'inline',
      banner: {
        js: '/* Neral collaboration self-hosted server bundle. Includes @noble/hashes (MIT, (c) 2022 Paul Miller). */',
      },
    });
  } finally {
    fs.rmSync(ENTRY, { force: true });
  }
  const bundle = fs.readFileSync(SERVER_OUT, 'utf8');
  if (bundle.includes('import.meta')) fail('server.cjs 仍包含 import.meta，说明补丁未完全生效');
  if (!bundle.includes('ERR_CRYPTO_ARGON2_NOT_SUPPORTED') || !bundle.includes('argon2idAsync')) {
    fail('server.cjs 未包含 Argon2 原生/纯 JS 双路径实现');
  }
  if (!bundle.includes('DatabaseSync')) fail('server.cjs 未包含 node:sqlite 存储实现');
  console.log(`[collab] server.cjs ${(fs.statSync(SERVER_OUT).size / 1024).toFixed(1)} KiB`);
}

function copyAssets() {
  fs.rmSync(DIST_OUT, { recursive: true, force: true });
  fs.cpSync(DIST_SRC, DIST_OUT, { recursive: true });
  // Electron loads the trusted terminal page over file://, so resolve the shared texture locally.
  const baseCss = fs.readFileSync(path.join(web,'src/styles/base.css'),'utf8');
  fs.writeFileSync(path.join(DIST_OUT,'agents-base.css'),baseCss.replaceAll('"/paper.png"','"./paper.png"'));
  fs.mkdirSync(path.join(collab, 'build'), { recursive: true });
  fs.copyFileSync(path.join(desktop, 'build', 'icon.ico'), path.join(collab, 'build', 'icon.ico'));
  console.log(`[collab] web assets ${(fs.statSync(path.join(DIST_OUT, 'index.html')).size)} B index, source ${DIST_SRC}`);
}

async function pack() {
  execFileSync(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-File',path.join(collab,'agents/prepare-embedded.ps1')],
    {windowsHide:true,stdio:'inherit'});
  const requireBuilder = requireDesktop('electron-builder');
  const electronVersion = requireDesktop('electron/package.json').version;
  const electronDist = path.join(desktop, 'node_modules', 'electron', 'dist');
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    fail('缺少本机 Electron 发行目录: ' + electronDist);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(collab, 'package.json'), 'utf8'));
  const config = JSON.parse(JSON.stringify(pkg.build));
  config.electronDist = electronDist;
  config.electronVersion = electronVersion;
  const separate = process.argv.includes('--workspace-release');
  config.directories.output = path.join(collab, separate ? 'out-workspace-' + Date.now() : pkg.build.directories.output);
  config.directories.buildResources = path.join(collab, pkg.build.directories.buildResources);
  config.extraResources = (pkg.build.extraResources || []).map((item) => ({
    ...item,
    from: path.resolve(collab, item.from),
  }));
  config.npmRebuild = false;
  config.buildDependenciesFromSource = false;
  config.publish = null;
  // 只清理本入口自己的输出目录；不接触 desktop/out、exe版本库或历史产物。
  if (!separate) fs.rmSync(config.directories.output, { recursive: true, force: true });
  console.log(`[collab] electron-builder ${requireDesktop('electron-builder/package.json').version}, electron ${electronVersion}`);
  await requireBuilder.build({ projectDir: collab, config });
  const exe = path.join(config.directories.output, 'Neral-Collaboration.exe');
  if (!fs.existsSync(exe)) fail('打包结束但未找到 ' + exe);
  const stat = fs.statSync(exe);
  const sha256 = await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(exe)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
  console.log('[collab] ============================================');
  console.log('[collab] EXE    : ' + exe);
  console.log('[collab] SIZE   : ' + stat.size + ' bytes (' + (stat.size / 1024 / 1024).toFixed(1) + ' MiB)');
  console.log('[collab] SHA256 : ' + sha256);
  console.log('[collab] ============================================');
}

function copyPetAssets() {
  const source = path.join(web, 'desktop-pet');
  const out = path.join(collab, 'agents', 'pet');
  if (!fs.existsSync(path.join(source, 'index.html'))) fail('缺少 web/desktop-pet，无法复用餐宠素材');
  // 只复制渲染实际用到的文件，禁止把 build_frames.py / turnaround.png / visual-spec.md 等生成物带进包。
  const files = [
    ['index.html', 'index.html'],
    ['bundle.js', 'bundle.js'],
    ['preload.cjs', 'preload.cjs'],
    ['drag.cjs', 'drag.cjs'],
    ['renderer/ui.css', 'renderer/ui.css'],
    ['assets/neral-icon-ink.svg', 'assets/neral-icon-ink.svg'],
    ['assets/paper.png', 'assets/paper.png'],
    ['assets/SourceHanSerifSC-ExtraLight.otf', 'assets/SourceHanSerifSC-ExtraLight.otf'],
    ['assets/SourceHanSerif-LICENSE.txt', 'assets/SourceHanSerif-LICENSE.txt'],
    ['assets/pet/atlas.png', 'assets/pet/atlas.png'],
  ];
  fs.rmSync(out, { recursive: true, force: true });
  for (const [from, to] of files) {
    const sourceFile = path.join(source, from);
    if (!fs.existsSync(sourceFile)) fail('缺少桌宠渲染文件: ' + from);
    const target = path.join(out, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(sourceFile, target);
  }
  console.log('[collab] pet assets 白名单复制 ' + files.length + ' 个文件到 agents/pet');

  // 第二期动作素材按目录整体复制（PNG、manifest.json 等由桌宠仓库内 assets/pet/season2 决定）。
  const season2 = path.join(source, 'assets', 'pet', 'season2');
  if (fs.existsSync(season2)) {
    const targetDir = path.join(out, 'assets', 'pet', 'season2');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(season2, targetDir, { recursive: true });
    const count = fs.readdirSync(targetDir, { recursive: true })
      .filter((name) => fs.statSync(path.join(targetDir, name)).isFile()).length;
    console.log('[collab] pet season2 目录复制 ' + count + ' 个文件到 agents/pet/assets/pet/season2');
  } else {
    console.log('[collab] 未发现 assets/pet/season2，跳过第二期素材复制');
  }
}

async function buildAgents() {
  const agents = path.join(collab, 'agents');
  for (const module of ['sessions','worktrees','cli']) {
    requireDesktop(path.join(agents, module + '.cjs'));
  }
  await build({
    entryPoints: [path.join(agents,'ui.js')], outfile: path.join(agents,'bundle.js'),
    platform: 'browser', bundle: true, format: 'iife', target:'chrome130',
  });
  fs.copyFileSync(path.join(collab,'node_modules/@xterm/xterm/css/xterm.css'),path.join(agents,'xterm.css'));
  const licenses = ['@xterm/xterm','@xterm/addon-fit','node-pty'].map(name =>
    name + '\n' + fs.readFileSync(path.join(collab,'node_modules',name,'LICENSE'),'utf8'));
  fs.writeFileSync(path.join(agents,'LICENSES.txt'), licenses.join('\n\n'));
}

await buildAgents();
copyPetAssets();
await buildServer();
copyAssets();
if (!process.argv.includes('--no-pack')) {
  await pack();
} else {
  console.log('[collab] --no-pack：仅生成 server.cjs、dist、build/icon.ico');
}
