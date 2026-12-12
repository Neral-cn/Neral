import type { CSSProperties } from 'react';
import './neral-loader.css';

const RAY_ANGLES = [0, 60, 120, 180, 240, 300];

/** 供命令式动画（fx.morph）替换按钮内容的 HTML 版本。 */
export function loaderHtml({
  size = 'sm',
  mode = 'breathe',
  slow = true,
  label = '正在加载…',
}: { size?: 'sm' | 'md' | 'lg'; mode?: 'flicker' | 'chase' | 'breathe'; slow?: boolean; label?: string } = {}) {
  const cls = ['neral-loader', `sz-${size}`, mode === 'flicker' ? '' : `mode-${mode}`].filter(Boolean).join(' ');
  const style = `--nl-spin-dur:${slow ? '7.2s' : '4.8s'};--nl-wave-dur:${slow ? '1.8s' : '1.2s'}`;
  const rays = RAY_ANGLES.map((angle) => `<line class="nl-ray" x1="0" y1="-33" x2="0" y2="-84" transform="rotate(${angle})"/>`).join('');
  return `<span class="${cls}" role="status" aria-label="${label}" style="${style}"><svg viewBox="0 0 220 220" aria-hidden="true"><g transform="translate(110 110)"><g class="nl-rays">${rays}</g><circle class="nl-core" cx="0" cy="0" r="14"/></g></svg></span>`;
}

/**
 * Neral 图标加载动画（移植自《Neral-Loader-Animation》交付包）。
 * 默认采用交付预览中选择的模式：交替呼吸旋转（breathe）+ 舒缓节奏 + 按钮内联尺寸。
 */
export function NeralLoader({
  size = 'sm',
  mode = 'breathe',
  slow = true,
  label = '正在加载…',
  className = '',
}: {
  size?: 'sm' | 'md' | 'lg';
  mode?: 'flicker' | 'chase' | 'breathe';
  slow?: boolean;
  label?: string;
  className?: string;
}) {
  const cls = ['neral-loader', size ? `sz-${size}` : '', mode === 'flicker' ? '' : `mode-${mode}`, className].filter(Boolean).join(' ');
  const style = {
    '--nl-spin-dur': slow ? '7.2s' : '4.8s',
    '--nl-wave-dur': slow ? '1.8s' : '1.2s',
  } as CSSProperties;
  return (
    <span className={cls} role="status" aria-label={label} style={style}>
      <svg viewBox="0 0 220 220" aria-hidden="true">
        <g transform="translate(110 110)">
          <g className="nl-rays">
            {RAY_ANGLES.map((angle) => (
              <line key={angle} className="nl-ray" x1="0" y1="-33" x2="0" y2="-84" transform={`rotate(${angle})`} />
            ))}
          </g>
          <circle className="nl-core" cx="0" cy="0" r="14" />
        </g>
      </svg>
    </span>
  );
}
