import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FILE_DATES, inFileDateRange, matchesFileName } from '../lib/files';
import type { FileVersion, Task } from '../api/types';
import { OWN_TONE, categoryLabel, clock, dateLabel, isTaskComplete, nameOf, roleLabel, toneOfMember } from '../lib/format';
import { Link } from '../router';
import { useSession } from '../state/session';
import { useDownloads } from '../state/downloads';
import { useProject } from '../state/project';
import { ProjectEntranceContext, type ProjectEntrance } from '../state/entrance';
import { motionReduced } from '../state/motion';
import { useSettings, useT } from '../state/settings';
import { Avatar } from './ui';
import { NeralLoader } from './NeralLoader';

const TABS = [
  ['overview', '工作台', ''],
  ['tasks', '任务', '/tasks'],
  ['files', '文件', '/files'],
  ['team', '成员列表', '/team'],
  ['events', '动态', '/events'],
] as const;

export function ProjectShell({ projectId, tab, children }: { projectId: string; tab: string; children: ReactNode }) {
  const { data, loading, error, refresh } = useProject();
  const { logout, knownProjects } = useSession();
  const { t, reduceMotion } = useSettings();
  const others = [...new Map([...knownProjects, ...(data?.projects ?? [])].map((item) => [item.id, item])).values()]
    .filter((item) => item.id !== projectId);
  const ready = Boolean(data);
  const board = useRef<HTMLDivElement>(null);
  const enteringWorkbench = useRef<HTMLElement | null>(null);
  const entranceTimers = useRef<number[]>([]);
  const railPlayed = useRef(false);
  const workbenchPlayed = useRef(false);
  const clearEntrance = useCallback(() => {
    for (const timer of entranceTimers.current) window.clearTimeout(timer);
    entranceTimers.current = [];
    board.current?.removeAttribute('data-rail-enter');
    enteringWorkbench.current?.removeAttribute('data-workbench-enter');
    enteringWorkbench.current = null;
  }, []);
  // 直接在真实面板上挂标记，不走 React state：入场不再额外提交一次 55/124 节点的整棵树。
  // 每次真实进入项目只认领一次；切项目、离开后重进、刷新都会重建，同一项目的标签切换不会。
  const entrance = useMemo<ProjectEntrance>(() => ({
    enterWorkbench: (panel) => {
      if (workbenchPlayed.current) return;
      workbenchPlayed.current = true;
      if (motionReduced()) return;
      // 标记随工作台卸载，快速切出后再切回也不会套用上一次的动画。
      enteringWorkbench.current = panel;
      panel.setAttribute('data-workbench-enter', '');
      entranceTimers.current.push(window.setTimeout(() => {
        panel.removeAttribute('data-workbench-enter');
        enteringWorkbench.current = null;
      }, 960));
    },
  }), []);
  // 外框只在项目数据就绪时进场一次；不再用 MutationObserver 扫描整个面板树。
  // 布局效应里挂标记，首帧就是动画起点，不会先闪一下终态。
  useLayoutEffect(() => {
    if (!ready || railPlayed.current) return;
    railPlayed.current = true;
    const node = board.current;
    if (!node || motionReduced()) return;
    node.setAttribute('data-rail-enter', '');
    entranceTimers.current.push(window.setTimeout(() => node.removeAttribute('data-rail-enter'), 1200));
  }, [ready]);
  // 播放中开启「减少动画效果」：立即移除标记，CSS 停在终态；之后再关闭动效也不会补播。
  useEffect(() => { if (reduceMotion) clearEntrance(); }, [reduceMotion, clearEntrance]);
  useEffect(() => () => clearEntrance(), [clearEntrance]);

  if (loading && !data) return <div className="boot"><NeralLoader size="lg" /><p role="status">{t('正在加载项目…')}</p></div>;
  if (!data || (error && [401, 403, 404].includes(error.status))) {
    return (
      <div className="boot">
        <p>{t(error?.message ?? '无法加载项目')}</p>
        {error?.status === 401 ? <button className="outline" onClick={logout}>{t('重新确认项目身份')}</button>
          : <button className="outline" onClick={refresh}>{t('重试')}</button>}
        <Link to="/projects">{t('返回项目列表')}</Link>
      </div>
    );
  }
  const base = `/p/${encodeURIComponent(projectId)}`;
  return (
    <ProjectEntranceContext.Provider value={entrance}>
      <div className="work wb">
        <div className="wb-board wb-page" ref={board}>
          <div className="wb-dim" aria-hidden="true" />
          <aside className="wb-rail" aria-label={t('项目总览')}>
            <div className="wb-tools">
              <Link to="/projects" className="wb-back" aria-label={t('返回项目列表')} title={t('返回项目列表')} />
              <img src="/neral-horizontal-ink.svg" width="74" height="26" alt="Neral" />
            </div>
            <ProgressGauge />
            <div className="wb-project-heading">
              <h1 className="wb-project-title" title={data.project.goal}>{data.project.name}</h1>
              <p className="wb-project-identity">{roleLabel(data.project.role)}</p>
            </div>
            <nav className="wb-nav" aria-label={t('项目视图')}>
              {TABS.filter(([key]) => !data.previewViewerId || key === 'overview' || key === 'team').map(([key, label, suffix]) => (
                <Link key={key} to={base + suffix} className={tab === key ? 'on' : undefined} aria-current={tab === key ? 'page' : undefined}>{t(label)}</Link>
              ))}
            </nav>
            <DirectoryPanel />
            {others.length ? (
              <section className="wb-projects" aria-label={t('其他项目')}>
                {others.map((item) => (
                  <Link key={item.id} to={`/p/${encodeURIComponent(item.id)}`} className="wb-project-link">{item.name}</Link>
                ))}
              </section>
            ) : null}
          </aside>
          <div className="wb-main">
            {error && <button type="button" className="wb-sync-error" onClick={refresh}>{t('同步失败，点击重试')}</button>}
            {children}
          </div>
        </div>
      </div>
    </ProjectEntranceContext.Provider>
  );
}

