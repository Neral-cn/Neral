import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Member, Task } from '../api/types';
import { OWN_TONE, addDays, dateLabel, diffDays, monthFirst, monthLabel, periodLabel, toDay } from '../lib/format';
import type { ScheduleItem } from '../lib/format';
import { SCHEDULE_FONT, textWidth } from '../lib/shortTitle';
import type { ShortTitle } from '../lib/shortTitle';
import { Link } from '../router';
import { useSettings, useT } from '../state/settings';
import { Dialog } from './ui';
import '../styles/schedule-related.css';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const PERIOD_DAYS = 31;
const WEEK_DAYS = 7;

type TimelineItem = ScheduleItem & { relation: '我的任务' | '上游任务' | '下游任务' | '上下游任务' };

function reachable(start: string[], links: Map<string, string[]>) {
  const pending = [...start];
  const visited = new Set(start);
  for (let index = 0; index < pending.length; index += 1) {
    for (const id of links.get(pending[index]) ?? []) {
      if (visited.has(id)) continue;
      visited.add(id);
      pending.push(id);
    }
  }
  return visited;
}

function makeTimeline(items: ScheduleItem[], showRelated: boolean): TimelineItem[] {
  const active = new Map(items.filter((item) => item.task.state !== 'cancelled').map((item) => [item.task.id, item]));
  const mine = [...active.values()].filter((item) => item.mine);
  const personal = mine.map((item): TimelineItem => ({ ...item, tone: OWN_TONE, relation: '我的任务' }));
  if (!showRelated || !personal.length) return personal;

  const predecessors = new Map<string, string[]>();
  const successors = new Map<string, string[]>();
  for (const item of active.values()) {
    const id = item.task.id;
    const dependencies = (item.task.depends_on ?? []).filter((dependency) => active.has(dependency));
    predecessors.set(id, dependencies);
    for (const dependency of dependencies) {
      const next = successors.get(dependency) ?? [];
      next.push(id);
      successors.set(dependency, next);
    }
  }
  const ownIds = mine.map((item) => item.task.id);
  // 分别沿前置和后继关系遍历，保持两种依赖方向。
  const upstream = reachable(ownIds, predecessors);
  const downstream = reachable(ownIds, successors);
  const related = [...active.values()].flatMap((item): TimelineItem[] => {
    if (item.mine) return [];
    const before = upstream.has(item.task.id);
    const after = downstream.has(item.task.id);
    if (!before && !after) return [];
    return [{ ...item, relation: before && after ? '上下游任务' : before ? '上游任务' : '下游任务' }];
  });
  return [...personal, ...related];
}

function TimelineLegend({ items }: { items: TimelineItem[] }) {
  const t = useT();
  const owners = [...new Map(items.map((item) => [item.ownerId ?? item.by, item])).values()];
  return owners.length ? (
    <div className="wb-tones wb-related-legend" role="group" aria-label={t('当前排期成员')}>
      {owners.map((item) => (
        <span key={item.ownerId ?? item.by}>
          <i style={{ '--tone': item.tone } as CSSProperties} />
          {item.mine ? t('我 · ') + item.by : item.by}
        </span>
      ))}
    </div>
  ) : null;
}

function Legend({ members, tones }: { members: Member[]; tones: Map<string, string> }) {
  const t = useT();
  if (!members.length) return null;
  return (
    <div className="wb-tones" aria-label={t('成员强调色')}>
      {members.map((member) => (
        <span key={member.user_id}><i style={{ '--tone': tones.get(member.user_id) } as CSSProperties} />{member.username}</span>
      ))}
    </div>
  );
}

type DayMark = { item: TimelineItem; from: number; to: number; row: number };

/** 排期条只在需要时用简名；完整原名留在任务详情，不靠可见 tooltip 外泄。 */
function markLabel(item: TimelineItem, shortTitles: Map<string, ShortTitle>) {
  return shortTitles.get(item.task.id)?.short ?? item.task.title;
}

/**
 * 依据排期条容器宽度切换简名：首帧渲染原名，布局完成前一次性改写放不下的标签。
 * 直接用 DOM 文本切换，不触发 React 重渲染，避免整条排期在入场时再同步渲染一遍。
 */
