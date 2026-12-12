import { useEffect, useRef } from 'react';
import { navigate, type Route } from '../router';
import { getIntake, getToolbox, registerStage, setIntake, setToolbox, useToolbox } from '../lib/stage';
import { NeralToolbox } from './NeralToolbox';
import atlasUrl from '../assets/stage/atlas.png';
import atlasData from '../assets/stage/atlas.json';
import '../styles/stage.css';

/**
 * 首页与项目页共用的「图标 + 像素角色」舞台。
 *
 * 图标、角色、道具、中心遮罩各占一层，叠在真实界面上：
 *   图标射线（最下）→ 角色与道具（画布）→ 中心遮罩（最上，只在转场时出现）
 * 旋转原点是真实图标的中心圆点，落点是真实输入框的上沿；项目页的图标停在侧栏顶部的座位里。
 * 图集里只有关键姿势和少量像素补帧，位移、缩放、旋转都在这里逐帧算。
 *
 * 角色可以点击：点六芒星或角色会打开工具箱；项目第一次入库时，她会把项目箱扔进项目目录。
 * 图集里有趴姿精灵时，打开工具箱后她会跳下去趴在弹窗上沿。
 */

interface Sprite { x: number; y: number; w: number; h: number; ax: number; ay: number }
const SPRITES = atlasData.sprites as Record<string, Sprite>;

type Seat = 'home' | 'project';
type Phase = 'hidden' | 'idle' | 'drop' | 'suck' | 'handoff' | 'travel' | 'emerge' | 'settle' | 'toBox' | 'prone' | 'fromBox' | 'intake';
type Pose = 'type' | 'board';

interface Point { x: number; y: number }
interface Anchor extends Point { size: number }
interface Rect { left: number; top: number; width: number; height: number }
interface Measured { home: Anchor | null; project: Anchor | null; inputTop: number | null; box: Rect | null; tree: Rect | null; dirHead: Rect | null }
interface Draw { name: string; x: number; y: number; scale: number; rotate?: number }
interface Dot { x: number; y: number; size: number; alpha: number }
interface Frame { key: string; x: number; y: number; size: number; angle: number; draws: Draw[]; dots: Dot[]; mask: number }

// 54px 图标下的几何（CSS px，相对图标中心）
const SEAT_X = 7.5; // 坐点：右上斜柱的上沿
const SEAT_Y = -6.3;
const DOT_R = 2.64; // 中心圆点半径
const MASK_R = 8; // 转场遮罩半径
// 美术像素下的身体偏移
const HIP = { x: 24, y: -20 }; // 坐姿髋部相对坐点
const SUCK_BODY = { x: 33, y: -26 }; // 被吸入姿势里身体中心相对锚点
const EMERGE_OFF = { x: 5, y: -7 }; // 出来姿势落定时锚点相对图标中心的偏移
const LAND_DX = 20; // 落地点相对图标中心的水平偏移（角色左沿让开图标）
const BOX = { x: 25, y: -31 }; // 抱着的项目箱中心相对坐点
const PRONE_HIP = { x: 40, y: -20 }; // 趴姿髋部相对弹窗左上角
const OPEN_ANGLE = 30; // 工具箱展开时六芒星转成横向

// 时间线（毫秒）
const DROP = { turn: 120, fall: 380, stay: 1150, climb: 2110, done: 2230 };
const SUCK_TILT = 70;
const SUCK_HOME = 430;
const SUCK_PROJECT = 320;
const TRAVEL = 380;
const EMERGE = 340;
const SETTLE_BODY = 160;
const SETTLE_ICON = 420;
const HANDOFF_TIMEOUT = 9000;
const TO_BOX = { lean: 90, hop: 390, land: 500 };
const FROM_BOX = { hold: 70, hop: 370, lean: 470 };
const INTAKE = { lift: 560, wind: 800, release: 860, land: 1560, gone: 1740, done: 2000 };

const MIN_WIDTH = 900;
const TOOLBOX_WIDTH = 340;
const STREAK = '#9cc0ee';
const SEEN_KEY = 'neral.intake.seen';

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
const easeOut = (u: number) => 1 - (1 - u) ** 3;
const easeInOut = (u: number) => (u < 0.5 ? 2 * u * u : 1 - ((-2 * u + 2) ** 2) / 2);
const smooth = (u: number) => u * u * (3 - 2 * u);
const rand = (min: number, max: number) => min + Math.random() * (max - min);

function seatOf(head: string | undefined): Seat | null {
  if (head === 'p') return 'project';
  return !head || head === 'projects' ? 'home' : null;
}

/** 被吸入阶段图标转过的角度：70ms 内加速到 1200°/s，之后匀速。 */
function suckSpin(t: number) {
  return t < SUCK_TILT ? (1200 * t * t) / (2 * SUCK_TILT * 1000) : 1200 * (SUCK_TILT / 2000 + (t - SUCK_TILT) / 1000);
}

/** 交接阶段：先快转 300ms，400ms 内减到 360°/s 的轻转。 */
function handoffSpin(t: number) {
  if (t < 300) return 1.2 * t;
  if (t < 700) return 360 + 1.2 * (t - 300) - 0.00105 * (t - 300) ** 2;
  return 672 + 0.36 * (t - 700);
}

/** 已经入库过的项目：每个项目只在第一次入库时播动画。 */
let seen: Set<string> | null = null;
function seenIntakes() {
  if (!seen) {
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
      seen = new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []);
    } catch {
      seen = new Set();
    }
  }
  return seen;
}

class Stage {
  enabled = false;
  phase: Phase = 'hidden';
  seat: Seat | null = null;
  target: Seat | null = null;
  pos: Point = { x: 0, y: 0 };
  angle = 0;
  pose: Pose = 'type';

  private from: Point = { x: 0, y: 0 };
  private phaseStart = 0;
  private angle0 = 0;
  private settleFrom = 0;
  private settleTo = 0;
  private mode: 'work' | 'gap' = 'work';
  private modeEnd = 0;
  private blinkAt = 0;
  private blinkEnd = 0;
  private gaps = 0;
  private lastDrop = -1e9;
  private bootAt = 0;
  private dropPose: Pose = 'type';
  private hip: Point = { x: 0, y: 0 };
  private suckOff: Point = { x: 0, y: 0 };
  private suckFrom: Seat = 'home';
  private pendingUrl: string | null = null;
  private awaitingRoute = false;
  private activeUrl: string | null = null;
  private queuedUrl: string | null = null;
  private wantToolbox = false;
  private proneAt: Point | null = null;
  private intakeRequest: { projectId: string; name: string; askedAt: number } | null = null;
  private intakeId = '';
  private intakeLanded = false;
  private landedAt = 0;
  private dpr = 0;
  private n = 1;
  private k = 1;
  private dprOverride: number | null = null;
  private image: HTMLImageElement | null = null;
  private raf = 0;
  private lastKey = '';
  private box: [number, number, number, number] | null = null;
  private frozen: { phase: Phase; t: number } | null = null;
  private shown: { x: number; y: number; size: number; angle: number } | null = null;
  private reduce = matchMedia('(prefers-reduced-motion: reduce)');

