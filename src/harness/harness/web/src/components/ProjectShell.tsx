import { tr } from '../lib/language';
import { createContext, Fragment, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { download, isMock, isSelfHosted } from '../api/client';
import { FILE_DATES, inFileDateRange, matchesFileName } from '../lib/files';
import type { FileVersion, Task } from '../api/types';
import { CATEGORY_LABEL, OWN_TONE, clock, dateLabel, nameOf, toneOfMember } from '../lib/format';
import { Link } from '../router';
import { stageIntake, stageLink, useIntake } from '../lib/stage';
import { errorMessage, useSession } from '../state/session';
import { useProject } from '../state/project';
import { Avatar, useToast } from './ui';
import { SwarmPanel } from './SwarmPanel';
import { TaskGraph } from '../features/task-graph/TaskGraph';
import { fly, pop, shake, collapse as fxCollapse, expand as fxExpand, reduce, rollTo } from '../lib/fx';

// ---------- 对话引用：目录里的「引用」把文件带进工作台对话 ----------
interface ChatValue {
  attached: string[];
  attach: (versionId: string) => void;
  detach: (versionId: string) => void;
}
const ChatContext = createContext<ChatValue>({ attached: [], attach: () => {}, detach: () => {} });
export const useChat = () => useContext(ChatContext);

// 科技树开关：工作台把画布嵌在对话区，其他页签由外壳在主区展示。
interface TechValue { open: boolean; toggle: () => void; close: () => void }
const TechContext = createContext<TechValue>({ open: false, toggle: () => {}, close: () => {} });
export const useTech = () => useContext(TechContext);

// 交给本地智能体窗口的最小项目快照；形状与 desktop-collab/agents/project-context.cjs 一致。
interface AgentTaskSnapshot { id: string; title: string; rev: number; state: Task['state']; acceptance: string }
interface AgentProjectSnapshot { id: string; name: string; tasks: AgentTaskSnapshot[] }

// 交付摘要：只含本机已批准的最新版本摘要，由主进程确认后回传。
interface AgentDelivery { id: string; result: string; rev: number }

declare global {
  interface Window {
    neralDesktop?: {
      openAgents: (context?: AgentProjectSnapshot | null) => Promise<boolean>;
      openFloatingBall?: () => Promise<boolean>;
      setAgentsContext?: (context: AgentProjectSnapshot | null) => Promise<boolean>;
      // 读本机已批准的同版本交付摘要；主进程会弹原生确认框，取消或失配时为 null。
      readDelivery?: (projectId: string, taskId: string, rev: number) => Promise<AgentDelivery | null>;
    };
  }
}

const TABS = [
  ['overview', '工作台', ''],
  ['agents', '多智能体工作台', null],
  ['tasks', '任务', '/tasks'],
  ['plan', '计划树', '/plan'],
  ['files', '文件', '/files'],
  ['team', '成员', '/team'],
  ['events', '动态', '/events'],
] as const;

// 页签切换会重新挂载本组件；入场动画只在该项目本次会话第一次打开时播放，
// 否则每次切页都重放位移动画，窗口滚动条会跟着闪现。
const enteredProjects = new Set<string>();
// 已经问过舞台要不要播入库动画的项目：页签切换会重挂载，每个项目只问一次。
const intakeAsked = new Set<string>();
const enteredDirectories = new Set<string>();
const meterEntered = new Set<string>();
// 圆环与竖进度条的「当前显示值」：数据刷新时从上次位置续播，而不是从 0 重放。
const ringShown = new Map<string, number>();
const meterShown = new Map<string, number>();

function drawRing(canvas: HTMLCanvasElement | null, percent: number) {
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  const center = 160;
  const start = -Math.PI / 2;
  const value = Math.max(0, Math.min(100, percent));
  const arc = (color: string, portion: number) => {
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.arc(center, center, center - 16, start, start + 2 * Math.PI * portion);
    ctx.stroke();
  };
  ctx.clearRect(0, 0, 320, 320);
  ctx.lineWidth = 17;
  ctx.lineCap = 'round';
  arc('#e5e3e0', 1);
  if (value > 0) arc(OWN_TONE, value / 100);
}

export function ProjectShell({ projectId, tab, children }: { projectId: string; tab: string; children: ReactNode }) {
  const { data, loading, error, refresh } = useProject();
  const { logout } = useSession();
  const toast = useToast();

  // 左栏打开时交给智能体窗口的项目快照；只含展示所需字段，不带任何凭据。
  const agentsContext = useMemo<AgentProjectSnapshot | null>(() => {
    const project = data?.project;
    // 路由切换的瞬间 data 可能还停在上一项目：宁可不传，也不要让智能体窗口显示错误项目。
    if (!project || project.id !== projectId) return null;
    return {
      id: project.id,
      name: project.name,
      tasks: (data?.tasks ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        rev: item.task_rev,
        state: item.state,
        // 服务端 acceptance 是 TEXT NOT NULL DEFAULT ''，可能为空、可能多行；
        // 运行时仍兜一层，避免旧数据返回 null 时整份快照被拒。
        acceptance: typeof item.acceptance === 'string' ? item.acceptance : '',
      })),
    };
  }, [data, projectId]);

  function pushContext(context: AgentProjectSnapshot | null) {
    try {
      const pending = window.neralDesktop?.setAgentsContext?.(context);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* 桌面宿主可能已退出 */ }
  }

  // 项目数据刷新后同步快照；连续刷新只发最后一次。
  useEffect(() => {
    if (!agentsContext) return;
    const timer = setTimeout(() => pushContext(agentsContext), 150);
    return () => clearTimeout(timer);
  }, [agentsContext]);

  // 退项目、退出登录或导航离开：清空快照，避免智能体窗口继续挂着旧项目。
  useEffect(() => () => pushContext(null), [projectId]);

  async function openAgents() {
    try {
      if (await window.neralDesktop?.openAgents(agentsContext)) return;
    } catch { /* The desktop host may already be closing. */ }
    toast(tr('无法打开多智能体工作台，请重试或使用 Ctrl + Shift + J。', 'Could not open the agent workspace. Retry or press Ctrl + Shift + J.'));
  }
  const [attached, setAttached] = useState<string[]>([]);
  const [entering, setEntering] = useState(true);
  const [techOpen, setTechOpen] = useState(false);
  const [swarmOpen, setSwarmOpen] = useState(false);
  // 页签切换会重新挂载本组件；只在本次会话第一次进入项目时播放入场动画。
  // 用 layout effect 在绘制前撤掉动画，避免重挂载时闪一下位移。
  useLayoutEffect(() => {
    if (enteredProjects.has(projectId)) {
      setEntering(false);
      return;
    }
    enteredProjects.add(projectId);
    const timer = setTimeout(() => setEntering(false), 650);
    return () => clearTimeout(timer);
  }, [projectId]);
  const others = data?.projects.filter((item) => item.id !== projectId) ?? [];

  // 项目第一次入库：让舞台里的角色把项目箱扔进项目目录。
  useEffect(() => {
    if (!data) return;
    const id = data.project.id;
    if (intakeAsked.has(id)) return;
    intakeAsked.add(id);
    let pending = false;
    try {
      pending = sessionStorage.getItem('neral.intake.pending') === id;
      if (pending) sessionStorage.removeItem('neral.intake.pending');
    } catch {
      // 隐私模式下读不到标记：只靠创建时间判断。
    }
    const fresh = Date.now() - Date.parse(data.project.created_at) < 3 * 60_000;
    if (pending || fresh) stageIntake(id, data.project.name);
  }, [data]);
  const chat = useMemo<ChatValue>(
    () => ({
      attached,
      attach: (versionId) => setAttached((current) => (current.includes(versionId) ? current : [...current, versionId])),
      detach: (versionId) => setAttached((current) => current.filter((item) => item !== versionId)),
    }),
    [attached],
  );

  if (loading && !data) {
    return (
      <div className="skeleton" aria-label="正在加载项目">
        <div className="sk-line w40" />
        <div className="sk-box" />
        <div className="sk-line w80" />
        <div className="sk-line w60" />
      </div>
    );
  }
  if (!data || (error && [401, 403, 404].includes(error.status))) {
    return (
      <div className="boot">
        <p>{error?.message ?? '无法加载项目'}</p>
        {error?.status === 401 ? <button className="outline" onClick={() => { pushContext(null); logout(); }}>重新登录</button>
          : <button className="outline" onClick={refresh}>{tr("重试", "Retry")}</button>}
        <Link to="/projects">{tr("返回项目列表", "Back to projects")}</Link>
      </div>
    );
  }
  const base = `/p/${encodeURIComponent(projectId)}`;
  const tech: TechValue = { open: techOpen, toggle: () => setTechOpen((value) => !value), close: () => setTechOpen(false) };
  return (
    <TechContext.Provider value={tech}>
    <ChatContext.Provider value={chat}>
      <div className="work wb">
        <div className={`wb-board wb-page${entering ? ' wb-enter' : ''}`}>
          <aside className="wb-rail" aria-label="项目总览">
            <div className="wb-tools">
              <div className="wb-dock" aria-hidden="true" />
              <Link to="/projects" className="wb-back" aria-label={tr("返回项目列表", "Back to projects")} title={tr("返回项目列表", "Back to projects")} onClick={stageLink('/projects')} />
              <img src="/neral-horizontal-ink.svg" width="74" height="26" alt="Neral" />
            </div>
            <ProgressGauge techOpen={techOpen} onToggleTech={tech.toggle} />
            <h1 className="wb-project-title" title={data.project.goal}>{data.project.name}</h1>
            <nav className="wb-nav" aria-label="项目视图">
              {TABS.map(([key, label, suffix]) => key === 'agents' ? (
                <Fragment key={key}>
                  {window.neralDesktop && <button type="button" onClick={openAgents}
                    title={tr('在新窗口打开 · Ctrl + Shift + J', 'Open in a new window · Ctrl + Shift + J')}>
                    {tr(label, 'Agent workspace')}
                  </button>}
                  {isSelfHosted && <button type="button" aria-haspopup="dialog" onClick={() => setSwarmOpen(true)}>Swarm</button>}
                </Fragment>
              ) : (
                <Link key={key} to={base + suffix} className={tab === key ? 'on' : undefined} aria-current={tab === key ? 'page' : undefined}>{tr(label, {overview:'Workspace',tasks:'Tasks',plan:'Plan',files:'Files',team:'Team',events:'Activity'}[key])}</Link>
              ))}
              {window.neralDesktop?.openFloatingBall ? (
                <button type="button" onClick={() => { void window.neralDesktop?.openFloatingBall?.(); }}
                  title={tr('唤出顶部悬浮球输入或语音指令', 'Open the floating control ball')}>{tr('悬浮球', 'Floating ball')}</button>
              ) : null}
            </nav>
            <DirectoryPanel allowAttach={(isMock || isSelfHosted) && tab === 'overview'} />
            {others.length ? (
              <section className="wb-projects" aria-label="其他项目">
                {others.map((item) => (
                  <Link key={item.id} to={`/p/${encodeURIComponent(item.id)}`} className="wb-project-link" onClick={stageLink(`/p/${encodeURIComponent(item.id)}`)}>{item.name}</Link>
                ))}
              </section>
            ) : null}
          </aside>
          <div className="wb-main">
            {error && <button type="button" className="wb-sync-error" onClick={refresh}>同步失败，点击重试</button>}
            {data.extensionNotices.length > 0 && (
              <div className="wb-extension-notice" role="status">
                {data.extensionNotices.join('；')}
              </div>
            )}
            {children}
            {/* 计划树页自己内嵌画布；其余页签仍以主区浮层展示。 */}
            {tab !== 'overview' && tab !== 'plan' ? <TaskGraph open={techOpen} onClose={tech.close} /> : null}
          </div>
        </div>
      </div>
      {isSelfHosted && swarmOpen && <SwarmPanel key={projectId} projectId={projectId} projectName={data.project.name}
        members={data.members} open onClose={() => setSwarmOpen(false)} />}
    </ChatContext.Provider>
    </TechContext.Provider>
  );
}

