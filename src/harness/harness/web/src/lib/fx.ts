// 交互动效工具（原生 Web Animations API），由动画师交付包的 effects.js 移植为 TypeScript。
// 统一时长 ≤ 0.3s（圆环与滚轮数字 0.5s）；尊重 prefers-reduced-motion。

export const SPRING = 'cubic-bezier(.34, 1.36, .64, 1)';
export const OUT = 'cubic-bezier(.22, 1, .36, 1)';
export const IN_OUT = 'cubic-bezier(.4, 0, .2, 1)';

export const reduce = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const done = (anim: Animation | null | undefined): Promise<void> =>
  anim ? anim.finished.then(() => undefined).catch(() => undefined) : Promise.resolve();

/** 横向错误抖动：x: [-6, 6, -4, 4, 0]。 */
export function shake(el: Element | null | undefined, amp = 6, duration = 300): Promise<void> {
  if (!el || reduce()) return Promise.resolve();
  return done(el.animate(
    [
      { translate: '0 0' },
      { translate: `${-amp}px 0` },
      { translate: `${amp}px 0` },
      { translate: `${-amp * 0.66}px 0` },
      { translate: `${amp * 0.66}px 0` },
      { translate: '0 0' },
    ],
    { duration, easing: 'ease-out' },
  ));
}

/** 弹簧缩放弹入（scale: 0.9 → 1）。 */
export function pop(el: Element | null | undefined, { from = 0.9, duration = 260, fade = true } = {}): Promise<void> {
  if (!el || reduce()) return Promise.resolve();
  const start: Keyframe = { scale: String(from) };
  if (fade) start.opacity = 0;
  return done(el.animate([start, { scale: '1', opacity: 1 }], { duration, easing: SPRING }));
}

/** 方向滑入淡入（x: ±16 → 0）。 */
export function slideIn(
  el: Element | null | undefined,
  dir = 1,
  { distance = 16, duration = 240, axis = 'x' as 'x' | 'y' } = {},
): Promise<void> {
  if (!el || reduce()) return Promise.resolve();
  const offset = axis === 'x' ? `${dir * distance}px 0` : `0 ${dir * distance}px`;
  return done(el.animate([{ translate: offset, opacity: 0 }, { translate: '0 0', opacity: 1 }], { duration, easing: OUT }));
}

/** 背景闪烁提示（新完成的行等）。 */
export function flash(el: Element | null | undefined, color = '#e9e6df', duration = 300): Promise<void> {
  if (!el || reduce()) return Promise.resolve();
  return done(el.animate([{ backgroundColor: color }, { backgroundColor: 'transparent' }], { duration, easing: 'ease-out' }));
}

