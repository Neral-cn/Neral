// 桌宠渲染入口：逐帧播放器 + 状态机 + 界面层。
// 动画名与状态机接口由设计稿冻结；这里只做接线和少量兜底。

import atlas from '../assets/pet/atlas.json';
import seasonManifest from '../assets/pet/season2/manifest.json';
import { createHost } from './host.js';
import { createPlayer } from './player.js';
import { createPet } from './state.js';
import { createUi } from './ui.js';

const canvas = document.getElementById('pet');

// 二期动作使用独立整帧 PNG（assets/pet/season2/），不改动旧图集。
const season = {
  anchorY: Number(seasonManifest.baselineY),
  scale: Number(seasonManifest.scale),
  animations: {},
  sprites: {},
};
const seasonImages = [];
for (const [id, item] of Object.entries(seasonManifest.animations || {})) {
  const frames = Array.isArray(item.frames) ? item.frames : [];
  season.animations[id] = {
    loop: Boolean(item.loop),
    durations: frames.map((frame) => Number(frame.ms)),
    frames: frames.map((frame) => frame.name),
  };
  for (const frame of frames) {
    const entry = {
      image: null,
      x: 0,
      y: 0,
      w: Number(frame.w),
      h: Number(frame.h),
      ax: Number(item.anchor?.x),
      ay: Number(item.anchor?.y),
      scale: Number(seasonManifest.scale),
    };
    season.sprites[frame.name] = entry;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      entry.w = img.naturalWidth || entry.w;
      entry.h = img.naturalHeight || entry.h;
      entry.image = img;
    };
    img.onerror = () => {
      console.error('[pet] 二期帧加载失败:', frame.file);
    };
    img.src = (seasonManifest.basePath || 'assets/pet/season2/') + frame.file;
    seasonImages.push(img);
  }
}

const player = createPlayer({ canvas, atlas, season });
// 光环与细环按角色高度取比例；125% 缩放下角色约 230px，这里同步给 CSS。
document.documentElement.style.setProperty('--pet-h', canvas.style.height || '192px');

let ui = null;
// 主程序桥；浏览器里没有 petHost 时为 null，桌宠独立运行。
let host = null;
let lastAnimation = null;
let failedAnimation = null;

function animationFor(snapshot) {
  if (!snapshot) return null;
  // 动作优先：状态机 setEmote 后，动画名就是 emote 名。
  if (typeof snapshot.emote === 'string' && snapshot.emote) return snapshot.emote;
  if (snapshot.animation) return snapshot.animation;
  return snapshot.state === 'idle' ? 'idle_typing' : snapshot.state || null;
}

function apply(snapshot, restart = false) {
  if (!snapshot) return;
  const animation = animationFor(snapshot);
  if (animation && (restart || animation !== lastAnimation)) {
    if (!atlas.animations[animation] && !season.animations[animation]) {
      if (failedAnimation !== animation) {
        failedAnimation = animation;
        console.warn('[pet] 动画待图集:', animation);
        ui?.showToast?.('动作动画待图集');
      }
    } else {
      try {
        player.setAnimation(animation);
        lastAnimation = animation;
        failedAnimation = null;
      } catch (error) {
        if (failedAnimation !== animation) {
          failedAnimation = animation;
          console.error('[pet] 动画不可用:', error.message);
        }
      }
    }
  }
  try {
    player.setSpeed(snapshot.speed || 1);
  } catch (error) {
    console.error('[pet] 速度无效:', error.message);
  }
  ui?.render(snapshot);
  // 状态变化按白名单字段同步给主程序；重复快照由 host 去重。
  host?.sync();
}

const pet = createPet({
  // 与 tick 使用同一时钟，避免 done 回落计时跨时钟域（Date.now 与 performance.now）。
  now: () => performance.now(),
  onChange(snapshot, restart) {
    apply(snapshot, restart);
  },
});

ui = createUi({
  pet,
  close() {
    window.petDemo?.close?.();
  },
  // 六芒星扇区被点选：仅上报意图名字，不在这里执行任何真实任务。
  onIntent(sector) {
    host?.intent(sector);
  },
});

host = createHost({
  pet,
  // preload 已做一次白名单校验，host 再做一次；退订由 host.destroy 负责。
  subscribe(listener) {
    const bridge = window.petHost;
    if (!bridge || typeof bridge.onCommand !== 'function') return null;
    return bridge.onCommand(listener);
  },
  send(event) {
    const bridge = window.petHost;
    if (!bridge || typeof bridge.sendEvent !== 'function') return;
    bridge.sendEvent(event);
  },
});
host.start();

apply(pet.snapshot());

const image = new Image();
image.decoding = 'async';
image.onload = () => {
  player.setImage(image);
  player.start();
};
image.onerror = () => {
  console.error('[pet] atlas.png 加载失败');
  ui?.showToast?.('图集加载失败');
};
image.src = 'assets/pet/atlas.png';

// 按 40ms 轮询动作结束时间。
// 更粗的间隔会让短动作（notice 900ms）明显晚收。
const TICK_INTERVAL_MS = 40;
const tickTimer = window.setInterval(() => {
  try {
    pet.tick?.(performance.now());
  } catch (error) {
    console.error('[pet] tick 失败:', error);
  }
}, TICK_INTERVAL_MS);

window.addEventListener('pagehide', () => {
  window.clearInterval(tickTimer);
  host?.destroy();
  player.stop();
  ui?.destroy?.();
});
