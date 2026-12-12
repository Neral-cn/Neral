import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, BASE, setToken } from '../api/client';
import type { Page, Profile, ProjectSummary } from '../api/types';
import { t } from '../i18n';

type Credential = { token: string; profile: Profile; project: ProjectSummary };

interface SessionValue {
  activeProjectId: string | null;
  restoringProjectId: string | null;
  knownProjects: ProjectSummary[];
  profile: Profile | null;
  activateProject: (projectId: string | null) => void;
  rememberProject: (project: ProjectSummary, token: string, profile: Profile) => void;
  refreshProjectSummary: (project: ProjectSummary) => void;
  forgetProject: (projectId: string) => void;
  logout: () => void;
  updateProfile: (profile: Profile) => void;
}

export interface DemoMember {
  user_id: string;
  username: string;
  position: string;
}

const STORAGE = BASE.startsWith('/private/') ? 'neral.project-sessions.' + BASE : 'neral.project-sessions';
const SessionContext = createContext<SessionValue | null>(null);

function readCredentials(): Map<string, Credential> {
  try {
    const items = JSON.parse(sessionStorage.getItem(STORAGE) ?? '[]') as Credential[];
    return new Map(items.filter((item) => item?.token && item.profile?.user_id && item.project?.id)
      .map((item) => [item.project.id, item]));
  } catch {
    return new Map();
  }
}

export const demoMembers = () => api<Page<DemoMember>>('GET', '/auth/dev-users', { authToken: null });

export const demoCredential = (username: string) => api<{ access_token: string; profile: Profile }>(
  'POST', '/auth/dev-login', { authToken: null, body: { username } },
);

export const readProfile = (credential: string) => api<Profile>('GET', '/me', { authToken: credential });

export async function readProjectMembership(projectId: string, credential: string): Promise<ProjectSummary> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: Page<ProjectSummary> = await api('GET', '/projects', { authToken: credential, query: { cursor } });
    const project = page.items.find((item) => item.id === projectId);
    if (project) return project;
    cursor = page.next_cursor ?? undefined;
    if (cursor) {
      if (seen.has(cursor)) throw new Error('服务返回了重复的分页游标');
      seen.add(cursor);
    }
  } while (cursor);
  throw new ApiError(403, { code: 'FORBIDDEN', message: '这个身份尚未加入该项目', request_id: '' });
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [saved] = useState(readCredentials);
  const [knownProjects, setKnownProjects] = useState(() => [...saved.values()].map(({ project }) => project));
  const [active, setActive] = useState<Credential | null>(null);
  const [restoringProjectId, setRestoringProjectId] = useState<string | null>(null);
  const target = useRef<string | null>(null);
  const revision = useRef(0);

  const persist = useCallback(() => {
    const entries = [...saved.values()];
    setKnownProjects(entries.map(({ project }) => project));
    try {
      sessionStorage.setItem(STORAGE, JSON.stringify(entries));
    } catch {
      // 存储受限时仍可在当前页面继续操作。
    }
  }, [saved]);

  const adopt = useCallback((credential: Credential | null) => {
    setToken(credential?.token ?? null);
    setActive(credential);
  }, []);

  const rememberProject = useCallback((project: ProjectSummary, token: string, profile: Profile) => {
    const credential = { project, token, profile };
    saved.set(project.id, credential);
    persist();
    if (target.current !== project.id) return;
    revision.current += 1;
    setRestoringProjectId(null);
    adopt(credential);
  }, [saved, persist, adopt]);

  const activateProject = useCallback((projectId: string | null) => {
    target.current = projectId;
    const request = ++revision.current;
    adopt(null);
    const credential = projectId ? saved.get(projectId) : undefined;
    setRestoringProjectId(credential ? credential.project.id : null);
    if (!credential || !projectId) return;
    Promise.all([readProjectMembership(projectId, credential.token), readProfile(credential.token)])
      .then(([project, profile]) => {
        if (request === revision.current) rememberProject(project, credential.token, profile);
      })
      .catch((cause) => {
        if (request !== revision.current) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          saved.delete(projectId);
          persist();
        }
        setRestoringProjectId(null);
      });
  }, [saved, persist, adopt, rememberProject]);

  const refreshProjectSummary = useCallback((project: ProjectSummary) => {
    const credential = saved.get(project.id);
    if (!credential || JSON.stringify(credential.project) === JSON.stringify(project)) return;
    saved.set(project.id, { ...credential, project });
    persist();
  }, [saved, persist]);

  const forgetProject = useCallback((projectId: string) => {
    if (target.current === projectId) {
      target.current = null;
      revision.current += 1;
      setRestoringProjectId(null);
      adopt(null);
    }
    if (saved.delete(projectId)) persist();
  }, [saved, persist, adopt]);

  const logout = () => {
    if (target.current) saved.delete(target.current);
    persist();
    revision.current += 1;
    setRestoringProjectId(null);
    adopt(null);
  };

  const updateProfile = (profile: Profile) => {
    if (!active) return;
    const latestProject = saved.get(active.project.id)?.project ?? active.project;
    rememberProject(latestProject, active.token, profile);
  };

  return (
    <SessionContext.Provider value={{
      activeProjectId: active?.project.id ?? null,
      restoringProjectId,
      knownProjects,
      profile: active?.profile ?? null,
      activateProject,
      rememberProject,
      refreshProjectSummary,
      forgetProject,
      logout,
      updateProfile,
    }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error('缺少 SessionProvider');
  return value;
}

export const errorMessage = (error: unknown) => t(error instanceof Error ? error.message : '操作失败');
