import { Suspense, lazy, useEffect, useLayoutEffect, type ComponentType } from 'react';
import { isMock } from './api/client';
import { ProjectShell } from './components/ProjectShell';
import { DemoProjectProvider, ProjectProvider } from './state/project';
import { previewMember, previewSummary, useDemoRosters } from './state/demoRoster';
import { Link, navigate, useRoute } from './router';
import { useSession } from './state/session';
import { useSettings } from './state/settings';
import { ProjectsPage } from './pages/Projects';
import { ProjectIdentity } from './pages/Login';
import { NeralLoader } from './components/NeralLoader';

// 预热与真正的路由共用同一份动态 import：浏览器模块缓存命中后，按需加载不会再发请求。
const pageLoaders = {
  join: () => import('./pages/Join'),
  tasks: () => import('./pages/Tasks'),
  files: () => import('./pages/Files'),
  team: () => import('./pages/Team'),
  events: () => import('./pages/Events'),
  workbench: () => import('./pages/Workbench'),
  taskDetail: () => import('./pages/TaskDetail'),
};
type PageKey = keyof typeof pageLoaders;

function RouteUnavailable() {
  const { t } = useSettings();
  return (
    <main className="boot">
      <p role="alert">{t('页面资源加载失败。')}</p>
      <button type="button" className="outline" onClick={() => location.reload()}>{t('重新加载页面')}</button>
      <Link to="/projects">{t('返回项目列表')}</Link>
    </main>
  );
}

function RouteFallback() {
  return <div className="boot"><NeralLoader size="md" /></div>;
}

function lazyPage<Props>(load: () => Promise<ComponentType<Props>>) {
  // A deployed update can replace old chunks. Reloading requests the current HTML and chunk URLs.
  return lazy(async () => {
    try {
      return { default: await load() };
    } catch {
      return { default: RouteUnavailable };
    }
  });
}

// 项目内的页面都在确认身份之后才用得到：首屏只装项目列表和身份页，其余按需加载。
const JoinPage = lazyPage(async () => (await pageLoaders.join()).JoinPage);

// 页面分块解析后直接渲染组件本身，不再经过 React.lazy。React.lazy 的第一次挂载即使模块
// 已经预热也会先 suspend；无 Transition 的更新会等 Suspense 重试（实测约 330ms），
// 这才是首次切到某页明显卡顿的根因。这里在预热完成时把组件记下来，切页时零挂起。
const PAGE_EXPORTS: Record<Exclude<PageKey, 'join'>, string> = {
  tasks: 'TasksPage', files: 'FilesPage', team: 'TeamPage', events: 'EventsPage', workbench: 'Workbench', taskDetail: 'TaskDetail',
};
type AnyPage = ComponentType<any>;
const loadedPages = new Map<PageKey, AnyPage>();
const loadingPages = new Map<PageKey, Promise<void>>();

function loadPage(key: PageKey): Promise<void> {
  const cached = loadingPages.get(key);
  if (cached) return cached;
  const task = pageLoaders[key]()
    .then((module) => { loadedPages.set(key, (module as unknown as Record<string, AnyPage>)[PAGE_EXPORTS[key as Exclude<PageKey, 'join'>]]); })
    // 预热失败（离线、分块被清理等）不留记录：下一次进入该页时照常加载并显示可恢复提示。
    .catch(() => { loadedPages.set(key, RouteUnavailable); loadingPages.delete(key); });
  loadingPages.set(key, task);
  return task;
}

function PageGate({ pageKey, props }: { pageKey: Exclude<PageKey, 'join'>; props: Record<string, unknown> }) {
  if (!loadedPages.has(pageKey)) throw loadPage(pageKey);
  const Page = loadedPages.get(pageKey)!;
  return <Page {...props} />;
}

function warm(key: PageKey) {
  if (key === 'join') {
    void pageLoaders.join().catch(() => {});
    return;
  }
  if (loadedPages.has(key) || loadingPages.has(key)) return;
  void loadPage(key);
}

