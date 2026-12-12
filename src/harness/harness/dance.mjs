// dance.mjs —— 终端里跳舞的火柴人
// 用法:  node dance.mjs          连续跳 10 秒
//        node dance.mjs 60       跳 60 秒
//        node dance.mjs --dump 6 只打印 6 帧静态图（调试用）

const W = 52;
const H = 24;
const XS = 2; // 字符宽高比修正：一格的高度 ≈ 2 格宽度

const E = '\x1b[';
const HIDE = E + '?25l', SHOW = E + '?25h';
const CLEAR = E + '2J', HOME = E + 'H';
const CYAN = E + '36m', MAG = E + '35m', YEL = E + '33m', DIM = E + '2m', RST = E + '0m';

const NOTES = new Set(['♪', '♫', '♩', '♬']);

// ---------- 骨架 -> 栅格 ----------

// 由线段方向挑选最像"直"的字符，避免全是阶梯
function segChar(dx, dy) {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax > ay * 1.6) return '-';
  if (ay > ax * 1.6) return '|';
  return dx * dy > 0 ? '\\' : '/';
}

function drawLine(g, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const ch = segChar(dx, dy);
  const steps = Math.max(1, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) * 2));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    plot(g, x0 + dx * t, y0 + dy * t, ch);
  }
}

function plot(g, x, y, ch) {
  const cx = Math.round(x), cy = Math.round(y);
  if (cx < 0 || cx >= W || cy < 0 || cy >= H) return;
  g[cy][cx] = ch;
}

// 固定精灵比光栅化椭圆干净得多，5x3 刚好是"圆头"的阅读尺寸
const HEAD_SPRITE = [' .-. ', '(   )', " '-' "];

function drawHead(g, cx, cy) {
  const x0 = Math.round(cx) - 2, y0 = Math.round(cy) - 1;
  HEAD_SPRITE.forEach((row, dy) => {
    [...row].forEach((ch, dx) => {
      if (ch !== ' ') plot(g, x0 + dx, y0 + dy, ch);
    });
  });
}

// 从 (px,py) 出发，按角度(0=正下方, 90=右, -90=左, ±180=上)伸出长度 len
function limb(px, py, deg, len) {
  const a = (deg * Math.PI) / 180;
  return [px + Math.sin(a) * len * XS, py + Math.cos(a) * len];
}

