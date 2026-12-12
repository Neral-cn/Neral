import { tr } from '../lib/language';
import { useState } from 'react';
import type { Invite } from '../api/types';
import { ProjectShell } from '../components/ProjectShell';
import { Avatar, Button, Dialog, Empty, Field, FormError, FormFoot, Notice, useToast } from '../components/ui';
import { EXECUTOR_LABEL, ROLE_LABEL, nameOf, toneOfMember } from '../lib/format';
import { useRetryableWrite } from '../lib/idempotency';
import { Link } from '../router';
import { useProject } from '../state/project';
import { errorMessage, useSession } from '../state/session';

const POLICY_LABEL: Record<string, string> = { eligible: '已核准', pending: '待核准', denied: '已拒绝' };

export function TeamPage({ projectId }: { projectId: string }) {
  return (
    <ProjectShell projectId={projectId} tab="team">
      <TeamBody projectId={projectId} />
    </ProjectShell>
  );
}

function TeamBody({ projectId }: { projectId: string }) {
  const { data } = useProject();
  const { profile } = useSession();
  const toast = useToast();
  const write = useRetryableWrite();
  const [dialog, setDialog] = useState(false);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isManager = data!.project.role === 'manager';

  const createInvite = (form: FormData) => {
    setBusy(true);
    setError('');
    write<Invite>('POST', `/projects/${encodeURIComponent(projectId)}/invites`, { project_role: String(form.get('project_role')), ttl_minutes: Number(form.get('ttl_minutes')) })
      .then((result) => {
        setInvite(result);
        setDialog(false);
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  const copy = (text: string) => {
    navigator.clipboard?.writeText(text).then(() => toast('邀请链接已复制'), () => toast('复制失败，请手动选择链接'));
  };

  return (
    <main className="pane">
      <div className="pane-head">
        <div>
          <h1>{tr("成员", "Team")}</h1>
            <p>{data!.members.length} 位成员 · {POLICY_LABEL_TEXT[data!.project.data_policy]} · 默认{EXECUTOR_LABEL[data!.project.default_executor]}</p>
          </div>
          {isManager ? <Button variant="solid" onClick={() => { setError(''); setDialog(true); }}>{tr("邀请成员", "Invite member")}</Button> : <Link to="/join" className="outline">兑换邀请</Link>}
        </div>

        {invite ? (
          <Notice tone="ok">
            邀请链接（只能使用一次，有效期至 {new Date(invite.expires_at).toLocaleString('zh-CN')}）：
            <button type="button" className="link" onClick={() => copy(invite.invite_url)}>{invite.invite_url}</button>
          </Notice>
        ) : null}

        <section>
          {data!.members.map((member) => (
            <div className="member-row" key={member.user_id}>
              <div className="memberInfo">
                <Avatar name={member.username} tone={toneOfMember(data!.members, member.user_id, profile?.user_id)} />
                <div className="linewrap">
                  <strong>{member.username}</strong>
                  <span className="meta">{member.position} · {member.skills.join('、') || '未填技能'} · 每周 {member.weekly_capacity_hours} 小时 · 常用 {member.preferred_model}</span>
                </div>
              </div>
              <span className="pill">{ROLE_LABEL[member.role]}</span>
            </div>
          ))}
        </section>

        <section>
          <div className="sectiontop">
            <h2>Agent</h2>
            <Link to="/me" className="outline">{tr("登记 Agent", "Register agent")}</Link>
          </div>
          {data!.agents.length ? (
            data!.agents.map((agent) => (
              <div className="member-row" key={agent.id}>
                <div className="linewrap">
                  <strong>{agent.label}</strong>
                  <span className="meta">{nameOf(data!.members, agent.owner_id)} · {EXECUTOR_LABEL[agent.executor]} · {agent.runtime} · {agent.model_route} · 工具：{agent.tools.join('、') || '无'}</span>
                </div>
                <span className="pill">{POLICY_LABEL[agent.policy_status]}</span>
              </div>
            ))
          ) : (
            <Empty>项目里还没有 Agent。在成员档案里登记成员客户端或托管执行节点。</Empty>
          )}
        </section>

        <Dialog open={dialog} title={tr("邀请成员", "Invite member")} onClose={() => setDialog(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              createInvite(new FormData(event.currentTarget));
            }}
          >
            <div className="two">
              <Field label={tr("项目角色", "Project role")}>
                <select name="project_role" defaultValue="member">
                  <option value="member">{tr("成员", "Team")}</option>
                  <option value="reviewer">{tr("验收人", "Reviewer")}</option>
                  <option value="manager">{tr("管理员", "Manager")}</option>
                </select>
              </Field>
              <Field label={tr("有效期（分钟）", "Expires in minutes")}><input name="ttl_minutes" type="number" min={1} max={10080} defaultValue={1440} required /></Field>
            </div>
            <p className="hint">链接只能兑换一次，不要写进日志或公开渠道。</p>
            <FormError>{error}</FormError>
            <FormFoot>
              <Button onClick={() => setDialog(false)}>{tr("取消", "Cancel")}</Button>
              <Button type="submit" variant="solid" disabled={busy}>{tr("生成链接", "Create link")}</Button>
            </FormFoot>
          </form>
        </Dialog>
      </main>
  );
}

const POLICY_LABEL_TEXT: Record<string, string> = { internal_only: tr("仅内网", "Internal only"), cloud_allowed: tr("允许云端", "Cloud allowed") };
