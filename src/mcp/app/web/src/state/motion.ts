/**
 * Neral 动效偏好：用户是否主动开启「减少动画效果」优先，否则跟随系统
 * prefers-reduced-motion。CSS 只认 html[data-neral-motion] 这一份有效设置，
 * JS 动效读取同一个值，避免两套判断不一致。
 */
const MOTION_KEY = 'neral.motion.reduce';

function readOverride(): boolean | null {
  try {
    const stored = localStorage.getItem(MOTION_KEY);
    if (stored === 'true') return true;
    if (stored === 'false') return false;
  } catch {
    // 浏览器阻止存储时按「跟随系统」处理。
  }
  return null;
}

const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
let override = readOverride();
let reduced = override ?? Boolean(query?.matches);
let started = false;
const listeners = new Set<() => void>();

function effective() {
  return override ?? Boolean(query?.matches);
}

function apply() {
  const next = effective();
  if (typeof document !== 'undefined') document.documentElement.dataset.neralMotion = next ? 'reduce' : 'full';
  if (started && next === reduced) return;
  reduced = next;
  started = true;
  for (const listener of listeners) listener();
}

/** 在 React 首次渲染前调用：先把有效设置写到根元素，避免先动后停的闪烁。 */
export function initMotion() {
  apply();
  if (!query) return;
  // 未手动设置时，系统开关实时改变 Neral 的动效；手动覆盖后该监听不会改变结果。
  query.addEventListener('change', apply);
}

export function motionReduced() {
  return reduced;
}

export function setMotionOverride(value: boolean) {
  override = value;
  try {
    localStorage.setItem(MOTION_KEY, value ? 'true' : 'false');
  } catch {
    // 存储不可用时本次会话仍然生效。
  }
  apply();
}

export function subscribeMotion(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
