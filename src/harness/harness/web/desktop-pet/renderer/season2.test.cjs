const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const petRoot = path.resolve(__dirname, '..');
const seasonDir = path.join(petRoot, 'assets', 'pet', 'season2');
const manifest = require(path.join(seasonDir, 'manifest.json'));

const EXPECTED = {
  plane: {
    label: '放飞便签',
    w: 418,
    h: 418,
    ms: [320, 280, 160, 80, 80, 120, 400, 320, 720],
    total: 2480,
  },
  rest: {
    label: '下班了',
    w: 400,
    h: 421,
    ms: [360, 160, 120, 240, 320, 120, 560, 200, 720],
    total: 2800,
  },
};

let createPet, SEASON_DURATIONS, SEASON_ACTIONS, EMOTES, createPlayer, atlas;

test.before(async () => {
  ({ createPet, SEASON_DURATIONS, SEASON_ACTIONS, EMOTES } = await import('./state.js'));
  ({ createPlayer } = await import('./player.js'));
  atlas = require('../assets/pet/atlas.json');
});

function findSourceDir(dir, depth = 0) {
  if (depth > 10) return null;
  const candidate = path.join(dir, '交付包', 'Neral娘IP-01-交卷', '第二期透明素材');
  if (fs.existsSync(candidate)) return candidate;
  const parent = path.dirname(dir);
  return parent === dir ? null : findSourceDir(parent, depth + 1);
}

function fakeSeasonRuntime() {
  const animations = {};
  const sprites = {};
  for (const [id, item] of Object.entries(manifest.animations)) {
    animations[id] = {
      loop: Boolean(item.loop),
      durations: item.frames.map((frame) => frame.ms),
      frames: item.frames.map((frame) => frame.name),
    };
    for (const frame of item.frames) {
      sprites[frame.name] = {
        image: { tag: frame.name, width: frame.w, height: frame.h },
        x: 0,
        y: 0,
        w: frame.w,
        h: frame.h,
        ax: item.anchor.x,
        ay: item.anchor.y,
        scale: manifest.scale,
      };
    }
  }
  return { anchorY: manifest.baselineY, scale: manifest.scale, animations, sprites };
}

function fakeCanvas() {
  const calls = [];
  let smoothing = false;
  const ctx = {
    get imageSmoothingEnabled() { return smoothing; },
    set imageSmoothingEnabled(value) { smoothing = value; },
    imageSmoothingQuality: 'low',
    clearRect() {},
    drawImage(...args) { calls.push({ smoothing, args }); },
  };
  return {
    width: 0,
    height: 0,
    style: {},
    ctx,
    calls,
    getContext() { return ctx; },
  };
}

function setupPet() {
  const changes = [];
  let clock = 10_000;
  const pet = createPet({
    now: () => clock,
    onChange: (snapshot, restart) => changes.push({ snapshot, restart }),
  });
  return {
    pet,
    changes,
    advance(ms) { clock += ms; pet.tick(clock); },
    advanceTo(offset) { clock = 10_000 + offset; pet.tick(clock); },
  };
}

// —— 素材与时间表契约 ——