// ---------- 一帧 ----------
// t 是相位（弧度），各关节用不同频率/相位叠加，舞步就不会重复得太死板
function build(t) {
  const g = Array.from({ length: H }, () => Array(W).fill(' '));

  const cx = W / 2 + Math.sin(t) * 5 + Math.sin(t * 0.5) * 1.6; // 主摇摆 + 慢速重心漂移
  const bob = Math.abs(Math.sin(t * 2)) * 1.0;           // 上下弹跳
  const hipY = H - 11 - bob;
  const hip = [cx, hipY];
  const neck = [cx + Math.sin(t * 0.9) * 0.6, hipY - 5];
  const headC = [neck[0], neck[1] - 2.3];

  // 手臂：左右反相，各自再叠一层肘部弯曲
  const sh = [neck[0], neck[1] + 0.8];
  const aL1 = -90 + 52 * Math.sin(t) + 8 * Math.sin(t * 0.5 + 0.7);
  const aL2 = aL1 + 40 * Math.sin(t * 1.7 + 1.0);
  const aR1 = 90 - 52 * Math.sin(t) + 8 * Math.sin(t * 0.5 - 0.4);
  const aR2 = aR1 - 40 * Math.sin(t * 1.7 + 2.2);

  const elbowL = limb(sh[0], sh[1], aL1, 3.8);
  const elbowR = limb(sh[0], sh[1], aR1, 3.8);
  const handL = limb(elbowL[0], elbowL[1], aL2, 3.6);
  const handR = limb(elbowR[0], elbowR[1], aR2, 3.6);
  drawLine(g, sh[0], sh[1], elbowL[0], elbowL[1]);
  drawLine(g, sh[0], sh[1], elbowR[0], elbowR[1]);
  drawLine(g, elbowL[0], elbowL[1], handL[0], handL[1]);
  drawLine(g, elbowR[0], elbowR[1], handR[0], handR[1]);

  // 腿：膝盖向外弯
  const hipL = [hip[0] - 0.7, hip[1]];
  const hipR = [hip[0] + 0.7, hip[1]];
  // 髋部始终向外撇，两条腿才不会在竖直时叠成一根粗柱子
  const lL1 = -16 + 10 * Math.sin(t);
  const lL2 = 0.3 * lL1 + 14 * Math.sin(t + 1.1);
  const lR1 = 16 - 10 * Math.sin(t);
  const lR2 = 0.3 * lR1 - 14 * Math.sin(t + 1.1);

  const kneeL = limb(hipL[0], hipL[1], lL1, 4.6);
  const kneeR = limb(hipR[0], hipR[1], lR1, 4.6);
  const footL = limb(kneeL[0], kneeL[1], lL2, 4.6);
  const footR = limb(kneeR[0], kneeR[1], lR2, 4.6);
  drawLine(g, hipL[0], hipL[1], kneeL[0], kneeL[1]);
  drawLine(g, hipR[0], hipR[1], kneeR[0], kneeR[1]);
  drawLine(g, kneeL[0], kneeL[1], footL[0], footL[1]);
  drawLine(g, kneeR[0], kneeR[1], footR[0], footR[1]);

  // 躯干最后画，盖住肩/胯的接缝，并一直顶到下巴
  drawLine(g, hip[0], hip[1], neck[0], neck[1]);
  drawLine(g, neck[0], neck[1], headC[0], headC[1] + 1);
  plot(g, footL[0], footL[1], '=');
  plot(g, footR[0], footR[1], '=');

  // 音符只飘在画面顶部空域，避免和人物抢格子
  const notes = ['♪', '♫', '♩', '♬'];
  for (let i = 0; i < 3; i++) {
    const ph = t * 0.9 + i * 2.1;
    plot(g, cx + (i % 2 ? 13 : -13) + Math.sin(ph) * 3, 0.8 + i * 1.0 + Math.cos(ph) * 0.4, notes[i % notes.length]);
  }

  // 头最后画：画家算法，后画的直接覆盖四肢，天然不会"糊"
  drawHead(g, headC[0], headC[1]);

  return g;
}

function paint(g) {
  return g
    .map((row) => CYAN + row.map((c) => (NOTES.has(c) ? MAG + c + CYAN : c)).join('') + RST)
    .join('\n');
}

// ---------- 入口 ----------
const dumpIdx = process.argv.indexOf('--dump');

if (dumpIdx !== -1) {
  // 调试：一次性打印若干帧
  const n = Number(process.argv[dumpIdx + 1] ?? 4);
  for (let i = 0; i < n; i++) {
    console.log(paint(build((i * Math.PI * 2) / n)));
    console.log(DIM + '·'.repeat(W) + RST);
  }
  process.exit(0);
}

const seconds = Number(process.argv[2] ?? 10);
const FPS = 25;
const start = Date.now();

function restore() {
  process.stdout.write(SHOW + RST + '\n');
  process.exit(0);
}
process.on('SIGINT', restore);
process.on('SIGTERM', restore);

process.stdout.write(CLEAR + HIDE);

const timer = setInterval(() => {
  const elapsed = (Date.now() - start) / 1000;
  const t = elapsed * 4.2; // 舞曲速度
  const beat = '●'.repeat(1 + Math.floor((elapsed * 2) % 4)) + '○'.repeat(3 - Math.floor((elapsed * 2) % 4));
  process.stdout.write(HOME + paint(build(t)) + '\n' + YEL + '   ♪ ♫   dancing...  ' + beat + '   ' + DIM + '(Ctrl+C 退出)' + RST);

  if (elapsed > seconds) {
    clearInterval(timer);
    restore();
  }
}, 1000 / FPS);