  constructor(
    private root: HTMLDivElement,
    private icon: SVGSVGElement,
    private canvas: HTMLCanvasElement,
    private mask: HTMLDivElement,
    private tag: HTMLDivElement,
    private bodyHit: HTMLDivElement,
    private iconHit: HTMLButtonElement,
  ) {
    this.ctx = canvas.getContext('2d')!;
  }

  private ctx: CanvasRenderingContext2D;

  start() {
    const image = new Image();
    image.onload = () => { this.image = image; };
    image.src = atlasUrl;
    this.raf = requestAnimationFrame(this.tick);
    if (import.meta.env.DEV || location.search.includes('stage-debug')) this.exposeDebug();
  }

  stop() {
    cancelAnimationFrame(this.raf);
    document.body.classList.remove('ns-on');
    this.enabled = false;
  }

  /** 路由变化：告诉舞台现在应该在哪一页；怎么跟上由 advance() 每帧判断。 */
  setTarget(target: Seat | null) {
    this.target = target;
    this.awaitingRoute = false;
    // 被吸入途中用户自己换了页面（浏览器前进后退）：放弃原来的跳转。
    if (this.phase === 'suck' && this.pendingUrl) this.pendingUrl = null;
  }

  /** 页面想跳转：接管后先播被吸入，结束时由舞台完成跳转。转场进行中时只记下最后一个目标。 */
  enter(url: string) {
    if (!this.enabled || this.phase === 'hidden') return false;
    if (this.phase === 'suck' || this.phase === 'handoff' || this.phase === 'travel' || this.phase === 'emerge') {
      if (url !== this.activeUrl) this.queuedUrl = url;
      return true;
    }
    this.leavePerch();
    this.startSuck(performance.now(), url);
    return true;
  }

  /** 点六芒星或角色：打开 / 收起工具箱。 */
  toggleToolbox() {
    if (!this.enabled || !this.image || !this.seat) return;
    // 还没有趴姿精灵时，角色留在六芒星上，只开关弹窗。
    if (!SPRITES.prone) {
      setToolbox({ ...getToolbox(), open: !getToolbox().open });
      return;
    }
    const now = performance.now();
    if (this.phase === 'prone' || this.phase === 'toBox') {
      this.closeToolbox();
      this.phase = 'fromBox';
      this.phaseStart = now;
    } else if (this.phase === 'idle') {
      this.openToolbox(now);
    } else if (this.phase === 'drop') {
      this.wantToolbox = true; // 掉落途中：等爬回六芒星再打开
    }
  }

