// 图集契约校验：动画帧必须存在、矩形必须在图集内、fps/loop 合法。
// 用法：node validate-atlas.mjs [atlas.json] [atlas.png]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pet = path.dirname(fileURLToPath(import.meta.url));
const jsonPath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(pet, 'assets/pet/atlas.json');
const pngPath = process.argv[3] ? path.resolve(process.argv[3]) : path.join(pet, 'assets/pet/atlas.png');

const atlas = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
const png = fs.readFileSync(pngPath);
if (png.readUInt32BE(12) !== 0x49484452) throw new Error('atlas.png 缺少 IHDR');
const width = png.readUInt32BE(16);
const height = png.readUInt32BE(20);

const errors = [];
const required = ['idle_typing', 'idle_board', 'listen', 'think', 'speak', 'wait', 'blocked', 'done'];
for (const name of required) if (!atlas.animations?.[name]) errors.push(`缺少动画: ${name}`);

const used = new Set();
for (const [name, anim] of Object.entries(atlas.animations ?? {})) {
  if (!Number.isFinite(anim.fps) || anim.fps <= 0) errors.push(`${name}: fps 非法`);
  if (typeof anim.loop !== 'boolean') errors.push(`${name}: loop 必须是布尔值`);
  if (!Array.isArray(anim.frames) || !anim.frames.length) errors.push(`${name}: frames 为空`);
  for (const frame of anim.frames ?? []) {
    const sprite = atlas.sprites?.[frame];
    if (!sprite) { errors.push(`${name}: 缺少帧 ${frame}`); continue; }
    used.add(frame);
    const { x, y, w, h, ax, ay } = sprite;
    for (const [key, value] of Object.entries({ x, y, w, h, ax, ay })) {
      if (!Number.isFinite(value)) errors.push(`${frame}: ${key} 不是数字`);
    }
    if (x < 0 || y < 0 || x + w > width || y + h > height) {
      errors.push(`${frame}: 矩形越界 (${x},${y},${w},${h}) 图集 ${width}x${height}`);
    }
  }
}

const unused = Object.keys(atlas.sprites ?? {}).filter((name) => !used.has(name));
console.log(JSON.stringify({
  ok: errors.length === 0,
  atlas: { width, height, sprites: Object.keys(atlas.sprites ?? {}).length },
  animations: Object.fromEntries(Object.entries(atlas.animations ?? {}).map(([k, v]) => [k, v.frames.length])),
  unusedSprites: unused.length,
  errors,
}, null, 2));
process.exit(errors.length ? 1 : 0);
