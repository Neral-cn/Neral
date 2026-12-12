import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, getToken, subscribeEvents } from '../api/client';
import type { Agent, FileVersion, Member, Page, Progress, ProjectEvent, ProjectSummary, Task } from '../api/types';
import { useSession } from './session';
import { previewSummary, type DemoRoster, type RosterMember } from './demoRoster';

export interface ProjectData {
  project: ProjectSummary;
  projects: ProjectSummary[];
  progress: Progress;
  tasks: Task[];
  scheduleTasks?: Task[];
  files: FileVersion[];
  members: Member[];
  agents: Agent[];
  events: ProjectEvent[];
  previewViewerId?: string;
}

interface ProjectValue {
  data: ProjectData | null;
  loading: boolean;
  error: ApiError | null;
  /** 重新拉取快照；写操作成功后调用。 */
  refresh: () => Promise<void>;
}

const ProjectContext = createContext<ProjectValue | null>(null);

export function DemoProjectProvider({ roster, viewer, projects, children }: {
  roster: DemoRoster;
  viewer: RosterMember;
  projects: ProjectSummary[];
  children: ReactNode;
}) {
  const project = previewSummary(roster, viewer);
  const data: ProjectData = {
    project, projects, previewViewerId: viewer.id,
    members: roster.members.filter((member) => member.joined).map((member) => ({
      user_id: member.id, username: member.handle, role: member.role, position: '',
      skills: [], preferred_model: '', weekly_capacity_hours: 0,
    })),
    tasks: [], files: [], agents: [], events: [],
    progress: {
      plan_rev: 0, accepted_points: 0, total_points: 0, percent: 0,
      in_review: 0, blocked: 0, unassigned: 0, event_cursor: 0, running: 0,
    },
  };
  return <ProjectContext.Provider value={{ data, loading: false, error: null, refresh: async () => {} }}>{children}</ProjectContext.Provider>;
}

export async function allPages<T>(load: (cursor?: string) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const result = await load(cursor);
    items.push(...result.items);
    if (!result.next_cursor) return items;
    if (seen.has(result.next_cursor)) throw new Error('服务返回了重复的分页游标');
    seen.add(result.next_cursor);
    cursor = result.next_cursor;
  }
}