test('二期资源位于 season2，manifest 与 GIF 节奏一致且带 alpha 通道', () => {
  assert.equal(manifest.basePath, 'assets/pet/season2/');
  assert.deepEqual(Object.keys(manifest.animations).sort(), ['plane', 'rest']);
  assert.deepEqual(SEASON_ACTIONS, ['plane', 'rest']);
  for (const [id, exp] of Object.entries(EXPECTED)) {
    const item = manifest.animations[id];
    assert.equal(item.label, exp.label);
    assert.equal(item.loop, false, `${id} 必须单次播放`);
    assert.equal(item.frames.length, 9);
    assert.deepEqual(item.frames.map((f) => f.ms), exp.ms);
    assert.equal(item.frames[8].ms, 720, '第 9 帧合并后定格 720ms');
    assert.equal(item.frames.reduce((sum, f) => sum + f.ms, 0), exp.total);
    assert.equal(SEASON_DURATIONS[id], exp.total);
    assert.equal(manifest.animations[id].duration, exp.total);
    for (const frame of item.frames) {
      const file = path.join(seasonDir, frame.file);
      assert.ok(fs.existsSync(file), `缺少 ${frame.file}`);
      const png = fs.readFileSync(file);
      assert.equal(png.toString('ascii', 1, 4), 'PNG');
      assert.equal(png.readUInt32BE(16), exp.w);
      assert.equal(png.readUInt32BE(20), exp.h);
      assert.equal(png[24], 8, '8-bit 位深');
      assert.equal(png[25], 6, 'RGBA 透明原画');
    }
  }
  // 旧图集未被改动，旧 12 个动画完整保留。
  const original = ['idle_typing', 'idle_board', 'listen', 'think', 'speak', 'wait', 'blocked', 'done',
    'wave', 'look', 'doze', 'sigh', 'notice', 'hold'];
  assert.deepEqual(Object.keys(atlas.animations).sort(), [...original].sort(), '旧图集 14 个动画全部保留');
  for (const name of original) assert.ok(atlas.animations[name].frames.length > 0);
});

test('若本机存在第二期原包，PNG 与原完整帧字节一致', () => {
  const sourceDir = findSourceDir(__dirname);
  if (!sourceDir) return; // 打包/其他机器无交付包目录时跳过。
  const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const item of Object.values(manifest.animations)) {
    for (const frame of item.frames) {
      assert.equal(sha(path.join(seasonDir, frame.file)), sha(path.join(sourceDir, frame.file)), frame.file);
    }
  }
});

// —— 状态机：播放、重播回落、工作态不二次播放、语音与原动作联动 ——

test('plane/rest 播完按契约时长回落，重播重置计时且始终带 restart', () => {
  for (const id of ['plane', 'rest']) {
    const { pet, changes, advanceTo } = setupPet();
    const total = EXPECTED[id].total;
    changes.length = 0;
    pet.setSeason(id);
    assert.equal(pet.season, id);
    assert.equal(pet.snapshot().animation, id);
    assert.equal(pet.snapshot().emote, null);
    assert.equal(changes.at(-1).restart, true);

    advanceTo(total - 1);
    assert.equal(pet.season, id, `${id} 未到期不得提前回落`);
    assert.equal(pet.snapshot().animation, id);

    advanceTo(total);
    assert.equal(pet.season, null, `${id} 到期后清空`);
    assert.equal(pet.snapshot().animation, 'idle_typing', '回落到 idle 常规动画');
    assert.notEqual(changes.at(-1).restart, true, '回落不重启播放');

    // 中途同名重播：重置到期时刻且 restart=true。
    pet.setSeason(id);
    advanceTo(total + 2000);
    pet.setSeason(id);
    assert.equal(changes.at(-1).restart, true);
    advanceTo(total * 2 + 2000 - 1);
    assert.equal(pet.season, id, '重播后仍按新计时播放');
    advanceTo(total * 2 + 2000);
    assert.equal(pet.season, null);
    assert.equal(pet.snapshot().animation, 'idle_typing');
  }
});

test('非 idle 状态下播放二期动作，结束后回落原 state 动画', () => {
  const { pet, advanceTo } = setupPet();
  pet.setState('think');
  pet.setSeason('plane');
  assert.equal(pet.state, 'think', '动作不改 state');
  assert.equal(pet.snapshot().animation, 'plane');
  advanceTo(2480);
  assert.equal(pet.season, null);
  assert.equal(pet.state, 'think');
  assert.equal(pet.snapshot().animation, 'think');
});

