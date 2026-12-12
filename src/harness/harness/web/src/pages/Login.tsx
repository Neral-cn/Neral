import { tr } from '../lib/language';
import { useEffect, useRef, useState } from 'react';
import { api, isMock, isSelfHosted } from '../api/client';
import type { Page } from '../api/types';
import { Avatar, Button, Field, FormError, FormFoot } from '../components/ui';
import { NeralLoader } from '../components/NeralLoader';
import { Link } from '../router';
import { TONES } from '../lib/format';
import { shake, wait } from '../lib/fx';
import { errorMessage, useSession } from '../state/session';

interface DevUser {
  user_id: string;
  username: string;
  position: string;
}

export function Login() {
  const { login, loginPassword, loginWithToken } = useSession();
  const [users, setUsers] = useState<DevUser[]>([]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyUser, setBusyUser] = useState('');
  const [error, setError] = useState('');
  const [welcome, setWelcome] = useState('');
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!isMock) return;
    api<Page<DevUser>>('GET', '/auth/dev-users')
      .then((result) => setUsers(result.items))
      .catch(() => setUsers([]));
  }, []);

  const run = async (action: () => Promise<void>, element?: HTMLElement | null) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
      // 失败：表单 / 卡片横向轻抖并变红，再恢复。
      const target = element ?? form.current;
      if (target) {
        target.classList.add('is-error');
        void shake(target);
        window.setTimeout(() => target.classList.remove('is-error'), 450);
      }
    } finally {
      setBusy(false);
      setBusyUser('');
    }
  };

  // 登录成功：先显示「欢迎回来」卡片和「已验证」胶囊，再进入工作台。
  const greet = (name: string) => async () => {
    setWelcome(name);
    await wait(820);
  };

  return (
    <main className="signin">
      <img src="/neral-horizontal-ink.svg" width="150" height="53" alt="Neral" />
      {welcome ? (
        <div className="fx-welcome" role="status">
          <h3>{tr('欢迎回来，','Welcome, ')}{welcome}</h3>
          <p>{tr("正在打开你的协作工作台…", "Opening workspace\u2026")}</p>
          <span className="fx-verified"><i className="fx-check" aria-hidden="true" />{tr("已验证", "Verified")}</span>
        </div>
      ) : (
        <>
          <h1>{tr("登录", "Sign in")}</h1>
          {isSelfHosted ? (
            <>
              <p className="intro">{tr("使用服务主机上的账号登录。新成员请打开一次性邀请链接完成注册。", "Sign in to your host account. New members can register with a one-time invitation link.")}</p>
              <form
                ref={form}
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(() => loginPassword(username, password, greet(username.trim())));
                }}
              >
                <Field label={tr("用户名", "Username")}>
                  <input name="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" maxLength={32} required />
                </Field>
                <Field label={tr("密码", "Password")}>
                  <input name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" maxLength={256} required />
                </Field>
                <FormError>{error}</FormError>
                <FormFoot>
                  <span className="hint">{tr("收到邀请？","Invited? ")}<Link to="/join">{tr("打开邀请链接", "Open invitation")}</Link></span>
                  <Button type="submit" variant="solid" disabled={busy || !username.trim() || !password}>
                    {busy ? <><NeralLoader label={tr("正在验证…", "Signing in\u2026")} />验证中…</> : tr("登录", "Sign in")}
                  </Button>
                </FormFoot>
              </form>
            </>
          ) : (
            <>
              <p className="intro">{isMock && users.length ? '选择项目成员进入项目协作。' : '输入内网身份服务签发的访问令牌。'}</p>
              {isMock && users.length ? (
                <section aria-label={tr("项目成员", "Project members")}>
                  <h2>{tr("项目成员", "Project members")}</h2>
                  <div className="signin-cards">
                    {users.map((user, index) => (
                      <button
                        key={user.user_id}
                        type="button"
                        className="signin-card"
                        disabled={busy}
                        onClick={(event) => {
                          setBusyUser(user.username);
                          void run(() => login(user.username, greet(user.username)), event.currentTarget);
                        }}
                      >
                        {busy && busyUser === user.username
                          ? <NeralLoader size="md" label="正在登录…" />
                          : <Avatar name={user.username} tone={TONES[index % TONES.length]} />}
                        <span>
                          <strong>{user.username}</strong>
                          <small>{user.position}</small>
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              ) : null}
              <form
                ref={form}
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async () => {
                    const value = token.trim().replace(/^Bearer\s+/i, '');
                    await loginWithToken(value, async (profile) => {
                      setWelcome(profile.username);
                      await wait(820);
                    });
                  });
                }}
              >
                <Field label="访问令牌">
                  <input type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="粘贴访问令牌" autoComplete="off" />
                </Field>
                <FormError>{error}</FormError>
                <FormFoot>
                  <Button type="submit" variant="solid" disabled={busy || !token.trim()}>
                    {busy ? <><NeralLoader label={tr("正在验证…", "Signing in\u2026")} />验证中…</> : '用令牌登录'}
                  </Button>
                </FormFoot>
              </form>
            </>
          )}
        </>
      )}
    </main>
  );
}
