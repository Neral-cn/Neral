// 桌面宠物 demo 构建：esbuild 打包渲染层；--pack 时用 electron-builder 出 portable exe。
// 复用 web/desktop 里已有的 electron / electron-builder / esbuild，不新增依赖。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const pet = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(pet, '..');
const desktop = path.join(web, 'desktop');
const requireDesktop = createRequire(path.join(desktop, 'package.json'));
const { build } = requireDesktop('esbuild');

async function bundle() {
  await build({
    entryPoints: [path.join(pet, 'renderer', 'core.js')],
    outfile: path.join(pet, 'bundle.js'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome130',
  });
  fs.mkdirSync(path.join(pet, 'build'), { recursive: true });
  fs.copyFileSync(path.join(desktop, 'build', 'icon.ico'), path.join(pet, 'build', 'icon.ico'));
  console.log('[pet] bundle.js 与 build/icon.ico 就绪');
}

async function pack() {
  const electronDist = path.join(desktop, 'node_modules', 'electron', 'dist');
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    throw new Error('缺少本机 Electron 发行目录: ' + electronDist);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(pet, 'package.json'), 'utf8'));
  const config = JSON.parse(JSON.stringify(pkg.build));
  config.electronDist = electronDist;
  config.electronVersion = requireDesktop('electron/package.json').version;
  config.directories.output = path.join(pet, config.directories.output);
  config.directories.buildResources = path.join(pet, config.directories.buildResources);
  config.npmRebuild = false;
  config.buildDependenciesFromSource = false;
  config.publish = null;
  fs.rmSync(config.directories.output, { recursive: true, force: true });
  const requireBuilder = requireDesktop('electron-builder');
  await requireBuilder.build({ projectDir: pet, config });
  const exe = path.join(config.directories.output, 'Neral-Pet.exe');
  if (!fs.existsSync(exe)) throw new Error('打包结束但未找到 ' + exe);
  const sha256 = await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(exe).on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
  console.log('[pet] EXE    : ' + exe);
  console.log('[pet] SHA256 : ' + sha256);
}

await bundle();
if (process.argv.includes('--pack')) await pack();
