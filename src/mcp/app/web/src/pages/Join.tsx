import { useEffect, useState } from 'react';
import { isMock } from '../api/client';
import { GlobalPage, useSubmit } from '../components/Mast';
import { Button, Field, FormError, FormFoot, useToast } from '../components/ui';
import { previewInvite, redeemInvite, useHostStatus, type HostInvitePreview } from '../lib/host';
import { Link, navigate, useRoute } from '../router';
import { findInvitation, joinDemoProject, useDemoRosters } from '../state/demoRoster';
import { useSession } from '../state/session';
import { useT } from '../state/settings';

function invitationFromLink(text: string, host: boolean) {
  try {
    const url = new URL(text.trim());
    if (host && url.protocol === 'neral:') return url.href;
    const [route, query] = url.hash.slice(1).split('?');
    if ((host || url.origin === location.origin) && route === '/join') return new URLSearchParams(query).get('invite') ?? '';
  } catch {
    // The form reports the invalid link on submission.
  }
  return '';
}

function inviteStateText(state: HostInvitePreview['state'], t: (text: string) => string) {
  if (state === 'used') return t('这份邀请已被使用。');
  if (state === 'expired') return t('邀请已过期，请联系管理员重新发出。');
  if (state === 'revoked') return t('邀请已被管理员撤销。');
  if (state === 'target_unavailable') return t('邀请指向的席位已不可用，请联系管理员。');
  return '';
}

export function JoinPage() {
  const t = useT();
  const route = useRoute();
  const direct = route.query.get('invite') ?? '';
  const [input, setInput] = useState('');
  const { rosters } = useDemoRosters();
  const toast = useToast();
  const action = useSubmit();
  const host = useHostStatus();
  const { rememberProject } = useSession();
  const [displayName, setDisplayName] = useState('');
  const [handle, setHandle] = useState('');
  const [preview, setPreview] = useState<HostInvitePreview | undefined>(undefined);
  const [previewError, setPreviewError] = useState('');
  const invitation = direct || invitationFromLink(input, Boolean(host));
  const assigned = isMock && invitation ? findInvitation(rosters, invitation) : undefined;
  const hostPreview = host ? preview : null;

  useEffect(() => {
    if (!host) return;
    let active = true;
    setPreview(undefined);
    setPreviewError('');
    if (!invitation) return;
    const timer = window.setTimeout(() => {
      previewInvite(invitation)
        .then((info) => { if (active) setPreview(info); })
        .catch((cause) => { if (active) setPreviewError(cause instanceof Error ? cause.message : t('无法确认邀请状态。')); });
    }, direct ? 0 : 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [host, direct, invitation, t]);

  function join() {
    return action.run(async () => {
      if (host) {
        if (!invitation) throw new Error(t('请粘贴管理员发给你的专属邀请链接。'));
        const info = hostPreview ?? await previewInvite(invitation);
        if (info.state !== 'unused') throw new Error(inviteStateText(info.state, t) || t('邀请已不可用。'));
        if (info.kind === 'device') throw new Error(t('这是成员设备邀请，请在成员自己的设备上使用。'));
        const name = displayName.trim() || info.target_display_name || '';
        if (info.kind === 'ordinary' && !name) throw new Error(t('请填写你的称呼。'));
        const session = await redeemInvite(invitation, {
          display_name: name, ...(handle.trim() ? { handle: handle.trim() } : {}),
        });
        rememberProject(session.project, session.access_token, session.profile);
        toast(t('已加入项目'));
        navigate('/p/' + encodeURIComponent(session.project.id), true);
        return;
      }
      if (!isMock) throw new Error(t('专属邀请等待正式服务接入。'));
      if (!invitation) throw new Error(t('请粘贴管理员发给你的专属邀请链接。'));
      const projectId = await joinDemoProject(invitation);
      toast(t('已加入项目'));
      navigate('/p/' + encodeURIComponent(projectId), true);
    });
  }

  const hostBlocked = Boolean(host && invitation && (
    previewError || !preview || preview.state !== 'unused' || preview.kind === 'device'
  ));

  return (
    <GlobalPage title={t('加入项目')} intro={t('用管理员发给你的专属邀请链接加入。')}>
      <form className="contenttake" onSubmit={(event) => { event.preventDefault(); join(); }}>
        {!direct && <Field label={t('专属邀请链接')}>
          <input required value={input} onChange={(event) => setInput(event.target.value)} placeholder={t('粘贴邀请链接')} />
        </Field>}
        {assigned && <p className="hint">{t('你将以「{handle}」加入「{project}」。', { handle: assigned.member.handle, project: assigned.roster.project.name })}</p>}
        {host && direct && !preview && !previewError && <p className="hint">{t('正在向项目主机确认邀请…')}</p>}
        {host && previewError && <FormError>{previewError}</FormError>}
        {host && preview && preview.state !== 'unused' && <FormError>{inviteStateText(preview.state, t)}</FormError>}
        {host && preview?.state === 'unused' && (
          <>
            <p className="hint">{preview.kind === 'slot'
              ? t('你将加入「{project}」，席位：{target}（{role}）。', { project: preview.project_name, target: preview.target_display_name ?? '—', role: t(preview.role === 'admin' ? '管理员' : '成员') })
              : t('你将以前往项目「{project}」的「{role}」身份加入。', { project: preview.project_name, role: t(preview.role === 'admin' ? '管理员' : '成员') })}</p>
            {preview.kind === 'device' ? <FormError>{t('这是成员设备邀请，请在成员自己的设备上使用，网页不能代替设备加入。')}</FormError> : null}
            {preview.kind !== 'device' && (
              <div className="two">
                <Field label={t('你的称呼')} hint={preview.kind === 'slot' ? t('默认使用席位名称，可改成自己的称呼。') : undefined}>
                  <input value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={50}
                    placeholder={preview.target_display_name ?? ''} />
                </Field>
                {preview.kind === 'ordinary' && (
                  <Field label={t('代号（可选）')}>
                    <input value={handle} onChange={(event) => setHandle(event.target.value)} maxLength={32} placeholder={t('例如：lin')} />
                  </Field>
                )}
              </div>
            )}
          </>
        )}
        {!host && direct && !assigned && !action.error && !isMock && <FormError>{t('专属邀请等待正式服务接入。')}</FormError>}
        {!host && direct && !assigned && !action.error && isMock && <FormError>{t('邀请链接已失效，或这份邀请不在当前浏览器的演示数据中。')}</FormError>}
        {action.error && <FormError>{action.error}</FormError>}
        <FormFoot>
          <Link to={direct && !assigned && !host ? '/join' : '/projects'} className="outline">{direct && !assigned && !host ? t('使用其他链接') : t('返回项目列表')}</Link>
          <Button type="submit" variant="solid" disabled={action.busy || (!direct && !input.trim()) || hostBlocked || Boolean(!host && direct && !assigned)}>{t('加入项目')}</Button>
        </FormFoot>
      </form>
    </GlobalPage>
  );
}
