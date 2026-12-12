import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { Member } from '../../api/types';
import { deriveSchedule } from '../../lib/format';
import { navigate } from '../../router';
import { useProject } from '../../state/project';
import { useSession } from '../../state/session';
import { shake, reduce } from '../../lib/fx';
import {
  TG_CARD_H, TG_CARD_W, TG_MAX_ZOOM, TG_MIN_ZOOM, TG_STATUS_LABEL, clamp, tgBuildNodes, tgChainFor,
  tgComputeTopology, tgFitTransform, tgInputOffsetY, type TgEdge, type TgTransform,
} from './layout';
import './task-graph.css';

interface Hint { id: string; text: string }
interface DragState {
  kind: 'pan' | 'node';
  pointerId: number;
  startX: number;
  startY: number;
  origX: number;
  origY: number;
  nodeId?: string;
  moved: boolean;
}

/**
 * 任务进度图 · 科技树（独立模块）。
 * 从交付包的 .wb-tech-stage 实现移植：透明纸张底、层级卡片、贝塞尔依赖线、
 * 拖拽平移/缩放/卡片调排布、上下游链路高亮、卡点抖动提示、四面聚拢入场。
 */
export function TaskGraph({ open, onClose, inline = false }: { open: boolean; onClose: () => void; inline?: boolean }) {
  const { data } = useProject();
  const { profile } = useSession();
  const projectId = data!.project.id;
  const [shown, setShown] = useState(open || inline);
  const [entering, setEntering] = useState(false);
  const [closing, setClosing] = useState(false);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [transform, setTransform] = useState<TgTransform | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [hint, setHint] = useState<Hint | null>(null);
  const stage = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<DragState | null>(null);
  const hintTimer = useRef<number | undefined>(undefined);
  const enterTimer = useRef<number | undefined>(undefined);

  const tasks = data!.tasks;
  const members: Member[] = data!.members;
  const percent = data!.progress.percent ?? 0;
  const schedule = useMemo(
    () => deriveSchedule(tasks, members, data!.project.created_at, profile?.user_id ?? ''),
    [tasks, members, data!.project.created_at, profile?.user_id],
  );

  // 卡点：显式阻塞，或推算排期后超期 / 依赖环。
  const blockedIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of schedule) {
      if (item.task.state === 'blocked' || ((item.overdue || item.hasCycle) && !['accepted', 'in_review'].includes(item.task.state))) {
        set.add(item.task.id);
      }
    }
    return set;
  }, [schedule]);

  const topology = useMemo(() => tgComputeTopology(tasks), [tasks]);
  const { nodes, edges } = useMemo(
    () => tgBuildNodes(topology, { positions, members, blockedIds }),
    [topology, positions, members, blockedIds],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const doneCount = nodes.filter((node) => node.state === 'done').length;
  const chain = useMemo(() => tgChainFor(topology.parents, topology.children, pinnedId ?? hoverId), [topology, pinnedId, hoverId]);

  const measure = useCallback(() => {
    const rect = viewport.current?.getBoundingClientRect();
    return rect ? { width: rect.width, height: rect.height } : null;
  }, []);

  const fit = useCallback(() => {
    setTransform(tgFitTransform(nodes, measure()));
  }, [nodes, measure]);

  // 打开 / 关闭：打开时画布 0.12s 淡入，工具栏、卡片、连线、图例从四周聚拢。
  // 内嵌在计划树页面时常驻显示，不播展开 / 收拢。
  useEffect(() => {
    window.clearTimeout(enterTimer.current);
    if (inline) {
      setShown(true);
      setClosing(false);
      return;
    }
    if (open) {
      setShown(true);
      setClosing(false);
      setEntering(true);
      enterTimer.current = window.setTimeout(() => setEntering(false), 560);
      requestAnimationFrame(() => {
        setTransform((current) => current ?? tgFitTransform(nodes, measure()));
      });
      return () => window.clearTimeout(enterTimer.current);
    }
    if (!shown) return;
    if (reduce()) {
      setShown(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setClosing(false);
      setShown(false);
    }, 160);
    return () => window.clearTimeout(timer);
  }, [open, inline]); // eslint-disable-line react-hooks/exhaustive-deps

  // 数据刷新（任务状态变化）时保持当前视口，只重算连线。
  useEffect(() => {
    if (!shown) return;
    setTransform((current) => current ?? tgFitTransform(nodes, measure()));
  }, [nodes, shown, measure]);

  useEffect(() => {
    if (!shown) return;
    const element = viewport.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!open) return;
      setTransform(tgFitTransform(nodes, measure()));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown, open, nodes, measure]);

  useEffect(() => {
    if (!shown || inline) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [shown, inline, onClose]);

  // 滚轮缩放需阻止页面滚动，使用原生监听。
  useEffect(() => {
    const element = viewport.current;
    if (!shown || !element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.target || !(event.target as Element).closest('.tg-viewport')) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      setTransform((prev) => {
        if (!prev) return prev;
        const factor = event.deltaY < 0 ? 1.1 : 0.91;
        const nextScale = clamp(Number((prev.scale * factor).toFixed(3)), TG_MIN_ZOOM, TG_MAX_ZOOM);
        const ratio = nextScale / prev.scale;
        return { x: Math.round(mx - (mx - prev.x) * ratio), y: Math.round(my - (my - prev.y) * ratio), scale: nextScale };
      });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [shown]);

  useEffect(() => () => {
    window.clearTimeout(hintTimer.current);
    window.clearTimeout(enterTimer.current);
  }, []);

  const zoomBy = (delta: number) => {
    const rect = measure();
    if (!rect) return;
    setTransform((prev) => {
      if (!prev) return prev;
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const nextScale = clamp(Number((prev.scale + delta).toFixed(2)), TG_MIN_ZOOM, TG_MAX_ZOOM);
      const ratio = nextScale / prev.scale;
      return { x: Math.round(cx - (cx - prev.x) * ratio), y: Math.round(cy - (cy - prev.y) * ratio), scale: nextScale };
    });
  };

  const tapBlocked = async (nodeId: string, nodeEl: HTMLElement | null) => {
    const node = nodeMap.get(nodeId);
    if (!node || !(node.blocked || node.state === 'waiting')) return;
    const pending = node.inIds
      .map((depId) => data!.tasks.find((task) => task.id === depId))
      .filter((task): task is NonNullable<typeof task> => Boolean(task) && task!.state !== 'accepted')
      .map((task) => `「${task.title}」`);
    const text = pending.length ? `需先完成：${pending.join('、')}` : '已超期，请尽快处理或调整排期';
    window.clearTimeout(hintTimer.current);
    setHint({ id: nodeId, text });
    const inner = nodeEl?.querySelector('.tg-node-inner');
    void shake(inner);
    hintTimer.current = window.setTimeout(() => setHint((current) => (current?.id === nodeId ? null : current)), 1800);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element;
    if (target.closest('button')) return;
    const nodeEl = target.closest<HTMLElement>('.tg-node');
    event.currentTarget.setPointerCapture(event.pointerId);
    if (nodeEl) {
      const node = nodeMap.get(nodeEl.dataset.tgNode ?? '');
      if (!node) return;
      nodeEl.classList.add('is-dragging');
      drag.current = {
        kind: 'node', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
        origX: node.x, origY: node.y, nodeId: node.id, moved: false,
      };
      return;
    }
    if (!transform) return;
    event.currentTarget.classList.add('is-panning');
    drag.current = {
      kind: 'pan', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      origX: transform.x, origY: transform.y, moved: false,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (Math.hypot(dx, dy) > 3) state.moved = true;
    if (state.kind === 'pan') {
      setTransform((prev) => (prev ? { ...prev, x: Math.round(state.origX + dx), y: Math.round(state.origY + dy) } : prev));
    } else if (state.nodeId) {
      const scale = transform?.scale || 1;
      setPositions((prev) => ({ ...prev, [state.nodeId!]: { x: Math.round(state.origX + dx / scale), y: Math.round(state.origY + dy / scale) } }));
    }
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const viewportEl = event.currentTarget;
    viewportEl.querySelectorAll('.tg-node.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
    viewportEl.classList.remove('is-panning');
    if (viewportEl.hasPointerCapture(event.pointerId)) viewportEl.releasePointerCapture(event.pointerId);
    if (state.kind === 'node' && !state.moved && state.nodeId) {
      const nodeEl = viewportEl.querySelector<HTMLElement>(`.tg-node[data-tg-node="${CSS.escape(state.nodeId)}"]`);
      void tapBlocked(state.nodeId, nodeEl);
    }
    drag.current = null;
  };

  // 四面聚拢：每张卡片从「画布中心 → 卡片」的延长方向飞回自己的位置。
  const offsets = useMemo(() => {
    const bounds = nodes.reduce((acc, node) => ({
      minX: Math.min(acc.minX, node.x), maxX: Math.max(acc.maxX, node.x + TG_CARD_W),
      minY: Math.min(acc.minY, node.y), maxY: Math.max(acc.maxY, node.y + TG_CARD_H),
    }), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerY = (bounds.minY + bounds.maxY) / 2;
    const fallback = [[-1, -0.6], [1, -0.6], [-1, 0.6], [1, 0.6], [0, -1], [0, 1]];
    return new Map(nodes.map((node, index) => {
      let vx = node.x + TG_CARD_W / 2 - centerX;
      let vy = node.y + TG_CARD_H / 2 - centerY;
      let len = Math.hypot(vx, vy);
      if (len < 8) {
        [vx, vy] = fallback[index % fallback.length];
        len = Math.hypot(vx, vy);
      }
      return [node.id, [Math.round((vx / len) * 90), Math.round((vy / len) * 70)]];
    }));
  }, [nodes]);

  const wire = (edge: TgEdge, index: number) => {
    const active = Boolean(chain && chain.has(edge.sourceId) && chain.has(edge.targetId));
    const dim = Boolean(chain && !active);
    const delay = 180 + edge.sourceLevel * 25 + index * 15;
    return (
      <g key={edge.key} className={`tg-wire-group tone-${edge.tone}${active ? ' is-active' : ''}${dim ? ' is-dim' : ''}`} style={{ '--wire-delay': `${delay}ms` } as CSSProperties}>
        <path className="tg-wire" d={edge.path} pathLength={1} />
        <path className="tg-wire-arrow" d={edge.arrowPath} />
      </g>
    );
  };

  return (
    <section
      ref={stage}
      className={`wb-tech-stage${inline ? ' is-inline' : ''}${entering ? ' is-entering' : ''}${closing ? ' is-closing' : ''}${open && shown && !closing && !inline ? ' is-opening' : ''}`}
      aria-label="任务进度图 · 科技树"
      hidden={!shown}
    >
      <header className="tg-head">
        <div className="tg-head-left">
          <div className="tg-title-wrap"><h2>任务进度图 · 科技树</h2></div>
          <span className="tg-badge-summary">已验收 {doneCount} / {nodes.length} · {percent}%</span>
          <button type="button" className="tg-pin-clear" hidden={!pinnedId} onClick={() => setPinnedId(null)}>取消链路高亮</button>
        </div>
        <div className="tg-actions">
          <div className="tg-zoom-group" role="group" aria-label="画布缩放">
            <button type="button" onClick={() => zoomBy(-0.15)} aria-label="缩小">−</button>
            <button type="button" className="tg-zoom-readout" aria-label="适配画布" title="适配画布" onClick={fit}>{Math.round((transform?.scale ?? 1) * 100)}%</button>
            <button type="button" onClick={() => zoomBy(0.15)} aria-label="放大">+</button>
          </div>
          <button type="button" className="tg-tool-btn" onClick={fit}>适配视图</button>
          <button type="button" className="tg-tool-btn" onClick={() => { setPositions({}); setPinnedId(null); fit(); }}>重置排布</button>
          {inline ? null : <button type="button" className="tg-close-btn" onClick={onClose} aria-label="关闭科技树">×</button>}
        </div>
      </header>
      <div
        ref={viewport}
        className="tg-viewport"
        role="region"
        aria-label="任务依赖科技树画布"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerOver={(event) => {
          if (drag.current) return;
          const nodeEl = (event.target as Element).closest<HTMLElement>('.tg-node');
          const next = nodeEl?.dataset.tgNode ?? null;
          if (next !== hoverId) setHoverId(next);
        }}
        onPointerLeave={() => { if (!drag.current) setHoverId(null); }}
      >
        <div className="tg-world" style={{ transform: `translate3d(${transform?.x ?? 0}px, ${transform?.y ?? 0}px, 0) scale(${transform?.scale ?? 1})` }}>
          <svg className="tg-wires" aria-hidden="true">{edges.map(wire)}</svg>
          {nodes.map((node, index) => {
            const [dx, dy] = offsets.get(node.id) ?? [0, 0];
            const delay = 20 + (index % 6) * 22;
            const active = Boolean(chain && chain.has(node.id));
            const dim = Boolean(chain && !chain.has(node.id));
            const statusClass = node.blocked ? 's-blocked' : `s-${node.state}`;
            const statusText = node.blocked ? '卡点' : TG_STATUS_LABEL[node.state];
            return (
              <article
                key={node.id}
                className={`tg-node tone-${node.tone}${node.id === pinnedId ? ' is-pinned' : ''}${active ? ' is-active' : ''}${dim ? ' is-dim' : ''}`}
                data-tg-node={node.id}
                data-state={node.blocked ? 'blocked' : node.state}
                style={{ left: node.x, top: node.y, '--node-delay': `${delay}ms`, '--dx': `${dx}px`, '--dy': `${dy}px` } as CSSProperties}
              >
                <div className="tg-node-inner">
                  {node.inIds.length
                    ? node.inOffsets.map((y, portIndex) => <span key={portIndex} className="tg-port is-in" style={{ top: y }} />)
                    : <span className="tg-port is-in is-empty" style={{ top: tgInputOffsetY(0, 1) }} />}
                  <span className={`tg-port is-out${node.outIds.length ? '' : ' is-empty'}`} style={{ top: 44 }} />
                  <header className="tg-node-head">
                    <button
                      type="button"
                      className="tg-node-title"
                      title={node.task.title}
                      onClick={() => { onClose(); navigate(`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(node.id)}`); }}
                    >{node.task.title}</button>
                    <button
                      type="button"
                      className={`tg-chain-btn${node.id === pinnedId ? ' is-on' : ''}`}
                      title="高亮上下游链路"
                      aria-label="高亮上下游链路"
                      aria-pressed={node.id === pinnedId}
                      onClick={() => setPinnedId((current) => (current === node.id ? null : node.id))}
                    >◎</button>
                  </header>
                  <div className="tg-node-body">
                    <div className="tg-row">
                      <span className="tg-port-label">{node.inIds.length ? `前置 ${node.inIds.length}` : '起始'}</span>
                      <span className="tg-port-label is-right">{node.outIds.length ? `下游 ${node.outIds.length}` : '终点'}</span>
                    </div>
                    <div className="tg-row">
                      <span className="tg-owner">{node.ownerName}</span>
                      <span className={`tg-status ${statusClass}`}>{statusText}</span>
                    </div>
                    <div className="tg-row">
                      <span className="tg-meta">{node.points}点 · {node.hours}h</span>
                      <span className="tg-prio">{node.prio}</span>
                    </div>
                  </div>
                  {hint?.id === node.id ? <span className="tg-hint" role="status">{hint.text}</span> : null}
                </div>
              </article>
            );
          })}
          {!nodes.length ? <p className="wb-empty" style={{ padding: 48 }}>暂无任务</p> : null}
        </div>
        <div className="tg-footer-hint" aria-hidden="true">
          <span className="tg-legend-dot"><i style={{ '--dot': '#586c57' } as CSSProperties} />已验收</span>
          <span className="tg-legend-dot"><i style={{ '--dot': '#776547' } as CSSProperties} />执行中</span>
          <span className="tg-legend-dot"><i style={{ '--dot': '#456078' } as CSSProperties} />可领取 / 等待前置</span>
          <span>拖拽画布平移 · 滚轮缩放 · 拖拽卡片调排布 · 点 ◎ 聚焦链路</span>
        </div>
      </div>
    </section>
  );
}