function DirectoryPanel() {
  const t = useT();
  const [panel, setPanel] = useState(() => {
    const open = !matchMedia('(max-width: 680px)').matches;
    return { open, loaded: open };
  });
  const directoryId = useId();
  useEffect(() => {
    const media = matchMedia('(max-width: 680px)');
    const change = () => setPanel(({ loaded }) => ({ open: !media.matches, loaded: loaded || !media.matches }));
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return (
    <div className="wb-directory-panel">
      <button type="button" className="wb-directory-toggle" aria-expanded={panel.open} aria-controls={directoryId}
        onClick={() => setPanel(({ open }) => ({ open: !open, loaded: true }))}>
        <span aria-hidden="true">{panel.open ? '▾' : '▸'}</span> {t('已上传文件')}
      </button>
      <div className="wb-directory-content" id={directoryId} hidden={!panel.open}>
        {panel.loaded && <Directory />}
      </div>
    </div>
  );
}

// ---------- 圆环 + 总进度条 ----------
const GAUGE_MS = 800;
// 与 SVG viewBox 320 对齐：半径 144、线宽 17，圆头端点不会溢出画布。
const RING_RADIUS = 144;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function ProgressGauge() {
  const { data } = useProject();
  const { t, reduceMotion } = useSettings();
  const ring = useRef<SVGCircleElement>(null);
  const number = useRef<HTMLSpanElement>(null);
  const shown = useRef(0);
  const printed = useRef<number | null | undefined>(undefined);
  const percent = data!.progress.percent;
  // 矢量环在任意 DPI/缩放下都按设备像素重新栅格化，不像固定 320px 画布那样被拉伸发虚；
  // 每帧只改一个 stroke-dashoffset 和整数文本，不触发 React 重渲染。
  useLayoutEffect(() => {
    const draw = (value: number | null) => {
      const node = ring.current;
      if (!node) return;
      const ratio = value === null ? 0 : Math.min(100, Math.max(0, value)) / 100;
      node.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - ratio));
      node.style.opacity = ratio > 0 ? '1' : '0';
    };
    // 数字只在整数位变化时写一次 DOM，避免每帧文本布局。
    const print = (value: number | null) => {
      const rounded = value === null ? null : Math.round(value);
      if (printed.current === rounded) return;
      printed.current = rounded;
      if (number.current) number.current.textContent = rounded === null ? '—' : String(rounded);
    };
    let raf = 0;
    const settle = () => {
      cancelAnimationFrame(raf);
      shown.current = percent ?? 0;
      draw(percent);
      print(percent);
    };
    if (percent === null) {
      shown.current = 0;
      draw(null);
      print(null);
      return;
    }
    if (reduceMotion) {
      settle();
      return;
    }
    const from = shown.current;
    if (from === percent) {
      draw(percent);
      print(percent);
    } else {
      const started = performance.now();
      const ease = (value: number) => 1 - (1 - value) ** 3;
      const step = (now: number) => {
        // rAF 时间戳可能略早于布局效应里记录的起点，钳到 0 避免首帧出现负值。
        const progress = Math.min(1, Math.max(0, (now - started) / GAUGE_MS));
        const value = from + (percent - from) * ease(progress);
        shown.current = value;
        draw(value);
        print(value);
        if (progress < 1) raf = requestAnimationFrame(step);
        else { shown.current = percent; draw(percent); print(percent); }
      };
      raf = requestAnimationFrame(step);
    }
    // 运行中开启「减少动画效果」会重跑本效应：清理帧回调并直接收敛到真实值。
    return () => cancelAnimationFrame(raf);
  }, [percent, reduceMotion]);
  const tasks = (data!.scheduleTasks ?? data!.tasks).filter((task) => task.state !== 'cancelled');
  const total = tasks.reduce((sum, task) => sum + task.points, 0) || 1;
  const dense = tasks.length > 24;
  let walked = 0;
  return (
    <section className="wb-progress">
      <div className="wb-gauge">
        <div className="wb-ring" role="progressbar" aria-label={t('项目总进度')} aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100} aria-valuetext={percent === null ? t('暂无进度数据') : undefined}>
          <svg className="wb-ring-svg" viewBox="0 0 320 320" aria-hidden="true" focusable="false">
            <circle className="wb-ring-track" cx="160" cy="160" r={RING_RADIUS} />
            <circle className="wb-ring-value" ref={ring} cx="160" cy="160" r={RING_RADIUS}
              style={{ stroke: OWN_TONE, strokeDasharray: RING_CIRCUMFERENCE, strokeDashoffset: RING_CIRCUMFERENCE }} />
          </svg>
          <div>
            <strong data-empty={percent === null || undefined}><span ref={number} /><small>%</small></strong>
          </div>
        </div>
        <div className="wb-meter" data-dense={dense || undefined} aria-hidden="true">
          <i style={{ height: `${percent ?? 0}%` }} />
          {tasks.map((task, index) => {
            walked += task.points;
            return <b key={task.id} className={isTaskComplete(task) ? 'reached' : ''} style={{ top: `${(walked / total) * 100}%`, animationDelay: dense ? undefined : `${Math.min(index, 10) * 35}ms` }} />;
          })}
        </div>
      </div>
    </section>
  );
}

