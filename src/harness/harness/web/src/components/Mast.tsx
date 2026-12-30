import { tr } from '../lib/language';
import { Settings } from './Settings';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from '../router';
import { useSession } from '../state/session';

// 全局页面（项目之外）的顶部导航。
export function Mast() {
  const { profile, logout } = useSession();
  return (
    <header className="mast">
      <Link to="/projects" className="wordmark" aria-label="Neral 项目">
        <img src="/neral-horizontal-ink.svg" width="112" height="40" alt="Neral" />
      </Link>
      <nav aria-label={tr("主导航", "Navigation")}>
        {profile ? (
          <>
            <Link to="/projects">{tr("项目", "Projects")}</Link>
            <Link to="/me">{tr("档案", "Profile")}</Link>
            <Link to="/join">{tr("加入", "Join")}</Link>
            {window.neralDesktop?.openFloatingBall ? (
              <button type="button" className="ball-entry" onClick={() => { void window.neralDesktop?.openFloatingBall?.(); }}
                title={tr("唤出顶部悬浮球输入或语音指令", "Open the floating control ball")}>{tr("悬浮球", "Floating ball")}</button>
            ) : null}
            <button className="login" onClick={logout} title={tr("退出登录", "Sign out")}>{profile.username} · {tr("退出","Sign out")}</button>
            <Settings />
          </>
        ) : <Link to="/projects">{tr("登录", "Sign in")}</Link>}
      </nav>
    </header>
  );
}

export function GlobalPage({ title, intro, actions, children }: { title: string; intro?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <Mast />
      <main className="work">
        <div className="heading">
          <div className="linewrap">
            <h1>{title}</h1>
            {intro ? <p>{intro}</p> : null}
          </div>
          {actions ? <div className="actions">{actions}</div> : null}
        </div>
        {children}
      </main>
    </>
  );
}

export function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

export function preventSubmit(handler: () => void) {
  return (event: FormEvent) => {
    event.preventDefault();
    handler();
  };
}
