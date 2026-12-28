import { useLanguage } from './lib/language';
import { useEffect, useState } from 'react';
import { isSelfHosted } from './api/client';
import { RuntimeBar } from './components/RuntimeBar';
import { NeralLoader } from './components/NeralLoader';
import { NeralStage } from './components/NeralStage';
import { ConversationProvider } from './state/conversation';
import { ProjectProvider } from './state/project';
import { useRoute } from './router';
import { useSession } from './state/session';
import { EventsPage } from './pages/Events';
import { FilesPage } from './pages/Files';
import { JoinPage } from './pages/Join';
import { Login } from './pages/Login';
import { PlanPage } from './pages/Plan';
import { ProfilePage } from './pages/Profile';
import { ProjectsPage } from './pages/Projects';
import { TaskDetail } from './pages/TaskDetail';
import { TasksPage } from './pages/Tasks';
import { TeamPage } from './pages/Team';
import { Workbench } from './pages/Workbench';

function ProjectRoute({ projectId, sub, leaf }: { projectId: string; sub?: string; leaf?: string }) {
  const [runtimeAnchor, setRuntimeAnchor] = useState<HTMLDivElement | null>(null);
  return (
    <ProjectProvider projectId={projectId}>
      {sub === 'tasks' ? (leaf ? <TaskDetail key={leaf} projectId={projectId} taskId={leaf} /> : <TasksPage projectId={projectId} />)
        : sub === 'plan' ? <PlanPage projectId={projectId} />
        : sub === 'files' ? <FilesPage projectId={projectId} />
        : sub === 'team' ? <TeamPage projectId={projectId} />
        : sub === 'events' ? <EventsPage projectId={projectId} />
        : <Workbench projectId={projectId} runtimeControls={<div className="wb-runtime-slot" ref={setRuntimeAnchor} />} />}
      <RuntimeBar projectId={projectId} anchor={runtimeAnchor} />
    </ProjectProvider>
  );
}

export function App() {
  useLanguage();
  const route = useRoute();
  const { profile, ready, token } = useSession();
  // 本地服务下 /me 往往在首帧内完成，加载页会一闪而过；
  // 至少展示 900ms，让官方标志旋转真正可见。
  const [splash, setSplash] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setSplash(false), 900);
    return () => window.clearTimeout(timer);
  }, []);
  const [head, id, sub, leaf] = route.segments;

  useEffect(() => {
    document.body.classList.toggle('neral', Boolean(profile));
    document.body.classList.toggle('project-page', head === 'p');
    document.title = 'Neral';
  }, [profile, head]);

  if (!ready || splash) return <div className="boot"><NeralLoader size="lg" slow={false} className="boot-mark" label="正在加载工作台" /><span>正在加载…</span></div>;
  if (!profile || !token) {
    // 正式自托管模式下，邀请链接对未登录访客显示注册表单，而不是先跳登录。
    if (isSelfHosted && head === 'join') return <JoinPage />;
    return <Login />;
  }
  return (
    <ConversationProvider key={token} userId={profile.user_id} token={token}>
      {head === 'p' && id ? <ProjectRoute key={id} projectId={id} sub={sub} leaf={leaf} />
        : head === 'me' ? <ProfilePage />
        : head === 'join' ? <JoinPage />
        : <ProjectsPage key={profile.user_id} />}
      <NeralStage route={route} />
    </ConversationProvider>
  );
}