function applyMarkLabels(container: HTMLElement, dense: boolean, width: number) {
  if (!width) return;
  for (const mark of container.querySelectorAll<HTMLElement>('.wb-task-mark')) {
    const label = mark.querySelector('b');
    const { full = '', short = '', narrow = '', compact = '', span = '0', forced = '0' } = mark.dataset;
    const available = width * Number(span) - 4;
    const capacity = dense ? available : available * 1.85;
    let display = forced === '1' ? short : full;
    // 先试原名；放不下用项目内唯一简名；重复原名不退回会重复的最窄片段。
    if (forced !== '1' && textWidth(display, SCHEDULE_FONT) > capacity) display = short;
    if (forced !== '1' && display !== full && textWidth(display, SCHEDULE_FONT) > capacity) display = narrow;
    if (compact && textWidth(display, SCHEDULE_FONT) > capacity) {
      display = textWidth(compact, SCHEDULE_FONT) <= capacity ? compact : compact.replace(/^[^#]+#/, '#');
    }
    if (label && label.textContent !== display) label.textContent = display;
    const isShort = display !== full;
    if (mark.classList.contains('is-short') !== isShort) mark.classList.toggle('is-short', isShort);
  }
}

const DayTimeline = memo(function DayTimeline({ firstTime, days, todayTime, items, deadlineTime, projectId, taskDetails, shortTitles }: {
  firstTime: number;
  days: number;
  todayTime: number;
  items: TimelineItem[];
  deadlineTime: number | null;
  projectId: string;
  taskDetails: ReadonlyMap<string, Task>;
  shortTitles: Map<string, ShortTitle>;
}) {
  const t = useT();
  const { lang } = useSettings();
  const first = useMemo(() => new Date(firstTime), [firstTime]);
  const dates = useMemo(() => Array.from({ length: days }, (_, index) => addDays(first, index)), [first, days]);
  const labels = useMemo(() => dates.map((day) => dateLabel(day)), [dates, lang]);
  const todayIndex = diffDays(first, new Date(todayTime));
  const deadlineIndex = deadlineTime === null ? -1 : diffDays(first, new Date(deadlineTime));

  // 每个任务只算一次起止格；行分配也只跑一次，不随日期格重复扫全量任务。
  const marks = useMemo<DayMark[]>(() => {
    const rows: number[] = [];
    return [...items].sort((a, b) => a.start.getTime() - b.start.getTime()).flatMap((item) => {
      const from = Math.max(0, diffDays(first, item.start));
      const to = Math.min(days, diffDays(first, item.end) + 1);
      if (from >= to) return [];
      let row = rows.findIndex((end) => end <= from);
      if (row < 0) row = rows.push(0) - 1;
      rows[row] = to;
      return [{ item, from, to, row }];
    });
  }, [items, first, days]);

  // 日期格按成员去重色块；同一成员同一天多个任务只画一个色块，标签仍保留每个简名。
  const ticks = useMemo(() => {
    const grid = Array.from({ length: days }, () => ({
      tones: [] as string[],
      labels: [] as string[],
      seenTone: new Set<string>(),
      seenLabel: new Set<string>(),
    }));
    for (const { item, from, to } of marks) {
      const label = markLabel(item, shortTitles);
      for (let day = from; day < to; day += 1) {
        const cell = grid[day];
        const toneKey = item.ownerId ?? item.by;
        if (!cell.seenTone.has(toneKey)) { cell.seenTone.add(toneKey); cell.tones.push(item.tone); }
        if (!cell.seenLabel.has(label)) { cell.seenLabel.add(label); cell.labels.push(label); }
      }
    }
    return grid;
  }, [marks, days, shortTitles]);

  const marksRef = useRef<HTMLDivElement>(null);
  const rows = Math.max(1, marks.reduce((max, mark) => Math.max(max, mark.row + 1), 0));
  const dense = rows > 2;
  useLayoutEffect(() => {
    const node = marksRef.current;
    if (!node) return;
    let frame = 0;
    let cancelled = false;
    let previousWidth = 0;
    const update = (force = false) => {
      frame = 0;
      const width = node.clientWidth;
      if (!width || (!force && width === previousWidth)) return;
      previousWidth = width;
      applyMarkLabels(node, dense, width);
    };
    // 首帧原名已渲染，这里在绘制前只改写放不下的标签；不产生第二次 React 渲染。
    update();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      // 只观察排期条容器，不按任务建观察器；同一帧内的宽度变化合并成一次改写。
      observer = new ResizeObserver(() => {
        if (frame) return;
        frame = requestAnimationFrame(() => update());
      });
      observer.observe(node);
    }
    // 字体加载后字形宽度变化，重新判断一次是否放得下。
    document.fonts?.ready.then(() => { if (!cancelled && node.isConnected) update(true); }).catch(() => {});
    return () => {
      cancelled = true;
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [marks, days, dense, shortTitles]);

  return (
    <div className={`wb-days${days === WEEK_DAYS ? ' is-week' : ''}${dense ? ' wb-dense' : ''}${deadlineIndex >= 0 && deadlineIndex < days ? ' has-deadline' : ''}`} style={{ '--days': days, '--rows': rows } as CSSProperties}>
      <div className="wb-lane-name">{t('日期')}</div>
      <div className="wb-axis">
        {dates.map((day, index) => {
          const current = index === todayIndex;
          const show = current || days === WEEK_DAYS || index === 0 || index === dates.length - 1 || index === deadlineIndex || day.getDate() % 5 === 0;
          return <span key={index} className={current ? 'today' : undefined} aria-current={current ? 'date' : undefined} title={current ? t('今天 · {date}', { date: labels[index] }) : undefined}>{show ? day.getDate() : ''}</span>;
        })}
      </div>
      <div className="wb-lane-name"><strong>{t('项目排期')}</strong></div>
      <div className="wb-ticks wb-total" aria-label={t('项目排期进度')}>
        {ticks.map((tick, index) => {
          const due = index === deadlineIndex;
          const active = tick.tones.length > 0;
          const label = active ? tick.labels.join('、') : t('无排期');
          return (
            <span className={`wb-tick${active ? ' active' : ''}${due ? ' deadline' : ''}`} key={index} title={`${labels[index]} · ${due ? t('项目截止日') + ' · ' : ''}${label}`}>
              {active ? tick.tones.map((tone, toneIndex) => <i key={toneIndex} style={{ '--tone': tone } as CSSProperties} />) : <i />}
              {due && <span className="wb-deadline-arrow" role="img" aria-label={t('{date} 是项目截止日', { date: labels[index] })} />}
            </span>
          );
        })}
      </div>
      {marks.length ? (
        <>
          <div className="wb-lane-name" />
          <div className="wb-task-marks" ref={marksRef}>
            {marks.map(({ item, from, to, row }) => {
              const entry = shortTitles.get(item.task.id);
              const full = item.task.title;
              const short = entry?.short ?? full;
              const narrow = entry?.narrow ?? short;
              const forced = entry?.duplicateFull ? '1' : '0';
              const period = periodLabel(item.start, item.end);
              const aria = `${short} · ${t(item.relation)} · ${item.by} · ${period}`;
              // 首帧先渲染原名；放不下的标签由 applyMarkLabels 在绘制前按容器宽度改写。
              const display = forced === '1' ? short : full;
              const className = 'wb-task-mark' + (display !== full ? ' is-short' : '');
              const style = { '--from': from / days, '--len': (to - from) / days, '--row': row, '--tone': item.tone } as CSSProperties;
              const content = <><i /><b>{display}</b></>;
              const labelData = { 'data-full': full, 'data-short': short, 'data-narrow': narrow, 'data-compact': entry?.compact, 'data-span': (to - from) / days, 'data-forced': forced };
              return taskDetails.has(item.task.id) ? (
                <Link className={className} key={item.task.id} style={style} aria-label={aria} {...labelData}
                  to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(item.task.id)}`}>{content}</Link>
              ) : (
                <span className={className} key={item.task.id} style={style} role="group" aria-label={aria} {...labelData}>{content}</span>
              );
            })}
          </div>
        </>
      ) : null}
    </div>
  );
});

type MonthMember = { id: string; tone: string; title: string; labels: string[] };

/** 月历全览：先按天建一次索引，切月/开关只渲染当前月的单元格。 */
function MonthGrid({ month, today, items, shortTitles }: {
  month: Date;
  today: Date;
  items: ScheduleItem[];
  shortTitles: Map<string, ShortTitle>;
}) {
  const t = useT();
  const { lang } = useSettings();
  const monthKey = `${month.getFullYear()}-${month.getMonth()}`;
  const cells = useMemo(() => {
    const first = monthFirst(month);
    const offset = (first.getDay() + 6) % 7;
    const start = addDays(first, -offset);
    const weeks = Math.ceil(diffDays(start, monthFirst(month, 1)) / 7);
    const total = weeks * 7;
    const dates = Array.from({ length: total }, (_, index) => addDays(start, index));
    const labels = dates.map((day) => dateLabel(day));
    const bucket = new Map<number, Map<string, MonthMember>>();
    for (const item of items) {
      if (!item.ownerId) continue;
      const from = Math.max(0, diffDays(start, item.start));
      const to = Math.min(total, diffDays(start, item.end) + 1);
      for (let index = from; index < to; index += 1) {
        const day = dates[index];
        if (day.getMonth() !== month.getMonth()) continue;
        const owner = bucket.get(index) ?? new Map<string, MonthMember>();
        const member = owner.get(item.ownerId) ?? { id: item.ownerId, tone: item.tone, title: '', labels: [] };
        member.title = member.labels.length ? member.title : item.by;
        member.labels.push(shortTitles.get(item.task.id)?.short ?? item.task.title);
        owner.set(item.ownerId, member);
        bucket.set(index, owner);
      }
    }
    return {
      weeks,
      dates,
      labels,
      cells: Array.from({ length: total }, (_, index) => {
        const day = dates[index];
        const inMonth = day.getMonth() === month.getMonth();
        const members = inMonth ? [...(bucket.get(index)?.values() ?? [])] : [];
        return {
          day,
          inMonth,
          current: inMonth && +day === +today,
          members,
          details: members.length ? members.map((member) => `${member.title}：${member.labels.join('、')}`).join('\n') : '',
        };
      }),
    };
  }, [monthKey, items, shortTitles, lang]);
  return (
    <div className="wb-month">
      <div className="wb-weekdays">{WEEKDAYS.map((day) => <span key={day}>{t(day)}</span>)}</div>
      {Array.from({ length: cells.weeks }, (_, week) => (
        <div className="wb-week" key={week}>
          {Array.from({ length: 7 }, (_, column) => {
            const cell = cells.cells[week * 7 + column];
            const label = cells.labels[week * 7 + column];
            return (
              <div className={`wb-day${cell.inMonth ? '' : ' outside'}`} key={column}>
                <span className={cell.current ? 'today' : undefined} aria-current={cell.current ? 'date' : undefined} title={cell.current ? t('今天 · {date}', { date: label }) : undefined}>{cell.day.getDate()}</span>
                <div className="wb-day-blocks" role="group" aria-label={`${label} · ${cell.details || t('无排期')}`}>
                  {cell.members.map((member) => <i key={member.id} aria-hidden="true" style={{ '--tone': member.tone } as CSSProperties} />)}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function SchedulePanel({ items, createdAt, deadline, members, tones, projectId, taskDetails, shortTitles }: {
  items: ScheduleItem[];
  createdAt: string;
  deadline?: string | null;
  members: Member[];
  tones: Map<string, string>;
  projectId: string;
  taskDetails: ReadonlyMap<string, Task>;
  shortTitles: Map<string, ShortTitle>;
}) {
  const { t, reduceMotion } = useSettings();
  const base = toDay(createdAt);
  const today = toDay(new Date());
  const thisWeek = addDays(today, -((today.getDay() + 6) % WEEK_DAYS));
  const todayPeriod = Math.floor(diffDays(base, today) / PERIOD_DAYS);
  const [view, setView] = useState<'date' | 'week'>('date');
  const [period, setPeriod] = useState(() => Math.max(0, todayPeriod));
  const [week, setWeek] = useState(0);
  const [overview, setOverview] = useState(false);
  const [showRelated, setShowRelated] = useState(false);
  const [relatedEnter, setRelatedEnter] = useState(false);
  // 方向翻页：只在点击 ‹ › 时标记，方向决定滑入侧；切换视图/标签不触发，也不在重进项目时补播。
  const [turn, setTurn] = useState({ dir: 1, seq: 0 });
  const weekly = view === 'week';
  const relatedView = !weekly && showRelated;
  // 上下游任务进入时只给图例与标记行一次轻微错峰进入；快速开关用清理函数收尾，不在界面上留类。
  useEffect(() => {
    if (!relatedView) {
      setRelatedEnter(false);
      return;
    }
    if (reduceMotion) return;
    setRelatedEnter(true);
    const timer = window.setTimeout(() => setRelatedEnter(false), 800);
    return () => window.clearTimeout(timer);
  }, [relatedView, reduceMotion]);
  const relateClass = relatedView && relatedEnter ? ' wb-related-enter' : '';
  const days = weekly ? WEEK_DAYS : PERIOD_DAYS;
  const anchor = weekly ? thisWeek : base;
  const first = addDays(anchor, (weekly ? week : period) * days);
  const last = addDays(first, days - 1);
  const containsToday = first <= today && today <= last;
  const [month, setMonth] = useState(() => monthFirst(first));
  const monthHasToday = month <= today && today < monthFirst(month, 1);
  const due = deadline ? toDay(deadline) : null;
  const validDue = due && Number.isFinite(+due) ? due : null;
  const changePeriod = weekly ? setWeek : setPeriod;
  const turnTo = (delta: number) => {
    changePeriod((value) => value + delta);
    setTurn((current) => ({ dir: delta, seq: current.seq + 1 }));
  };
  const timeline = useMemo(() => makeTimeline(items, relatedView), [items, relatedView]);
  const firstTime = +first;
  const lastTime = +last;
  const currentItems = useMemo(
    () => timeline.filter((item) => item.start <= last && item.end >= first),
    [timeline, firstTime, lastTime],
  );
  return (
    <section className={`wb-calendar${relateClass}`} aria-label={t('项目排期')}>
      <header className="wb-calendar-header">
        <div>
          <h2>{t('项目排期')}</h2>
          <div className="wb-period">
            <button type="button" className="wb-icon wb-arrow" aria-label={weekly ? t('上一周') : t('上一时段')} onClick={() => turnTo(-1)}>‹</button>
            <span aria-live="polite">{periodLabel(first, last)}</span>
            <button type="button" className="wb-icon wb-arrow" aria-label={weekly ? t('下一周') : t('下一时段')} onClick={() => turnTo(1)}>›</button>
            {!containsToday && <button type="button" className="wb-today-jump" onClick={() => changePeriod(weekly ? 0 : todayPeriod)}>{t('跳转今日')}</button>}
          </div>
        </div>
        <div className="wb-calendar-tools">
          {!weekly && (
            <button type="button" className="wb-related-toggle" aria-pressed={showRelated} onClick={() => setShowRelated((visible) => !visible)}>
              {t('显示上下游任务进程')}
            </button>
          )}
          {validDue && <button type="button" className="wb-deadline" onClick={() => changePeriod(Math.floor(diffDays(anchor, validDue) / days))} title={t('定位项目截止日')}>{t('项目截止：{date}', { date: dateLabel(validDue) })}</button>}
          <div className="wb-view-options" role="group" aria-label={t('排期视图')}>
            <button type="button" aria-pressed={!weekly} onClick={() => setView('date')}>{t('日期视图')}</button>
            <button type="button" aria-pressed={weekly} onClick={() => setView('week')}>{t('周视图')}</button>
          </div>
          <button type="button" className="wb-overview-open" onClick={() => { setMonth(monthFirst(containsToday ? today : first)); setOverview(true); }}>{t('全览')}</button>
        </div>
      </header>
      {relatedView && <TimelineLegend items={currentItems} />}
      {relatedView && !timeline.length && <p className="wb-related-empty" role="status">{t('你在这个项目中暂无任务。')}</p>}
      <div className="wb-schedule-scroll">
        <div key={turn.seq} className={`wb-schedule-turn${turn.seq > 0 && !reduceMotion ? (turn.dir > 0 ? ' is-next' : ' is-prev') : ''}`}>
          <DayTimeline firstTime={firstTime} days={days} todayTime={+today} items={currentItems} deadlineTime={validDue ? +validDue : null}
            projectId={projectId} taskDetails={taskDetails} shortTitles={shortTitles} />
        </div>
      </div>
      <Dialog open={overview} title={t('项目全览')} wide className="wb-overview" exitDuration={180} onClose={() => setOverview(false)}>
        <div className="wb-overview-box">
          <div className="wb-overview-head">
            <div className="wb-period">
              <button type="button" className="wb-icon wb-arrow" aria-label={t('上个月')} onClick={() => setMonth((value) => monthFirst(value, -1))}>‹</button>
              <span aria-live="polite">{monthLabel(month)}</span>
              <button type="button" className="wb-icon wb-arrow" aria-label={t('下个月')} onClick={() => setMonth((value) => monthFirst(value, 1))}>›</button>
              {!monthHasToday && <button type="button" className="wb-today-jump" onClick={() => setMonth(monthFirst(today))}>{t('跳转今日')}</button>}
            </div>
            <Legend members={members} tones={tones} />
          </div>
          <div className="wb-overview-body">
            <MonthGrid month={month} today={today} items={items} shortTitles={shortTitles} />
          </div>
        </div>
      </Dialog>
    </section>
  );
}
