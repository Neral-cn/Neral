import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent, ReactNode } from 'react';
import type { Task } from '../api/types';
import type { ScheduleItem } from '../lib/format';
import { isTaskComplete, taskStatusLabel } from '../lib/format';
import { planRevisionPrompt } from '../lib/projectSetup';
import { GRAPH_CARD_FONT, GRAPH_ROW_FONT, textWidth } from '../lib/shortTitle';
import type { ShortTitle } from '../lib/shortTitle';
import { Link } from '../router';
import { useSettings, useT } from '../state/settings';
import { PromptOutput } from './McpSetup';
import { Button, Dialog, FormFoot } from './ui';
import '../styles/task-graph.css';

const CARD_W = 216;
const CARD_H = 86;
const GAP_X = 84;
const GAP_Y = 26;
const PAD = 24;
const TOP = 14;
const ARROW = 5;
const LANE = 9;
const MAX_LANES = 12;
const GROUP_HEAD = 30;
const GROUP_ROW = 30;
const GROUP_PAD = 8;
const GROUP_FOLDED = 66;
const GROUP_W = 172;
const GROUP_GAP = 44;
const MIN_ZOOM = 5;
const MAX_ZOOM = 160;
/** 节点数超过这个值时默认给出分层总览；更小的图直接画任务卡。 */
const OVERVIEW_FROM = 24;
/** 只有小图做逐节点/逐路径入场；更大的图只用面板级合成动画，避免上百个动画同时跑。 */
const ANIMATE_MAX = 24;

type Structure = {
  items: ScheduleItem[];
  byId: Map<string, ScheduleItem>;
  parents: Map<string, string[]>;
  children: Map<string, string[]>;
  columns: string[][];
  levelOf: Map<string, number>;
  unresolved: number;
  count: number;
};

type Placed = { id: string; item: ScheduleItem; level: number; row: number; x: number; y: number };
type Anchor = { key: string; cx: number; cy: number };
type Span = { from: string; to: string; fromLevel: number; toLevel: number; fromX: number; fromY: number; toX: number; toY: number };
type Wire = Span & { key: string; path: string };

/** 只取真实存在的依赖：自引用、已删除的任务和重复项都不参与布局。 */
function relations(items: ScheduleItem[]) {
  const byId = new Map(items.map((item) => [item.task.id, item]));
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const { task } of items) children.set(task.id, []);
  for (const { task } of items) {
    const list = [...new Set(task.depends_on ?? [])].filter((id) => id !== task.id && byId.has(id));
    parents.set(task.id, list);
    for (const id of list) children.get(id)!.push(task.id);
  }
  return { byId, parents, children };
}

/** 最长路径分层；成环的节点进不了队列，单独落到最后一列。 */
function structureOf(items: ScheduleItem[]): Structure {
  const { byId, parents, children } = relations(items);
  const ids = items.map(({ task }) => task.id);
  const remaining = new Map(ids.map((id) => [id, parents.get(id)!.length]));
  const level = new Map(ids.map((id) => [id, 0]));
  const queue = ids.filter((id) => remaining.get(id) === 0);
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index];
    for (const child of children.get(parent)!) {
      level.set(child, Math.max(level.get(child)!, level.get(parent)! + 1));
      const waiting = remaining.get(child)! - 1;
      remaining.set(child, waiting);
      if (!waiting) queue.push(child);
    }
  }
  const placed = new Set(queue);
  const unresolved = ids.filter((id) => !placed.has(id));
  if (unresolved.length) {
    const last = Math.max(0, ...level.values()) + 1;
    for (const id of unresolved) level.set(id, last);
  }
  const columns: string[][] = [];
  for (const id of ids) (columns[level.get(id)!] ??= []).push(id);

  // 重心法来回扫几遍压低交叉；并列时回到原始顺序，布局因此稳定可复现。
  const seed = new Map(ids.map((id, index) => [id, index]));
  const order = new Map<string, number>();
  const place = (column: string[]) => column.forEach((id, index) => order.set(id, index));
  columns.forEach(place);
  const barycenter = (id: string, side: Map<string, string[]>) => {
    const rows = side.get(id)!.flatMap((other) => (order.has(other) ? [order.get(other)!] : []));
    return rows.length ? rows.reduce((sum, row) => sum + row, 0) / rows.length : seed.get(id)!;
  };
  for (let sweep = 0; sweep < 4; sweep += 1) {
    const down = sweep % 2 === 0;
    const side = down ? parents : children;
    const indexes = columns.map((_, index) => index);
    for (const index of down ? indexes.slice(1) : indexes.slice(0, -1).reverse()) {
      columns[index].sort((a, b) => barycenter(a, side) - barycenter(b, side) || seed.get(a)! - seed.get(b)!);
      place(columns[index]);
    }
  }
  return { items, byId, parents, children, columns, levelOf: level, unresolved: unresolved.length, count: ids.length };
}

