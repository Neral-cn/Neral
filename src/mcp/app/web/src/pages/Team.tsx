import { useRef, useState } from 'react';
import { api, isMock, newKey } from '../api/client';
import { useSubmit } from '../components/Mast';
import { Avatar, Button, Dialog, Empty, Field, FormError, FormFoot, useToast } from '../components/ui';
import { roleLabel, toneOfMember } from '../lib/format';
import { useHostStatus, type HostInvite } from '../lib/host';
import { fromMembers, issueDemoInvite, removeDemoMember, useDemoRosters, type RosterMember } from '../state/demoRoster';
import { useProject } from '../state/project';
import { useSession } from '../state/session';
import { useT } from '../state/settings';

type MemberDialog = { type: 'new' } | { type: 'link'; handle: string; url: string } | { type: 'remove'; member: RosterMember };
type InviteTarget = { handle: string; role?: 'admin' | 'member' } | { memberId: string };
const isAdminRole = (role: string) => role === 'owner' || role === 'admin';

// 远程管理员的本机主机与签发邀请的项目主机可以不同。只读取本次邀请的提示信息，授权仍由主机验证。
function inviteNetworkHint(url: string) {
  const unknown = '无法确认中继状态，异网成员可能无法加入。';
  try {
    const value = new URL(url).searchParams.get('transport');
    if (!value || value.length > 18000) return unknown;
    const bytes = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const ticket = JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes, c => c.charCodeAt(0))));
    if (!ticket?.hostTicket) return unknown;
    return ticket.relayTicket ? '此邀请包含中继地址，可尝试跨网连接。' : '此邀请未附中继地址，异网成员可能无法加入。';
  } catch {
    return unknown;
  }
}

export function TeamPage() {
  return <TeamBody />;
}

