// 逐帧播放器：只按 atlas.json 取帧，不插值、不做骨骼变形。
// 画布尺寸按设备像素整数倍取整，保证 100%/125%/150% 缩放下像素边缘不糊。

const DEFAULT_ART_WIDTH = 176;
const DEFAULT_ANCHOR_Y = 83;

function nowDefault() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function positive(number) {
  return Number.isFinite(number) && number > 0;
}

// 画面宽度按所有动画帧的最宽一侧反推，避免宽帧（如 blocked 的 90x51）被画布裁掉后横向跳位。
function widthFor(atlas) {
  let width = DEFAULT_ART_WIDTH;
  for (const animation of Object.values(atlas.animations)) {
    for (const name of animation.frames ?? []) {
      const sprite = atlas.sprites[name];
      if (!sprite) continue;
      const ax = Number(sprite.ax) || 0;
      const w = Number(sprite.w) || 0;
      const ox = Number(sprite.ox) || 0;
      const extent = Math.max(0, ax - ox, w - ax + ox);
      width = Math.max(width, extent * 2 + 8);
    }
  }
  return Math.round(width);
}

export function createPlayer({ canvas, atlas, season = null, onFrame = () => {}, image = null, dpr } = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') throw new Error('canvas required');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2d context unavailable');
  if (!atlas || typeof atlas !== 'object' || !atlas.animations || !atlas.sprites) {
    throw new Error('invalid atlas');
  }

  const artHeight = positive(Number(atlas.meta?.artHeight)) ? Number(atlas.meta.artHeight) : 96;
  const artWidth = positive(Number(atlas.meta?.artWidth)) ? Number(atlas.meta.artWidth) : widthFor(atlas);
  const anchorY = Number.isFinite(Number(atlas.meta?.anchorY)) ? Number(atlas.meta.anchorY) : DEFAULT_ANCHOR_Y;
  const seasonAnimations = season?.animations && typeof season.animations === 'object' ? season.animations : {};
  const seasonSprites = season?.sprites && typeof season.sprites === 'object' ? season.sprites : {};
  const seasonAnchorY = Number.isFinite(Number(season?.anchorY)) ? Number(season.anchorY) : artHeight - 6;
  const seasonDefaultScale = positive(Number(season?.scale)) ? Number(season.scale) : 1;
  const ratio = positive(Number(dpr ?? globalThis.devicePixelRatio)) ? Number(dpr ?? globalThis.devicePixelRatio) : 1;
  const deviceScale = Math.max(2, Math.round(2 * ratio));

  let animationName = null;
  let animation = null;
  let frames = [];
  let index = 0;
  let frameElapsed = 0;
  let finished = false;
  let speed = 1;
  let running = false;
  let lastNow = null;
  let handle = 0;
  let spriteImage = image;
  let painted = null;
  let paintedImage = null;
  let paintedKind = null;
  let isSeason = false;

  canvas.width = artWidth * deviceScale;
  canvas.height = artHeight * deviceScale;
  if (canvas.style) {
    canvas.style.width = `${Math.round(canvas.width / ratio)}px`;
    canvas.style.height = `${Math.round(canvas.height / ratio)}px`;
  }

  function resolve(name) {
    const found = atlas.animations[name];
    if (found) {
      if (!positive(Number(found.fps))) throw new Error(`invalid fps: ${name}`);
      if (!Array.isArray(found.frames) || found.frames.length === 0) throw new Error(`no frames: ${name}`);
      for (const frame of found.frames) {
        if (!atlas.sprites[frame]) throw new Error(`missing sprite: ${frame}`);
      }
      return { spec: found, kind: 'atlas' };
    }
    const extra = seasonAnimations[name];
    if (extra) {
      if (!Array.isArray(extra.frames) || extra.frames.length === 0) throw new Error(`no frames: ${name}`);
      if (!Array.isArray(extra.durations) || extra.durations.length !== extra.frames.length) {
        throw new Error(`invalid durations: ${name}`);
      }
      for (const ms of extra.durations) {
        if (!positive(Number(ms))) throw new Error(`invalid frame duration: ${name}`);
      }
      for (const frame of extra.frames) {
        if (!seasonSprites[frame]) throw new Error(`missing sprite: ${frame}`);
      }
      return { spec: extra, kind: 'season' };
    }
    throw new Error(`unknown animation: ${name}`);
  }

  function emit(done) {
    onFrame({ animation: animationName, index, frame: frames[index], done });
  }

  function paint() {
    const key = frames[index];
    if (isSeason) {
      const entry = seasonSprites[key];
      if (!entry) return;
      const source = entry.image || null;
      if (painted === key && paintedKind === 'season' && paintedImage === source) return;
      painted = key;
      paintedKind = 'season';
      paintedImage = source;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!source) return;
      const w = positive(Number(entry.w)) ? Number(entry.w) : (source.naturalWidth || source.width || 0);
      const h = positive(Number(entry.h)) ? Number(entry.h) : (source.naturalHeight || source.height || 0);
      if (!positive(w) || !positive(h)) return;
      const scale = positive(Number(entry.scale)) ? Number(entry.scale) : seasonDefaultScale;
      const sx = Number(entry.x) || 0;
      const sy = Number(entry.y) || 0;
      const ax = Number(entry.ax) || 0;
      const ay = Number(entry.ay) || 0;
      const ox = Number(entry.ox) || 0;
      const oy = Number(entry.oy) || 0;
      const x = artWidth / 2 - ax * scale + ox;
      const y = seasonAnchorY - ay * scale + oy;
      // 二期原画为 400+px 整帧缩放到角色画布，开启高质量平滑避免缩细描边；整帧不裁剪。
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        source,
        sx, sy, w, h,
        Math.round(x * deviceScale), Math.round(y * deviceScale),
        Math.round(w * scale * deviceScale), Math.round(h * scale * deviceScale),
      );
      return;
    }

    if (painted === key && paintedKind === 'atlas' && paintedImage === spriteImage) return;
    painted = key;
    paintedKind = 'atlas';
    paintedImage = spriteImage;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!spriteImage) return;
    const sprite = atlas.sprites[frames[index]];
    const ax = Number(sprite.ax) || 0;
    const ay = Number(sprite.ay) || 0;
    const ox = Number(sprite.ox) || 0;
    const oy = Number(sprite.oy) || 0;
    // 以固定的 83 基线对齐每一帧；宽帧靠加宽画布解决，ox/oy 用于个别姿势的视觉修正。
    const x = artWidth / 2 - ax + ox;
    const y = anchorY - ay + oy;
    ctx.drawImage(
      spriteImage,
      sprite.x, sprite.y, sprite.w, sprite.h,
      Math.round(x * deviceScale), Math.round(y * deviceScale),
      Math.round(sprite.w * deviceScale), Math.round(sprite.h * deviceScale),
    );
  }

  function draw(now = nowDefault()) {
    if (!animation) return;
    if (lastNow == null) {
      lastNow = now;
      emit(finished);
      paint();
      return;
    }
    const delta = Math.max(0, now - lastNow);
    lastNow = now;
    if (!finished && delta > 0 && isSeason) {
      // speed 只作用一次：与图集分支一致，只缩放经过时间 frameElapsed，duration 保持原始 ms。
      frameElapsed += delta * speed;
      while (!finished) {
        const frameMs = Number(animation.durations[index]);
        if (!(frameElapsed >= frameMs)) break;
        frameElapsed -= frameMs;
        if (index + 1 < frames.length) {
          index += 1;
          const last = !animation.loop && index === frames.length - 1;
          if (last) {
            finished = true;
            frameElapsed = 0;
          }
          emit(last);
        } else if (animation.loop) {
          index = 0;
          emit(false);
        } else {
          finished = true;
          frameElapsed = 0;
          emit(true);
          break;
        }
        if (finished) break;
      }
    } else if (!finished && delta > 0) {
      const frameMs = 1000 / animation.fps;
      frameElapsed += delta * speed;
      if (animation.loop && frameElapsed > frameMs * frames.length * 2) frameElapsed %= frameMs * frames.length;
      while (frameElapsed >= frameMs) {
        frameElapsed -= frameMs;
        if (index + 1 < frames.length) {
          index += 1;
          const last = !animation.loop && index === frames.length - 1;
          if (last) finished = true;
          emit(last);
        } else if (animation.loop) {
          index = 0;
          emit(false);
        } else {
          finished = true;
          frameElapsed = 0;
          emit(true);
          break;
        }
        if (finished) break;
      }
    }
    paint();
  }

  function loopFrame(now) {
    if (!running) return;
    draw(now);
    if (running) handle = globalThis.requestAnimationFrame(loopFrame);
  }

  return {
    setAnimation(name) {
      const resolved = resolve(name);
      animationName = name;
      animation = resolved.spec;
      isSeason = resolved.kind === 'season';
      frames = animation.frames;
      index = 0;
      frameElapsed = 0;
      finished = false;
      lastNow = null;
      painted = null;
      paintedImage = null;
      paintedKind = null;
      if (running) draw(nowDefault());
      else paint();
    },
    setSpeed(multiplier) {
      if (!positive(Number(multiplier))) throw new Error('invalid speed');
      speed = Number(multiplier);
    },
    setImage(next) {
      painted = null;
      paintedImage = null;
      spriteImage = next || null;
      if (animation) paint();
    },
    start() {
      if (running) return;
      running = true;
      lastNow = null;
      if (typeof globalThis.requestAnimationFrame === 'function') {
        handle = globalThis.requestAnimationFrame(loopFrame);
      } else {
        handle = globalThis.setInterval(() => draw(nowDefault()), 16);
      }
    },
    stop() {
      if (!running) return;
      running = false;
      if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(handle);
      else globalThis.clearInterval?.(handle);
      handle = 0;
    },
    draw,
    get animation() { return animationName; },
    get index() { return index; },
    get frame() { return frames[index] ?? null; },
    get speed() { return speed; },
    get finished() { return finished; },
    get canvasSize() { return { width: canvas.width, height: canvas.height, deviceScale }; },
  };
}