// ---------- 个人上传与文件筛选 ----------
type Filters = { category: string; date: string; q: string };
const EMPTY: Filters = { category: '', date: '', q: '' };

function FilterMenu({ label, value, options, onPick }: { label: string; value: string; options: [string, string][]; onPick: (value: string) => void }) {
  const current = options.find(([key]) => key === value)?.[1] ?? options[0][1];
  return (
    <details className="wb-filter">
      <summary title={`${label}：${current}`}>
        <span>{label}</span>
        <b><i>{current}</i></b>
      </summary>
      <nav aria-label={label}>
        {options.map(([key, text]) => (
          <button key={key} type="button" aria-pressed={key === value} onClick={(event) => {
            onPick(key);
            const details = event.currentTarget.closest('details');
            details?.removeAttribute('open');
            // 选项随 details 收起而隐藏，把焦点还给 summary，键盘用户不丢位置。
            details?.querySelector('summary')?.focus();
          }}>{text}</button>
        ))}
      </nav>
    </details>
  );
}

function Directory() {
  const { data } = useProject();
  const t = useT();
  const { profile } = useSession();
  const { start } = useDownloads();
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const members = data!.members;
  const userId = data!.previewViewerId ?? profile?.user_id;
  const files = userId ? data!.files.filter((file) => file.uploader_id === userId) : [];
  const filtering = Boolean(filters.category || filters.date || filters.q);
  const visible = files.filter((file) =>
    (!filters.category || file.category === filters.category) &&
    matchesFileName(file.name, filters.q) &&
    inFileDateRange(file.created_at, filters.date));
  const groups = [...new Set(visible.map((file) => file.category))];
  const toggle = (key: string, open: boolean) => setClosed((current) => {
    const next = new Set(current);
    if (open) next.delete(key);
    else next.add(key);
    return next;
  });
  const branch = (key: string, label: string, children: ReactNode, count?: number) => (
    <details key={key} className="wb-tree-branch" open={!closed.has(key)} onToggle={(event) => toggle(key, event.currentTarget.open)}>
      <summary className="wb-tree-row"><span>{label}</span>{count === undefined ? null : <small>{count}</small>}</summary>
      <div className="wb-tree-children">{children}</div>
    </details>
  );
  const fileRow = (file: FileVersion) => (
    <div className="wb-tree-row wb-tree-leaf" key={file.version_id}>
      <i className="wb-file-icon" aria-hidden="true" />
      <span className="wb-file-main">
        <button type="button" className="wb-task-link" onClick={() => start({ projectId: data!.project.id, versionId: file.version_id, name: file.name, transfer: file.transfer ?? null })} title={t('下载 {name}', { name: file.name })}>
          {file.name} <span className="tag">v{file.version_no}</span>
        </button>
        {filtering ? <span className="wb-file-meta">{categoryLabel(file.category)} · {dateLabel(new Date(file.created_at))}</span> : null}
      </span>
    </div>
  );
  const taskRow = (task: Task) => (
    <div className="wb-tree-row wb-tree-leaf" key={task.id}>
      <i className="wb-task-icon" aria-hidden="true" />
      <Link to={`/p/${encodeURIComponent(data!.project.id)}/tasks/${encodeURIComponent(task.id)}`} className="wb-task-link">{task.title}</Link>
    </div>
  );
  const categories = [...new Set(files.map((file) => file.category))];
  return (
    <section className="wb-dir" aria-label={t('已上传文件')}>
      <div className="wb-dir-head">
        <h2>{t('已上传文件')}</h2>
      </div>
      <div className="wb-filters" role="group" aria-label={t('文件筛选')}>
        <FilterMenu label={t('类型')} value={filters.category} options={[['', t('全部')], ...categories.map((category) => [category, categoryLabel(category)] as [string, string])]} onPick={(category) => setFilters((current) => ({ ...current, category }))} />
        <FilterMenu label={t('日期')} value={filters.date} options={FILE_DATES.map(([value, label]) => [value, t(label)] as [string, string])} onPick={(date) => setFilters((current) => ({ ...current, date }))} />
        <input className="wb-search" type="search" value={filters.q} placeholder={t('搜索文件名')} aria-label={t('搜索目录中的文件')} onChange={(event) => setFilters((current) => ({ ...current, q: event.target.value }))} />
      </div>
      <div className="wb-tree-body">
        {branch('root', data!.project.name, (
          <>
            {groups.map((category) => branch(`file:${category}`, categoryLabel(category), visible.filter((file) => file.category === category).map(fileRow), visible.filter((file) => file.category === category).length))}
            {!visible.length ? <p className="wb-empty">{filtering ? t('没有符合筛选条件的文件') : t('你还没有上传文件')}</p> : null}
            {filtering ? null : branch('tasks', t('项目任务'), data!.tasks.filter((task) => task.state !== 'cancelled').map(taskRow), data!.tasks.filter((task) => task.state !== 'cancelled').length)}
          </>
        ))}
      </div>
      <div className="wb-dir-foot">
        <span>{visible.length}{t('项')} · {members.length}{t('位成员')} · {clock(data!.project.created_at)} {t('创建')}</span>
        {filtering ? <button type="button" className="wb-text-button" onClick={() => setFilters(EMPTY)}>{t('重置')}</button> : null}
      </div>
    </section>
  );
}

export function MemberChip({ userId }: { userId: string | null }) {
  const { data } = useProject();
  const { profile } = useSession();
  const name = nameOf(data!.members, userId);
  return (
    <span className="chip">
      <Avatar compact name={userId ? name : ''} tone={toneOfMember(data!.members, userId, profile?.user_id)} />
      {name}
    </span>
  );
}