function TeamBody() {
  const { data, refresh } = useProject();
  const t = useT();
  const { project, members, previewViewerId } = data!;
  const { profile } = useSession();
  const { rosters } = useDemoRosters();
  const host = useHostStatus();
  const roster = isMock ? rosters.find((item) => item.project.id === project.id) : undefined;
  // 服务端返回的 former 成员只进入历史投影，不会出现在当前名册。
  const rows = roster?.members ?? fromMembers(members.filter((member) => !member.former));
  const viewerId = previewViewerId ?? profile?.user_id ?? '';
  // 项目主机是授权来源：所有者与额外管理员都能管理邀请和成员，普通成员只能查看名册。
  const canManage = Boolean(viewerId) && isAdminRole(project.role) && (isMock || Boolean(host));
  // 所有者不能被移出；额外管理员只能由所有者移出；自己也不能踢自己。
  const removable = (member: RosterMember) => member.id !== viewerId && member.role !== 'owner'
    && (member.role !== 'admin' || project.role === 'owner');
  const joined = rows.filter((member) => member.joined).length;
  const context = { project, members, viewerId };
  const toast = useToast();
  const action = useSubmit();
  const [dialog, setDialog] = useState<MemberDialog | null>(null);
  const invitation = useRef<{ request: string; key: string } | null>(null);

  function showDialog(next: MemberDialog | null) {
    action.setError('');
    setDialog(next);
  }

  const invite = (target: InviteTarget) => action.run(async () => {
    if (host) {
      const body = 'memberId' in target ? { member_id: target.memberId }
        : target.handle ? { handle: target.handle, role: target.role ?? 'member' } : { role: target.role ?? 'member' };
      const request = JSON.stringify([project.id, body]);
      if (invitation.current?.request !== request) invitation.current = { request, key: newKey() };
      const issued = await api<HostInvite & { handle?: string }>('POST', `/projects/${encodeURIComponent(project.id)}/invites`, {
        body,
        key: invitation.current.key,
      });
      invitation.current = null;
      const handle = 'memberId' in target ? rows.find((item) => item.id === target.memberId)?.handle : target.handle;
      showDialog({ type: 'link', handle: issued.handle ?? handle ?? '', url: issued.invite_url });
      await refresh();
      return;
    }
    const issued = await issueDemoInvite(context, 'memberId' in target ? target : { handle: target.handle, role: target.role ?? 'member' });
    showDialog({ type: 'link', handle: issued.member.handle, url: issued.url });
  });

  return (
    <main className="pane">
      <div className="pane-head">
        <div><h1>{t('成员列表')}</h1><p>{t('已加入 {count} 人 · 未加入 {rest} 人', { count: joined, rest: rows.length - joined })}</p></div>
        {canManage && <Button variant="solid" disabled={action.busy} onClick={() => showDialog({ type: 'new' })}>{t('邀请成员')}</Button>}
      </div>

      {action.error && !dialog && <FormError>{t(action.error)}</FormError>}
      <section aria-label={t('项目成员名册')}>
        {!rows.length && <Empty>{t('项目名册暂无成员。')}</Empty>}
        {rows.map((member) => (
          <div className="member-row" key={member.id}>
            <div className="memberInfo">
              <Avatar name={member.handle} tone={toneOfMember(members, member.id, viewerId)} />
              <div className="linewrap"><strong>{member.handle}</strong><span className="meta">{roleLabel(member.role)}</span></div>
            </div>
            <div className="member-actions">
              <span className={'pill member-status' + (member.joined ? ' is-joined' : '')}>{member.joined ? t('已加入') : t('未加入')}</span>
              {canManage && (member.joined
                ? removable(member) && (
                  <Button variant="outline" disabled={action.busy} onClick={() => showDialog({ type: 'remove', member })}>{t('踢出项目')}</Button>
                )
                : <Button variant="outline" disabled={action.busy} onClick={() => invite({ memberId: member.id })}>{t('邀请加入')}</Button>)}
            </div>
          </div>
        ))}
      </section>

      <Dialog
        open={Boolean(dialog)}
        title={t(dialog?.type === 'remove' ? '踢出项目' : dialog?.type === 'link'
          ? dialog.handle ? '专属邀请链接' : '普通邀请链接'
          : '邀请成员')}
        onClose={() => { if (!action.busy) showDialog(null); }}
      >
        {dialog?.type === 'new' && (
          <form onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            const role = fields.get('role') === 'admin' ? 'admin' : 'member';
            invite({ handle: String(fields.get('handle') ?? '').normalize('NFKC').trim(), role });
          }}>
            <div className="two">
              <Field label={t('项目角色')}>
                <select name="role" defaultValue="member">
                  <option value="member">{t('成员')} · Member</option>
                  {(isMock || project.role === 'owner') && <option value="admin">{t('管理员')} · Administrator</option>}
                </select>
              </Field>
              <Field label={t('队员代号')}><input name="handle" required={!host} maxLength={32} /></Field>
            </div>
            <p className="hint">{t(host ? '队员代号留空可生成普通邀请。链接使用一次后失效。' : '链接绑定队员代号，加入后立即失效。')}</p>
            {action.error && <FormError>{t(action.error)}</FormError>}
            <FormFoot>
              <Button disabled={action.busy} onClick={() => showDialog(null)}>{t('取消')}</Button>
              <Button type="submit" variant="solid" disabled={action.busy}>{t('生成链接')}</Button>
            </FormFoot>
          </form>
        )}
        {dialog?.type === 'link' && (
          <>
            <p className="hint">{dialog.handle
              ? t('发给「{handle}」。对方可直接加入，链接使用后即失效。', { handle: dialog.handle })
              : t('对方打开链接后填写称呼即可加入，链接使用一次后失效。')}</p>
            {dialog.url.startsWith('neral:') && <>
              <p className="hint">{t('对方可以打开链接，也可以在 Neral 的「加入项目」中粘贴。')}</p>
              <p className="hint" role="status">{t(inviteNetworkHint(dialog.url))}</p>
            </>}
            <Field label={t('邀请链接')}><input readOnly value={dialog.url} onFocus={(event) => event.currentTarget.select()} /></Field>
            <FormFoot>
              <Button disabled={action.busy} onClick={() => showDialog(null)}>{t('关闭')}</Button>
              <Button variant="solid" onClick={async () => {
                try { await navigator.clipboard.writeText(dialog.url); toast(t('邀请链接已复制')); }
                catch { toast(t('可选中并复制上方链接')); }
              }}>{t('复制链接')}</Button>
            </FormFoot>
          </>
        )}
        {dialog?.type === 'remove' && (
          <>
            <p>{t('将「{handle}」移出项目。移出后立即失去项目访问，旧邀请和已有会话都不能再进入；历史任务、提交、验收与文件版本保留，不会退回「未加入」占位。需要重新加入时由管理员发出新邀请。', { handle: dialog.member.handle })}</p>
            {action.error && <FormError>{t(action.error)}</FormError>}
            <FormFoot>
              <Button disabled={action.busy} onClick={() => showDialog(null)}>{t('取消')}</Button>
              <Button variant="solid" disabled={action.busy} onClick={() => action.run(async () => {
                // 预览项目只存在于本浏览器名册；内置 mock/正式服务项目先撤销服务端成员。
                if (!roster?.preview) {
                  await api<{ user_id: string }>('DELETE', `/projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(dialog.member.id)}`);
                }
                if (isMock) await removeDemoMember(context, dialog.member.id);
                await refresh();
                showDialog(null);
                toast(t('成员已移出'));
              })}>{t('确认踢出')}</Button>
            </FormFoot>
          </>
        )}
      </Dialog>
    </main>
  );
}
