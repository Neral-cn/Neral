import type { Member, Task } from '../../api/types';

export const TG_CARD_W = 228;
export const TG_CARD_H = 114;
export const TG_GAP_X = 96;
export const TG_GAP_Y = 28;
export const TG_PAD = 56;
export const TG_OUT_Y = 44;
export const TG_IN_SLOTS = [44, 70, 96];
export const TG_MIN_ZOOM = 0.4;
export const TG_MAX_ZOOM = 2;

export type TgState = 'done' | 'doing' | 'review' | 'ready' | 'waiting';
export type TgTone = 'sage' | 'bronze' | 'slate' | 'rust';
export type TgTransform = { x: number; y: number; scale: number };

export interface TgNode {
  id: string;
  task: Task;
  level: number;
  x: number;
  y: number;
  inIds: string[];
  outIds: string[];
  state: TgState;
  blocked: boolean;
  tone: TgTone;
  ownerName: string;
  points: number;
  hours: number;
  prio: string;
  inOffsets: number[];
}

export interface TgEdge {
  key: string;
  sourceId: string;
  targetId: string;
  sourceLevel: number;
  tone: TgTone;
  path: string;
  arrowPath: string;
}

export interface TgTopology {
  tasks: Task[];
  parents: Map<string, string[]>;
  children: Map<string, string[]>;
  levelMap: Map<string, number>;
  autoPos: Map<string, { x: number; y: number }>;
}

export const TG_STATUS_LABEL: Record<TgState, string> = {
  done: '已验收',
  doing: '执行中',
  review: '待验收',
  ready: '可领取',
  waiting: '等待前置',
};

export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function tgStateOf(task: Task): TgState {
  switch (task.state) {
    case 'accepted':
      return 'done';
    case 'in_review':
      return 'review';
    case 'running':
      return 'doing';
    case 'ready':
    case 'blocked':
      return 'ready';
    default:
      return 'waiting';
  }
}

export function tgToneOf(state: TgState, blocked: boolean): TgTone {
  if (state === 'done' || state === 'review') return 'sage';
  if (state === 'doing') return 'bronze';
  if (blocked) return 'rust';
  return 'slate';
}

export const tgInputOffsetY = (index: number, total: number) => {
  if (total <= 1) return TG_IN_SLOTS[0];
  if (total === 2) return index === 0 ? TG_IN_SLOTS[0] : TG_IN_SLOTS[1];
  if (total === 3) return TG_IN_SLOTS[Math.min(2, index)];
  const ratio = index / Math.max(1, total - 1);
  return Math.round(TG_IN_SLOTS[0] + ratio * (TG_IN_SLOTS[2] - TG_IN_SLOTS[0]));
};

export function tgBuildEdgePath(fromX: number, fromY: number, toX: number, toY: number): string {
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (dx >= 20) {
    const handle = Math.max(44, Math.min(160, dx * 0.46));
    if (dx > TG_CARD_W + TG_GAP_X * 0.7 && Math.abs(dy) < 18) {
      const lift = fromY > TG_PAD + TG_CARD_H ? -34 : 34;
      return `M ${fromX} ${fromY} C ${fromX + handle} ${fromY + lift}, ${toX - handle} ${toY + lift}, ${toX} ${toY}`;
    }
    return `M ${fromX} ${fromY} C ${fromX + handle} ${fromY}, ${toX - handle} ${toY}, ${toX} ${toY}`;
  }
  const midX = (fromX + toX) / 2;
  const outPad = Math.max(48, Math.min(96, Math.abs(dx) * 0.25 + 48));
  if (Math.abs(dy) >= TG_CARD_H * 0.65) {
    const midY = (fromY + toY) / 2;
    return `M ${fromX} ${fromY} C ${fromX + outPad} ${fromY}, ${fromX + outPad} ${midY}, ${midX} ${midY} C ${toX - outPad} ${midY}, ${toX - outPad} ${toY}, ${toX} ${toY}`;
  }
  const detourY = Math.min(fromY, toY) - 72;
  return `M ${fromX} ${fromY} C ${fromX + outPad} ${fromY}, ${fromX + outPad} ${detourY}, ${midX} ${detourY} C ${toX - outPad} ${detourY}, ${toX - outPad} ${toY}, ${toX} ${toY}`;
}

export const tgBuildArrowPath = (toX: number, toY: number) =>
  `M ${toX - 11} ${toY - 3.5} L ${toX - 5.5} ${toY} L ${toX - 11} ${toY + 3.5}`;