function DirectoryPanel({ allowAttach }: { allowAttach: boolean }) {
  const [open, setOpen] = useState(() => !matchMedia('(max-width: 680px)').matches);
  const directoryId = useId();
  useEffect(() => {
    const media = matchMedia('(max-width: 680px)');
    const change = () => setOpen(!media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return (
    <div className="wb-directory-panel">
      <button type="button" className="wb-directory-toggle" aria-expanded={open} aria-controls={directoryId} onClick={() => setOpen((value) => !value)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> 项目目录
      </button>
      <div className="wb-directory-content" id={directoryId} hidden={!open}>
        <Directory allowAttach={allowAttach} />
      </div>
    </div>
  );
}

// ---------- 圆环 + 总进度条（科技树入口） ----------
function ProgressGauge({ techOpen, onToggleTech }: { techOpen: boolean; onToggleTech: () => void }) {
  const { data } = useProject();
  const projectId = data!.project.id;
  const canvas = useRef<HTMLCanvasElement>(null);
  const roll = useRef<HTMLSpanElement>(null);
  const fill = useRef<HTMLElement>(null);
  const pulse = useRef<HTMLDivElement>(null);
  const percent = data!.progress.percent;
  const target = percent ?? 0;
  const first = useRef<boolean | null>(null);
  if (first.current === null) {
    first.current = !meterEntered.has(projectId);
    meterEntered.add(projectId);
  }
  const scopeDelta = data!.scopeDelta;

  // 圆环 0.5s easeOutBack（轻过冲）充能，中央百分比同步老虎机滚动。
  useEffect(() => {
    if (percent === null) {
      drawRing(canvas.current, 0);
      return;
    }
    const from = ringShown.get(projectId) ?? 0;
    if (roll.current) rollTo(roll.current, from, target, { duration: 500 });
    if (from === target || reduce()) {
      ringShown.set(projectId, target);
      drawRing(canvas.current, target);
      return;
    }
    let frame = 0;
    const started = performance.now();
    const c1 = 1.05;
    const c3 = c1 + 1;
    const tick = (time: number) => {
      const t = Math.min(1, (time - started) / 500);
      const eased = 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
      const value = from + (target - from) * eased;
      ringShown.set(projectId, value);
      drawRing(canvas.current, value);
      if (t < 1) frame = requestAnimationFrame(tick);
      else ringShown.set(projectId, target);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [percent, projectId, target]);

  // 竖进度条从上次显示的高度续播到新进度（0.5s，与圆环同步）。
  useEffect(() => {
    const element = fill.current;
    const from = meterShown.get(projectId) ?? 0;
    meterShown.set(projectId, target);
    if (!element || from === target || reduce()) return;
    element.animate([{ height: `${from}%` }, { height: `${target}%` }], { duration: 500, easing: 'cubic-bezier(.2, .9, .25, 1.04)' });
  }, [target, projectId]);

  const tasks = data!.tasks.filter((task) => task.state !== 'cancelled');
  const total = data!.progress.total_points || tasks.reduce((sum, task) => sum + task.points, 0) || 1;
  const allDone = tasks.length > 0 && tasks.every((task) => task.state === 'accepted');
  let walked = 0;
  return (
    <>
      <section className="wb-progress">
        <div className="wb-gauge">
          <div className="wb-ring" role="progressbar" aria-label="项目总进度" aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
            <canvas ref={canvas} width="320" height="320" aria-hidden="true" />
            <div>
              <strong aria-label={percent === null ? tr("待规划", "Not planned") : `${percent}%`}>
                {percent === null ? <small>{tr("待规划", "Not planned")}</small> : <><span className="fx-roll" ref={roll} aria-hidden="true" /><small>%</small></>}
              </strong>
            </div>
          </div>
          <div
            ref={pulse}
            className={`wb-meter${first.current ? ' is-first' : ''}${techOpen ? ' is-pulsing' : ''}`}
            role="button"
            tabIndex={0}
            aria-expanded={techOpen}
            aria-label="打开任务进度图（科技树）"
            title="点击打开任务进度图（科技树）"
            onClick={onToggleTech}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onToggleTech();
              }
            }}
          >
            <i ref={fill} style={{ height: `${target}%` }} />
            {tasks.map((task) => {
              walked += task.points;
              const pct = Math.round((walked / total) * 100);
              const label = `${task.title} · 累计 ${pct}% · 还剩 ${100 - pct}%`;
              return (
                <b
                  key={task.id}
                  className={task.state === 'accepted' ? 'reached' : ''}
                  style={{ top: `${Math.min(100, (walked / total) * 100)}%`, animationDelay: `${80 + tasks.indexOf(task) * 70}ms` }}
                  data-label={label}
                  aria-label={label}
                  title={label}
                  tabIndex={0}
                />
              );
            })}
          </div>
        </div>
        <div className="wb-progress-meta">
          <span>
            已验收 {data!.progress.accepted_points} / {data!.progress.total_points} 点
            {scopeDelta ? ` · 范围 ${scopeDelta > 0 ? `+${scopeDelta}` : scopeDelta} 点` : ''}
          </span>
          <span>
            执行中 {data!.progress.running} · 待验收 {data!.progress.in_review}
            {data!.progress.blocked > 0 ? ` · 阻塞 ${data!.progress.blocked}` : ''}
            {data!.progress.unassigned > 0 ? ` · 待分配 ${data!.progress.unassigned}` : ''}
          </span>
        </div>
      </section>
      {allDone ? <button type="button" className="wb-celebrate" onClick={onToggleTech}>项目已全部完成 · 查看进度图 →</button> : null}
    </>
  );
}

// ---------- 项目目录：资源管理器形式 + 文件筛选 ----------
type Filters = { by: string; category: string; date: string; q: string };
const EMPTY: Filters = { by: '', category: '', date: '', q: '' };

function FilterMenu({ label, value, options, onPick }: { label: string; value: string; options: [string, string][]; onPick: (value: string) => void }) {
  const current = options.find(([key]) => key === value)?.[1] ?? options[0][1];
  const details = useRef<HTMLDetailsElement>(null);
  const nav = useRef<HTMLElement>(null);
  const glide = useRef<HTMLElement>(null);

  const pressed = () => nav.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? nav.current?.querySelector<HTMLButtonElement>('button') ?? null;
  const place = (option: HTMLButtonElement | null, instant = false) => {
    const bar = glide.current;
    if (!option || !bar) return;
    details.current?.classList.add('has-glide');
    bar.classList.toggle('is-instant', instant);
    bar.style.top = `${option.offsetTop}px`;
    bar.style.height = `${option.offsetHeight}px`;
    bar.style.opacity = '1';
    if (instant) {
      void bar.offsetWidth;
      bar.classList.remove('is-instant');
    }
  };
  return (
    <details
      ref={details}
      className="wb-filter"
      onToggle={(event) => { if (event.currentTarget.open) requestAnimationFrame(() => place(pressed(), true)); }}
    >
      <summary title={`${label}：${current}`}>
        <span>{label}</span>
        <b><i>{current}</i></b>
      </summary>
      <nav
        ref={nav}
        aria-label={label}
        onPointerOver={(event) => {
          const option = (event.target as Element).closest<HTMLButtonElement>('button');
          if (option) place(option);
        }}
        onPointerLeave={() => place(pressed())}
      >
        <i className="wb-glide" ref={glide} aria-hidden="true" />
        {options.map(([key, text]) => (
          <button key={key} type="button" aria-pressed={key === value} onClick={(event) => { onPick(key); event.currentTarget.closest('details')?.removeAttribute('open'); }}>{text}</button>
        ))}
      </nav>
    </details>
  );
}

function Directory({ allowAttach }: { allowAttach: boolean }) {
  const { data } = useProject();
  const { profile } = useSession();
  const toast = useToast();
  const chat = useChat();
  const projectId = data!.project.id;
  const [entering, setEntering] = useState(true);
  // 入库动画：箱子落地前项目行先藏起来，落地后高亮一下。
  const intake = useIntake();
  const intakePhase = intake?.projectId === projectId ? intake.phase : null;
  const [landed, setLanded] = useState(false);
  useEffect(() => {
    if (intakePhase !== 'show') {
      setLanded(false);
      return;
    }
    setLanded(true);
    const timer = window.setTimeout(() => setLanded(false), 1600);
    return () => window.clearTimeout(timer);
  }, [intakePhase]);
  useLayoutEffect(() => {
    if (enteredDirectories.has(projectId)) {
      setEntering(false);
      return;
    }
    enteredDirectories.add(projectId);
    const timer = setTimeout(() => setEntering(false), 700);
    return () => clearTimeout(timer);
  }, [projectId]);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [undo, setUndo] = useState<string[]>([]);
  const undoTimer = useRef<number | undefined>(undefined);
  const treeBody = useRef<HTMLDivElement>(null);
  const branchTimers = useRef(new Map<string, number>());
  const files = data!.files;
  const members = data!.members;
  const filtering = Boolean(filters.by || filters.category || filters.date || filters.q);
  const visible = files.filter((file) =>
    !hidden.has(file.version_id) &&
    (!filters.by || file.uploader_id === filters.by) &&
    (!filters.category || file.category === filters.category) &&
    matchesFileName(file.name, filters.q) &&
    inFileDateRange(file.created_at, filters.date));
  const groups = [...new Set(visible.map((file) => file.category))];
  const mode = undo.length ? 'undo' : picked.size ? 'select' : 'default';

  useEffect(() => () => {
    window.clearTimeout(undoTimer.current);
    for (const timer of branchTimers.current.values()) window.clearTimeout(timer);
  }, []);

  const toggle = (key: string, open: boolean) => setClosed((current) => {
    const next = new Set(current);
    if (open) next.delete(key);
    else next.add(key);
    return next;
  });

  // 文件夹展开 / 收起：高度 + 透明度 + 位移缓冲，箭头旋转。
  const animateBranch = (key: string, details: HTMLDetailsElement, opening: boolean) => {
    const content = details.querySelector<HTMLElement>(':scope > .wb-tree-children');
    if (!content) {
      toggle(key, opening);
      return;
    }
    const previous = branchTimers.current.get(key);
    if (previous) window.clearTimeout(previous);
    const finish = () => {
      content.style.transition = '';
      content.style.height = '';
      content.style.opacity = '';
      content.style.transform = '';
      content.style.overflow = '';
      branchTimers.current.delete(key);
    };
    if (opening) {
      toggle(key, true);
      requestAnimationFrame(() => {
        const height = content.scrollHeight;
        content.style.transition = 'none';
        content.style.overflow = 'hidden';
        content.style.height = '0px';
        content.style.opacity = '0';
        content.style.transform = 'translateY(-4px)';
        void content.offsetHeight;
        content.style.transition = 'height .22s cubic-bezier(.22, 1, .36, 1), opacity .2s ease, transform .22s cubic-bezier(.22, 1, .36, 1)';
        content.style.height = `${height}px`;
        content.style.opacity = '1';
        content.style.transform = 'translateY(0)';
        branchTimers.current.set(key, window.setTimeout(finish, 240));
      });
    } else {
      const height = content.getBoundingClientRect().height;
      content.style.transition = 'none';
      content.style.overflow = 'hidden';
      content.style.height = `${height}px`;
      content.style.opacity = getComputedStyle(content).opacity;
      content.style.transform = 'translateY(0)';
      void content.offsetHeight;
      content.style.transition = 'height .2s cubic-bezier(.4, 0, .2, 1), opacity .16s ease, transform .2s cubic-bezier(.4, 0, .2, 1)';
      content.style.height = '0px';
      content.style.opacity = '0';
      content.style.transform = 'translateY(-4px)';
      branchTimers.current.set(key, window.setTimeout(() => {
        finish();
        toggle(key, false);
      }, 210));
    }
  };

  const branch = (key: string, label: string, children: ReactNode, count?: number) => (
    <details
      key={key}
      className="wb-tree-branch"
      open={!closed.has(key)}
      onToggle={(event) => toggle(key, event.currentTarget.open)}
    >
      <summary
        className="wb-tree-row"
        onClick={(event) => {
          if (reduce()) return;
          event.preventDefault();
          const details = event.currentTarget.parentElement as HTMLDetailsElement;
          animateBranch(key, details, !details.open);
        }}
      >
        <span>{label}</span>{count === undefined ? null : <small>{count}</small>}
      </summary>
      <div className="wb-tree-children">{children}</div>
    </details>
  );

  // 引用文件：文件胶囊从来源位置沿弧线飞进输入框，落地后弹入引用栏。
  const attach = async (versionId: string, fromRect: DOMRect | null) => {
    if (chat.attached.includes(versionId)) {
      const row = treeBody.current?.querySelector(`[data-wb-file="${CSS.escape(versionId)}"]`);
      void shake(row, 4);
      return;
    }
    const file = files.find((item) => item.version_id === versionId);
    const target = document.querySelector('.wb-compose-row')?.getBoundingClientRect();
    if (fromRect && target) await fly(fromRect, target, file?.name ?? tr("文件", "Files"));
    chat.attach(versionId);
    requestAnimationFrame(() => {
      const chip = document.querySelector(`.wb-context [data-wb-remove="${CSS.escape(versionId)}"]`);
      void pop(chip, { from: 0.85 });
    });
  };

  const hidePicked = () => {
    const ids = [...picked];
    const rows = ids
      .map((id) => treeBody.current?.querySelector<HTMLElement>(`[data-wb-file="${CSS.escape(id)}"]`))
      .filter((row): row is HTMLElement => Boolean(row));
    Promise.all(rows.map((row) => fxCollapse(row, 220))).then(() => {
      setHidden((current) => new Set([...current, ...ids]));
      setPicked(new Set());
      setUndo(ids);
      window.clearTimeout(undoTimer.current);
      undoTimer.current = window.setTimeout(() => setUndo([]), 5000);
    });
  };

  const undoHide = () => {
    const ids = undo;
    window.clearTimeout(undoTimer.current);
    setUndo([]);
    setHidden((current) => {
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
    requestAnimationFrame(() => {
      ids.forEach((id, index) => {
        const row = treeBody.current?.querySelector<HTMLElement>(`[data-wb-file="${CSS.escape(id)}"]`);
        void fxExpand(row, { delay: index * 40 });
      });
    });
  };

  const fileRow = (file: FileVersion) => (
    <div className={`wb-tree-row wb-tree-leaf${picked.has(file.version_id) ? ' is-picked' : ''}`} key={file.version_id} data-wb-file={file.version_id}>
      {allowAttach ? (
        <button
          type="button"
          className="wb-check"
          aria-pressed={picked.has(file.version_id)}
          aria-label={`选择 ${file.name}`}
          onClick={(event) => {
            const on = !picked.has(file.version_id);
            setPicked((current) => {
              const next = new Set(current);
              if (on) next.add(file.version_id); else next.delete(file.version_id);
              return next;
            });
            setUndo([]);
            window.clearTimeout(undoTimer.current);
            if (on) void pop(event.currentTarget, { from: 0.7, fade: false });
          }}
        />
      ) : null}
      <i className="wb-file-icon" aria-hidden="true" />
      <span className="wb-file-main">
        <button type="button" className="wb-task-link" onClick={() => download(data!.project.id, file.version_id, file.name).catch((cause) => toast(errorMessage(cause)))} title={`下载 ${file.name}`}>
          {file.name} <span className="tag">v{file.version_no}</span>
        </button>
        {filtering ? <span className="wb-file-meta">{nameOf(members, file.uploader_id)} · {CATEGORY_LABEL[file.category] ?? file.category} · {dateLabel(new Date(file.created_at))}</span> : null}
      </span>
      {allowAttach && (chat.attached.includes(file.version_id) ? (
        <button type="button" className="wb-attach" onClick={() => chat.detach(file.version_id)} aria-label={`取消引用 ${file.name}`}>{tr("取消", "Cancel")}</button>
      ) : (
        <button
          type="button"
          className="wb-attach"
          onClick={(event) => void attach(file.version_id, event.currentTarget.closest('.wb-tree-row')?.getBoundingClientRect() ?? null)}
          aria-label={`引用 ${file.name}`}
        >引用</button>
      ))}
    </div>
  );

  const taskRow = (task: Task) => (
    <div className="wb-tree-row wb-tree-leaf" key={task.id}>
      <i className="wb-task-icon" aria-hidden="true" />
      <Link to={`/p/${encodeURIComponent(data!.project.id)}/tasks/${encodeURIComponent(task.id)}`} className="wb-task-link">{task.title}</Link>
    </div>
  );
  const categories = [...new Set(files.map((file) => file.category))];
  const uploaders = [...new Set(files.map((file) => file.uploader_id))];
  return (
    <section className={`wb-dir${entering ? ' dir-enter' : ''}${picked.size ? ' is-selecting' : ''}${intakePhase === 'hide' ? ' is-intake-hide' : ''}${landed ? ' is-intake-land' : ''}`} aria-label={tr("项目目录", "Project files")}>
      <div className="wb-dir-head">
        {mode === 'default' ? (
          <div className="wb-dir-default" key="default">
            <h2>{tr("项目目录", "Project files")}</h2>
            <span className="wb-dir-count" aria-live="polite">
              {visible.length} 项
              {filtering ? <button type="button" className="wb-text-button" onClick={() => setFilters(EMPTY)}>{tr("重置", "Reset")}</button> : null}
            </span>
          </div>
        ) : mode === 'select' ? (
          <div className="wb-dir-alt" key="select">
            <div className="wb-selbar">
              <strong>已选 {picked.size} 项</strong>
              <span className="wb-sel-actions">
                <button type="button" className="wb-pill-btn" onClick={() => {
                  const ids = [...picked];
                  setPicked(new Set());
                  ids.forEach((id, index) => {
                    window.setTimeout(() => {
                      const row = treeBody.current?.querySelector<HTMLElement>(`[data-wb-file="${CSS.escape(id)}"]`);
                      void attach(id, row?.getBoundingClientRect() ?? null);
                    }, index * 70);
                  });
                }}>引用到对话</button>
                <button type="button" className="wb-pill-btn" onClick={hidePicked}>从目录隐藏</button>
                <button type="button" className="wb-text-button" onClick={() => setPicked(new Set())}>{tr("取消", "Cancel")}</button>
              </span>
            </div>
          </div>
        ) : (
          <div className="wb-dir-alt" key="undo">
            <div className="wb-selbar">
              <strong>已隐藏 {undo.length} 个文件</strong>
              <span className="wb-sel-actions">
                <button type="button" className="wb-pill-btn is-dark" onClick={undoHide}>撤销</button>
              </span>
            </div>
          </div>
        )}
      </div>
      <div className="wb-filters" role="group" aria-label="文件筛选">
        <FilterMenu label={tr("成员", "Team")} value={filters.by} options={[['', '全部'], ...uploaders.map((id) => [id, nameOf(members, id)] as [string, string])]} onPick={(by) => setFilters((current) => ({ ...current, by }))} />
        <FilterMenu label={tr("类型", "Type")} value={filters.category} options={[['', '全部'], ...categories.map((category) => [category, CATEGORY_LABEL[category] ?? category] as [string, string])]} onPick={(category) => setFilters((current) => ({ ...current, category }))} />
        <FilterMenu label={tr("日期", "Date")} value={filters.date} options={FILE_DATES} onPick={(date) => setFilters((current) => ({ ...current, date }))} />
        <input className="wb-search" type="search" value={filters.q} placeholder={tr("搜索文件名", "Search files")} aria-label="搜索目录中的文件" onChange={(event) => setFilters((current) => ({ ...current, q: event.target.value }))} />
      </div>
      <div className="wb-tree-body" ref={treeBody}>
        {branch('root', data!.project.name, (
          <>
            {groups.map((category) => branch(`file:${category}`, CATEGORY_LABEL[category] ?? category, visible.filter((file) => file.category === category).map(fileRow), visible.filter((file) => file.category === category).length))}
            {!visible.length ? <p className="wb-empty">{filtering ? '没有符合筛选条件的文件' : '暂无项目文件'}</p> : null}
            {filtering ? null : branch('tasks', '项目任务', data!.tasks.filter((task) => task.state !== 'cancelled').map(taskRow), data!.tasks.filter((task) => task.state !== 'cancelled').length)}
          </>
        ))}
      </div>
      <p className="wb-dir-foot">{profile?.username} · {members.length} 位成员 · {clock(data!.project.created_at)} 创建</p>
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
