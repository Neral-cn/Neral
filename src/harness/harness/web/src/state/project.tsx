import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, subscribeEvents } from '../api/client';
import type { Agent, FileVersion, Job, Member, Page, PlanHead, PlanTemplate, Progress, ProjectEvent, ProjectSummary, Task } from '../api/types';

interface Snapshot {
  project: ProjectSummary;
  projects: ProjectSummary[];
  progress: Progress;
  tasks: Task[];
  files: FileVersion[];
  planHead: PlanHead;
  events: ProjectEvent[];
  scopeDelta: number | null;
}

interface Extensions {
  members: Member[];
  agents: Agent[];
  templates: PlanTemplate[];
}

export interface ProjectData extends Snapshot, Extensions {
  extensionNotices: string[];
}

interface ProjectValue {
  data: ProjectData | null;
  loading: boolean;
  error: ApiError | null;
  refresh: () => Promise<void>;
}

const ProjectContext = createContext<ProjectValue | null>(null);
const EMPTY_EXTENSIONS: Extensions = { members: [], agents: [], templates: [] };
const CORE = ['project', 'progress', 'tasks', 'files', 'planHead'] as const;
type CoreKey = typeof CORE[number];
type ExtensionKey = keyof Extensions;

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
  const path = '/projects/' + encodeURIComponent(projectId);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [extensions, setExtensions] = useState<Extensions>(EMPTY_EXTENSIONS);
  const [notices, setNotices] = useState<Partial<Record<ExtensionKey, string>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [stream, setStream] = useState<{ after: number } | null>(null);
  const lastSeq = useRef(0);
  const coreRequest = useRef<{ controller: AbortController; keys: Set<CoreKey> } | null>(null);
  const extensionRequests = useRef(new Map<ExtensionKey, AbortController>());

  const refreshCore = useCallback(async (keys: Iterable<CoreKey> = CORE) => {
    // Carry forward any slices from the superseded request.
    const request = { controller: new AbortController(), keys: new Set([...coreRequest.current?.keys ?? [], ...keys]) };
    coreRequest.current?.controller.abort();
    coreRequest.current = request;
    const { signal } = request.controller;
    try {
      // Read the cursor first, so every slice in a new snapshot is at least as recent.
      const progress = request.keys.has('progress') ? await api<Progress>('GET', path + '/progress', { signal }) : undefined;
      const [projects, tasks, files, planHead] = await Promise.all([
        request.keys.has('project') ? allPages<ProjectSummary>((cursor) => api('GET', '/projects', { query: { cursor }, signal })) : undefined,
        request.keys.has('tasks') ? allPages<Task>((cursor) => api('GET', path + '/tasks', { query: { limit: 100, cursor }, signal })) : undefined,
        request.keys.has('files') ? allPages<FileVersion>((cursor) => api('GET', path + '/file-versions', { query: { limit: 100, cursor }, signal })) : undefined,
        request.keys.has('planHead') ? api<PlanHead>('GET', path + '/plan', { signal }) : undefined,
      ]);
      if (coreRequest.current !== request || signal.aborted) return;
      const project = projects?.find((item) => item.id === projectId);
      if (projects && !project) throw new ApiError(404, { code: 'NOT_FOUND', message: '项目不存在或无权访问', request_id: '' });
      setSnapshot((previous) => {
        if (!previous) {
          return project && projects && progress && tasks && files && planHead
            ? { project, projects, progress, tasks, files, planHead, events: [], scopeDelta: null }
            : null;
        }
        const scopeDelta = progress && progress.plan_rev !== previous.progress.plan_rev
          ? progress.total_points - previous.progress.total_points || null
          : previous.scopeDelta;
        return {
          project: project ?? previous.project, projects: projects ?? previous.projects, progress: progress ?? previous.progress,
          tasks: tasks ?? previous.tasks, files: files ?? previous.files, planHead: planHead ?? previous.planHead,
          events: previous.events, scopeDelta,
        };
      });
      setError(null);
      if (progress) setStream((current) => current ?? { after: progress.event_cursor });
      return progress;
    } catch (cause) {
      if (coreRequest.current === request && !signal.aborted) {
        setError(cause instanceof ApiError ? cause : new ApiError(500, { code: 'INTERNAL_ERROR', message: '加载失败', request_id: '' }));
      }
    } finally {
      if (coreRequest.current === request) {
        coreRequest.current = null;
        setLoading(false);
      }
    }
  }, [path, projectId]);

  const loadExtension = useCallback(async <K extends ExtensionKey,>(key: K, label: string) => {
    const requests = extensionRequests.current;
    requests.get(key)?.abort();
    const controller = new AbortController();
    requests.set(key, controller);
    const { signal } = controller;
    try {
      const items = await allPages<Extensions[K][number]>((cursor) => api('GET', path + '/' + key, { query: { cursor }, signal }));
      if (signal.aborted) return;
      setExtensions((previous) => ({ ...previous, [key]: items }));
      setNotices((previous) => ({ ...previous, [key]: undefined }));
    } catch (cause) {
      if (signal.aborted) return;
      const missing = cause instanceof ApiError && [404, 501].includes(cause.status);
      setExtensions((previous) => ({ ...previous, [key]: [] }));
      setNotices((previous) => ({ ...previous, [key]: label + (missing ? '暂不可用（服务未提供此接口）' : '加载失败') }));
    } finally {
      if (requests.get(key) === controller) requests.delete(key);
    }
  }, [path]);

  const refresh = useCallback(async () => { await refreshCore(); }, [refreshCore]);
  useEffect(() => {
    const requests = extensionRequests.current;
    void refresh();
    void loadExtension('templates', '规划模板');
    void loadExtension('members', '项目成员');
    void loadExtension('agents', '项目 Agent');
    return () => {
      coreRequest.current?.controller.abort();
      coreRequest.current = null;
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    };
  }, [loadExtension, refresh]);

  useEffect(() => {
    if (!stream) return;
    lastSeq.current = Math.max(lastSeq.current, stream.after);
    let stop = () => {};
    let closed = false;
    let refreshTimer: number | undefined;
    let retryTimer: number | undefined;
    const pending = new Set<CoreKey>();
    const recover = async () => {
      const progress = await refreshCore();
      if (closed) return;
      if (progress) {
        // The next effect connects after React commits the refreshed snapshot.
        setStream({ after: progress.event_cursor });
      } else retryTimer = window.setTimeout(recover, 2000);
    };

    const connect = () => {
      stop = subscribeEvents(projectId, lastSeq.current, (event) => {
        if (closed || event.seq <= lastSeq.current) return;
        lastSeq.current = event.seq;
        setSnapshot((previous) => previous && { ...previous, events: [...previous.events, event].slice(-200) });
        pending.add('progress');
        const type = event.type;
        if (type.startsWith('task.') || type.startsWith('run.') || type.startsWith('submission.')) {
          pending.add('tasks');
          if (event.state === 'succeeded' || /[.](succeeded|submitted)$/.test(type)) pending.add('files');
        } else if (type.startsWith('file.')) {
          pending.add('files');
        } else if (type.startsWith('member.') || type.startsWith('agent.')) {
          pending.add('tasks');
          void loadExtension('agents', '项目 Agent');
          if (type.startsWith('member.')) void loadExtension('members', '项目成员');
        } else {
          for (const key of CORE) pending.add(key);
        }
        refreshTimer ??= window.setTimeout(() => {
          refreshTimer = undefined;
          void refreshCore(pending);
          pending.clear();
        }, 150);
      }, () => {
        stop();
        window.clearTimeout(refreshTimer);
        pending.clear();
        void recover();
      }, () => {
        if (!closed) retryTimer = window.setTimeout(connect, 2000);
      });
    };

    connect();
    return () => {
      closed = true;
      stop();
      window.clearTimeout(refreshTimer);
      window.clearTimeout(retryTimer);
    };
  }, [loadExtension, projectId, refreshCore, stream]);

  const data = snapshot && {
    ...snapshot, ...extensions, extensionNotices: Object.values(notices).filter((notice): notice is string => Boolean(notice)),
  };
  return <ProjectContext.Provider value={{ data, loading, error, refresh }}>{children}</ProjectContext.Provider>;
}

export function useProject() {
  const value = useContext(ProjectContext);
  if (!value) throw new Error('缺少 ProjectProvider');
  return value;
}

/** 轮询一个计划作业直到结束，返回最终状态。 */
export async function waitForJob(projectId: string, jobId: string, onUpdate?: (job: Job) => void): Promise<Job> {
  const path = '/projects/' + encodeURIComponent(projectId) + '/plan-jobs/' + encodeURIComponent(jobId);
  // 模型服务最多等待 90 秒，再留出作业排队和模板回退的时间。
  for (let attempt = 0; attempt < 310; attempt += 1) {
    const job = await api<Job>('GET', path);
    onUpdate?.(job);
    if (job.state === 'published' || job.state === 'failed' || job.state === 'superseded') return job;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error('作业状态未在预期时间内结束');
}
