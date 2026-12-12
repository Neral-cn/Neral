/**
 * 六辐 Neral 加载标志（与 Neral 官方加载动画交付包一致）：
 * 中心圆点固定，六条圆头射线顺时针旋转并按 1/6 周期错峰忽暗忽明。
 * 动画只由 CSS 驱动；减少动效时 html[data-neral-motion="reduce"] 直接呈现静态标志。
 * 组件本身只作视觉标记，旁边的可见文字承担 role="status" 语义，避免重复播报。
 */
export function NeralLoader({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={`neral-loader sz-${size}`} aria-hidden="true">
      <svg viewBox="0 0 220 220" aria-hidden="true" focusable="false">
        <g transform="translate(110 110)">
          <g className="nl-rays">
            {[0, 60, 120, 180, 240, 300].map((angle) => (
              <line key={angle} className="nl-ray" x1="0" y1="-33" x2="0" y2="-84" transform={`rotate(${angle})`} />
            ))}
          </g>
          <circle className="nl-core" cx="0" cy="0" r="14" />
        </g>
      </svg>
    </span>
  );
}
