const test = require('node:test');
const assert = require('node:assert/strict');

async function loadCreatePlayer() {
  const module = await import('./player.js');
  return module.createPlayer ?? module.default?.createPlayer;
}

function fakeCanvas() {
  const drawn = [];
  const ctx = {
    imageSmoothingEnabled: true,
    clearCalls: 0,
    clearRect() { this.clearCalls += 1; },
    drawImage(...args) { drawn.push(args); },
  };
  return {
    width: 0,
    height: 0,
    style: {},
    ctx,
    drawn,
    getContext() { return ctx; },
  };
}

function fakeAtlas(overrides = {}) {
  return {
    meta: { artHeight: 10, anchorY: 8, ...overrides.meta },
    animations: {
      walk: { fps: 10, loop: true, frames: ['a', 'b'] },
      once: { fps: 10, loop: false, frames: ['a', 'b'] },
      ...overrides.animations,
    },
    sprites: {
      a: { x: 0, y: 0, w: 4, h: 10, ax: 2, ay: 8 },
      b: { x: 4, y: 0, w: 4, h: 10, ax: 2, ay: 8 },
      ...overrides.sprites,
    },
  };
}

function setup(options = {}) {
  const canvas = fakeCanvas();
  const frames = [];
  const atlas = options.atlas ?? fakeAtlas(options.overrides ?? {});
  const createPlayer = options.createPlayer;
  const player = createPlayer({
    canvas,
    atlas,
    dpr: options.dpr ?? 1,
    image: options.image ?? { width: 8, height: 10 },
    onFrame: (frame) => frames.push(frame),
  });
  return { canvas, frames, player, atlas };
}

test('未知动画抛错', async () => {
  const createPlayer = await loadCreatePlayer();
  const { player } = setup({ createPlayer });
  assert.throws(() => player.setAnimation('missing'), /unknown animation/);
});

test('缺帧抛错', async () => {
  const createPlayer = await loadCreatePlayer();
  const atlas = fakeAtlas({
    animations: { broken: { fps: 10, loop: true, frames: ['a', 'ghost'] } },
  });
  const { player } = setup({ createPlayer, atlas });
  assert.throws(() => player.setAnimation('broken'), /missing sprite: ghost/);
});

test('循环动画按 fps 取帧并回到首帧', async () => {
  const createPlayer = await loadCreatePlayer();
  const { player, frames } = setup({ createPlayer });
  player.setAnimation('walk');
  player.draw(0);
  player.draw(100);
  player.draw(200);
  assert.deepEqual(frames.map((item) => item.frame), ['a', 'b', 'a']);
  assert.deepEqual(frames.map((item) => item.index), [0, 1, 0]);
  assert.equal(player.finished, false);
});

test('once 动画在最后一帧停止并标记 done', async () => {
  const createPlayer = await loadCreatePlayer();
  const { player, frames } = setup({ createPlayer });
  player.setAnimation('once');
  player.draw(0);
  player.draw(100);
  player.draw(500);
  assert.deepEqual(frames.map((item) => item.frame), ['a', 'b']);
  assert.equal(frames.at(-1).done, true);
  assert.equal(player.finished, true);
  assert.equal(player.frame, 'b');
});

test('速度倍率改变取帧节奏', async () => {
  const createPlayer = await loadCreatePlayer();
  const { player, frames } = setup({ createPlayer });
  player.setAnimation('walk');
  player.setSpeed(2);
  player.draw(0);
  player.draw(50);
  assert.deepEqual(frames.map((item) => item.frame), ['a', 'b']);
});

test('setAnimation 立即重置到第一帧', async () => {
  const createPlayer = await loadCreatePlayer();
  const { player, frames } = setup({ createPlayer });
  player.setAnimation('walk');
  player.draw(0);
  player.draw(100);
  player.setAnimation('walk');
  player.draw(300);
  assert.deepEqual(frames.map((item) => item.frame), ['a', 'b', 'a']);
  assert.equal(player.index, 0);
});

test('设备像素按整数倍取整，100% 与 125% 尺寸符合约定', async () => {
  const createPlayer = await loadCreatePlayer();
  const base = setup({ createPlayer, dpr: 1 });
  assert.deepEqual(base.player.canvasSize, { width: 352, height: 20, deviceScale: 2 });
  assert.equal(base.canvas.style.width, '352px');
  assert.equal(base.canvas.style.height, '20px');

  const scaled = setup({ createPlayer, dpr: 1.25 });
  assert.deepEqual(scaled.player.canvasSize, { width: 528, height: 30, deviceScale: 3 });
  assert.equal(scaled.canvas.style.width, '422px');
  assert.equal(scaled.canvas.style.height, '24px');
});

test('绘制时关闭平滑并按设备像素放大帧', async () => {
  const createPlayer = await loadCreatePlayer();
  const { player, canvas } = setup({ createPlayer, dpr: 1 });
  player.setAnimation('walk');
  player.draw(0);
  assert.equal(canvas.ctx.imageSmoothingEnabled, false);
  const call = canvas.drawn.at(-1);
  assert.equal(call[0].width, 8);
  assert.equal(call[7], 4 * 2);
  assert.equal(call[8], 10 * 2);
});

test('ox/oy 在锚点对齐后叠加', async () => {
  const createPlayer = await loadCreatePlayer();
  const atlas = fakeAtlas({
    meta: { artHeight: 96, anchorY: 83 },
    animations: { shift: { fps: 1, loop: false, frames: ['shifted'] } },
    sprites: {
      shifted: { x: 0, y: 0, w: 20, h: 30, ax: 5, ay: 20, ox: 11, oy: -4 },
    },
  });
  const { player, canvas } = setup({ createPlayer, atlas, dpr: 1 });
  player.setAnimation('shift');
  player.draw(0);
  const call = canvas.drawn.at(-1);
  assert.equal(call[5], (176 / 2 - 5 + 11) * 2);
  assert.equal(call[6], (83 - 20 - 4) * 2);
});

test('宽帧加宽画布且保持 83 基线，不做 clamp 偏移', async () => {
  const createPlayer = await loadCreatePlayer();
  const atlas = fakeAtlas({
    meta: { artHeight: 96, anchorY: 83 },
    animations: {
      blocked: { fps: 2, loop: true, frames: ['wide', 'tall'] },
    },
    sprites: {
      wide: { x: 0, y: 0, w: 90, h: 51, ax: 4, ay: 46 },
      tall: { x: 90, y: 0, w: 77, h: 96, ax: 18, ay: 83 },
    },
  });
  const { player, canvas } = setup({ createPlayer, atlas, dpr: 1 });
  player.setAnimation('blocked');
  player.draw(0);
  assert.equal(player.canvasSize.width, 180 * 2);
  assert.equal(player.canvasSize.height, 96 * 2);
  const wide = canvas.drawn.at(-1);
  assert.equal(wide[5], (90 - 4) * 2);
  assert.equal(wide[6], (83 - 46) * 2);

  player.draw(500);
  const tall = canvas.drawn.at(-1);
  assert.equal(tall[5], (90 - 18) * 2);
  assert.equal(tall[6], 0);
  // 两帧的落点都指向同一条 83 基线。
  assert.equal(wide[6] + 46 * 2, tall[6] + 83 * 2);
});
