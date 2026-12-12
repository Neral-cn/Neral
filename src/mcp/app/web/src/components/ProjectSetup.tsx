import { useMemo, useState } from 'react';
import { isMock, isPrivateWorkspace } from '../api/client';
import { connectPrivateHost, hostCreateProject, hostSession, privateHostCreateProject, useHostStatus, type PrivateConnection } from '../lib/host';
import { creationPrompt, makeSetupDraft, SetupInputError, todayInputDate, type RosterEntry, type SetupDraft, type SetupInput } from '../lib/projectSetup';
import { navigate } from '../router';
import { createDemoProject } from '../state/demoRoster';
import { useSession } from '../state/session';
import { useSubmit } from './Mast';
import { PromptOutput } from './McpSetup';
import { useSettings, useT } from '../state/settings';
import { Button, Dialog, Field, FormError, FormFoot } from './ui';
import '../styles/project-setup.css';

// 只有内容变了才换新草稿：draftId 是同一次建项提示词的操作键，不能因为重算而改变。
const sameDraft = (a: SetupDraft, b: SetupDraft) =>
  a.name === b.name && a.deadline === b.deadline
  && a.server.mode === b.server.mode && a.server.origin === b.server.origin
  && a.roster.length === b.roster.length
  && a.roster.every((entry, index) => entry.handle === b.roster[index].handle && entry.role === b.roster[index].role);