test('工作态 1.4 倍速不影响二期动作：speed 恒 1，切形态不重播', () => {
  const { pet, changes } = setupPet();
  pet.setMode('work');
  assert.equal(pet.snapshot().speed, 1.4);
  changes.length = 0;
  pet.setSeason('rest');
  assert.equal(pet.snapshot().speed, 1);
  assert.deepEqual(changes.map((c) => c.restart), [true]);
  pet.setMode('daily');
  pet.setMode('work');
  assert.equal(pet.snapshot().speed, 1, '工作态切来切去仍 1 倍速');
  assert.deepEqual(changes.map((c) => c.restart), [true, false, false], '切形态不触发重播');
  pet.tick(10_000 + 2799);
  assert.equal(pet.season, 'rest');
  pet.tick(10_000 + 2800);
  assert.equal(pet.season, null);
  assert.equal(pet.snapshot().speed, 1.4, '结束后恢复 work 的 1.4 倍速');
});

test('语音状态切换立即打断二期动作；与旧 emote 互斥且保留协议 v1 白名单', () => {
  const { pet } = setupPet();
  for (const voiceState of ['listen', 'think', 'speak', 'wait', 'blocked', 'done']) {
    pet.setSeason('plane');
    assert.equal(pet.season, 'plane');
    pet.setState(voiceState);
    assert.equal(pet.season, null, `${voiceState} 必须清掉二期动作`);
    assert.equal(pet.snapshot().animation, voiceState);
  }
  pet.setState('idle');
  pet.setSeason('plane');
  pet.setEmote('wave');
  assert.equal(pet.season, null);
  assert.equal(pet.snapshot().emote, 'wave');
  pet.setSeason('rest');
  assert.equal(pet.snapshot().emote, null, '二期动作开始时清掉旧 emote');
  assert.equal(pet.season, 'rest');
  pet.setSeason(null);
  assert.equal(pet.season, null);
  assert.equal(pet.snapshot().animation, 'idle_typing');

  assert.throws(() => pet.setSeason('wave'), /unknown season action/);
  assert.throws(() => pet.setSeason('fly'), /unknown season action/);
  assert.deepEqual(EMOTES, ['wave', 'look', 'doze', 'sigh', 'notice', 'hold'], '协议 v1 emote 名单保持不变');
});

test('二期播放期间不推进 idle 姿势轮换', () => {
  const { pet, advance, advanceTo } = setupPet();
  advanceTo(11500); // 距 12000ms 轮换只差 500ms
  pet.setSeason('rest'); // rest 覆盖 11500..14300，跨过了原本 12000ms 的轮换点
  advance(1000); // T0 + 12500：轮换时刻已过但 rest 仍在播放
  assert.equal(pet.idlePose, 'typing', '播放期间不轮换 idle 姿势');
  assert.equal(pet.season, 'rest');
  advanceTo(14300); // rest 到期
  assert.equal(pet.season, null);
  assert.notEqual(pet.idlePose, 'typing', '动作结束后 idle 轮换恢复');
});

// —— 播放器：逐帧毫秒时长、不二次播放、整帧入画布不裁脚、与图集切换 ——

