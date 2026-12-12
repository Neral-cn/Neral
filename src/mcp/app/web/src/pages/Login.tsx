import { useEffect, useState } from 'react';
import { isIntegrated, isMock } from '../api/client';
import { Avatar, Button, Field, FormError, FormFoot, Notice } from '../components/ui';
import { useSubmit } from '../components/Mast';
import { TONES } from '../lib/format';
import { hostProjects, hostSession, useHostStatus } from '../lib/host';
import { Link } from '../router';
import { demoCredential, demoMembers, errorMessage, readProfile, readProjectMembership, useSession, type DemoMember } from '../state/session';
import { useT } from '../state/settings';

const examples: Record<string, { name: string; members: string[] }> = {
  p_report: { name: '客户调研报告', members: ['u_admin', 'u_lin', 'u_zhou'] },
  p_brand: { name: '品牌活动策划', members: ['u_lin', 'u_zhou'] },
};

export function ProjectIdentity({ projectId }: { projectId: string }) {
  const { knownProjects, rememberProject } = useSession();
  const t = useT();
  const [users, setUsers] = useState<DemoMember[]>([]);
  const [membersError, setMembersError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [token, setToken] = useState('');
  const check = useSubmit();
  const host = useHostStatus();
  const [ownedProject, setOwnedProject] = useState<{ name: string } | null | undefined>(undefined);
  const example = isMock ? examples[projectId] : undefined;
  const name = knownProjects.find((project) => project.id === projectId)?.name ?? ownedProject?.name ?? example?.name;
  // 网络层失败（fetch 抛 TypeError）与接口返回的问题详情分开说明；正式模式下不把服务说成演示服务。
  const errorText = (cause: unknown) =>
    (cause instanceof TypeError
      ? t(isMock ? '无法连接演示服务。请确认预览服务正在运行，然后重试。' : '无法连接项目服务。请确认服务地址和网络可用，然后重试。')
      : errorMessage(cause));
  const guard = async (action: () => Promise<void>) => {
    try { await action(); }
    catch (cause) { throw new Error(errorText(cause)); }
  };

  useEffect(() => {
    if (!isMock) return;
    let active = true;
    setMembersError(null);
    demoMembers().then(({ items }) => {
      if (active) setUsers(example ? items.filter((member) => example.members.includes(member.user_id)) : items);
    }).catch((cause) => {
      if (active) setMembersError(cause);
    });
    return () => { active = false; };
  }, [example, attempt]);

  useEffect(() => {
    if (!host) return;
    let active = true;
    hostProjects().then(({ items }) => {
      if (active) setOwnedProject(items.find((item) => item.id === projectId) ?? null);
    }).catch(() => { if (active) setOwnedProject(null); });
    return () => { active = false; };
  }, [host, projectId]);

  return (
    <main className="signin">
      <Link to="/projects" className="signin-back">
        <span className="signin-back-icon" aria-hidden="true">←</span>
        {t('返回项目列表')}
      </Link>
      <Link to="/projects" aria-label={t('Neral 项目')}><img src="/neral-horizontal-ink.svg" width="150" height="53" alt="Neral" /></Link>
      <h1>{t('确认项目身份')}</h1>
      {name ? <p className="intro">{name}</p> : null}
      {membersError ? <Notice tone="error">{errorText(membersError)}</Notice> : null}
      {membersError ? <Button variant="outline" className="signin-retry" onClick={() => setAttempt((value) => value + 1)}>{t('重试')}</Button> : null}
      {isMock && users.length ? (
        <section aria-label={t('演示成员')}>
          <h2>{t('使用演示成员身份')}</h2>
          <div className="signin-cards">
            {users.map((user, index) => (
              <button key={user.user_id} type="button" className="signin-card" disabled={check.busy} onClick={() => check.run(() => guard(async () => {
                const { access_token, profile } = await demoCredential(user.username);
                rememberProject(await readProjectMembership(projectId, access_token), access_token, profile);
              }))}>
                <Avatar name={user.username} tone={TONES[index % TONES.length]} />
                <span><strong>{user.username}</strong><small>{user.position}</small></span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {host && ownedProject ? (
        <section aria-label={t('本机项目主机')}>
          <div className="signin-cards"><button type="button" className="signin-card" disabled={check.busy} onClick={() => check.run(() => guard(async () => {
            const session = await hostSession(projectId);
            rememberProject(session.project, session.access_token, session.profile);
          }))}>
            <Avatar name={t('管理员')} tone={TONES[0]} />
            <span><strong>{t('以负责人身份进入')}</strong><small>{t('本机项目主机')}</small></span>
          </button></div>
        </section>
      ) : null}
      {isIntegrated ? (
        <>
          <FormError>{check.error}</FormError>
          {host === null ? <Notice tone="error">{t('无法连接项目服务。请确认服务地址和网络可用，然后重试。')}</Notice> : null}
          {host && ownedProject === undefined ? <p className="hint">{t('正在确认本机项目身份…')}</p> : null}
          <Link to="/join" className="outline">{t('使用邀请链接加入')}</Link>
        </>
      ) : <form onSubmit={(event) => {
        event.preventDefault();
        check.run(() => guard(async () => {
          const credential = token.trim().replace(/^Bearer\s+/i, '');
          const [project, profile] = await Promise.all([readProjectMembership(projectId, credential), readProfile(credential)]);
          rememberProject(project, credential, profile);
        }));
      }}>
        <Field label={t('项目访问令牌')}>
          <input type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder={t('粘贴项目访问令牌')} autoComplete="off" required />
        </Field>
        <FormError>{check.error}</FormError>
        <FormFoot><Button type="submit" variant="solid" disabled={check.busy || !token.trim()}>{t('确认并进入')}</Button></FormFoot>
      </form>}
    </main>
  );
}
