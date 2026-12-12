import { tr } from '../lib/language';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { addDays, dateLabel, diffDays, monthFirst, monthLabel, periodLabel, toDay } from '../lib/format';
import type { ScheduleItem } from '../lib/format';
import { slideIn, reduce } from '../lib/fx';
import { Dialog } from './ui';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function Legend({ items }: { items: ScheduleItem[] }) {
  const unique = [...new Map(items.map((item) => [item.task.owner_id, item])).values()];
  // 始终保留容器，切换「仅我 / 全部成员」时工具栏宽度不变、开关不跳动。
  return (
    <div className="wb-tones" aria-label="成员强调色" aria-hidden={!unique.length || undefined}>
      {unique.map((item) => (
        <span key={item.task.owner_id ?? ''}><i style={{ '--tone': item.tone } as CSSProperties} />{item.by}</span>
      ))}
    </div>
  );
}

function DayTimeline({ first, items, showOthers }: { first: Date; items: ScheduleItem[]; showOthers: boolean }) {
  const dates = Array.from({ length: 31 }, (_, index) => addDays(first, index));
  const today = toDay(new Date()).getTime();
  const rows = items.flatMap(item => {
    const from = Math.max(0, diffDays(first, item.start));
    const to = Math.min(31, diffDays(first, item.end) + 1);
    return from < to ? [{ item, from, to }] : [];
  }).sort((a,b) => Number(b.item.mine)-Number(a.item.mine) ||
    a.item.by.localeCompare(b.item.by,'zh-CN') || a.from-b.from);
  const short = (d:Date) => (d.getMonth()+1) + '/' + d.getDate();
  return (
    <div className="wb-days">
      <div className="wb-lane-head">{tr('成员 / 任务','Member / task')}</div>
      <div className="wb-axis">
        {dates.map(day => <span key={day.getTime()} title={dateLabel(day)}
          className={day.getTime()===today ? 'now' : ''}>{day.getDate()}</span>)}
      </div>
      {rows.map(({item,from,to}) => {
        const range = short(item.start) + (item.start.getTime()===item.end.getTime() ? '' : ' – '+short(item.end));
        const note = item.hasCycle ? tr('依赖环','Cycle') : item.overdue ? tr('超期','Late') : '';
        return <Fragment key={item.task.id}>
          <div className="wb-lane-name">
            <div><i style={{background:item.tone}} />{item.by}<small>{range}</small>{note && <em>{note}</em>}</div>
            <span className="wb-task-title">{item.task.title}</span>
          </div>
          <div className="wb-task-marks">
            <span className="wb-task-mark" style={{gridColumn:(from+1)+' / '+(to+1),'--tone':item.tone} as CSSProperties}
              title={item.by+' · '+item.task.title+' · '+range} />
          </div>
        </Fragment>;
      })}
      {!rows.length && <p className="wb-days-hint">{showOthers ? tr('这个时段没有项目排期','No tasks in this period.') : tr('当前账号在这个时段没有排期，点击「全部成员」查看其他成员的任务','Choose All members to view the team schedule.')}</p>}
    </div>
  );
}

