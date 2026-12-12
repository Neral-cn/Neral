import { tr } from '../lib/language';
import { useEffect, useState } from 'react';
import { api, isSelfHosted } from '../api/client';
import type { Agent, Page, Profile } from '../api/types';
import { GlobalPage, useSubmit } from '../components/Mast';
import { Button, Dialog, Empty, Field, FormError, FormFoot, Notice, useToast } from '../components/ui';
import { EXECUTOR_LABEL } from '../lib/format';
import { errorMessage, useSession } from '../state/session';

const POLICY_LABEL: Record<string, string> = { eligible: '已核准', pending: '待核准', denied: '已拒绝' };
const splitList = (value: string) => value.split(/[、,，\s]+/).map((item) => item.trim()).filter(Boolean);

export function ProfilePage() {
  const { profile, updateProfile } = useSession();
  const toast = useToast();
  const [form, setForm] = useState({
    position: profile!.position,
    skills: profile!.skills.join('、'),
    preferred_model: profile!.preferred_model,
    weekly_capacity_hours: String(profile!.weekly_capacity_hours),
  });
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentsError, setAgentsError] = useState('');
  const [dialog, setDialog] = useState(false);
  const save = useSubmit();
  const bind = useSubmit();

  const loadAgents = () => api<Page<Agent>>('GET', '/agents').then((result) => {
    setAgents(result.items);
    setAgentsError('');
  });
  useEffect(() => {
    loadAgents().catch((cause) => {
      setAgents([]);
      setAgentsError(errorMessage(cause));
    });
  }, []);

  const saveProfile = () =>
    save.run(async () => {
      const updated = await api<Profile>('PUT', '/me/profile', {
        body: { position: form.position, skills: splitList(form.skills), preferred_model: form.preferred_model, weekly_capacity_hours: Number(form.weekly_capacity_hours) },
      });
      updateProfile(updated);
      toast('档案已保存');
    });

  const bindAgent = (data: FormData) =>
    bind.run(async () => {
      await api<Agent>('POST', '/agents', {
        body: { label: String(data.get('label')), executor: String(data.get('executor')), runtime: String(data.get('runtime')), model_route: String(data.get('model_route')), tools: splitList(String(data.get('tools'))) },
      });
      await loadAgents();
      setDialog(false);
      toast('Agent 已登记');
    });

  return (
    <GlobalPage title={tr("成员档案", "Member profile")} intro={`${profile!.username} · ${isSelfHosted ? tr('账号由服务主机管理','Account managed by the host') : tr("用户名和密码在内网身份服务管理", "Account managed by the host")}`}>
      <section className="contenttake">
        <div className="sectiontop"><h2>{tr("岗位与偏好", "Role and preferences")}</h2></div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            saveProfile();
          }}
        >
          <Field label="岗位">
            <input name="position" required maxLength={32} value={form.position} onChange={(event) => setForm({ ...form, position: event.target.value })} />
          </Field>
          <Field label="技能" hint="用顿号或逗号分隔，规划器按技能匹配负责人。">
            <input name="skills" value={form.skills} onChange={(event) => setForm({ ...form, skills: event.target.value })} placeholder="研究、分析、撰写" />
          </Field>
          <div className="two">
            <Field label="常用模型">
              <input name="preferred_model" required maxLength={64} value={form.preferred_model} onChange={(event) => setForm({ ...form, preferred_model: event.target.value })} />
            </Field>
            <Field label="每周可用工时">
              <input name="weekly_capacity_hours" type="number" min={0} max={80} step={0.5} required value={form.weekly_capacity_hours} onChange={(event) => setForm({ ...form, weekly_capacity_hours: event.target.value })} />
            </Field>
          </div>
          <FormError>{save.error}</FormError>
          <FormFoot>
            <Button type="submit" variant="solid" disabled={save.busy}>保存档案</Button>
          </FormFoot>
        </form>
      </section>

      <section>
        <div className="sectiontop">
          <h2>{tr("我的 Agent", "My agents")}</h2>
          <Button variant="outline" onClick={() => setDialog(true)}>{tr("登记 Agent", "Register agent")}</Button>
        </div>
        {agentsError ? (
          <Notice tone="error">
            无法加载 Agent 列表：{agentsError}{' '}
            <Button onClick={() => loadAgents().catch((cause) => setAgentsError(errorMessage(cause)))}>{tr("重试", "Retry")}</Button>
          </Notice>
        ) : agents.length ? (
          agents.map((agent) => (
            <div className="member-row" key={agent.id}>
              <div className="linewrap">
                <strong>{agent.label}</strong>
                <span className="meta">{EXECUTOR_LABEL[agent.executor]} · {agent.runtime} · {agent.model_route} · 工具：{agent.tools.join('、') || '无'}</span>
              </div>
              <span className="pill">{POLICY_LABEL[agent.policy_status]}</span>
            </div>
          ))
        ) : (
          <Empty>还没有登记 Agent。成员客户端和托管执行节点都可以在这里登记。</Empty>
        )}
      </section>

      <Dialog open={dialog} title={tr("登记 Agent", "Register agent")} onClose={() => setDialog(false)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            bindAgent(new FormData(event.currentTarget));
          }}
        >
          <Field label={tr("名称", "Name")}><input name="label" required maxLength={40} placeholder="例如 Claude Code" /></Field>
          <div className="two">
            <Field label={tr("执行方式", "Executor")}>
              <select name="executor" defaultValue="mcp">
                <option value="mcp">{tr("成员客户端", "Member")}</option>
                {!isSelfHosted && <option value="harness">{tr("托管运行", "Managed")}</option>}
              </select>
            </Field>
            <Field label="运行环境"><input name="runtime" required maxLength={80} placeholder="claude-code 1.2" /></Field>
          </div>
          <Field label="模型路由" hint="由服务器能力配置核准。"><input name="model_route" required maxLength={80} placeholder="anthropic-messages" /></Field>
          <Field label="工具" hint="用顿号分隔；包含未登记的工具时状态为待核准。"><input name="tools" defaultValue="read_input、write_draft、finish" /></Field>
          <FormError>{bind.error}</FormError>
          <FormFoot>
            <Button onClick={() => setDialog(false)}>{tr("取消", "Cancel")}</Button>
            <Button type="submit" variant="solid" disabled={bind.busy}>登记</Button>
          </FormFoot>
        </form>
      </Dialog>
    </GlobalPage>
  );
}