/** 按依赖关系分列（Kahn 分层），环内任务放到最后一列。 */
export function tgComputeTopology(tasks: Task[]): TgTopology {
  const active = tasks.filter((task) => task.state !== 'cancelled');
  const byId = new Map(active.map((task) => [task.id, task]));
  const parents = new Map(active.map((task) => [task.id, [...new Set(task.depends_on)].filter((dep) => dep !== task.id && byId.has(dep))]));
  const children = new Map(active.map((task) => [task.id, [] as string[]]));
  for (const [child, deps] of parents) {
    for (const dep of deps) children.get(dep)!.push(child);
  }
  const remaining = new Map([...parents].map(([id, deps]) => [id, deps.length]));
  const levels = new Map(active.map((task) => [task.id, 0]));
  const queue = active.filter((task) => remaining.get(task.id) === 0).map((task) => task.id);
  for (let i = 0; i < queue.length; i += 1) {
    const parentId = queue[i];
    for (const childId of children.get(parentId)!) {
      levels.set(childId, Math.max(levels.get(childId)!, levels.get(parentId)! + 1));
      const left = remaining.get(childId)! - 1;
      remaining.set(childId, left);
      if (!left) queue.push(childId);
    }
  }
  const placed = new Set(queue);
  const columns: Task[][] = [];
  for (const task of active) {
    if (!placed.has(task.id)) continue;
    const level = levels.get(task.id)!;
    (columns[level] ||= []).push(task);
  }
  const unresolved = active.filter((task) => !placed.has(task.id));
  if (unresolved.length) columns.push(unresolved);

  const maxRows = Math.max(1, ...columns.map((column) => column.length));
  const autoPos = new Map<string, { x: number; y: number }>();
  const levelMap = new Map<string, number>();
  columns.forEach((column, level) => {
    const offset = ((maxRows - column.length) * (TG_CARD_H + TG_GAP_Y)) / 2;
    column.forEach((task, row) => {
      autoPos.set(task.id, {
        x: Math.round(TG_PAD + level * (TG_CARD_W + TG_GAP_X)),
        y: Math.round(TG_PAD + 12 + offset + row * (TG_CARD_H + TG_GAP_Y)),
      });
      levelMap.set(task.id, level);
    });
  });
  return { tasks: active, parents, children, levelMap, autoPos };
}

export interface BuildOptions {
  positions: Record<string, { x: number; y: number }>;
  members: Member[];
  blockedIds: Set<string>;
}

export function tgBuildNodes(topology: TgTopology, { positions, members, blockedIds }: BuildOptions): { nodes: TgNode[]; edges: TgEdge[] } {
  const memberName = (id: string | null) => members.find((member) => member.user_id === id)?.username ?? '未分配';
  const nodes: TgNode[] = topology.tasks.map((task) => {
    const fallback = topology.autoPos.get(task.id) ?? { x: TG_PAD, y: TG_PAD };
    const pt = positions[task.id] ?? fallback;
    const state = tgStateOf(task);
    const blocked = blockedIds.has(task.id) && state !== 'waiting' && state !== 'done' && state !== 'review';
    const points = Number(task.points) || 0;
    const hours = task.effort_hours || (points > 0 ? points * 8 : 8);
    const prio = task.priority >= 4 ? 'P1' : task.priority >= 2 ? 'P2' : 'P3';
    return {
      task,
      id: task.id,
      level: topology.levelMap.get(task.id) ?? 0,
      x: pt.x,
      y: pt.y,
      inIds: topology.parents.get(task.id) ?? [],
      outIds: topology.children.get(task.id) ?? [],
      state,
      blocked,
      tone: tgToneOf(state, blocked),
      ownerName: memberName(task.owner_id),
      points,
      hours,
      prio,
      inOffsets: [],
    } satisfies TgNode;
  });
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const edges: TgEdge[] = [];
  for (const node of nodes) {
    const sortedDeps = [...node.inIds].sort((a, b) => (nodeMap.get(a)?.y ?? 0) - (nodeMap.get(b)?.y ?? 0));
    node.inOffsets = sortedDeps.map((_, index) => tgInputOffsetY(index, sortedDeps.length));
    sortedDeps.forEach((depId, index) => {
      const src = nodeMap.get(depId);
      if (!src) return;
      const fromX = src.x + TG_CARD_W;
      const fromY = src.y + TG_OUT_Y;
      const toX = node.x;
      const toY = node.y + node.inOffsets[index];
      edges.push({
        key: `${depId}->${node.id}`,
        sourceId: depId,
        targetId: node.id,
        sourceLevel: src.level,
        tone: src.tone,
        path: tgBuildEdgePath(fromX, fromY, toX, toY),
        arrowPath: tgBuildArrowPath(toX, toY),
      });
    });
  }
  return { nodes, edges };
}

/** 上下游链路高亮集合（含自身）。 */
export function tgChainFor(parents: Map<string, string[]>, children: Map<string, string[]>, focusId: string | null): Set<string> | null {
  if (!focusId) return null;
  const set = new Set([focusId]);
  const walk = (map: Map<string, string[]>) => {
    const q = [focusId];
    for (let i = 0; i < q.length; i += 1) {
      for (const next of map.get(q[i]) ?? []) {
        if (!set.has(next)) {
          set.add(next);
          q.push(next);
        }
      }
    }
  };
  walk(parents);
  walk(children);
  return set;
}

export function tgFitTransform(
  nodes: TgNode[],
  viewport: { width: number; height: number } | null,
): TgTransform {
  if (!viewport || !viewport.width || !viewport.height || !nodes.length) return { x: 40, y: 40, scale: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + TG_CARD_W);
    maxY = Math.max(maxY, node.y + TG_CARD_H);
  }
  const w = Math.max(1, maxX - minX + 120);
  const h = Math.max(1, maxY - minY + 120);
  const scale = clamp(Math.min(viewport.width / w, viewport.height / h, 1.15), TG_MIN_ZOOM, 1.25);
  return {
    x: Math.round((viewport.width - (maxX - minX) * scale) / 2 - minX * scale),
    y: Math.round((viewport.height - (maxY - minY) * scale) / 2 - minY * scale),
    scale,
  };
}