/** 跨列依赖按层聚合出的连线对；总览与完整图共用同一份真实依赖映射。 */
function levelPairs(structure: Structure) {
  const pairs = new Map<string, { from: number; to: number; count: number }>();
  for (const id of structure.byId.keys()) {
    const to = structure.levelOf.get(id)!;
    for (const parent of structure.parents.get(id)!) {
      const from = structure.levelOf.get(parent)!;
      if (from >= to) continue;
      const key = `${from}>${to}`;
      const pair = pairs.get(key) ?? { from, to, count: 0 };
      pair.count += 1;
      pairs.set(key, pair);
    }
  }
  return pairs;
}

function laneBand(pairs: Iterable<{ from: number; to: number; count: number }>, full = false) {
  let lanes = 0;
  for (const pair of pairs) if (pair.to - pair.from > 1) lanes += full ? pair.count : 1;
  return Math.min(MAX_LANES, lanes) * LANE;
}

/** 折线拐角倒圆；相邻线段太短时退化成直角，避免出现反向尖角。 */
function elbow(points: [number, number][], radius = 10) {
  let path = `M ${points[0][0]} ${points[0][1]}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const [px, py] = points[index - 1];
    const [cx, cy] = points[index];
    const [nx, ny] = points[index + 1];
    const incoming = Math.hypot(cx - px, cy - py);
    const outgoing = Math.hypot(nx - cx, ny - cy);
    if (!incoming || !outgoing) { path += ` L ${cx} ${cy}`; continue; }
    const r = Math.min(radius, incoming / 2, outgoing / 2);
    path += ` L ${cx - ((cx - px) / incoming) * r} ${cy - ((cy - py) / incoming) * r}`
      + ` Q ${cx} ${cy} ${cx + ((nx - cx) / outgoing) * r} ${cy + ((ny - cy) / outgoing) * r}`;
  }
  const last = points[points.length - 1];
  return `${path} L ${last[0]} ${last[1]}`;
}

/**
 * 相邻两列之间走平滑曲线；跨列依赖从顶部空泳道绕过中间所有卡片，
 * 竖线只落在列间空隙里，连线因此不会压在卡片和文字上。
 */
function route(spans: Span[]) {
  const lanes = new Map(spans.filter((span) => span.toLevel - span.fromLevel > 1).map((span, index) => [span, index]));
  return spans.map((span) => {
    const distance = span.toX - span.fromX;
    if (!lanes.has(span)) {
      const bend = Math.max(16, Math.min(GAP_X, distance * 0.5));
      return `M ${span.fromX} ${span.fromY} C ${span.fromX + bend} ${span.fromY}, ${span.toX - bend} ${span.toY}, ${span.toX} ${span.toY}`;
    }
    const index = lanes.get(span)!;
    const laneY = PAD + (index % MAX_LANES) * LANE;
    const spread = (Math.floor(index / MAX_LANES) % 3) * 3;
    return elbow([
      [span.fromX, span.fromY],
      [span.fromX + 22 + spread, span.fromY],
      [span.fromX + 22 + spread, laneY],
      [span.toX - 17 - spread, laneY],
      [span.toX - 17 - spread, span.toY],
      [span.toX, span.toY],
    ]);
  });
}

function fullDiagram(structure: Structure) {
  const { columns, byId, parents } = structure;
  const top = PAD + laneBand(levelPairs(structure).values(), true) + TOP;
  const maxRows = Math.max(1, ...columns.map((column) => column.length));
  const bodyHeight = maxRows * CARD_H + (maxRows - 1) * GAP_Y;
  const nodes: Placed[] = columns.flatMap((column, level) => {
    const offset = ((maxRows - column.length) * (CARD_H + GAP_Y)) / 2;
    return column.map((id, row) => ({
      id, item: byId.get(id)!, level, row,
      x: PAD + level * (CARD_W + GAP_X),
      y: top + offset + row * (CARD_H + GAP_Y),
    }));
  });
  const at = new Map(nodes.map((node) => [node.id, node]));
  const spans: Span[] = [];
  for (const node of nodes) {
    const inputs = parents.get(node.id)!.map((id) => at.get(id)!)
      .filter((parent) => parent.level < node.level)
      .sort((a, b) => a.y - b.y || a.level - b.level);
    inputs.forEach((parent, index) => {
      const spread = Math.min(CARD_H - 24, (inputs.length - 1) * 14);
      spans.push({
        from: parent.id, to: node.id, fromLevel: parent.level, toLevel: node.level,
        fromX: parent.x + CARD_W, fromY: parent.y + CARD_H / 2,
        toX: node.x - ARROW,
        toY: node.y + CARD_H / 2 + (inputs.length > 1 ? (index / (inputs.length - 1) - 0.5) * spread : 0),
      });
    });
  }
  const paths = route(spans);
  const wires: Wire[] = spans.map((span, index) => ({ ...span, key: `${span.from}:${span.to}`, path: paths[index] }));
  const outs = new Set(wires.map((wire) => wire.from));
  const anchors: Anchor[] = [
    ...nodes.filter((node) => outs.has(node.id))
      .map((node) => ({ key: `${node.id}:out`, cx: node.x + CARD_W, cy: node.y + CARD_H / 2 })),
    ...wires.map((wire) => ({ key: wire.key, cx: wire.toX + ARROW, cy: wire.toY })),
  ];
  return {
    nodes, wires, anchors,
    width: 2 * PAD + columns.length * CARD_W + Math.max(0, columns.length - 1) * GAP_X,
    height: PAD + top + bodyHeight + PAD,
  };
}

type Group = { level: number; ids: string[]; open: boolean; x: number; y: number; height: number };
type FoldedWire = { key: string; from: number; to: number; count: number; path: string; x: number; y: number };

/** 分层总览：每列折叠成一张层卡，层与层之间只画真实依赖聚合出来的连线。 */
function foldedDiagram(structure: Structure, open: ReadonlySet<number>) {
  const { columns, byId } = structure;
  const pairs = [...levelPairs(structure).values()];
  const top = PAD + laneBand(pairs) + TOP;
  const groups: Group[] = columns.map((ids, level) => {
    const expanded = open.has(level);
    return {
      level, ids, open: expanded,
      height: expanded ? GROUP_HEAD + ids.length * GROUP_ROW + GROUP_PAD : GROUP_FOLDED,
      x: PAD + level * (GROUP_W + GROUP_GAP), y: 0,
    };
  });
  const body = Math.max(GROUP_FOLDED, ...groups.map((group) => group.height));
  for (const group of groups) group.y = top + (body - group.height) / 2;
  const at = new Map(groups.map((group) => [group.level, group]));
  const spans: Span[] = pairs.map((pair) => {
    const source = at.get(pair.from)!;
    const target = at.get(pair.to)!;
    return {
      from: String(pair.from), to: String(pair.to), fromLevel: pair.from, toLevel: pair.to,
      fromX: source.x + GROUP_W, fromY: source.y + source.height / 2,
      toX: target.x - ARROW, toY: target.y + target.height / 2,
    };
  });
  const paths = route(spans);
  let bypassLane = 0;
  const wires: FoldedWire[] = spans.map((span, index) => {
    const spanning = span.toLevel - span.fromLevel > 1;
    return {
      key: `${span.from}>${span.to}`, from: span.fromLevel, to: span.toLevel,
      count: pairs[index].count, path: paths[index],
      x: (span.fromX + span.toX) / 2,
      y: spanning ? PAD + (bypassLane++ % MAX_LANES) * LANE : (span.fromY + span.toY) / 2,
    };
  });
  return {
    groups, wires, byId,
    anchors: groups.flatMap((group) => [
      ...(wires.some((wire) => wire.from === group.level) ? [{ key: `g${group.level}:out`, cx: group.x + GROUP_W, cy: group.y + group.height / 2 }] : []),
      ...(wires.some((wire) => wire.to === group.level) ? [{ key: `g${group.level}:in`, cx: group.x, cy: group.y + group.height / 2 }] : []),
    ]),
    width: 2 * PAD + columns.length * GROUP_W + Math.max(0, columns.length - 1) * GROUP_GAP,
    height: PAD + top + body + PAD,
  };
}

/** 单项聚焦：沿着真实依赖走出的全部上游与下游。
 * 直接遍历依赖边，不依赖完整图布局：密集图默认只算分层总览时也不用先算 124 张卡。 */
function focusOf(structure: Structure, id: string | null) {
  if (!id || !structure.byId.has(id)) return null;
  const walk = (side: Map<string, string[]>) => {
    const seen = new Set([id]);
    const queue = [id];
    for (let index = 0; index < queue.length; index += 1) {
      for (const next of side.get(queue[index])!) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    seen.delete(id);
    return seen;
  };
  const up = walk(structure.parents);
  const down = walk(structure.children);
  const related = new Set<string>();
  const relatedPairs = new Set<string>();
  for (const [to, parents] of structure.parents) {
    const toLevel = structure.levelOf.get(to)!;
    for (const from of parents) {
      const fromLevel = structure.levelOf.get(from)!;
      if (fromLevel >= toLevel) continue;
      const upstream = (from === id || up.has(from)) && (to === id || up.has(to));
      const downstream = (from === id || down.has(from)) && (to === id || down.has(to));
      if (!upstream && !downstream) continue;
      related.add(`${from}:${to}`);
      relatedPairs.add(`${fromLevel}>${toLevel}`);
    }
  }
  return { id, up, down, related, relatedPairs };
}

type Marks = ReturnType<typeof focusOf>;

type ViewportProps = {
  width: number; height: number; animate: boolean; toolbar: boolean; label: string; children: ReactNode;
  overview?: boolean; focusedId: string | null;
};

function Viewport({ width, height, animate, toolbar, label, children, overview = false, focusedId }: ViewportProps) {
  const t = useT();
  const region = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(100);
  const sized = useRef(false);
  const anchor = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!overview || sized.current || !region.current?.clientWidth) return;
    setZoom(Math.max(75, Math.min(100, Math.floor((region.current.clientWidth - 2) / width * 100))));
    sized.current = true;
  }, [overview, width]);
  const scale = zoom / 100;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  // 滚轮目标值跨帧累积：同一帧里的多个 wheel 事件只渲染一次，也不会丢掉其中任何一个 delta。
  const wheelTarget = useRef(zoom);
  const applyZoom = useCallback((target: number, point?: { x: number; y: number }) => {
    const node = region.current;
    const surface = frame.current?.getBoundingClientRect();
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(target)));
    if (!node || !surface || next === zoomRef.current) return;
    const view = node.getBoundingClientRect();
    const currentScale = zoomRef.current / 100;
    const { x, y } = point ?? { x: view.left + node.clientWidth / 2, y: view.top + node.clientHeight / 2 };
    anchor.current = { x: (x - surface.left) / currentScale, y: (y - surface.top) / currentScale, offsetX: x - view.left, offsetY: y - view.top };
    zoomRef.current = next;
    wheelTarget.current = next;
    setZoom(next);
  }, []);
  const changeZoom = useCallback((direction: number, point?: { x: number; y: number }) => {
    applyZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoomRef.current + direction * 15)), point);
  }, [applyZoom]);
  useEffect(() => { wheelTarget.current = zoom; }, [zoom]);
  useLayoutEffect(() => {
    const node = region.current;
    const surface = frame.current?.getBoundingClientRect();
    const point = anchor.current;
    if (!node || !surface || !point) return;
    anchor.current = null;
    const view = node.getBoundingClientRect();
    node.scrollLeft += surface.left - view.left + point.x * scale - point.offsetX;
    node.scrollTop += surface.top - view.top + point.y * scale - point.offsetY;
  }, [scale]);
  useEffect(() => {
    if (!focusedId) return;
    const node = region.current;
    const task = node?.querySelector(`[data-graph-task="${CSS.escape(focusedId)}"]`);
    if (!node || !task) return;
    const card = task.getBoundingClientRect();
    const view = node.getBoundingClientRect();
    if (card.left < view.left || card.right > view.left + node.clientWidth) {
      node.scrollLeft += card.left - view.left + (card.width - node.clientWidth) / 2;
    }
    if (card.top < view.top || card.bottom > view.top + node.clientHeight) {
      node.scrollTop += card.top - view.top + (card.height - node.clientHeight) / 2;
    }
  }, [focusedId, height]);
  const fit = useCallback(() => {
    const node = region.current;
    if (!node?.clientWidth || !node.clientHeight) return;
    setZoom(Math.max(MIN_ZOOM, Math.floor(Math.min((node.clientWidth - 2) / width, (node.clientHeight - 36) / height, 1) * 100)));
    node.scrollTo(0, 0);
  }, [width, height]);
  useEffect(() => {
    const node = region.current;
    if (!node || !toolbar) return;
    let frame = 0;
    let point: { x: number; y: number } | null = null;
    const flush = () => {
      frame = 0;
      if (!point) return;
      applyZoom(wheelTarget.current, point);
      point = null;
    };
    const zoomWithWheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      // 普通滚轮在画布内即缩放；一并拦下 ctrl+滚轮，避免浏览器在缩放上下限处把页面放大。
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1);
      wheelTarget.current = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, wheelTarget.current * Math.exp(-delta * 0.0015)));
      point = { x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(flush);
    };
    node.addEventListener('wheel', zoomWithWheel, { passive: false });
    return () => {
      cancelAnimationFrame(frame);
      node.removeEventListener('wheel', zoomWithWheel);
    };
  }, [applyZoom, toolbar]);
  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse' || event.button !== 0 ||
      (event.target as Element).closest('a,button,.task-graph-card,.task-graph-group')) return;
    const node = event.currentTarget;
    if (node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: node.scrollLeft, top: node.scrollTop };
    node.setPointerCapture(event.pointerId);
    node.dataset.dragging = '';
    event.preventDefault();
  };
  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (event.pointerId !== start?.id) return;
    event.currentTarget.scrollLeft = start.left + start.x - event.clientX;
    event.currentTarget.scrollTop = start.top + start.y - event.clientY;
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== drag.current?.id) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  };
  return (
    <>
      {toolbar && (
        <div className="task-graph-zoom">
          <Button variant="outline" aria-label={t('缩小')} onClick={() => changeZoom(-1)} disabled={zoom <= MIN_ZOOM}>−</Button>
          <Button variant="outline" aria-label={t('还原缩放')} onClick={() => applyZoom(100)}>{zoom}%</Button>
          <Button variant="outline" aria-label={t('放大')} onClick={() => changeZoom(1)} disabled={zoom >= 160}>+</Button>
          <Button variant="outline" onClick={fit}>{t('适应')}</Button>
        </div>
      )}
      <div ref={region} className="task-graph-scroll" role="region" aria-label={t(label)} tabIndex={0}
        onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag}
        onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
        <div ref={frame} className="task-graph-frame" style={{ width: width * scale, height: height * scale }}>
          <div
            className={'task-graph-canvas' + (animate ? '' : ' task-graph-canvas--static')}
            style={{ width, height, transform: `scale(${scale})` }}
          >
            {children}
          </div>
        </div>
      </div>
    </>
  );
}

function Wires({ width, height, wires, anchors, related }: {
  width: number; height: number; wires: { key: string; path: string }[]; anchors: Anchor[]; related: ReadonlySet<string> | null;
}) {
  const arrowId = useId();
  return (
    <svg className="task-graph-wires" width={width} height={height} aria-hidden="true">
      <defs>
        <marker id={arrowId} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto" markerUnits="userSpaceOnUse">
          <path d="M1 1 L6 3.5 L1 6" />
        </marker>
      </defs>
      {wires.map((wire) => (
        <path key={wire.key} d={wire.path} pathLength={1} markerEnd={'url(#' + arrowId + ')'}
          className={related?.has(wire.key) ? 'is-related' : undefined} />
      ))}
      {anchors.map((anchor) => <circle key={anchor.key} cx={anchor.cx} cy={anchor.cy} r={3.5} />)}
    </svg>
  );
}

function FocusButton({ title, active, onFocus }: { title: string; active: boolean; onFocus: (origin: HTMLButtonElement) => void }) {
  const t = useT();
  return (
    <button type="button" className="task-graph-focus" aria-pressed={active}
      aria-label={t('聚焦「{title}」的上下游', { title })} title={t('聚焦上下游')}
      onClick={(event) => onFocus(event.currentTarget)}>◎</button>
  );
}

/** 卡片放不下原名时逐级改用唯一简名与最窄片段；完整原名留在任务详情。 */
function cardLabel(item: ScheduleItem, shortTitles: Map<string, ShortTitle>) {
  const entry = shortTitles.get(item.task.id);
  const full = item.task.title;
  const capacity = CARD_W - 44;
  // 原名重复时默认就带序号，避免同一张图里出现两个完全一样的标签。
  let label = entry?.duplicateFull ? entry.short : full;
  if (entry && textWidth(label, GRAPH_CARD_FONT) > capacity * 1.9) label = entry.short;
  if (entry && !entry.duplicateFull && label === entry.short && textWidth(label, GRAPH_CARD_FONT) > capacity * 1.9) label = entry.narrow;
  return label;
}

function FullView({ graph, projectId, taskDetails, shortTitles, marks, focus, onFocus, animate, toolbar }: {
  graph: ReturnType<typeof fullDiagram>; projectId: string; taskDetails: ReadonlyMap<string, Task>;
  shortTitles: Map<string, ShortTitle>;
  marks: Marks; focus: string | null; onFocus: (id: string, origin: HTMLButtonElement) => void; animate: boolean; toolbar: boolean;
}) {
  const staticCanvas = graph.nodes.length > ANIMATE_MAX || graph.wires.length > ANIMATE_MAX;
  return (
    <Viewport width={graph.width} height={graph.height} animate={animate && !staticCanvas} toolbar={toolbar} label="项目任务依赖图" focusedId={focus}>
      <Wires width={graph.width} height={graph.height} wires={graph.wires} anchors={graph.anchors} related={marks ? marks.related : null} />
      {graph.nodes.map((node, index) => {
        const { task } = node.item;
        const details = [node.item.by, taskStatusLabel(task)].join(' · ');
        const short = shortTitles.get(task.id)?.short ?? task.title;
        const label = cardLabel(node.item, shortTitles);
        const content = <>
          <span className="task-graph-card-state">{taskStatusLabel(task)}</span>
          <strong>{label}</strong>
          <span className="task-graph-card-owner">{node.item.by}</span>
        </>;
        return (
          <div key={node.id} data-graph-task={node.id} data-state={task.state} data-short={label !== task.title ? '' : undefined}
            className={'task-graph-card' + (focus === task.id ? ' is-focus' : marks && (marks.up.has(node.id) || marks.down.has(node.id)) ? ' is-related' : '')}
            style={{ left: node.x, top: node.y, width: CARD_W, height: CARD_H, '--enter-delay': `${Math.min(index, 8) * 30}ms` } as CSSProperties}>
            {taskDetails.has(task.id)
              ? <Link className="task-graph-card-link" aria-label={`${short} · ${details}`} to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}`}>{content}</Link>
              : <div className="task-graph-card-link" role="group" aria-label={`${short} · ${details}`}>{content}</div>}
            <FocusButton title={short} active={focus === task.id} onFocus={(origin) => onFocus(task.id, origin)} />
          </div>
        );
      })}
    </Viewport>
  );
}

