// 构建桌面应用的内置服务：把 server.mjs、mock 与模型接入打成一个 CommonJS 文件，并复制静态资源。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const desktop = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(desktop, '..');

let server = fs.readFileSync(path.join(web, 'server.mjs'), 'utf8');
server = server
  .replace("import { fileURLToPath } from 'node:url';\n", '')
  .replace("const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');", "const dist = path.join(__dirname, 'dist');")
  .replace('function start() {', 'export function start() {')
  .replace(/if \(process\.argv\[1\][\s\S]*$/, '')
  .replace('const distRoot = fs.realpathSync(dist);', "let distRoot = dist;\n  try { distRoot = fs.realpathSync(dist); } catch { /* asar 不支持 realpath */ }")
  .replace('const real = fs.realpathSync(requested);', "let real = requested;\n        try { real = fs.realpathSync(requested); } catch { /* 使用请求路径 */ }");
// 生成补丁后的服务入口，放在 web 目录里，相对导入（mock、upstream）才能解析。
const entry = path.join(web, '.desktop-server.mjs');
fs.writeFileSync(entry, server, 'utf8');

await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(desktop, 'server.cjs'),
  logLevel: 'warning',
});
fs.rmSync(entry);

fs.rmSync(path.join(desktop, 'dist'), { recursive: true, force: true });
fs.cpSync(path.join(web, 'dist'), path.join(desktop, 'dist'), { recursive: true });
fs.mkdirSync(path.join(desktop, 'build'), { recursive: true });
fs.copyFileSync(path.join(web, 'public', 'favicon.ico'), path.join(desktop, 'build', 'icon.ico'));
console.log('desktop build ready: server.cjs + dist + build/icon.ico');