/** 高度收拢（列表删除）：opacity 0 + height 0 + scale .96。 */
export function collapse(el: Element | null | undefined, duration = 220): Promise<void> {
  if (!el) return Promise.resolve();
  if (reduce()) {
    (el as HTMLElement).style.display = 'none';
    return Promise.resolve();
  }
  const h = el.getBoundingClientRect().height;
  (el as HTMLElement).style.overflow = 'hidden';
  return done(el.animate(
    [
      { height: `${h}px`, opacity: 1, scale: '1' },
      { height: '0px', opacity: 0, scale: '.96', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px' },
    ],
    { duration, easing: IN_OUT, fill: 'forwards' },
  ));
}

/** 高度展开（列表插入 / 撤销恢复）。 */
export function expand(el: Element | null | undefined, { delay = 0, duration = 260 } = {}): Promise<void> {
  if (!el || reduce()) return Promise.resolve();
  const h = el.getBoundingClientRect().height;
  return done(el.animate(
    [
      { height: '0px', opacity: 0, scale: '.96', overflow: 'hidden' },
      { height: `${h}px`, opacity: 1, scale: '1', overflow: 'hidden' },
    ],
    { duration, delay, easing: SPRING, fill: 'backwards' },
  ));
}

/** 平滑高度开合（手风琴 / 资料来源）：open=true 展开，false 收拢。 */
export function accordion(el: HTMLElement | null | undefined, open: boolean, duration = 240): Promise<void> {
  if (!el) return Promise.resolve();
  if (reduce()) {
    el.hidden = !open;
    return Promise.resolve();
  }
  el.getAnimations().forEach((anim) => anim.cancel());
  if (open) {
    el.hidden = false;
    const h = el.scrollHeight;
    return done(el.animate(
      [{ height: '0px', opacity: 0, overflow: 'hidden' }, { height: `${h}px`, opacity: 1, overflow: 'hidden' }],
      { duration, easing: OUT },
    ));
  }
  const h = el.getBoundingClientRect().height;
  const anim = el.animate(
    [{ height: `${h}px`, opacity: 1, overflow: 'hidden' }, { height: '0px', opacity: 0, overflow: 'hidden' }],
    { duration: Math.round(duration * 0.85), easing: IN_OUT },
  );
  return done(anim).then(() => { el.hidden = true; });
}

/** 内容替换并平滑过渡宽度（按钮状态：开始 → 处理中… → 完成）。 */
export function morph(el: HTMLElement | null | undefined, html: string, cls = ''): Promise<void> {
  if (!el) return Promise.resolve();
  const before = el.getBoundingClientRect().width;
  el.className = el.className.replace(/\bis-(busy|done|error)\b/g, '').trim();
  if (cls) el.classList.add(cls);
  el.innerHTML = html;
  if (reduce()) return Promise.resolve();
  const after = el.getBoundingClientRect().width;
  return done(el.animate(
    [{ width: `${before}px`, opacity: 0.55 }, { width: `${after}px`, opacity: 1 }],
    { duration: 220, easing: SPRING },
  ));
}

/** 沿二次贝塞尔弧线飞行（文件拖入对话）。 */
export function fly(
  fromRect: DOMRect | null | undefined,
  toRect: DOMRect | null | undefined,
  label: string,
  { duration = 340 } = {},
): Promise<void> {
  if (reduce() || !fromRect || !toRect) return Promise.resolve();
  const ghost = document.createElement('div');
  ghost.className = 'fx-fly';
  ghost.textContent = label;
  document.body.appendChild(ghost);
  const gw = ghost.offsetWidth;
  const gh = ghost.offsetHeight;
  const sx = fromRect.left + fromRect.width / 2 - gw / 2;
  const sy = fromRect.top + fromRect.height / 2 - gh / 2;
  const ex = toRect.left + Math.min(toRect.width / 2, 120) - gw / 2;
  const ey = toRect.top + toRect.height / 2 - gh / 2;
  const cx = (sx + ex) / 2;
  const cy = Math.min(sy, ey) - Math.max(60, Math.abs(ex - sx) * 0.22);
  const frames: Keyframe[] = [];
  const steps = 10;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = (1 - t) * (1 - t) * sx + 2 * (1 - t) * t * cx + t * t * ex;
    const y = (1 - t) * (1 - t) * sy + 2 * (1 - t) * t * cy + t * t * ey;
    frames.push({
      transform: `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) rotate(${((1 - t) * -6).toFixed(2)}deg) scale(${(1 - t * 0.22).toFixed(3)})`,
      opacity: t > 0.85 ? 1 - ((t - 0.85) / 0.15) * 0.6 : 1,
      offset: t,
    });
  }
  const anim = ghost.animate(frames, { duration, easing: 'cubic-bezier(.45, .05, .35, 1)', fill: 'forwards' });
  return done(anim).then(() => ghost.remove());
}

// ---------- 老虎机式滚轮数字 ----------
const CELL = 1.1; // em

/** 滚轮数字的容器标记（由 rollTo 填充）。 */
export const rollHtml = () => '<span class="fx-roll" aria-hidden="true"></span>';

/**
 * 每位数字是一条 0–9×2 的竖向数字带，从 from 滚到 to。
 * 支持一位小数（进度百分比可能带 .5），小数点作为静态格子渲染。
 */
