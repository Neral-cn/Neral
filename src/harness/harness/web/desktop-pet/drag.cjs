// 桌宠拖拽控制器（纯逻辑，供 main.cjs 接线与 drag.test.cjs 单测）。
//
// 修复「移动后按住不放窗口自己下滑」：
// - 唯一坐标源：系统光标 DIP 位置（getCursorPoint 注入）。绝不使用渲染层
//   传来的坐标——两个坐标空间在分数缩放下舍入不一致，窗口移动会产生新的
//   pointermove，用渲染层坐标持续 setPosition 会形成正反馈漂移。
// - 固定锚点：begin 时记录光标相对窗口左上角的偏移，此后不再重算；
//   目标位置 = 光标 - 锚点，窗口自身的移动不影响计算。
// - 静止去重：目标位置与上次相同时不调用 setWindowPosition，
//   切断「移动窗口 → 合成 pointermove → 再移动」的回馈环。
'use strict';

function createDragController({ getCursorPoint, getWindowPosition, setWindowPosition, persist }) {
  if (typeof getCursorPoint !== 'function' || typeof getWindowPosition !== 'function' ||
      typeof setWindowPosition !== 'function') throw new TypeError('drag: coordinate hooks required');

  let offset = null;      // 固定锚点：begin 时光标相对窗口左上角的 DIP 偏移。
  let lastTarget = null;  // 上次 setPosition 的目标；静止时据此跳过重复移动。

  const isActive = () => offset !== null;

  function begin() {
    const point = getCursorPoint();
    const [x, y] = getWindowPosition();
    offset = { x: point.x - x, y: point.y - y };
    lastTarget = { x, y };
    return true;
  }

  // moveTo：把窗口移到「光标 - 锚点」。忽略一切调用方坐标参数。
  function moveTo() {
    if (!isActive()) return false;
    const point = getCursorPoint();
    const target = {
      x: Math.round(point.x - offset.x),
      y: Math.round(point.y - offset.y),
    };
    if (lastTarget && target.x === lastTarget.x && target.y === lastTarget.y) return true;
    setWindowPosition(target.x, target.y);
    lastTarget = target;
    return true;
  }

  // end：可靠停止。stray moveTo 不再生效；persist 记住落点。
  function end() {
    if (!isActive()) return false;
    offset = null;
    lastTarget = null;
    if (typeof persist === 'function') persist();
    return true;
  }

  return { begin, moveTo, end, isActive };
}

module.exports = { createDragController };