export function ProjectProvider({ projectId, children }: { projectId: string; children: ReactNode }) {
  const { refreshProjectSummary } = useSession();
  const [data, setData] = useState<ProjectData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [live, setLive] = useState(false);
  const cursor = useRef(0);
  // 已合并进当前快照的事件序号：首次订阅会重放全部历史，这些事件不再触发全量重拉。
  const snapshotCursor = useRef(0);
  const revision = useRef(0);
  const id = encodeURIComponent(projectId);

  const loadSnapshot = useCallback(async (): Promise<number | null> => {
    const request = ++revision.current;
    const identity = { authToken: getToken() };
    try {
      // 先单独取进度：它的 event_cursor 才是其余快照共同覆盖到的保守边界。
      // 如果和其余接口并行取，较晚返回的进度会把游标推过还没反映进任务、文件、成员快照的事件，
      // 这些事件之后就不再触发重拉，界面会停在旧状态。
      const progress = await api<Progress>('GET', `/projects/${id}/progress`, identity);
      if (request !== revision.current) return null;
      let scheduleTasks: Task[] | undefined;
      const [projects, tasks, files, members, agents] = await Promise.all([
        allPages<ProjectSummary>((cursor) => api('GET', '/projects', { ...identity, query: { cursor } })),
        allPages<Task>(async (cursor) => {
          const tasks = await api<Page<Task> & { schedule?: Task[] }>('GET', `/projects/${id}/tasks`, { ...identity, query: { limit: 100, cursor } });
          if (!cursor) scheduleTasks = tasks.schedule;
          return tasks;
        }),
        allPages<FileVersion>((cursor) => api('GET', `/projects/${id}/file-versions`, { ...identity, query: { limit: 100, cursor } })),
        allPages<Member>((cursor) => api('GET', `/projects/${id}/members`, { ...identity, query: { cursor } })),
        allPages<Agent>((cursor) => api('GET', `/projects/${id}/agents`, { ...identity, query: { cursor } })),
      ]);
      if (request !== revision.current) return null;
      const project = projects.find((item) => item.id === projectId);
      if (!project) throw new ApiError(404, { code: 'NOT_FOUND', message: '项目不存在或无权访问', request_id: '' });
      refreshProjectSummary(project);
      snapshotCursor.current = progress.event_cursor;
      setData((previous) => ({ project, projects, progress, tasks, scheduleTasks, files, members, agents, events: previous?.events ?? [] }));
      setError(null);
      setLive(true);
      return progress.event_cursor;
    } catch (cause) {
      if (request === revision.current) {
        if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
          setLive(false);
          setData(null);
        }
        setError(cause instanceof ApiError ? cause : new ApiError(500, { code: 'INTERNAL_ERROR', message: '加载失败', request_id: '' }));
      }
      return null;
    } finally {
      if (request === revision.current) setLoading(false);
    }
  }, [id, projectId, refreshProjectSummary]);

  const refresh = useCallback(async () => { await loadSnapshot(); }, [loadSnapshot]);

  useEffect(() => {
    setData(null);
    setLive(false);
    setLoading(true);
    cursor.current = 0;
    snapshotCursor.current = 0;
    refresh();
    return () => { revision.current += 1; };
  }, [refresh]);

  // 事件流：首次从 0 开始读历史，之后按事件号续订；收到事件先入列表，再合并刷新快照。
  useEffect(() => {
    if (!live) return;
    let stop = () => {};
    let closed = false;
    let refreshTimer: number | undefined;
    let retryTimer: number | undefined;
    const connect = () => {
      stop = subscribeEvents(
        projectId,
        cursor.current,
        (event) => {
          // 事件按序号有序到达；取最大值避免重放的历史事件把续订游标往回拨。
          cursor.current = Math.max(cursor.current, event.seq);
          setData((previous) => (previous ? { ...previous, events: [...previous.events.filter((item) => item.seq !== event.seq), event].slice(-200) } : previous));
          // 快照已经覆盖的事件只入列表，不重复拉取进度和其余五个接口。
          if (event.seq <= snapshotCursor.current) return;
          window.clearTimeout(refreshTimer);
          refreshTimer = window.setTimeout(() => {
            if (cursor.current > snapshotCursor.current) void refresh();
          }, 150);
        },
        () => {
          stop();
          window.clearTimeout(refreshTimer);
          // 用同一轮快照恢复界面和订阅游标，避免重复请求进度或漏掉恢复期间的新事件。
          void loadSnapshot().then((start) => {
            if (closed) return;
            if (start === null) {
              retryTimer = window.setTimeout(connect, 2000);
              return;
            }
            cursor.current = start;
            connect();
          });
        },
        () => {
          // 连接结束：两秒后按当前游标重连。
          if (!closed) retryTimer = window.setTimeout(connect, 2000);
        },
        (status) => {
          if (closed) return;
          closed = true;
          window.clearTimeout(refreshTimer);
          window.clearTimeout(retryTimer);
          // 使并行快照失效，避免旧数据在拒绝访问后重新打开工作台。
          revision.current += 1;
          setLive(false);
          setData(null);
          setLoading(false);
          setError(new ApiError(status, {
            code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
            message: status === 401 ? '项目身份已失效。' : '项目不存在或无权访问',
            request_id: '',
          }));
        },
      );
    };
    connect();
    return () => {
      closed = true;
      stop();
      window.clearTimeout(refreshTimer);
      window.clearTimeout(retryTimer);
    };
  }, [live, loadSnapshot, projectId, refresh]);

  return <ProjectContext.Provider value={{ data, loading, error, refresh }}>{children}</ProjectContext.Provider>;
}

export function useProject() {
  const value = useContext(ProjectContext);
  if (!value) throw new Error('缺少 ProjectProvider');
  return value;
}

