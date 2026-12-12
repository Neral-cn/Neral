import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from '../router';
import { useT } from '../state/settings';

// 全局页面（项目之外）的顶部导航。
export function Mast({ actions }: { actions?: ReactNode }) {
  const t = useT();
  return (
    <header className="mast">
      <Link to="/projects" className="wordmark" aria-label={t('Neral 项目')}>
        <img src="/neral-horizontal-ink.svg" width="112" height="40" alt="Neral" />
      </Link>
      {actions}
    </header>
  );
}

export function GlobalPage({ title, intro, actions, mastActions, children }: { title: string; intro?: string; actions?: ReactNode; mastActions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <Mast actions={mastActions} />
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
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('操作失败'));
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