function MonthGrid({ month, items }: { month: Date; items: ScheduleItem[] }) {
  const first = monthFirst(month);
  const offset = (first.getDay() + 6) % 7;
  const start = addDays(first, -offset);
  const weeks = Math.ceil(diffDays(start, monthFirst(month, 1)) / 7);
  const today = toDay(new Date());
  const placeholders = Math.min(3, items.length);
  return (
    <div className="wb-month">
      <div className="wb-weekdays">{WEEKDAYS.map((day) => <span key={day}>{day}</span>)}</div>
      {Array.from({ length: weeks }, (_, week) => (
        <div className="wb-week" key={week}>
          {Array.from({ length: 7 }, (_, index) => {
            const day = addDays(start, week * 7 + index);
            const inMonth = day.getMonth() === month.getMonth();
            const active = inMonth ? items.filter((item) => item.start <= day && day <= item.end) : [];
            return (
              <div className={`wb-day${inMonth ? '' : ' outside'}`} key={index}>
                <span className={day.getTime() === today.getTime() ? 'today' : undefined}>{day.getDate()}</span>
                <div className="wb-day-blocks" title={active.map((item) => `${item.task.title} · ${item.by}`).join('\n') || undefined}
                  role="group" aria-label={`${dateLabel(day)} · ${active.length ? active.map((item) => item.task.title).join('、') : '无排期'}`}>
                  {active.slice(0, 6).map((item) => <i key={item.task.id} className="on" style={{ '--tone': item.tone } as CSSProperties} />)}
                  {inMonth && Array.from({ length: Math.max(0, placeholders - active.length) }, (_, slot) => <i key={slot} />)}
                  {active.length > 6 && <small>+{active.length - 6}</small>}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function SchedulePanel({ items, createdAt }: { items: ScheduleItem[]; createdAt: string }) {
  const [period, setPeriod] = useState(0);
  const [showOthers, setShowOthers] = useState(false);
  const calendar = useRef<HTMLElement>(null);
  const days = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const thumb = useRef<HTMLElement>(null);
  const overviewButton = useRef<HTMLButtonElement>(null);
  const periodLabelRef = useRef<HTMLSpanElement>(null);
  const fromOn = useRef<boolean | null>(null);
  const overviewBody = useRef<HTMLDivElement>(null);
  const overviewPeriod = useRef<HTMLSpanElement>(null);
  const prevPeriod = useRef(period);
  const prevMonth = useRef<Date | null>(null);
  const [overview, setOverview] = useState(false);
  const [month, setMonth] = useState(() => monthFirst(toDay(createdAt)));



  // 「仅我 / 全部成员」滑块按当前分段定位；切换时从旧位置弹簧滑到新位置。
  useLayoutEffect(() => {
    const el = toggle.current;
    const bar = thumb.current;
    if (!el || !bar) return;
    const segments = [...el.querySelectorAll<HTMLElement>(':scope > span')];
    const target = segments[showOthers ? 1 : 0];
    if (!target) return;
    bar.classList.add('is-instant');
    if (fromOn.current !== null && fromOn.current !== showOthers && !reduce()) {
      const from = segments[fromOn.current ? 1 : 0];
      if (from) {
        bar.style.left = `${from.offsetLeft}px`;
        bar.style.width = `${from.offsetWidth}px`;
        void bar.offsetWidth;
      }
      bar.classList.remove('is-instant');
    }
    bar.style.left = `${target.offsetLeft}px`;
    bar.style.width = `${target.offsetWidth}px`;
    if (bar.classList.contains('is-instant')) {
      void bar.offsetWidth;
      bar.classList.remove('is-instant');
    }
    fromOn.current = null;
  }, [showOthers]);

  // 方向滑入：点 › 内容从右往左，点 ‹ 反之。
  useEffect(() => {
    if (prevPeriod.current === period) return;
    const dir = period > prevPeriod.current ? 1 : -1;
    prevPeriod.current = period;
    void slideIn(calendar.current?.querySelector('.wb-days') ?? null, dir);
    void slideIn(periodLabelRef.current, dir, { distance: 8 });
  }, [period]);

  // 全览切月：月份与月历同方向滑入。
  useEffect(() => {
    if (!prevMonth.current) {
      prevMonth.current = month;
      return;
    }
    if (prevMonth.current.getTime() === month.getTime()) return;
    const dir = month.getTime() > prevMonth.current.getTime() ? 1 : -1;
    prevMonth.current = month;
    if (!overview) return;
    requestAnimationFrame(() => {
      void slideIn(overviewBody.current, dir, { duration: 220 });
      void slideIn(overviewPeriod.current, dir, { distance: 8 });
    });
  }, [month]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleOthers = () => {
    fromOn.current = showOthers;
    setShowOthers(!showOthers);
  };
  useLayoutEffect(() => { days.current?.scrollTo(0,0); }, [period,showOthers]);

  const base = toDay(createdAt);
  const first = addDays(base, period * 31);
  const todayPeriod = Math.floor(diffDays(base, toDay(new Date())) / 31);
  const visible = showOthers ? items : items.filter((item) => item.mine);
  const cyclicCount = items.filter((item) => item.hasCycle).length;
  const overdueCount = items.filter((item) => item.overdue).length;
  return (
    <section ref={calendar} className="wb-calendar" aria-label={tr("项目排期", "Schedule")}>
      <header className="wb-calendar-header">
        <div>
          <h2>{tr("项目排期", "Schedule")}</h2>
          <div className="wb-period">
            <button type="button" className="wb-icon wb-arrow" aria-label="上一时段" onClick={() => setPeriod((value) => value - 1)}>‹</button>
            <span aria-live="polite" ref={periodLabelRef}>{periodLabel(first, addDays(first, 30))}</span>
            <button type="button" className="wb-icon wb-arrow" aria-label="下一时段" onClick={() => setPeriod((value) => value + 1)}>›</button>
            <button type="button" className="wb-today" onClick={() => setPeriod(todayPeriod)}>今天</button>
            <em className="wb-est">{tr("按工时推算", "Estimated")}</em>
            {cyclicCount > 0 && <em className="wb-est wb-warn">检测到 {cyclicCount} 项依赖环</em>}
            {overdueCount > 0 && <em className="wb-est wb-warn">{overdueCount} 项预计超期</em>}
          </div>
        </div>
        <div className="wb-calendar-tools">
          <button
            ref={toggle}
            type="button"
            className="wb-others"
            aria-pressed={showOthers}
            aria-label={showOthers ? '仅显示我的任务' : '显示全部成员的任务'}
            title={showOthers ? '仅显示我的任务' : '显示全部成员的任务'}
            onClick={toggleOthers}
          >
            <i className="wb-seg-thumb" ref={thumb} aria-hidden="true" />
            <span data-on={showOthers ? undefined : true}>{tr("仅我", "Mine")}</span>
            <span data-on={showOthers ? true : undefined}>{tr("全部成员", "All members")}</span>
          </button>
          <button ref={overviewButton} type="button" className="wb-overview-open" onClick={() => { setMonth(monthFirst(first)); setOverview(true); }}>{tr("全览", "Overview")}</button>
        </div>
      </header>
      <div className="wb-schedule-scroll" ref={days}><DayTimeline first={first} items={visible} showOthers={showOthers} /></div>
      <Dialog open={overview} title="项目全览" wide className="wb-overview" motion onClose={() => setOverview(false)}>
        <div className="wb-overview-box">
          <div className="wb-overview-head">
            <div className="wb-period">
              <button type="button" className="wb-icon wb-arrow" aria-label="上个月" onClick={() => setMonth((value) => monthFirst(value, -1))}>‹</button>
              <span aria-live="polite" ref={overviewPeriod}>{monthLabel(month)}</span>
              <button type="button" className="wb-icon wb-arrow" aria-label="下个月" onClick={() => setMonth((value) => monthFirst(value, 1))}>›</button>
              <button type="button" className="wb-today" onClick={() => setMonth(monthFirst(toDay(new Date())))}>今天</button>
            </div>
            <Legend items={items} />
          </div>
          <div className="wb-overview-body" ref={overviewBody}>
            <MonthGrid month={month} items={items} />
          </div>
        </div>
      </Dialog>
    </section>
  );
}
