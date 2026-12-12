/**
 * 任务名简名：只在放不下的位置使用，完整原名仍保存在任务数据、列表与详情里。
 * 同一个项目的所有任务一次性算好并缓存，组件直接共享结果；不按任务建观察器，也不逐帧量布局。
 * 选择简名时优先保留带编号、位于末尾且在本项目里重复较少的片段，例如「第 2 段 · 节点 19」
 * 会得到「节点 19」，同名的其它层再补上「第2段·」前缀，避免整批任务都变成同一个前缀。
 */

export interface ShortTitle {
  full: string;
  /** 项目内唯一、可给屏幕阅读器区分的简名。 */
  short: string;
  /** 可直接辨认的最窄片段；若同名，则改用项目内唯一编号。 */
  narrow: string;
  /** 排期极窄时的项目内唯一编号。带分段编号的任务优先保留原编号。 */
  compact: string;
  /** 原名在项目内重复时，即使放得下也要用带序号的简名区分。 */
  duplicateFull: boolean;
}

const CACHE_LIMIT = 6;
const cache = new Map<string, Map<string, ShortTitle>>();

const SEGMENT_SPLIT = /\s*[·•|｜]\s*|\s+[—–-]\s+|\s*[：:]\s*/;
const GENERIC = /^(第\s*[0-9一二三四五六七八九十百]+\s*[段阶段步层章节篇]?|phase\s*\d+|step\s*\d+|stage\s*\d+|part\s*\d+|layer\s*\d+)$/i;

const chars = (text: string) => Array.from(text);
const compact = (text: string) => text.replace(/\s+/g, ' ').trim();
const clampChars = (text: string, max: number) => {
  const list = chars(text);
  return list.length <= max ? text : list.slice(0, Math.max(1, max - 1)).join('') + '…';
};

function segmentsOf(title: string) {
  return compact(title).split(SEGMENT_SPLIT).map(compact).filter(Boolean);
}

/** 片段本身太长时压到可辨认的长度：优先保留编号，再保留头尾词。 */
function shrinkSegment(segment: string) {
  if (chars(segment).length <= 18) return segment;
  const words = segment.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const numbered = words.find((word) => /\d/.test(word));
    if (numbered) return clampChars(Array.from(new Set([words[0], numbered, words[words.length - 1]])).join(' '), 18);
    return clampChars(`${words[0]} ${words[1]} … ${words[words.length - 1]}`, 18);
  }
  const numbered = segment.match(/^(.*?\d+)(.*)$/);
  if (numbered) return `${clampChars(numbered[1], 9)}…${clampChars(numbered[2], 6)}`;
  return clampChars(segment, 14);
}

function chooseSegment(segments: string[], frequency: Map<string, number>) {
  if (!segments.length) return { text: '', index: -1 };
  if (segments.length === 1) return { text: shrinkSegment(segments[0]), index: 0 };
  let best = 0;
  let bestScore = -Infinity;
  segments.forEach((segment, index) => {
    const length = chars(segment).length;
    let score = /\d/.test(segment) ? 6 : 0;
    if (index === segments.length - 1) score += 4;
    if (index === 0) score += 1;
    if (length <= 14) score += 2;
    else if (length > 26) score -= 3;
    // 完全相同的片段重复得越多（如每层都叫「第 2 段」），越不适合当简名。
    score -= Math.min(12, ((frequency.get(segment) ?? 1) - 1) * 3);
    if (GENERIC.test(segment)) score -= 2;
    if (score > bestScore) { bestScore = score; best = index; }
  });
  return { text: shrinkSegment(segments[best]), index: best };
}

/** 为同一项目的全部任务生成唯一、可辨认的简名。 */
export function buildShortTitles(entries: readonly { id: string; title: string }[]): Map<string, ShortTitle> {
  const key = entries.map((entry) => entry.id + '\u0001' + entry.title).join('\u0002');
  const cached = cache.get(key);
  if (cached) return cached;

  const frequency = new Map<string, number>();
  const fullCount = new Map<string, number>();
  const prepared = entries.map((entry, order) => {
    const segments = segmentsOf(entry.title);
    for (const segment of segments) frequency.set(segment, (frequency.get(segment) ?? 0) + 1);
    fullCount.set(entry.title, (fullCount.get(entry.title) ?? 0) + 1);
    return { ...entry, order, segments };
  });
  const baseCounts = new Map<string, number>();
  const chosen = prepared.map((entry) => {
    const pick = chooseSegment(entry.segments, frequency);
    const base = pick.text || compact(entry.title);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    const previous = entry.segments[pick.index - 1] ?? '';
    const stage = GENERIC.test(previous) ? previous.match(/\d+/)?.[0] : undefined;
    const step = base.match(/\d+$/)?.[0];
    const initial = base.match(/[\p{L}]/u)?.[0]?.toUpperCase() ?? '';
    const numberLabel = stage && step ? `${stage}·${step}` : step ? initial + step : '';
    return { ...entry, base, index: pick.index, initialsLabel: `${initial}#${entry.order + 1}`, numberLabel };
  });

  const result = new Map<string, ShortTitle>();
  const used = new Set<string>();
  const usedCompact = new Set<string>();
  for (const entry of chosen) {
    const duplicate = (fullCount.get(entry.title) ?? 0) > 1;
    let short = duplicate ? `${entry.base} #${entry.order + 1}` : entry.base;
    if (used.has(short)) {
      // 先补上相邻片段（通常带层号/组号），仍然冲突才加项目内序号。
      const neighbor = entry.index > 0 ? entry.segments[entry.index - 1] : entry.segments[entry.index + 1];
      const context = neighbor ? compact(neighbor).replace(/\s+/g, '') : '';
      const candidate = clampChars(context ? `${context}·${short}` : short, 20);
      short = used.has(candidate) ? `${entry.base} #${entry.order + 1}` : candidate;
    }
    while (used.has(short)) short += ` #${entry.order + 1}`;
    const compactId = entry.numberLabel && !usedCompact.has(entry.numberLabel) ? entry.numberLabel : entry.initialsLabel;
    usedCompact.add(compactId);
    used.add(short);
    const narrow = baseCounts.get(entry.base) === 1 ? entry.base : compactId;
    result.set(entry.id, { full: entry.title, short, narrow, compact: compactId, duplicateFull: duplicate });
  }

  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, result);
  return result;
}

export const GRAPH_CARD_FONT = '250 15px "Neral Paper Serif SC", "Songti SC", serif';
export const GRAPH_ROW_FONT = '250 12px "Neral Paper Serif SC", "Songti SC", serif';
export const SCHEDULE_FONT = '250 11px "Neral Paper Serif SC", "Songti SC", serif';

let context: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();
// 字体真正加载后清掉回退字体的度量，下一次渲染用实际字形宽度判断是否放得下。
if (typeof document !== 'undefined' && document.fonts?.ready) {
  void document.fonts.ready.then(() => widths.clear());
}

/** 浏览器内量文字宽度；结果按字体与文字缓存，宽度变化时只重算一次。 */
export function textWidth(text: string, font: string): number {
  const cacheKey = font + '\u0000' + text;
  const cached = widths.get(cacheKey);
  if (cached !== undefined) return cached;
  if (context === undefined) {
    context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  }
  let width: number;
  if (!context) width = chars(text).length * 8;
  else {
    context.font = font;
    width = context.measureText(text).width;
  }
  if (widths.size > 5000) widths.clear();
  widths.set(cacheKey, width);
  return width;
}