// 只预热链接指向的那一页：整包预取会抢首屏之后的 CPU 和带宽，换来的是没人打开的页面。
function warmForHref(href: string) {
  const [head, , sub, leaf] = href.replace(/^#/, '').split('/').filter(Boolean);
  if (head === 'join') return warm('join');
  if (head !== 'p') return;
  if (sub === 'tasks') warm(leaf ? 'taskDetail' : 'tasks');
  else if (sub === 'files' || sub === 'team' || sub === 'events') warm(sub);
  else warm('workbench');
}

// 项目外壳（导航、进度、目录、下载状态）在同一个项目内保持挂载，只切换右侧页面。
// 这样切页不会重置布局和目录状态，也不会重复建立 ProjectProvider/SSE。
const PROJECT_PAGES: PageKey[] = ['tasks', 'files', 'team', 'events', 'workbench', 'taskDetail'];

function ProjectRoute({ projectId, sub, leaf }: { projectId: string; sub?: string; leaf?: string }) {
  const tab = sub === 'tasks' ? 'tasks' : sub === 'files' ? 'files' : sub === 'team' ? 'team' : sub === 'events' ? 'events' : 'overview';
  // 项目打开后立刻按导航顺序预热其余页面分块，避免第一次点击与分块求值撞车；
  // 页面仍按需挂载，加载状态照常可见，也不隐藏或跳过任何加载。
  useEffect(() => {
    for (const key of PROJECT_PAGES) warm(key);
  }, [projectId]);
  return (
    <ProjectProvider projectId={projectId}>
      <ProjectShell projectId={projectId} tab={tab}>
        <Suspense fallback={<RouteFallback />}>
          {sub === 'tasks'
            ? (leaf ? <PageGate key={leaf} pageKey="taskDetail" props={{ projectId, taskId: leaf }} /> : <PageGate pageKey="tasks" props={{ projectId }} />)
            : sub === 'files' ? <PageGate pageKey="files" props={{ projectId }} />
            : sub === 'team' ? <PageGate pageKey="team" props={{}} />
            : sub === 'events' ? <PageGate pageKey="events" props={{}} />
            : <PageGate pageKey="workbench" props={{}} />}
        </Suspense>
      </ProjectShell>
    </ProjectProvider>
  );
}

export function App() {
  const route = useRoute();
  const { lang, t } = useSettings();
  const { activateProject, activeProjectId, restoringProjectId, profile } = useSession();
  const [head, id, sub, leaf] = route.segments;
  const projectId = head === 'p' && id ? id : null;
  const { rosters, credentials } = useDemoRosters();
  const roster = isMock ? rosters.find((item) => item.project.id === projectId) : undefined;
  const viewer = previewMember(roster, credentials);
  const demoRoute = Boolean(roster && (roster.preview || credentials[roster.project.id]));
  const removed = Boolean(roster && (
    roster.formerMembers?.some((member) => member.id === profile?.user_id)
    || roster.members.some((member) => member.id === profile?.user_id && !member.joined)
  ));
  const inWorkspace = Boolean(viewer || (projectId && !demoRoute && !removed && activeProjectId === projectId));

  // 鼠标移入或键盘聚焦链接时预热目标页面；没有定时器，也不预取没人打开的页面。
  useEffect(() => {
    const onIntent = (event: Event) => {
      const anchor = (event.target as Element | null)?.closest?.('a[href^="#/"]');
      if (anchor) warmForHref(anchor.getAttribute('href') ?? '');
    };
    document.addEventListener('pointerover', onIntent, { passive: true });
    document.addEventListener('focusin', onIntent);
    return () => {
      document.removeEventListener('pointerover', onIntent);
      document.removeEventListener('focusin', onIntent);
    };
  }, []);

  useLayoutEffect(() => { activateProject(demoRoute ? null : projectId); }, [activateProject, demoRoute, projectId]);
  // 旧 #/p/<id>/plan 链接改写成任务页。路由监听在被动 effect 里才挂上，
  // 放在布局 effect 里发通知会在直接打开旧链接时丢失，页面会停在工作台。
  useEffect(() => {
    if (projectId && sub === 'plan') navigate('/p/' + encodeURIComponent(projectId) + (demoRoute ? '' : '/tasks'), true);
  }, [demoRoute, projectId, sub]);
  useLayoutEffect(() => {
    document.body.classList.add('neral');
    document.body.classList.toggle('project-page', inWorkspace);
    document.title = projectId ? (inWorkspace ? t('项目工作台 · Neral') : t('项目身份 · Neral')) : head === 'join' ? t('加入项目 · Neral') : t('项目列表 · Neral');
  }, [head, inWorkspace, lang, projectId, t]);

  if (projectId) {
    if (roster && viewer) {
      const projects = rosters.flatMap((item) => {
        const member = previewMember(item, credentials);
        return member ? [previewSummary(item, member)] : [];
      });
      return (
        <DemoProjectProvider key={projectId} roster={roster} viewer={viewer} projects={projects}>
          <ProjectShell projectId={projectId} tab={sub === 'team' ? 'team' : 'overview'}>
            <Suspense fallback={<RouteFallback />}>
              {sub === 'team' ? <PageGate pageKey="team" props={{}} /> : <PageGate pageKey="workbench" props={{}} />}
            </Suspense>
          </ProjectShell>
        </DemoProjectProvider>
      );
    }
    if (demoRoute || removed) {
      return <div className="boot"><p>{removed || credentials[projectId] ? t('你的项目权限已被移出。') : t('请用管理员发来的专属邀请链接加入项目。')}</p><Link to="/projects">{t('返回项目列表')}</Link></div>;
    }
    if (inWorkspace) return <ProjectRoute key={projectId} projectId={projectId} sub={sub} leaf={leaf} />;
    if (restoringProjectId === projectId) return <div className="boot"><NeralLoader size="md" /><p role="status">{t('正在确认项目身份…')}</p></div>;
    return <ProjectIdentity key={projectId} projectId={projectId} />;
  }
  if (head === 'join') return <Suspense fallback={<RouteFallback />}><JoinPage /></Suspense>;
  return <ProjectsPage />;
}