/** 折叠层行只有一行标题宽度：原名放不下时用唯一简名，再不够就用最窄片段。 */
function rowLabel(item: ScheduleItem, shortTitles: Map<string, ShortTitle>, capacity: number) {
  const entry = shortTitles.get(item.task.id);
  const full = item.task.title;
  let label = entry?.duplicateFull ? entry.short : full;
  if (entry && textWidth(label, GRAPH_ROW_FONT) > capacity) label = entry.short;
  if (entry && !entry.duplicateFull && label === entry.short && textWidth(label, GRAPH_ROW_FONT) > capacity) label = entry.narrow;
  return label;
}

function FoldedView({ graph, projectId, taskDetails, shortTitles, marks, focus, onFocus, onToggle, toolbar }: {
  graph: ReturnType<typeof foldedDiagram>; projectId: string; taskDetails: ReadonlyMap<string, Task>;
  shortTitles: Map<string, ShortTitle>;
  marks: Marks; focus: string | null; onFocus: (id: string, origin: HTMLButtonElement) => void; onToggle: (level: number) => void; toolbar: boolean;
}) {
  const t = useT();
  const headerId = useId();
  return (
    <Viewport width={graph.width} height={graph.height} animate={false}
      toolbar={toolbar} label="项目任务依赖总览" overview focusedId={focus}>
      <Wires width={graph.width} height={graph.height} wires={graph.wires} anchors={graph.anchors} related={marks ? marks.relatedPairs : null} />
      {graph.wires.map((wire) => (
        <span key={wire.key} className="task-graph-count" style={{ left: wire.x, top: wire.y }}>{wire.count}</span>
      ))}
      {graph.groups.map((group, index) => {
        const done = group.ids.filter((id) => isTaskComplete(graph.byId.get(id)!.task)).length;
        const related = marks && group.ids.some((id) => marks.id === id || marks.up.has(id) || marks.down.has(id));
        return (
          <section key={group.level}
            className={'task-graph-group' + (group.open ? ' is-open' : '') + (related ? ' is-related' : '')}
            style={{ left: group.x, top: group.y, width: GROUP_W, height: group.height, '--enter-delay': `${Math.min(index, 8) * 30}ms` } as CSSProperties}
            aria-labelledby={`${headerId}-${group.level}`}>
            <button type="button" className="task-graph-group-head" id={`${headerId}-${group.level}`}
              aria-expanded={group.open} onClick={() => onToggle(group.level)}>
              <span aria-hidden="true">{group.open ? '▾' : '▸'}</span>
              <strong>{t('第 {n} 层', { n: group.level + 1 })}</strong>
              <small>{t('{done}/{total} 已完成', { done, total: group.ids.length })}</small>
            </button>
            {group.open ? (
              <div className="task-graph-group-rows">
                {group.ids.map((id) => {
                  const item = graph.byId.get(id)!;
                  const { task } = item;
                  const details = [item.by, taskStatusLabel(task)].join(' · ');
                  const short = shortTitles.get(task.id)?.short ?? task.title;
                  const label = rowLabel(item, shortTitles, 88);
                  const related = Boolean(marks && (marks.id === id || marks.up.has(id) || marks.down.has(id)));
                  return (
                    <div key={id} data-graph-task={id} data-state={task.state} data-short={label !== task.title ? '' : undefined}
                      className={'task-graph-group-row' + (focus === id ? ' is-focus' : related ? ' is-related' : '')}>
                      {taskDetails.has(task.id)
                        ? <Link aria-label={`${short} · ${details}`} to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}`}>{label}</Link>
                        : <span aria-label={`${short} · ${details}`} role="group">{label}</span>}
                      <small>{details}</small>
                      <FocusButton title={short} active={focus === id} onFocus={(origin) => onFocus(id, origin)} />
                    </div>
                  );
                })}
              </div>
            ) : <span className="task-graph-group-preview" aria-hidden="true">{(() => {
              const first = graph.byId.get(group.ids[0]);
              return first ? rowLabel(first, shortTitles, GROUP_W - 24) : '';
            })()}</span>}
          </section>
        );
      })}
    </Viewport>
  );
}

function DependencyInspector({ structure, projectId, taskDetails, marks, onSelect, onClose }: {
  structure: Structure; projectId: string; taskDetails: ReadonlyMap<string, Task>;
  marks: NonNullable<Marks>; onSelect: (id: string) => void; onClose: () => void;
}) {
  const t = useT();
  const item = structure.byId.get(marks.id)!;
  const task = item.task;
  const labelId = useId();
  const close = useRef<HTMLButtonElement>(null);
  const lists = [
    { title: t('直接前置'), ids: structure.parents.get(task.id)! },
    { title: t('直接下游'), ids: structure.children.get(task.id)! },
  ];
  return (
    <aside className="task-graph-inspector" aria-labelledby={labelId}>
      <div className="task-graph-inspector-head">
        <h3 id={labelId}>{task.title}</h3>
        <button ref={close} type="button" className="task-graph-inspector-close" onClick={onClose}
          aria-label={t('清除聚焦')}>×</button>
      </div>
      <p>{taskStatusLabel(task)} <span aria-hidden="true">·</span> {item.by}</p>
      {taskDetails.has(task.id) &&
        <Link to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}`}>{t('打开任务详情')}</Link>}
      <div className="task-graph-inspector-relations">
        {lists.map(({ title, ids }) => (
          <div key={title}>
            <h4>{title} <small>{ids.length}</small></h4>
            {ids.length > 0 && <ul>{ids.map((id) => (
              <li key={id}><button type="button" onClick={() => {
                onSelect(id);
                close.current?.focus({ preventScroll: true });
              }}>{structure.byId.get(id)!.task.title}</button></li>
            ))}</ul>}
          </div>
        ))}
      </div>
    </aside>
  );
}

export function TaskGraph({ items, projectId, taskDetails, shortTitles, canRevisePlan }: {
  items: ScheduleItem[]; projectId: string; taskDetails: ReadonlyMap<string, Task>; shortTitles: Map<string, ShortTitle>; canRevisePlan: boolean;
}) {
  const t = useT();
  const { lang } = useSettings();
  const titleId = useId();
  const inlineGraph = useRef<HTMLDivElement>(null);
  const dialogGraph = useRef<HTMLDivElement>(null);
  const focusOrigin = useRef<HTMLElement | null>(null);
  const structure = useMemo(() => structureOf(items), [items]);
  const [planHintOpen, setPlanHintOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<number>>(() => new Set());
  const [inlineView, setInlineView] = useState<'full' | 'overview' | null>(null);
  const [dialogView, setDialogView] = useState<'full' | 'overview'>('full');
  const dense = structure.count > OVERVIEW_FROM;
  const showFull = inlineView ? inlineView === 'full' : !dense;
  // 密集图默认只看分层总览：完整图布局延后到真正需要时再算，减少进入时的主线程工作。
  const full = useMemo(
    () => (showFull || (expanded && dialogView === 'full') ? fullDiagram(structure) : null),
    [showFull, expanded, dialogView, structure],
  );
  const folded = useMemo(() => foldedDiagram(structure, openGroups), [structure, openGroups]);
  const marks = useMemo(() => focusOf(structure, focus), [structure, focus]);
  const toggleFocus = useCallback((id: string, origin: HTMLButtonElement) => {
    focusOrigin.current = origin;
    setFocus((current) => (current === id ? null : id));
  }, []);
  const toggleGroup = useCallback((level: number) => setOpenGroups((current) => {
    const next = new Set(current);
    if (next.has(level)) next.delete(level); else next.add(level);
    return next;
  }), []);
  // 聚焦的任务如果还在折叠的层里，先把那一层展开，否则被聚焦的东西看不见。
  useEffect(() => {
    if (!focus) return;
    const level = structure.levelOf.get(focus);
    if (level === undefined) return;
    setOpenGroups((current) => (current.has(level) ? current : new Set(current).add(level)));
  }, [focus, structure]);
  useEffect(() => { if (focus && !structure.byId.has(focus)) setFocus(null); }, [focus, structure]);
  const completed = items.filter(({ task }) => isTaskComplete(task)).length;
  const clearFocus = () => {
    const body = expanded ? dialogGraph.current : inlineGraph.current;
    const origin = focusOrigin.current;
    const visibleOrigin = origin?.isConnected && (!expanded || body?.contains(origin)) && origin.getClientRects().length;
    const target = visibleOrigin ? origin : body?.querySelector<HTMLElement>('.task-graph-scroll');
    target?.focus({ preventScroll: true });
    setFocus(null);
  };
  const renderGraph = (view: 'full' | 'overview', inDialog = false) => (
    <div className="task-graph-body" ref={inDialog ? dialogGraph : inlineGraph} data-inspector={marks ? '' : undefined}>
      <div className="task-graph-view">
        {view === 'full' && full
          ? <FullView graph={full} projectId={projectId} taskDetails={taskDetails} shortTitles={shortTitles} marks={marks} focus={focus}
            onFocus={toggleFocus} animate={!inDialog} toolbar />
          : <FoldedView graph={folded} projectId={projectId} taskDetails={taskDetails} shortTitles={shortTitles} marks={marks} focus={focus}
            onFocus={toggleFocus} onToggle={toggleGroup} toolbar />}
      </div>
      {marks && <DependencyInspector structure={structure} projectId={projectId} taskDetails={taskDetails}
        marks={marks} onSelect={setFocus} onClose={clearFocus} />}
    </div>
  );
  return (
    <section className="task-graph" aria-labelledby={titleId} data-focus={focus ? '' : undefined}>
      <header className="task-graph-head">
        <h2 id={titleId}>{t('任务进程图')}</h2>
        <div className="task-graph-actions">
          {items.length > 0 && <span>{t('已完成 {done} / {total}', { done: completed, total: items.length })}</span>}
          {canRevisePlan && <Button variant="outline" onClick={() => setPlanHintOpen(true)}>{t('修改方案或计划')}</Button>}
          {items.length > 0 && (
            <Button variant="outline" className="task-graph-expand" aria-label={t('展开任务进程图')} title={t('展开任务进程图')}
              onClick={() => { setDialogView('full'); setExpanded(true); }}><span aria-hidden="true">⤢</span></Button>
          )}
        </div>
      </header>
      {canRevisePlan && (
        <Dialog open={planHintOpen} title={t('修改方案或计划')} wide onClose={() => setPlanHintOpen(false)}>
          <p className="prose">{t('请在外部 Harness 中让 AI 调整计划与方案')}</p>
          <p className="hint">{t('所有已上传文件保持只读，包括自己和其他成员上传的文件。文件版本和已有的任务关联也保持只读。')}</p>
          <PromptOutput label={t('发给 Harness 的计划修改提示词')} text={planRevisionPrompt(projectId, lang)} />
          <FormFoot><Button variant="solid" onClick={() => setPlanHintOpen(false)}>{t('知道了')}</Button></FormFoot>
        </Dialog>
      )}
      {structure.unresolved > 0 && <p className="task-graph-note">{t('部分任务依赖成环，请检查任务计划。')}</p>}
      {dense && <div className="task-graph-filters">
        <div className="task-graph-views" role="group" aria-label={t('任务图视图')}>
          <Button variant="outline" aria-pressed={!showFull} onClick={() => setInlineView('overview')}>{t('分层总览')}</Button>
          <Button variant="outline" aria-pressed={showFull} onClick={() => setInlineView('full')}>{t('完整任务图')}</Button>
        </div>
        <select aria-label={t('定位任务')} value={marks?.id ?? ''} onChange={(event) => {
          focusOrigin.current = event.currentTarget;
          setFocus(event.target.value || null);
        }}>
          <option value="">{t('定位任务')}</option>
          {structure.columns.flatMap((ids) => ids.map((id) => {
            const item = structure.byId.get(id)!;
            return <option key={id} value={id}>{shortTitles.get(id)?.short ?? item.task.title}</option>;
          }))}
        </select>
      </div>}
      {!items.length ? <p className="task-graph-empty">{t('发布任务计划后，任务和依赖关系会显示在这里。')}</p>
        : renderGraph(showFull ? 'full' : 'overview')}
      <Dialog open={expanded} title={t('任务进程图')} className="task-graph-dialog" wide onClose={() => setExpanded(false)}>
        {dense && (
          <div className="task-graph-dialog-tools">
            <Button variant="outline" onClick={() => setDialogView((view) => (view === 'full' ? 'overview' : 'full'))}>
              {dialogView === 'full' ? t('看分层总览') : t('看完整图')}
            </Button>
          </div>
        )}
        {expanded && renderGraph(dialogView, true)}
      </Dialog>
    </section>
  );
}
