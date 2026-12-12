import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError, cookieSession, getToken, setToken, subscribeUnauthorized } from '../api/client';
import type { Profile } from '../api/types';

export interface RegisterOutcome {
  profile: Profile;
  project_id: string;
  role: 'manager' | 'member' | 'reviewer';
}

interface SessionValue {
  token: string | null;
  profile: Profile | null;
  ready: boolean;
  /** 模拟服务下的快捷登录；真实环境使用 loginPassword 或 loginWithToken。beforeAdopt 用于登录成功的欢迎动画。 */
  login: (username: string, beforeAdopt?: (profile: Profile) => void | Promise<void>) => Promise<void>;
  /** 正式自托管模式：用户名 + 密码，服务端写入 HttpOnly 会话 Cookie。 */
  loginPassword: (username: string, password: string, beforeAdopt?: (profile: Profile) => void | Promise<void>) => Promise<void>;
  /** 通过一次性邀请注册并直接建立会话；仅自托管模式。 */
  registerWithInvite: (username: string, password: string, inviteToken: string) => Promise<RegisterOutcome>;
  loginWithToken: (token: string, beforeAdopt?: (profile: Profile) => void | Promise<void>) => Promise<void>;
  logout: () => void;
  updateProfile: (profile: Profile) => void;
}

const STORAGE = 'neral.session';
// Cookie 模式下本地只保留一个标记，让现有“已登录”判断和会话作用域继续工作；真实凭据在 HttpOnly Cookie 中。
const COOKIE_MARK = 'cookie';
const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [token, setTokenState] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [ready, setReady] = useState(false);

  const clearProfile = useCallback(() => {
    setTokenState(null);
    setProfile(null);
  }, []);
  const logout = useCallback(() => {
    localStorage.removeItem(STORAGE);
    sessionStorage.removeItem(STORAGE);
    if (cookieSession) {
      // 先撤销服务端会话并清除 Cookie；失败也清理本机显示状态。
      void api('POST', '/auth/logout').catch(() => undefined);
    }
    setToken(null);
    clearProfile();
  }, [clearProfile]);

  useEffect(() => subscribeUnauthorized((rejected) => {
    if (localStorage.getItem(STORAGE) === rejected) localStorage.removeItem(STORAGE);
    if (sessionStorage.getItem(STORAGE) === rejected) sessionStorage.removeItem(STORAGE);
    clearProfile();
  }), [clearProfile]);

  const adopt = useCallback((value: string, me: Profile) => {
    if (!cookieSession) localStorage.setItem(STORAGE, value);
    else localStorage.removeItem(STORAGE);
    sessionStorage.removeItem(STORAGE);
    setToken(value);
    setTokenState(value);
    setProfile(me);
  }, []);

  useEffect(() => {
    if (cookieSession) {
      const controller = new AbortController();
      // 刷新页面后从服务端会话恢复；不把任何凭据写进 localStorage。
      api<Profile>('GET', '/me', { signal: controller.signal })
        .then((me) => {
          if (controller.signal.aborted) return;
          setToken(COOKIE_MARK);
          setTokenState(COOKIE_MARK);
          setProfile(me);
        })
        .catch(() => {
          if (!controller.signal.aborted) clearProfile();
        })
        .finally(() => {
          if (!controller.signal.aborted) setReady(true);
        });
      return () => controller.abort();
    }
    const stored = localStorage.getItem(STORAGE) ?? sessionStorage.getItem(STORAGE);
    if (!stored) {
      setReady(true);
      return;
    }
    const controller = new AbortController();
    setToken(stored);
    api<Profile>('GET', '/me', { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted && getToken() === stored) adopt(stored, value);
      })
      .catch(() => {
        if (!controller.signal.aborted && getToken() === stored) setToken(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setReady(true);
      });
    return () => controller.abort();
  }, [adopt, clearProfile]);

  const value = useMemo<SessionValue>(
    () => ({
      token,
      profile,
      ready,
      login: async (username, beforeAdopt) => {
        const result = await api<{ access_token: string; profile: Profile }>('POST', '/auth/dev-login', { body: { username } });
        if (beforeAdopt) await beforeAdopt(result.profile);
        adopt(result.access_token, result.profile);
      },
      loginPassword: async (username, password, beforeAdopt) => {
        const result = await api<{ profile: Profile }>('POST', '/auth/login', { body: { username, password } });
        if (beforeAdopt) await beforeAdopt(result.profile);
        adopt(COOKIE_MARK, result.profile);
      },
      registerWithInvite: async (username, password, inviteToken) => {
        const result = await api<RegisterOutcome>('POST', '/auth/register', {
          body: { username, password, invite_token: inviteToken },
        });
        adopt(COOKIE_MARK, result.profile);
        return result;
      },
      loginWithToken: async (value, beforeAdopt) => {
        try {
          setToken(value);
          const me = await api<Profile>('GET', '/me');
          if (beforeAdopt) await beforeAdopt(me);
          adopt(value, me);
        } catch (error) {
          if (getToken() === value) setToken(null);
          throw error;
        }
      },
      logout,
      updateProfile: setProfile,
    }),
    [token, profile, ready, adopt, logout],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error('缺少 SessionProvider');
  return value;
}

export const errorMessage = (error: unknown) => (error instanceof ApiError ? error.message : error instanceof Error ? error.message : '操作失败');
