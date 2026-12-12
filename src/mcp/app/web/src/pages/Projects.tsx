import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isMock, isPrivateWorkspace } from '../api/client';
import { GlobalPage } from '../components/Mast';
import { McpConnectButton } from '../components/McpSetup';
import { SettingsButton } from '../components/Settings';
import { ProjectSetup } from '../components/ProjectSetup';
import { Button, Empty } from '../components/ui';
import { hostProjects, privateConnections, useHostStatus, type PrivateConnection } from '../lib/host';
import { sampleProjects } from '../lib/projectSetup';
import { Link } from '../router';
import { previewMember, previewSummary, useDemoRosters } from '../state/demoRoster';
import { useSession } from '../state/session';
import { useSettings } from '../state/settings';
import type { ProjectSummary } from '../api/types';

// 列表第一次拿到有效内容时给一次轻微入场；之后在同一会话里再回到列表不重播。
let listEntered = false;

export function ProjectsPage() {
  const { t, reduceMotion } = useSettings();
  const list = useRef<HTMLDivElement>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [hostHosted, setHostHosted] = useState<ProjectSummary[]>([]);
  const [connections, setConnections] = useState<PrivateConnection[]>([]);
  const host = useHostStatus();
  const { knownProjects, forgetProject } = useSession();
  const { rosters, credentials } = useDemoRosters();
  const previews = isMock ? rosters.flatMap((roster) => {
    const viewer = previewMember(roster, credentials);
    return viewer ? [previewSummary(roster, viewer)] : [];
  }) : [];
  // 宿主模式下项目由本机项目主机统一登记：未登录过的项目也要出现在列表里。
  useEffect(() => {
    if (!host) return;
    let active = true;
    hostProjects().then(({ items }) => { if (active) setHostHosted(items); }).catch(() => {});
    if (!isPrivateWorkspace) privateConnections().then(({ items }) => { if (active) setConnections(items); }).catch(() => {});
    return () => { active = false; };
  }, [host]);
  const projects = [...new Map([...(isMock ? sampleProjects() : []), ...hostHosted, ...knownProjects, ...previews].map((project) => [project.id, project])).values()];
  const hasProjects = projects.length > 0;
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    if (listEntered) { node.classList.remove('project-list--enter'); return; }
    // 无论当前是否减少动效都认领：设置改变不应补播一次列表入场。
    listEntered = true;
    if (reduceMotion) return;
    let timer = 0;
    const frame = window.requestAnimationFrame(() => {
      node.classList.add('project-list--enter');
      timer = window.setTimeout(() => node.classList.remove('project-list--enter'), 900);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      node.classList.remove('project-list--enter');
    };
  }, [hasProjects, reduceMotion]);

  return (
    <GlobalPage
      title={t('项目列表')}
      intro={isPrivateWorkspace && host ? new URL(host.host_url).host : projects.length + t('个项目')}
      mastActions={<div className="mast-tools"><McpConnectButton /><SettingsButton host={host} onDelete={(projectId) => {
        forgetProject(projectId);
        setHostHosted((items) => items.filter((project) => project.id !== projectId));
        void hostProjects().then(({ items }) => setHostHosted(items)).catch(() => {});
      }} /></div>}
      actions={<>
        {isPrivateWorkspace && <a href="/#/projects" className="outline">{t('返回本机项目')}</a>}
        <Link to="/join" className="outline">{t('加入项目')}</Link>
        <Button variant="solid" onClick={() => setSetupOpen(true)}>{t('新建项目')}</Button>
      </>}
    >
      {projects.length ? (
        <div className="project-list" ref={list}>{projects.map((project) => (
          <Link key={project.id} to={'/p/' + encodeURIComponent(project.id)} className="projectlink">
            <div className="linewrap">
              <strong>{project.name}</strong>
              {project.goal && <span className="meta">{project.goal}</span>}
            </div>
            <span className="tag">{project.percent === null ? t('待规划') : project.percent + '%'}</span>
          </Link>
        ))}</div>
      ) : (
        <Empty>{t('还没有项目。可以新建项目，或使用邀请加入。')}</Empty>
      )}
      {connections.length ? (
        <section aria-label={t('已连接的私有服务器')} className="project-list">
          {connections.map((item) => (
            <a key={item.path} href={item.path + '#/projects'} className="projectlink">
              <strong>{t('私有服务器')}</strong><span className="tag">{new URL(item.origin).host}</span>
            </a>
          ))}
        </section>
      ) : null}
      <ProjectSetup open={setupOpen} onClose={() => setSetupOpen(false)} />
    </GlobalPage>
  );
}