  /** 项目第一次入库：等角色在项目页坐稳后，抱起项目箱扔进项目目录。 */
  intake(projectId: string, name: string) {
    if (!this.enabled || this.target !== 'project' || this.phase === 'hidden') return false;
    if (seenIntakes().has(projectId)) return false;
    seenIntakes().add(projectId);
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify([...seenIntakes()].slice(-200)));
    } catch {
      // 隐私模式下写不进 localStorage：本次运行内不再重复。
    }
    this.intakeRequest = { projectId, name, askedAt: performance.now() };
    setIntake({ projectId, phase: 'hide' });
    return true;
  }

  private openToolbox(now: number) {
    const a = this.seat ? this.measure()[this.seat] : null;
    if (!a) return;
    // 弹窗在六芒星右边，上沿略高于图标中心；角色趴在弹窗上沿。
    const left = Math.max(12, Math.min(window.innerWidth - TOOLBOX_WIDTH - 12, a.x + a.size / 2 + 6 * this.k));
    const top = Math.max(8, Math.round(a.y - 60));
    setToolbox({ open: true, x: Math.round(left), y: top, notch: Math.round(a.y - top) });
    this.phase = 'toBox';
    this.phaseStart = now;
    this.proneAt = null;
  }

  private closeToolbox() {
    if (getToolbox().open) setToolbox({ ...getToolbox(), open: false });
    this.wantToolbox = false;
  }

  /** 离开当前栖身的位置（弹窗上、抱着箱子）之前，把界面状态收回去。 */
  private leavePerch() {
    this.closeToolbox();
    this.intakeRequest = null;
    if (getIntake()) setIntake(null); // 目录里的项目行恢复显示
    this.tag.style.opacity = '0';
  }

  private startIntake(now: number) {
    // 目录里的项目行保持隐藏，直到箱子落地（由 frameIntake 切换）。
    const request = this.intakeRequest!;
    this.intakeRequest = null;
    this.intakeId = request.projectId;
    this.intakeLanded = false;
    this.tag.textContent = request.name;
    this.phase = 'intake';
    this.phaseStart = now;
  }

  private startSuck(now: number, url: string | null) {
    // 锚点接在角色当前的位置上，中途打断掉落也不会跳。
    this.suckOff = { x: this.hip.x - SUCK_BODY.x * this.k, y: this.hip.y - SUCK_BODY.y * this.k };
    this.suckFrom = this.seat ?? 'home';
    this.phase = 'suck';
    this.phaseStart = now;
    this.angle0 = this.angle;
    this.pendingUrl = url;
    if (url) this.activeUrl = url;
  }

  private startHandoff(now: number) {
    this.pendingUrl = null;
    this.awaitingRoute = false;
    this.phase = 'handoff';
    this.phaseStart = now;
    this.angle0 = this.angle;
  }

  private startDrop(now: number) {
    this.phase = 'drop';
    this.phaseStart = now;
    this.dropPose = this.pose;
    this.lastDrop = now;
    this.gaps = 0;
  }

  private enterIdle(now: number) {
    this.phase = 'idle';
    this.phaseStart = now;
    this.angle = 0;
    this.mode = 'work';
    this.modeEnd = now + rand(2600, 3800);
    this.blinkAt = now + rand(1400, 3200);
    this.blinkEnd = 0;
  }

  private tick = () => {
    this.raf = requestAnimationFrame(this.tick);
    this.sync();
    if (!this.enabled || !this.image) return;
    const now = performance.now();
    const frame = this.frozen ? this.buildFrozen(now) : this.advance(now);
    if (this.phase === 'hidden') this.clear();
    else if (frame) this.render(frame);
  };

  /** 窗口缩放、系统缩放变化时重新定比例：每个美术像素占整数个设备像素。 */
  private sync() {
    const dpr = this.dprOverride ?? (window.devicePixelRatio || 1);
    const want = !this.reduce.matches && window.innerWidth >= MIN_WIDTH;
    if (want !== this.enabled) {
      this.enabled = want;
      document.body.classList.toggle('ns-on', want);
      this.root.hidden = !want;
      this.iconHit.hidden = !want;
      if (want) this.bootAt = performance.now();
      else { this.phase = 'hidden'; this.seat = null; this.leavePerch(); }
      this.lastKey = '';
    }
    const width = Math.round(window.innerWidth * dpr);
    const height = Math.round(window.innerHeight * dpr);
    if (dpr !== this.dpr || width !== this.canvas.width || height !== this.canvas.height) {
      this.dpr = dpr;
      this.n = Math.max(1, Math.floor(dpr));
      this.k = this.n / dpr;
      document.documentElement.style.setProperty('--ns-k', this.k.toFixed(4));
      this.canvas.width = width;
      this.canvas.height = height;
      this.canvas.style.width = `${window.innerWidth}px`;
      this.canvas.style.height = `${window.innerHeight}px`;
      this.box = null;
      this.lastKey = '';
    }
  }

  private measure(): Measured {
    const anchor = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return rect.width ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, size: rect.width } : null;
    };
    const rect = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return r.width && r.height ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
    };
    const input = document.querySelector('.hero-command');
    return {
      home: anchor('.hero-star'),
      project: anchor('.wb-dock'),
      inputTop: input ? input.getBoundingClientRect().top : null,
      box: rect('.ns-toolbox'),
      tree: rect('.wb-directory-panel .wb-tree-body'),
      dirHead: rect('.wb-directory-panel .wb-dir-head'),
    };
  }

  /** 项目箱的落点：目录里的项目行；窗口太矮、项目行放不下时，落在「项目目录」标题上。 */
  private intakeTarget(m: Measured): Point | null {
    if (m.tree && m.tree.height >= 40) return { x: m.tree.left + 24, y: m.tree.top + 15 };
    if (m.dirHead) return { x: m.dirHead.left + 48, y: m.dirHead.top + m.dirHead.height / 2 };
    return null;
  }

  private advance(now: number): Frame | null {
    const m = this.measure();
    // 路由变了就要跟上：待机、掉落或栖身别处时先被吸入；正在赶路或出来时回到交接，重新等新页面的座位。
    if (this.target !== this.seat) {
      if (this.phase === 'idle' || this.phase === 'drop' || this.phase === 'settle' || this.phase === 'toBox' || this.phase === 'prone' || this.phase === 'fromBox' || this.phase === 'intake') {
        this.leavePerch();
        if (this.target === null) {
          this.phase = 'hidden';
          this.seat = null;
          return null;
        }
        // 旧页面的座位还在就先把角色吸进去；页面已经切走（浏览器前进后退）就只剩空转的图标过去。
        if (this.seat && m[this.seat]) this.startSuck(now, null);
        else this.startHandoff(now);
      } else if (this.phase === 'travel' || this.phase === 'emerge') {
        this.startHandoff(now);
      }
    }
    const t = now - this.phaseStart;
    switch (this.phase) {
      case 'hidden': {
        const a = this.target ? m[this.target] : null;
        if (!a) return null;
        this.seat = this.target;
        this.pos = { x: a.x, y: a.y };
        this.pose = 'type';
        this.enterIdle(now);
        return this.frameIdle(now, m);
      }
      case 'idle': {
        const a = this.seat ? m[this.seat] : null;
        if (a) this.pos = { x: a.x, y: a.y };
        if (this.intakeRequest) {
          if (this.seat === 'project' && this.intakeTarget(m) && now - this.phaseStart > 500) {
            this.startIntake(now);
            return this.frameIntake(now, 0, m, true);
          }
          if (this.seat !== 'project' || now - this.intakeRequest.askedAt > 6000) this.leavePerch();
        }
        this.runIdle(now, m);
        return this.frameIdle(now, m);
      }
      case 'drop': return this.frameDrop(now, t, m, true);
      case 'suck': return this.frameSuck(now, t, m, true);
      case 'handoff': return this.frameHandoff(now, t, m, true);
      case 'travel': return this.frameTravel(now, t, m);
      case 'emerge': return this.frameEmerge(now, t, m, true);
      case 'settle': return this.frameSettle(now, t, m, true);
      case 'toBox': return this.frameToBox(now, t, m, true);
      case 'prone': return this.frameProne(now, m, true);
      case 'fromBox': return this.frameFromBox(now, t, m, true);
      case 'intake': return this.frameIntake(now, t, m, true);
    }
  }

  // ---------- 待机：敲电脑与白板规划轮换，间隙里偶尔掉落 ----------
  private runIdle(now: number, m: Measured) {
    if (now >= this.blinkAt) {
      this.blinkEnd = now + 110;
      this.blinkAt = now + rand(2200, 4200);
    }
    if (now < this.modeEnd) return;
    if (this.mode === 'work') {
      this.mode = 'gap';
      this.modeEnd = now + rand(500, 800);
      return;
    }
    const canDrop = this.seat === 'home' && m.inputTop !== null && m.inputTop < window.innerHeight
      && now - this.lastDrop > 9000 && now - this.bootAt > 5000;
    if (canDrop && (this.gaps >= 4 || Math.random() < 0.45)) {
      this.startDrop(now);
      return;
    }
    this.gaps += 1;
    this.pose = this.pose === 'type' ? 'board' : 'type';
    this.mode = 'work';
    this.modeEnd = now + rand(2600, 3800);
  }

  private frameIdle(now: number, m: Measured): Frame {
    const a = this.seat ? m[this.seat] : null;
    const size = a ? a.size : 54;
    const u = size / 54;
    const seat = { x: this.pos.x + SEAT_X * u, y: this.pos.y + SEAT_Y * u };
    this.hip = { x: SEAT_X * u + HIP.x * this.k, y: SEAT_Y * u + HIP.y * this.k };
    // 身体保持不动：敲电脑时只有两只手交替按下，白板前只是眨眼。
    const blinking = now < this.blinkEnd;
    const draws: Draw[] = [];
    if (this.pose === 'type') {
      const [left, right] = this.typing(now);
      draws.push({ name: blinking ? 'type_body_blink' : 'type_body', x: seat.x, y: seat.y, scale: 1 });
      draws.push({ name: 'hand_l', x: seat.x, y: seat.y + left * this.k, scale: 1 });
      draws.push({ name: 'hand_r', x: seat.x, y: seat.y + right * this.k, scale: 1 });
    } else {
      draws.push({ name: blinking ? 'board_blink' : 'board', x: seat.x, y: seat.y, scale: 1 });
    }
    return this.make(this.pos, size, 0, draws, [], 0);
  }

  /** 敲键盘：两只手交替按下 1 像素；每敲一阵停一下。 */
  private typing(now: number): [number, number] {
    if (this.mode !== 'work') return [0, 0];
    const elapsed = now - this.phaseStart;
    if (elapsed % 2300 > 1700) return [0, 0];
    return Math.floor(elapsed / 115) % 2 === 0 ? [1, 0] : [0, 1];
  }

  // ---------- 偶发掉落：失去支撑 → 落到输入框上沿 → 爬回六芒星 ----------
  private frameDrop(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = m.home;
    if (!a || m.inputTop === null) {
      if (live) this.enterIdle(now);
      return null;
    }
    const { k } = this;
    const u = a.size / 54;
    const cx = a.x;
    const cy = a.y;
    const top = m.inputTop;
    const seat = { x: cx + SEAT_X * u, y: cy + SEAT_Y * u };
    const butt = { x: cx + LAND_DX * u + 30 * k, y: top }; // 臀部与输入框上沿的接触点
    const hip0 = { x: seat.x + HIP.x * k, y: seat.y + HIP.y * k };
    const hip1 = { x: butt.x + 10 * k, y: top - 7 * k };
    const draws: Draw[] = [];
    let angle = 0;
    if (t < DROP.turn) {
      // 0–120ms：图标顺时针快转 90°，支撑的斜柱和竖柱转走，角色先失去支撑。
      angle = 90 * easeInOut(t / DROP.turn);
      draws.push({ name: this.dropPose + '_tilt', x: seat.x, y: seat.y, scale: 1 });
      this.hip = { x: hip0.x - cx, y: hip0.y - cy };
    } else if (t < DROP.fall) {
      // 120–380ms：图标保持水平，重心向右下加速。
      angle = 90;
      const q = (t - DROP.turn) / (DROP.fall - DROP.turn);
      const x = lerp(hip0.x, hip1.x, q ** 1.15);
      const y = lerp(hip0.y, hip1.y, q * q);
      draws.push({ name: q < 0.45 ? 'tip' : 'fall', x, y, scale: 1 });
      this.hip = { x: x - cx, y: y - cy };
    } else if (t < DROP.stay) {
      // 380ms 起：臀部先碰到输入框上沿，压下去再短促回弹，接触点始终锁在上沿。
      angle = 90;
      const name = t < 420 ? 'land_squash' : t < 470 ? 'land_swing_a' : t < 505 ? 'land_swing_b' : 'land';
      draws.push({ name, x: butt.x, y: butt.y, scale: 1 });
      this.hip = { x: hip1.x - cx, y: hip1.y - cy };
    } else if (t < DROP.climb) {
      // 爬回六芒星：图标逆时针转一整圈多，把她送回右上；角色分三步攀上去，每一步先伸手再蹬上去。
      const q = (t - DROP.stay) / (DROP.climb - DROP.stay);
      angle = 90 - 450 * smooth(q);
      const step = Math.min(2, Math.floor(q * 3));
      const s = q * 3 - step;
      const reach = [
        hip1,
        { x: cx + 20 * u + 18 * k, y: lerp(hip1.y, hip0.y, 0.42) },
        { x: cx + 12 * u + 20 * k, y: lerp(hip1.y, hip0.y, 0.8) },
        hip0,
      ];
      const p0 = reach[step];
      const p1 = reach[step + 1];
      const e = easeInOut(s);
      const x = lerp(p0.x, p1.x, e);
      const y = lerp(p0.y, p1.y, e) - 7 * k * Math.sin(Math.PI * s);
      draws.push({ name: s < 0.3 ? 'tip' : 'fall', x, y, scale: 1 });
      this.hip = { x: x - cx, y: y - cy };
    } else if (t < DROP.done) {
      angle = -360;
      draws.push({ name: this.dropPose + '_tilt', x: seat.x, y: seat.y, scale: 1 });
      this.hip = { x: hip0.x - cx, y: hip0.y - cy };
    } else {
      if (!live) return null;
      this.pose = this.dropPose;
      this.enterIdle(now);
      if (this.wantToolbox) {
        this.openToolbox(now);
        return this.frameToBox(now, 0, m, true);
      }
      return this.frameIdle(now, m);
    }
    // 道具被甩出去，落到输入框上沿就消失。
    if (t < 520) {
      const time = t / 1000;
      const prop = this.dropPose === 'type' ? { x: 38, y: -28 } : { x: 39, y: -32 };
      const x = seat.x + prop.x * k + 70 * time;
      const y = seat.y + prop.y * k - 150 * time + 550 * time * time;
      if (y < top - 4) {
        draws.push({
          name: 'prop_' + this.dropPose, x, y, scale: 1 - 0.5 * (t / 520),
          rotate: 420 * time * (this.dropPose === 'type' ? 1 : -1),
        });
      }
    }
    return this.make({ x: cx, y: cy }, a.size, angle, draws, [], 0);
  }

  // ---------- 被吸入 ----------
  private frameSuck(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    if (!a) {
      if (live) {
        if (this.target !== this.seat) this.startHandoff(now);
        else this.enterIdle(now);
      }
      return null;
    }
    const u = a.size / 54;
    const duration = this.suckFrom === 'home' ? SUCK_HOME : SUCK_PROJECT;
    const cx = this.pos.x;
    const cy = this.pos.y;
    const angle = this.angle0 + suckSpin(t);
    if (t < SUCK_TILT) {
      // 结束工作姿势：身体后仰，图标开始加速旋转。
      return this.make(this.pos, a.size, angle, [{ name: this.pose + '_tilt', x: cx + SEAT_X * u, y: cy + SEAT_Y * u, scale: 1 }], [], 0);
    }
    const q = clamp01((t - SUCK_TILT) / (duration - SUCK_TILT));
    const scale = 1 - 0.92 * q * q; // 越缩越快
    const keep = 1 - easeOut(q); // 沿弧线收向中心
    const draws: Draw[] = scale > 0.1
      ? [{ name: 'suck', x: cx + this.suckOff.x * keep, y: cy + this.suckOff.y * keep, scale }]
      : [];
    const dots = q > 0.05 && q < 0.95 ? this.streaks(cx, cy, q, [[16, -30], [27, -22], [10, -40]]) : [];
    const mask = MASK_R * u * clamp01((t - SUCK_TILT) / 80);
    if (live && t >= duration) {
      this.angle = angle;
      const url = this.pendingUrl;
      this.pendingUrl = null;
      if (url) {
        const before = location.hash;
        navigate(url);
        this.awaitingRoute = location.hash === before; // 地址没变就不会有路由事件：原地出来
      }
      this.phase = 'handoff';
      this.phaseStart = now;
      this.angle0 = angle;
      return null;
    }
    return this.make(this.pos, a.size, angle, draws, dots, mask);
  }

  // ---------- 交接：只剩空转的图标，等新页面准备好 ----------
  private frameHandoff(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const angle = this.angle0 + handoffSpin(t);
    const a = this.target ? m[this.target] : null;
    if (a && (this.target !== this.seat || (!this.awaitingRoute && t > 160))) {
      if (!live) return this.make(this.pos, a.size, angle, [], [], DOT_R * (a.size / 54));
      this.seat = this.target;
      this.from = { ...this.pos };
      this.angle = angle;
      this.phase = Math.hypot(a.x - this.pos.x, a.y - this.pos.y) > 1 ? 'travel' : 'emerge';
      this.phaseStart = now;
      this.angle0 = angle;
      return null;
    }
    if (live && t > HANDOFF_TIMEOUT) {
      this.phase = 'hidden';
      this.seat = null;
      return null;
    }
    const shrink = clamp01(t / 240);
    return this.make(this.pos, 54, angle, [], [], lerp(MASK_R, DOT_R, shrink));
  }

  private frameTravel(now: number, t: number, m: Measured): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    if (!a) return null;
    const q = clamp01(t / TRAVEL);
    this.pos = { x: lerp(this.from.x, a.x, easeInOut(q)), y: lerp(this.from.y, a.y, easeInOut(q)) };
    const angle = this.angle0 + 0.9 * t;
    if (q >= 1) {
      this.angle = angle;
      this.phase = 'emerge';
      this.phaseStart = now;
      this.angle0 = angle;
      return null;
    }
    return this.make(this.pos, a.size, angle, [], [], DOT_R * (a.size / 54));
  }

  // ---------- 出来 ----------
  private frameEmerge(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    if (!a) return null;
    this.pos = { x: a.x, y: a.y };
    const { k } = this;
    const u = a.size / 54;
    const q = clamp01(t / EMERGE);
    const eased = easeOut(q);
    const scale = 0.08 + 0.92 * eased; // 向外放大并减速
    const cx = this.pos.x;
    const cy = this.pos.y;
    const draws: Draw[] = [{ name: 'emerge', x: cx + EMERGE_OFF.x * k * eased, y: cy + EMERGE_OFF.y * k * eased, scale }];
    const dots = q < 0.7 ? this.streaks(cx, cy, q, [[6, -12], [12, -8], [2, -18]]) : [];
    const mask = MASK_R * u * clamp01((1 - scale) / 0.5);
    const angle = this.angle0 + t;
    if (live && q >= 1) {
      this.angle = angle;
      this.phase = 'settle';
      this.phaseStart = now;
      this.angle0 = angle;
      this.settleFrom = angle + SETTLE_BODY;
      this.settleTo = Math.ceil((this.settleFrom + 70) / 60) * 60;
      return null;
    }
    return this.make(this.pos, a.size, angle, draws, dots, mask);
  }

  // ---------- 落定：角色坐稳，随后图标回正停住 ----------
  private frameSettle(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    if (!a) return null;
    this.pos = { x: a.x, y: a.y };
    const { k } = this;
    const u = a.size / 54;
    const cx = this.pos.x;
    const cy = this.pos.y;
    const body = clamp01(t / SETTLE_BODY);
    const icon = clamp01((t - SETTLE_BODY) / (SETTLE_ICON - SETTLE_BODY));
    const angle = t < SETTLE_BODY ? this.angle0 + t : this.settleFrom + (this.settleTo - this.settleFrom) * easeOut(icon);
    const name = body < 0.34 ? 'emerge' : body < 0.67 ? this.pose + '_tilt' : this.pose;
    const at = name === 'emerge' ? { x: cx + EMERGE_OFF.x * k, y: cy + EMERGE_OFF.y * k } : { x: cx + SEAT_X * u, y: cy + SEAT_Y * u };
    if (live && icon >= 1) {
      this.enterIdle(now);
      const url = this.queuedUrl;
      this.queuedUrl = null;
      if (url) {
        this.enter(url);
        return null;
      }
      return this.frameIdle(now, m);
    }
    return this.make(this.pos, a.size, angle, [{ name, x: at.x, y: at.y, scale: 1 }], [], 0);
  }

  // ---------- 工具箱：跳下去，趴在弹窗上沿 ----------
  private boxContact(m: Measured): Point | null {
    const b = m.box;
    if (!b) return this.proneAt;
    const point = { x: b.left, y: b.top };
    this.proneAt = point;
    return point;
  }

  private frameToBox(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    if (!a) return this.frameIdle(now, m);
    this.pos = { x: a.x, y: a.y };
    const { k } = this;
    const u = a.size / 54;
    const seat = { x: a.x + SEAT_X * u, y: a.y + SEAT_Y * u };
    const hip0 = { x: seat.x + HIP.x * k, y: seat.y + HIP.y * k };
    const contact = this.boxContact(m);
    if (!contact || !getToolbox().open) {
      // 弹窗还没画出来：先保持原来的姿势；等太久就当作没打开。
      if (live && t > 700) {
        this.closeToolbox();
        this.enterIdle(now);
      }
      return this.frameIdle(now, m);
    }
    const hip1 = { x: contact.x + PRONE_HIP.x * k, y: contact.y + PRONE_HIP.y * k };
    // 六芒星转成横向。
    const angle = OPEN_ANGLE * easeOut(clamp01(t / 260));
    const draws: Draw[] = [];
    if (t < TO_BOX.lean) {
      draws.push({ name: this.pose + '_tilt', x: seat.x, y: seat.y, scale: 1 });
      this.hip = { x: hip0.x - a.x, y: hip0.y - a.y };
    } else if (t < TO_BOX.hop) {
      const q = (t - TO_BOX.lean) / (TO_BOX.hop - TO_BOX.lean);
      const x = lerp(hip0.x, hip1.x, easeInOut(q));
      const y = lerp(hip0.y, hip1.y, q * q) - 16 * k * Math.sin(Math.PI * q);
      draws.push({ name: 'fall', x, y, scale: 1 });
      this.hip = { x: x - a.x, y: y - a.y };
    } else if (t < TO_BOX.land) {
      draws.push({ name: 'prone', x: contact.x, y: contact.y + (t < TO_BOX.hop + 60 ? 2 * k : 0), scale: 1 });
      this.hip = { x: hip1.x - a.x, y: hip1.y - a.y };
    } else {
      if (!live) return null;
      this.phase = 'prone';
      this.phaseStart = now;
      this.blinkAt = now + rand(900, 2000);
      this.blinkEnd = 0;
      return this.frameProne(now, m, live);
    }
    return this.make(this.pos, a.size, angle, draws, [], 0);
  }

  private frameProne(now: number, m: Measured, live: boolean): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    const contact = this.boxContact(m);
    if (!a || !contact || !getToolbox().open) {
      if (!live) return null;
      this.closeToolbox();
      this.phase = 'fromBox';
      this.phaseStart = now;
      return this.frameFromBox(now, 0, m, true);
    }
    this.pos = { x: a.x, y: a.y };
    if (now >= this.blinkAt) {
      this.blinkEnd = now + 110;
      this.blinkAt = now + rand(2200, 4200);
    }
    this.hip = { x: contact.x + PRONE_HIP.x * this.k - a.x, y: contact.y + PRONE_HIP.y * this.k - a.y };
    return this.make(this.pos, a.size, OPEN_ANGLE, [{ name: now < this.blinkEnd ? 'prone_blink' : 'prone', x: contact.x, y: contact.y, scale: 1 }], [], 0);
  }

  private frameFromBox(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = this.seat ? m[this.seat] : null;
    if (!a) return null;
    this.pos = { x: a.x, y: a.y };
    const { k } = this;
    const u = a.size / 54;
    const seat = { x: a.x + SEAT_X * u, y: a.y + SEAT_Y * u };
    const hip0 = { x: seat.x + HIP.x * k, y: seat.y + HIP.y * k };
    const contact = this.boxContact(m) ?? { x: seat.x, y: seat.y + 50 * k };
    const hip1 = { x: contact.x + PRONE_HIP.x * k, y: contact.y + PRONE_HIP.y * k };
    const angle = OPEN_ANGLE * (1 - easeInOut(clamp01((t - FROM_BOX.hold) / (FROM_BOX.hop - FROM_BOX.hold))));
    const draws: Draw[] = [];
    if (t < FROM_BOX.hold) {
      draws.push({ name: 'prone', x: contact.x, y: contact.y, scale: 1 });
      this.hip = { x: hip1.x - a.x, y: hip1.y - a.y };
    } else if (t < FROM_BOX.hop) {
      const q = (t - FROM_BOX.hold) / (FROM_BOX.hop - FROM_BOX.hold);
      const x = lerp(hip1.x, hip0.x, easeInOut(q));
      const y = lerp(hip1.y, hip0.y, easeOut(q)) - 14 * k * Math.sin(Math.PI * q);
      draws.push({ name: q < 0.5 ? 'fall' : 'tip', x, y, scale: 1 });
      this.hip = { x: x - a.x, y: y - a.y };
    } else if (t < FROM_BOX.lean) {
      draws.push({ name: this.pose + '_tilt', x: seat.x, y: seat.y, scale: 1 });
      this.hip = { x: hip0.x - a.x, y: hip0.y - a.y };
    } else {
      if (!live) return null;
      this.enterIdle(now);
      const url = this.queuedUrl;
      this.queuedUrl = null;
      if (url) {
        this.enter(url);
        return null;
      }
      return this.frameIdle(now, m);
    }
    return this.make(this.pos, a.size, angle, draws, [], 0);
  }

  // ---------- 项目入库：抱着项目箱，扔进项目目录 ----------
  private frameIntake(now: number, t: number, m: Measured, live: boolean): Frame | null {
    const a = m.project;
    if (!a) {
      if (!live) return null;
      this.leavePerch();
      this.enterIdle(now);
      return this.frameIdle(now, m);
    }
    this.pos = { x: a.x, y: a.y };
    const { k } = this;
    const u = a.size / 54;
    const seat = { x: a.x + SEAT_X * u, y: a.y + SEAT_Y * u };
    this.hip = { x: SEAT_X * u + HIP.x * k, y: SEAT_Y * u + HIP.y * k };
    const from = { x: seat.x + BOX.x * k, y: seat.y + BOX.y * k };
    const to = this.intakeTarget(m) ?? { x: seat.x + 30 * k, y: seat.y + 110 * k };
    const draws: Draw[] = [];
    const dots: Dot[] = [];
    let angle = 0;
    let box: Draw | null = null;
    if (t < INTAKE.wind) {
      // 抱稳箱子，身体后仰蓄力。
      const q = clamp01((t - INTAKE.lift) / (INTAKE.wind - INTAKE.lift));
      angle = -14 * smooth(q);
      draws.push({ name: q > 0 ? 'hold_tilt' : 'hold', x: seat.x, y: seat.y, scale: 1 });
    } else {
      // 箱子出手：先沿弧线飞出去，再落进目录。
      angle = lerp(-14, 0, easeOut(clamp01((t - INTAKE.wind) / 160)));
      draws.push({ name: t < INTAKE.land + 260 ? 'type_tilt' : 'type', x: seat.x, y: seat.y, scale: 1 });
      if (t < INTAKE.release) {
        box = { name: 'cargo', x: from.x, y: from.y, scale: 1 };
      } else if (t < INTAKE.land) {
        const q = (t - INTAKE.release) / (INTAKE.land - INTAKE.release);
        const at = (p: number) => ({
          x: lerp(from.x, to.x, p),
          y: lerp(from.y, to.y, p * p) - 30 * k * Math.sin(Math.PI * p),
        });
        const point = at(q);
        box = { name: q < 0.2 ? 'cargo' : q < 0.45 ? 'cargo_cw' : q < 0.7 ? 'cargo_180' : 'cargo_ccw', x: point.x, y: point.y, scale: 1 };
        if (q > 0.06 && q < 0.96) {
          for (let i = 1; i <= 3; i += 1) {
            const trail = at(Math.max(0, q - i * 0.045));
            dots.push({ x: trail.x, y: trail.y, size: 2, alpha: 0.75 - i * 0.2 });
          }
        }
      } else if (t < INTAKE.gone) {
        // 落地压扁、回弹，然后缩进目录里的项目行。
        const since = t - INTAKE.land;
        if (since < 150) box = { name: 'cargo_flat', x: to.x, y: to.y + (since > 50 && since < 100 ? -2 * k : 0), scale: 1 };
        else box = { name: 'cargo', x: to.x, y: to.y, scale: lerp(1, 0.2, clamp01((since - 150) / (INTAKE.gone - INTAKE.land - 150))) };
      }
      if (box) draws.push(box);
    }
    if (live) {
      const label = t < INTAKE.wind ? from : box;
      const fade = clamp01((t - 140) / 120) * (1 - clamp01((t - INTAKE.land) / (INTAKE.gone - INTAKE.land)));
      this.placeTag(label, fade);
      // 箱子一落地，目录里的项目就显示出来；帧率再低也保证这个状态至少停留 400ms。
      if (!this.intakeLanded && t >= INTAKE.land) {
        this.intakeLanded = true;
        this.landedAt = now;
        setIntake({ projectId: this.intakeId, phase: 'show' });
      }
      if (t >= INTAKE.done && now - this.landedAt >= 400) {
        setIntake(null);
        this.pose = 'type';
        this.enterIdle(now);
        return this.frameIdle(now, m);
      }
    }
    return this.make(this.pos, a.size, angle, draws, dots, 0);
  }

  private placeTag(at: Point | null, opacity: number) {
    const { tag, k } = this;
    const value = opacity.toFixed(2);
    if (tag.style.opacity !== value) tag.style.opacity = value;
    if (at) tag.style.transform = `translate3d(${(at.x + 16 * k).toFixed(1)}px, ${(at.y - 26).toFixed(1)}px, 0)`;
  }

  /** 蓝色速度线：沿运动方向排开的短像素点。 */
  private streaks(cx: number, cy: number, q: number, seeds: number[][]): Dot[] {
    const dots: Dot[] = [];
    seeds.forEach(([sx, sy], i) => {
      const length = Math.round(3 + 5 * Math.sin(Math.PI * q) + i);
      for (let j = 0; j < length; j += 1) {
        const d = j * 3 + 2;
        dots.push({ x: cx + (sx + d * 0.6) * this.k, y: cy + (sy - d * 0.8) * this.k, size: 2, alpha: 0.85 * (1 - j / (length + 1)) });
      }
    });
    return dots;
  }

  private make(pos: Point, size: number, angle: number, draws: Draw[], dots: Dot[], mask: number): Frame {
    const key = [
      pos.x.toFixed(2), pos.y.toFixed(2), size, angle.toFixed(1), mask.toFixed(2),
      ...draws.map((d) => `${d.name}:${d.x.toFixed(2)}:${d.y.toFixed(2)}:${d.scale.toFixed(3)}:${(d.rotate ?? 0).toFixed(0)}`),
      ...dots.map((d) => `${d.x.toFixed(1)}:${d.y.toFixed(1)}:${d.alpha.toFixed(2)}`),
    ].join('|');
    return { key, x: pos.x, y: pos.y, size, angle, draws, dots, mask };
  }

  // ---------- 绘制 ----------
  private render(frame: Frame) {
    if (frame.key === this.lastKey) return;
    this.lastKey = frame.key;
    const { icon, mask, ctx } = this;
    const { dpr, n, k } = this;
    this.shown = { x: frame.x, y: frame.y, size: frame.size, angle: frame.angle };
    icon.style.display = 'block';
    icon.style.width = icon.style.height = `${frame.size}px`;
    icon.style.margin = `${-frame.size / 2}px 0 0 ${-frame.size / 2}px`;
    icon.style.transform = `translate3d(${frame.x.toFixed(2)}px, ${frame.y.toFixed(2)}px, 0) rotate(${frame.angle.toFixed(2)}deg)`;

    if (this.box) {
      const [x0, y0, x1, y1] = this.box;
      ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
      this.box = null;
    }
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const grow = (left: number, top: number, right: number, bottom: number) => {
      x0 = Math.min(x0, left);
      y0 = Math.min(y0, top);
      x1 = Math.max(x1, right);
      y1 = Math.max(y1, bottom);
    };
    ctx.imageSmoothingEnabled = false; // 硬边像素，最近邻缩放
    for (const draw of frame.draws) {
      const sprite = SPRITES[draw.name];
      if (!sprite || !this.image) continue;
      const px = n * draw.scale;
      const w = Math.max(1, Math.round(sprite.w * px));
      const h = Math.max(1, Math.round(sprite.h * px));
      const dx = Math.round(draw.x * dpr - sprite.ax * px);
      const dy = Math.round(draw.y * dpr - sprite.ay * px);
      if (draw.rotate) {
        const reach = Math.hypot(w, h) / 2;
        ctx.save();
        ctx.translate(dx + w / 2, dy + h / 2);
        ctx.rotate((draw.rotate * Math.PI) / 180);
        ctx.drawImage(this.image, sprite.x, sprite.y, sprite.w, sprite.h, -w / 2, -h / 2, w, h);
        ctx.restore();
        grow(dx + w / 2 - reach, dy + h / 2 - reach, dx + w / 2 + reach, dy + h / 2 + reach);
      } else {
        ctx.drawImage(this.image, sprite.x, sprite.y, sprite.w, sprite.h, dx, dy, w, h);
        grow(dx, dy, dx + w, dy + h);
      }
    }
    if (frame.dots.length) {
      ctx.fillStyle = STREAK;
      for (const dot of frame.dots) {
        const size = Math.max(1, Math.round(dot.size * n));
        const dx = Math.round(dot.x * dpr);
        const dy = Math.round(dot.y * dpr);
        ctx.globalAlpha = dot.alpha;
        ctx.fillRect(dx, dy, size, size);
        grow(dx, dy, dx + size, dy + size);
      }
      ctx.globalAlpha = 1;
    }
    if (x1 > x0) this.box = [x0 - 2, y0 - 2, x1 + 2, y1 + 2];

    if (frame.mask > 0.05) {
      mask.style.display = 'block';
      mask.style.width = mask.style.height = `${(frame.mask * 2).toFixed(2)}px`;
      mask.style.margin = `${(-frame.mask).toFixed(2)}px 0 0 ${(-frame.mask).toFixed(2)}px`;
      mask.style.transform = `translate3d(${frame.x.toFixed(2)}px, ${frame.y.toFixed(2)}px, 0)`;
    } else {
      mask.style.display = 'none';
    }

    // 点击区跟着图标和角色走。
    this.place(this.iconHit, frame.x - frame.size / 2, frame.y - frame.size / 2, frame.size, frame.size);
    const body = frame.draws.find((d) => !/^(prop_|cargo|hand_)/.test(d.name));
    const sprite = body ? SPRITES[body.name] : null;
    if (body && sprite) {
      const size = k * body.scale;
      this.place(this.bodyHit, body.x - sprite.ax * size, body.y - sprite.ay * size, sprite.w * size, sprite.h * size);
    } else {
      this.bodyHit.style.display = 'none';
    }
  }

  private place(element: HTMLElement, x: number, y: number, width: number, height: number) {
    const key = `${x.toFixed(1)}|${y.toFixed(1)}|${width.toFixed(1)}|${height.toFixed(1)}`;
    if (element.dataset.box === key) return;
    element.dataset.box = key;
    element.style.display = 'block';
    element.style.width = `${width.toFixed(1)}px`;
    element.style.height = `${height.toFixed(1)}px`;
    element.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  }

  private clear() {
    if (!this.lastKey) return;
    this.lastKey = '';
    this.icon.style.display = 'none';
    this.mask.style.display = 'none';
    this.iconHit.style.display = 'none';
    this.bodyHit.style.display = 'none';
    this.iconHit.dataset.box = '';
    this.bodyHit.dataset.box = '';
    if (this.box) {
      const [x0, y0, x1, y1] = this.box;
      this.ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
      this.box = null;
    }
  }

  // ---------- 调试：逐帧检查用，只在开发模式或带 ?stage-debug 时挂出 ----------
  private buildFrozen(now: number): Frame | null {
    const { phase, t } = this.frozen!;
    const m = this.measure();
    if (!this.seat || !m[this.seat]) {
      const seat = this.target ?? 'home';
      const a = m[seat];
      if (!a) return null;
      this.seat = seat;
      this.pos = { x: a.x, y: a.y };
    }
    if (phase === 'suck' && !this.suckOff) this.suckOff = { x: 0, y: 0 };
    this.phase = phase;
    this.phaseStart = now - t;
    switch (phase) {
      case 'idle': return this.frameIdle(now, m);
      case 'drop': return this.frameDrop(now, t, m, false);
      case 'suck': return this.frameSuck(now, t, m, false);
      case 'handoff': return this.frameHandoff(now, t, m, false);
      case 'emerge': return this.frameEmerge(now, t, m, false);
      case 'settle': return this.frameSettle(now, t, m, false);
      case 'toBox': return this.frameToBox(now, t, m, false);
      case 'prone': return this.frameProne(now, m, false);
      case 'fromBox': return this.frameFromBox(now, t, m, false);
      case 'intake': return this.frameIntake(now, t, m, false);
      default: return null;
    }
  }

  private exposeDebug() {
    (window as unknown as { __neralStage: unknown }).__neralStage = {
      state: () => ({
        enabled: this.enabled, phase: this.phase, seat: this.seat, target: this.target, pos: this.pos,
        angle: this.angle, pose: this.pose, dpr: this.dpr, n: this.n, k: this.k, queued: this.queuedUrl,
        gaps: this.gaps, mode: this.mode, sinceDrop: performance.now() - this.lastDrop, sinceBoot: performance.now() - this.bootAt,
        toolbox: getToolbox(), intake: getIntake(), shown: this.shown,
      }),
      drop: () => this.startDrop(performance.now()),
      enter: (url: string) => this.enter(url),
      toolbox: () => this.toggleToolbox(),
      intake: (name = '调试项目') => this.intake(decodeURIComponent(location.hash.split('/')[2] ?? '') || `debug-${Date.now()}`, name),
      frame: (phase: Phase, t: number) => { this.frozen = { phase, t }; this.lastKey = ''; },
      resume: () => { this.frozen = null; this.phase = 'hidden'; this.seat = null; this.lastKey = ''; },
      // 页面在后台时浏览器不会触发 requestAnimationFrame；调试时可以手动推进一帧。
      pump: () => {
        this.sync();
        if (!this.enabled || !this.image) return;
        const now = performance.now();
        const frame = this.frozen ? this.buildFrozen(now) : this.advance(now);
        if (this.phase === 'hidden') this.clear();
        else if (frame) this.render(frame);
      },
      dpr: (value: number | null) => { this.dprOverride = value; },
    };
  }
}