export function rollTo(box: HTMLElement | null | undefined, from: number, to: number, { duration = 500 } = {}): void {
  if (!box) return;
  const target = Math.max(0, Math.round(to * 10) / 10);
  const origin = Math.max(0, Math.round(from * 10) / 10);
  const toStr = String(target);
  const fromStr = String(origin);
  const [toIntRaw, toDecRaw = ''] = toStr.split('.');
  const [fromIntRaw, fromDecRaw = ''] = fromStr.split('.');
  const decLen = Math.max(toDecRaw.length, fromDecRaw.length);
  const intLen = Math.max(toIntRaw.length, fromIntRaw.length);
  const toPad = toIntRaw.padStart(intLen, '0') + (decLen ? '.' + toDecRaw.padEnd(decLen, '0') : '');
  const fromPad = fromIntRaw.padStart(intLen, '0') + (decLen ? '.' + fromDecRaw.padEnd(decLen, '0') : '');
  const up = target >= origin;
  const strip = Array.from({ length: 20 }, (_, i) => `<span>${i % 10}</span>`).join('');
  const cells = [...toPad].map((ch) => ch === '.'
    ? '<span class="fx-roll-dot" aria-hidden="true">.</span>'
    : `<span class="fx-roll-col"><span class="fx-roll-strip">${strip}</span></span>`);
  box.innerHTML = cells.join('');
  const cols = [...box.querySelectorAll<HTMLElement>('.fx-roll-col')];
  const instant = reduce() || origin === target;
  let digit = 0;
  [...toPad].forEach((ch, i) => {
    if (ch === '.') return;
    const col = cols[digit];
    digit += 1;
    if (!col) return;
    const fd = Number(fromPad[i]);
    const td = Number(ch);
    const fromLead = i < intLen - fromIntRaw.length;
    const toLead = i < intLen - toIntRaw.length;
    const changed = fromPad.slice(0, i + 1) !== toPad.slice(0, i + 1);
    let start: number;
    let end: number;
    if (up) {
      start = fd;
      end = td > fd ? td : changed ? td + 10 : td;
    } else {
      start = fd + 10;
      end = td < fd ? td + 10 : changed ? td : td + 10;
    }
    const stripEl = col.firstElementChild as HTMLElement | null;
    if (!stripEl) return;
    const endY = `translateY(${(-end * CELL).toFixed(3)}em)`;
    if (instant) {
      stripEl.style.transform = endY;
      if (toLead) col.classList.add('is-lead');
      return;
    }
    const dur = Math.max(260, duration - (cols.length - 1 - digit) * 60);
    stripEl.animate(
      [{ transform: `translateY(${(-start * CELL).toFixed(3)}em)` }, { transform: endY }],
      { duration: dur, easing: 'cubic-bezier(.2, .9, .25, 1.06)', fill: 'forwards' },
    );
    if (fromLead !== toLead) {
      col.animate(
        fromLead
          ? [{ maxWidth: '0em', opacity: 0 }, { maxWidth: '.75em', opacity: 1 }]
          : [{ maxWidth: '.75em', opacity: 1 }, { maxWidth: '0em', opacity: 0 }],
        { duration: Math.min(dur, 300), easing: OUT, fill: 'forwards' },
      );
    } else if (toLead) {
      col.classList.add('is-lead');
    }
  });
  box.parentElement?.setAttribute('aria-label', target % 1 === 0 ? `${target}%` : `${target.toFixed(1)}%`);
}

// ---------- 字符级 diff（LCS） ----------
export interface DiffSeg { type: 'same' | 'del' | 'add'; text: string }

export function diff(a: string, b: string): DiffSeg[] {
  if (a === b) return [{ type: 'same', text: a }];
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;
  const head = a.slice(0, pre);
  const tail = a.slice(a.length - suf);
  const x = a.slice(pre, a.length - suf);
  const y = b.slice(pre, b.length - suf);
  const out: DiffSeg[] = [];
  if (head) out.push({ type: 'same', text: head });
  if (x.length * y.length > 360000) {
    if (x) out.push({ type: 'del', text: x });
    if (y) out.push({ type: 'add', text: y });
  } else {
    const m = x.length;
    const n = y.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1)
      for (let j = n - 1; j >= 0; j -= 1)
        dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    const push = (type: DiffSeg['type'], ch: string) => {
      const last = out[out.length - 1];
      if (last && last.type === type) last.text += ch;
      else out.push({ type, text: ch });
    };
    while (i < m && j < n) {
      if (x[i] === y[j]) { push('same', x[i]); i += 1; j += 1; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { push('del', x[i]); i += 1; }
      else { push('add', y[j]); j += 1; }
    }
    while (i < m) { push('del', x[i]); i += 1; }
    while (j < n) { push('add', y[j]); j += 1; }
  }
  if (tail) {
    const last = out[out.length - 1];
    if (last && last.type === 'same') last.text += tail;
    else out.push({ type: 'same', text: tail });
  }
  return out;
}