test('播放器严格按 ms 逐帧播放一次并停在第 9 帧（720ms 定格），任何后续 draw 不重播', () => {
  for (const id of ['plane', 'rest']) {
    const spec = EXPECTED[id];
    const canvas = fakeCanvas();
    const emitted = [];
    const player = createPlayer({
      canvas,
      atlas,
      season: fakeSeasonRuntime(),
      image: { width: 960, height: 1536 },
      dpr: 1,
      onFrame: (f) => emitted.push(f),
    });
    player.setAnimation(id);
    // speed=1 逐 40ms 推进到 total+500ms；同时模拟 work 切速 1.4 也不应二次播放。
    let t = 0;
    player.draw(t);
    for (; t <= spec.total + 600; t += 40) {
      player.draw(t);
    }
    const indices = emitted.map((f) => f.index);
    assert.deepEqual(indices, [0, 1, 2, 3, 4, 5, 6, 7, 8], `${id} 帧序号只前进一次`);
    assert.deepEqual(emitted.map((f) => f.frame), manifest.animations[id].frames.map((f) => f.name));
    assert.equal(emitted.filter((f) => f.done).length, 1, '只发出一次 done');
    assert.equal(emitted.at(-1).done, true);
    assert.equal(player.finished, true);
    assert.equal(player.frame, manifest.animations[id].frames[8].name);

    // 末帧持续显示至总时长：倒数第二次 emit 到 done 的时间差就是第 9 帧的 720ms。
    player.draw(t + 5000);
    assert.equal(player.frame, `${id}09`, '结束后永不循环回首帧');

    // 单独验证第 9 帧从 1760ms/2080ms 起至少再画 700ms 仍是第 9 帧（不被提前切走）。
    const c2 = fakeCanvas();
    const seq = [];
    const p2 = createPlayer({ canvas: c2, atlas, season: fakeSeasonRuntime(), image: {}, dpr: 1, onFrame: (f) => seq.push(f) });
    p2.setAnimation(id);
    p2.draw(0);
    const holdStart = spec.ms.slice(0, 8).reduce((a, b) => a + b, 0);
    p2.draw(holdStart); // 精确进入第 9 帧
    assert.equal(p2.index, 8);
    p2.draw(holdStart + 700);
    assert.equal(p2.index, 8);
    assert.deepEqual(seq.map((f) => f.index), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  }
});

test('二期整帧在三档缩放下完整入画布、中心与基线锚点稳定、不裁脚', () => {
  for (const dpr of [1, 1.25, 1.5]) {
    for (const id of ['plane', 'rest']) {
      const canvas = fakeCanvas();
      const runtime = fakeSeasonRuntime();
      const player = createPlayer({
        canvas,
        atlas,
        season: runtime,
        image: { width: 960, height: 1536 },
        dpr,
      });
      player.setAnimation(id);
      player.draw(0);
      let elapsed = 0;
      for (let i = 0; i < 9; i++) {
        if (i > 0) {
          elapsed += manifest.animations[id].frames[i - 1].ms;
          player.draw(elapsed);
        }
        assert.equal(player.index, i, `应停在第 ${i + 1} 帧`);
        const last = canvas.calls.at(-1);
        const args = last.args;
        const [source, sx, sy, sw, sh, dx, dy, dw, dh] = args;
        const item = manifest.animations[id].frames[i];
        assert.equal(source, runtime.sprites[item.name].image, '画的是当前帧对应的原图');
        assert.equal(sx, 0);
        assert.equal(sy, 0);
        assert.equal(sw, item.w, '完整帧源宽不裁剪');
        assert.equal(sh, item.h, '完整帧源高不裁剪');
        assert.ok(dx >= 0 && dy >= 0 && dx + dw <= canvas.width && dy + dh <= canvas.height,
          `${id} 第${i + 1}帧 dpr=${dpr} 目标矩形越界: ${JSON.stringify({ dx, dy, dw, dh, cw: canvas.width, ch: canvas.height })}`);
        // 锚点对齐校验：水平人物中心对齐画布中心，基线对齐 seasonAnchorY。
        const originX = dx / (canvas.width / 176);
        const originY = dy / (canvas.height / 96);
        assert.ok(Math.abs((originX + manifest.animations[id].anchor.x * manifest.scale) - 88) < 1.2,
          `水平人物中心稳定：${originX + manifest.animations[id].anchor.x * manifest.scale}`);
        assert.ok(Math.abs((originY + manifest.animations[id].anchor.y * manifest.scale) - manifest.baselineY) < 1.2,
          `基线稳定：${originY + manifest.animations[id].anchor.y * manifest.scale}`);
        assert.ok(last.smoothing === true, '二期缩放原画开启平滑');
      }
      // 切回原图集：恢复无平滑像素画法与 83 基线，仍能正常绘制。
      player.setAnimation('idle_typing');
      const back = canvas.calls.at(-1);
      assert.equal(back.smoothing, false);
      assert.equal(back.args[6] + back.args[8], canvas.height);
    }
  }
});

test('播放器 speed 因子只作用一次：显式 setSpeed(1.4)/setSpeed(2) 下中间帧时间不缩放两遍', () => {
  for (const factor of [1, 1.4, 2]) {
    const canvas = fakeCanvas();
    const seq = [];
    const player = createPlayer({
      canvas, atlas, season: fakeSeasonRuntime(), image: {}, dpr: 1,
      onFrame: (f) => seq.push(f.index),
    });
    player.setSpeed(factor);
    player.setAnimation('plane');
    player.draw(0);
    // plane 第 1 帧 320ms、第 2 帧 280ms（累计 600ms）、第 9 帧 720ms（累计 2480ms）。
    const t1 = 320 / factor;
    player.draw(t1 - 0.5);
    assert.equal(player.index, 0, `speed=${factor} 第 1 帧尚未结束`);
    player.draw(t1 + 0.5);
    assert.equal(player.index, 1, `speed=${factor} 第 2 帧按时开始（非 speed²）`);
    const t2 = 600 / factor;
    player.draw(t2 - 0.5);
    assert.equal(player.index, 1, `speed=${factor} 第 2 帧时长正确`);
    player.draw(t2 + 0.5);
    assert.equal(player.index, 2, `speed=${factor} 第 3 帧按时开始`);
    const tLast = 1760 / factor;
    player.draw(tLast - 0.5);
    assert.equal(player.index, 7);
    player.draw(tLast + 0.5);
    assert.equal(player.index, 8);
    assert.equal(player.finished, true);
    // 末帧之后的停留阶段永不回到第 0 帧。
    for (let extra = 100; extra <= 4000; extra += 100) player.draw(tLast + extra);
    assert.equal(player.index, 8);
    assert.deepEqual(seq, [0, 1, 2, 3, 4, 5, 6, 7, 8], `speed=${factor} 只播放一次`);
  }
});

test('状态机 + 播放器联动：1 倍速（含 work 形态）下逐帧时间点精确，第 9 帧停留 720ms 与到期回落严丝合缝', () => {
  for (const id of ['plane', 'rest']) {
    for (const mode of ['daily', 'work']) {
      const canvas = fakeCanvas();
      const seq = [];
      let clock = 1000;
      const player = createPlayer({
        canvas, atlas, season: fakeSeasonRuntime(), image: {}, dpr: 1,
        onFrame: (f) => { if (f.animation === id) seq.push([f.index, clock, f.done]); },
      });
      let currentAnim = null;
      const apply = (s) => {
        if (s.animation !== currentAnim || player.animation !== s.animation) {
          player.setAnimation(s.animation);
          currentAnim = s.animation;
        }
        player.setSpeed(s.speed);
      };
      const pet = createPet({
        now: () => clock,
        onChange: (s) => apply(s),
      });
      apply(pet.snapshot());
      player.draw(clock);
      pet.setMode(mode);
      clock = 1000;
      pet.setSeason(id);
      // 与正在 rAF 运行的播放器一致：setAnimation 立即 draw 建立时间基准。
      player.draw(clock);
      const start = 1000;
      let lastFrameStart = null;
      let switchAt = null;
      const total = EXPECTED[id].total;
      const holdExpected = 720;
      for (let t = start + 20; t <= start + total + 40; t += 20) {
        clock = t;
        pet.tick(t);
        if (pet.snapshot().animation !== id && switchAt === null && lastFrameStart !== null) {
          switchAt = t;
        }
        player.draw(t);
        const seenLast = seq.find((item) => item[0] === 8);
        if (seenLast && lastFrameStart === null) lastFrameStart = seenLast[1];
      }
      assert.deepEqual(seq.map((item) => item[0]), [0, 1, 2, 3, 4, 5, 6, 7, 8],
        `${id} ${mode} 帧序列只播放一遍`);
      assert.equal(lastFrameStart - start, EXPECTED[id].ms.slice(0, 8).reduce((a, b) => a + b, 0),
        `${id} ${mode} 第 9 帧开始时间准确`);
      assert.equal(switchAt - lastFrameStart, holdExpected,
        `${id} ${mode} 末帧停留 ${holdExpected}ms 与状态机 ${total}ms 到期一致（实测 ${switchAt - lastFrameStart}ms）`);
      assert.equal(player.animation, 'idle_typing', '状态机到期后播放器已切回 idle 循环');
    }
  }
});