export function ProjectSetup({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { lang } = useSettings();
  const [mode, setMode] = useState<SetupInput['server']['mode']>('local');
  const [memberCount, setMemberCount] = useState('1');
  const [members, setMembers] = useState<Record<number, RosterEntry>>({});
  const [fields, setFields] = useState({ name: '', deadline: '', privateOrigin: '' });
  const host = useHostStatus(open);
  const { rememberProject } = useSession();
  const [draft, setDraft] = useState<SetupDraft | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState('');
  const [ownerLink, setOwnerLink] = useState('');
  const [connection, setConnection] = useState<PrivateConnection | null>(null);
  const createPreview = useSubmit();
  const count = Number(memberCount);
  const validCount = /^\d+$/.test(memberCount) && count >= 1 && count <= 20;
  const roster = useMemo(() => Array.from({ length: validCount ? count : 0 }, (_, index): RosterEntry =>
    members[index] ?? { handle: '', role: index ? 'member' : 'owner' }), [validCount, count, members]);
  const updateMember = (index: number, values: Partial<RosterEntry>) =>
    setMembers((previous) => ({ ...previous, [index]: { ...roster[index], ...values } }));
  const updateField = (key: keyof typeof fields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    if (key === 'privateOrigin') { setConnection(null); setOwnerLink(''); }
  };
  // 中继地址可用不代表已验证跨网连接。
  const localServerStatus = () => {
    if (isPrivateWorkspace) return '项目将保存在当前私有服务器，不会在本机再建一份个人项目主机。';
    if (host === undefined) return '正在探测本机项目主机…';
    if (host?.local_start_available && host.transport?.state === 'starting') return '正在启动本机项目主机…';
    if (host?.local_start_available && host.transport?.state === 'offline') return '创建项目时将启动本机主机。关闭 Neral 会停止服务，重新打开后会自动恢复。';
    if (!host) return '本机项目主机不可用。';
    if (!host.ready) return '本机项目主机未就绪或启动失败。关闭 Neral 会停止服务；重新打开 Neral 会自动恢复原项目、成员和有效邀请。';
    if (host.transport?.state === 'relay_configured') return '本机主机在线，已获取中继地址。';
    if (host.transport?.state === 'direct') return '本机主机在线，当前仅有直连地址，异网成员可能无法加入。';
    return '本机主机在线，网络连接尚未就绪。';
  };

  return (
    <Dialog open={open} title={t('新建项目')} wide onClose={onClose}>
      {reviewing ? null : (
      <form onSubmit={(event) => {
        event.preventDefault();
        setError('');
        try {
          const input = {
            name: fields.name, deadline: fields.deadline, roster,
            server: isPrivateWorkspace && host ? { mode: 'private' as const, origin: host.host_url } : { mode, origin: fields.privateOrigin },
          };
          const prepared = makeSetupDraft(input);
          if (!draft || !sameDraft(draft, prepared)) setDraft(prepared);
          setReviewing(true);
        } catch (cause) {
          // 已知校验错误随界面语言展示；其它错误保留原文，不改写真实主机返回的信息。
          setError(cause instanceof SetupInputError ? t(cause.message)
            : cause instanceof Error ? cause.message : t('无法生成建项提示词。'));
        }
      }}>
        <div className="two">
          <Field label={t('项目名称')}><input value={fields.name} onChange={(event) => updateField('name', event.target.value)} required maxLength={50} /></Field>
          <Field label={t('项目截止日期')}><input value={fields.deadline} onChange={(event) => updateField('deadline', event.target.value)} type="date" min={todayInputDate()} required /></Field>
        </div>
        <p className="hint">{t('请将详细方案和提示词一起发给外部 Harness，AI 读取方案后才能完成建项。')}</p>
        <fieldset className="setup-section">
          <legend>{t('项目服务器')}</legend>
          <div className="setup-choices">
            <label><input type="radio" name="server" checked={mode === 'local'} onChange={() => setMode('local')} /> {t(isPrivateWorkspace ? '当前私有服务器' : '本电脑')}</label>
            {!isPrivateWorkspace && <label><input type="radio" name="server" checked={mode === 'private'} onChange={() => setMode('private')} /> {t('私有服务器')}</label>}
          </div>
          {mode === 'local' ? (
            <p className="hint">{t(localServerStatus())}</p>
          ) : (
            <>
              <Field label={t('私有服务器 HTTPS 地址')}><input value={fields.privateOrigin} onChange={(event) => updateField('privateOrigin', event.target.value)} type="url" placeholder="https://neral.example.com" required /></Field>
              {host && !isPrivateWorkspace && (
                <>
                  <Field label={t('私有服务器负责人链接')}>
                    <input type="password" autoComplete="off" value={ownerLink} onChange={(event) => setOwnerLink(event.target.value)} />
                  </Field>
                  <Button variant="outline" disabled={createPreview.busy || !fields.privateOrigin.trim() || !ownerLink.trim()}
                    onClick={() => createPreview.run(async () => {
                      const linked = await connectPrivateHost(fields.privateOrigin.trim(), ownerLink.trim());
                      setOwnerLink('');
                      window.location.assign(linked.path + '#/projects');
                    })}>{t('连接私有服务器')}</Button>
                  <FormError>{createPreview.error}</FormError>
                </>
              )}
              <details className="setup-guide">
                <summary>{t('查看私有服务器部署指南')}</summary>
                <ol>
                  <li>{t('在自管主机准备 Docker Engine、Compose、域名和 TLS 证书。')}</li>
                  <li>{t('在 Neral 后端的 deploy 目录按模板填写 NERAL_SERVER_NAME 和 NERAL_PUBLIC_ORIGIN，并放置证书。')}</li>
                  <li>{t('启动服务并检查就绪状态。')} <code>docker compose up -d --build --wait</code> · <code>/api/health</code></li>
                  <li>{t('在部署主机签发负责人授权，再让已绑定该主机的 Harness 提交建项草稿。项目数据保存在自管服务器上。')}</li>
                </ol>
              </details>
            </>
          )}
        </fieldset>
        <fieldset className="setup-section">
          <legend>{t('项目成员')}</legend>
          <p className="hint">{t('创建者是唯一项目所有者。其他成员可各自选择「管理员」或「成员」；额外管理员能管理邀请、成员和任务，但不能删除项目、管理主机或改变项目归属。')}</p>
          <Field label={t('成员人数（含创建者）')}>
            <input type="number" inputMode="numeric" min={1} max={20} step={1} value={memberCount} onChange={(event) => setMemberCount(event.target.value)} required />
          </Field>
          {roster.map((member, index) => (
            <div className="two setup-member" key={index}>
              <Field label={index ? t('成员 {n} 代号', { n: index + 1 }) : t('创建者代号')}>
                <input required={!index} maxLength={32} value={member.handle} onChange={(event) => updateMember(index, { handle: event.target.value })} />
              </Field>
              <Field label={index ? t('成员 {n} 身份', { n: index + 1 }) : t('创建者身份')}>
                {index ? (
                  <select className="setup-role-select" value={member.role === 'admin' ? 'admin' : 'member'}
                    onChange={(event) => updateMember(index, { role: event.target.value === 'admin' ? 'admin' : 'member' })}>
                    <option value="member">{t('成员')} · Member</option>
                    <option value="admin">{t('管理员')} · Administrator</option>
                  </select>
                ) : <output className="field setup-role">{t('项目所有者')} · Owner</output>}
              </Field>
            </div>
          ))}
        </fieldset>
        {error && <FormError>{error}</FormError>}
        <FormFoot>
          <Button onClick={onClose}>{t('取消')}</Button>
          <Button type="submit" variant="solid">{t('生成建项提示词')}</Button>
        </FormFoot>
      </form>
      )}
      {draft && reviewing && (
        <section className="setup-result">
          <p className="hint">{draft.name} · {t('截止 {date}', { date: draft.deadline })} · {draft.roster.length}{t('位成员')}</p>
          <PromptOutput label={t('发给 Harness 的建项提示词')} text={creationPrompt(draft, lang)} />
          {host && !isPrivateWorkspace && draft.server.mode === 'private' && !connection && (
            <Field label={t('私有服务器负责人链接')} hint={t('粘贴管理员在服务器签发的一次性负责人链接。')}>
              <input type="password" autoComplete="off" value={ownerLink} onChange={(event) => setOwnerLink(event.target.value)} />
            </Field>
          )}
          {createPreview.error && <FormError>{createPreview.error}</FormError>}
          <FormFoot>
            <Button variant="outline" onClick={() => setReviewing(false)}>{t('返回修改')}</Button>
            {(host?.ready || host?.local_start_available) && (isPrivateWorkspace || draft.server.mode === 'local') && <Button variant="solid" disabled={createPreview.busy} onClick={() => createPreview.run(async () => {
              const owner = draft.roster[0];
              const project = await hostCreateProject({
                name: draft.name, deadline: draft.deadline, handle: owner.handle, owner_name: owner.handle,
                slots: draft.roster.slice(1).map((entry) => ({ display_name: entry.handle, handle: entry.handle, role: entry.role === 'admin' ? 'admin' : 'member' })),
              }, draft.draftId + ':create');
              const session = await hostSession(project.id);
              rememberProject(session.project, session.access_token, session.profile);
              onClose();
              navigate('/p/' + encodeURIComponent(project.id));
            })}>{t(isPrivateWorkspace ? '在私有服务器创建项目' : '在本机创建项目')}</Button>}
            {host && !isPrivateWorkspace && draft.server.mode === 'private' && <Button variant="solid" disabled={createPreview.busy || (!connection && !ownerLink.trim())}
              onClick={() => createPreview.run(async () => {
                const linked = connection ?? await connectPrivateHost(draft.server.origin!, ownerLink.trim());
                setConnection(linked);
                setOwnerLink('');
                const owner = draft.roster[0];
                const project = await privateHostCreateProject(linked, {
                  name: draft.name, deadline: draft.deadline, handle: owner.handle, owner_name: owner.handle,
                  slots: draft.roster.slice(1).map((entry) => ({ display_name: entry.handle, handle: entry.handle, role: entry.role === 'admin' ? 'admin' : 'member' })),
                }, draft.draftId + ':create');
                window.location.assign(linked.path + '#/p/' + encodeURIComponent(project.id));
              })}>{t('在私有服务器创建项目')}</Button>}
            {isMock && <Button variant="solid" disabled={createPreview.busy} onClick={() => createPreview.run(async () => {
              const projectId = await createDemoProject(draft);
              onClose();
              navigate('/p/' + encodeURIComponent(projectId));
            })}>{t('创建演示项目')}</Button>}
          </FormFoot>
        </section>
      )}
    </Dialog>
  );
}