export function NeralStage({ route }: { route: Route }) {
  const root = useRef<HTMLDivElement>(null);
  const icon = useRef<SVGSVGElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mask = useRef<HTMLDivElement>(null);
  const tag = useRef<HTMLDivElement>(null);
  const bodyHit = useRef<HTMLDivElement>(null);
  const iconHit = useRef<HTMLButtonElement>(null);
  const stage = useRef<Stage | null>(null);
  const toolbox = useToolbox();

  useEffect(() => {
    if (!root.current || !icon.current || !canvas.current || !mask.current || !tag.current || !bodyHit.current || !iconHit.current) return;
    const engine = new Stage(root.current, icon.current, canvas.current, mask.current, tag.current, bodyHit.current, iconHit.current);
    stage.current = engine;
    registerStage(engine);
    engine.start();
    return () => {
      engine.stop();
      registerStage(null);
      stage.current = null;
    };
  }, []);

  useEffect(() => {
    stage.current?.setTarget(seatOf(route.segments[0]));
  }, [route]);

  return (
    <>
      <div className="ns-stage" ref={root} hidden aria-hidden="true">
        <svg className="ns-icon" ref={icon} viewBox="0 0 286 286" role="presentation">
          <g transform="translate(143 143)">
            <circle cx="0" cy="0" r="14" fill="currentColor" />
            <g fill="none" stroke="currentColor" strokeWidth="18" strokeLinecap="round">
              {[0, 60, 120, 180, 240, 300].map((angle) => (
                <line key={angle} x1="0" y1="-33" x2="0" y2="-84" transform={`rotate(${angle})`} />
              ))}
            </g>
          </g>
        </svg>
        <canvas className="ns-canvas" ref={canvas} />
        <div className="ns-mask" ref={mask} />
        <div className="ns-tag" ref={tag} />
        <div className="ns-hit ns-hit-body" ref={bodyHit} onClick={() => stage.current?.toggleToolbox()} />
      </div>
      <button
        type="button"
        className="ns-hit ns-hit-icon"
        ref={iconHit}
        hidden
        aria-label="Neral 工具箱"
        title="Neral 工具箱"
        aria-expanded={toolbox.open}
        onClick={() => stage.current?.toggleToolbox()}
      />
      <NeralToolbox route={route} />
    </>
  );
}
