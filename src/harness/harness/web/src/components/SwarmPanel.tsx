import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { SwarmExpert, SwarmExpertProfile, SwarmExperts } from '../api/swarm';
import type { Agent, Member } from '../api/types';
import { nameOf } from '../lib/format';
import { useRetryableWrite } from '../lib/idempotency';
import { errorMessage } from '../state/session';
import { Button, Dialog, Field } from './ui';
import { SwarmHistory } from './SwarmHistory';
import { SwarmReviews } from './SwarmReviews';
import './swarm.css';

const updateList = (ids: string[], id: string, checked: boolean) =>
  checked ? [...ids.filter((item) => item !== id), id] : ids.filter((item) => item !== id);

export function SwarmPanel({ projectId, projectName, members, open, onClose }: {
  projectId: string;
  projectName: string;
  members: Member[];
  open: boolean;
  onClose: () => void;
}) {
  const path = '/projects/' + encodeURIComponent(projectId) + '/swarm';
  const write = useRetryableWrite();
  const [directory, setDirectory] = useState<SwarmExperts | null>(null);
  const [directoryError, setDirectoryError] = useState('');
  const [readVersion, setReadVersion] = useState(0);
  const [expertId, setExpertId] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    setDirectory(null);
    setDirectoryError('');
    api<SwarmExperts>('GET', `${path}/agents`, { signal: request.signal })
      .then((data) => { if (!request.signal.aborted) setDirectory(data); })
      .catch((cause) => { if (!request.signal.aborted) setDirectoryError(errorMessage(cause)); });
    return () => request.abort();
  }, [open, path, readVersion]);

  const experts = directory?.items ?? [];
  const own = experts.filter((agent) => agent.owner_id === directory?.user_id);
  const selectedExpert = own.find((agent) => agent.id === expertId) ?? own[0];
  const identified = (agent: SwarmExpert) => `${agent.label} · ${nameOf(members, agent.owner_id)}`;

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setActionError('');
    setNotice('');
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (!name) return;
    const form = event.currentTarget;
    void act(async () => {
      const agent = await write<Agent>('POST', '/agents', {
        label: name, executor: 'harness', runtime: 'swarm', model_route: 'swarm', tools: ['finish'],
      });
      setExpertId(agent.id);
      form.reset();
      setReadVersion((value) => value + 1);
      setNotice('Agent 已登记。请启用专家并保存委托权限。');
    });
  }

  function save(id: string, profile: SwarmExpertProfile) {
    void act(async () => {
      const saved = await write<SwarmExpertProfile>('PUT', `${path}/agents/${encodeURIComponent(id)}`, profile);
      setDirectory((previous) => previous && ({
        ...previous, items: previous.items.map((agent) => agent.id === id ? { ...agent, ...saved } : agent),
      }));
      setNotice('专家配置已保存。');
    });
  }

  return <Dialog open={open} title="Swarm" onClose={() => { if (!busy) onClose(); }} className="swarm-panel">
    <p className="swarm-project">{projectName}</p>
    <div className="swarm-body">
      {directoryError && <p role="alert" className="err">{directoryError} <Button onClick={() => setReadVersion((value) => value + 1)}>刷新</Button></p>}
      {actionError && <p role="alert" className="err">{actionError}</p>}
      {notice && <p role="status" className="swarm-notice">{notice}</p>}
      {!directory && !directoryError && <p role="status">正在加载专家配置…</p>}
      {directory && <>
        {directory.can_view_runs && <SwarmHistory key={path + directory.user_id} path={path + '/runs'}
          reviewers={directory.can_review_expansions ? members.filter(member =>
            member.role === 'manager' && member.user_id !== directory.user_id) : undefined} />}
        {directory.can_review_expansions && <SwarmReviews key={path + directory.user_id} path={path}
          agents={own.filter(a => a.enabled)} reviewers={members.filter(m =>
            m.role === 'manager' && m.user_id !== directory.user_id)} />}
        <h3>专家配置</h3>
        <section aria-label="登记 Swarm Agent">
          <form className="swarm-register" onSubmit={register}>
            <Field label="新 Agent 名称"><input name="name" maxLength={40} required placeholder="例如 文献筛选专家" /></Field>
            <Button type="submit" variant="outline" disabled={busy}>登记 Agent</Button>
          </form>
          <p className="hint">登记后可在本项目启用专家并设置委托权限。暂未开放从网页发起任务。</p>
        </section>
        {selectedExpert && <section aria-label="我的专家">
          <Field label="配置我的 Agent">
            <select value={selectedExpert.id} disabled={busy} onChange={(event) => { setExpertId(event.target.value); setNotice(''); }}>
              {own.map((agent) => <option key={agent.id} value={agent.id}>{agent.label}</option>)}
            </select>
          </Field>
          <ExpertEditor key={selectedExpert.id} agent={selectedExpert} experts={experts} describe={identified} busy={busy} onSave={save} />
        </section>}
      </>}
    </div>
  </Dialog>;
}

function ExpertEditor({ agent, experts, describe, busy, onSave }: {
  agent: SwarmExpert;
  experts: SwarmExpert[];
  describe: (agent: SwarmExpert) => string;
  busy: boolean;
  onSave: (id: string, profile: SwarmExpertProfile) => void;
}) {
  const [draft, setDraft] = useState<SwarmExpertProfile>({
    enabled: agent.enabled, specialty: agent.specialty, allow_from: agent.allow_from, allow_to: agent.allow_to, can_spawn: agent.can_spawn,
  });
  const peers = experts.filter((peer) => peer.id !== agent.id && peer.policy_status === 'eligible');
  const locked = busy || agent.policy_status !== 'eligible';
  return <form onSubmit={(event) => {
    event.preventDefault();
    onSave(agent.id, { ...draft, specialty: draft.specialty.trim() });
  }}>
    <fieldset className="swarm-fieldset" disabled={locked}>
      <legend>专家身份</legend>
      {agent.policy_status !== 'eligible' && <p className="swarm-notice">此 Agent 尚未核准，核准后才可参加 Swarm。</p>}
      <label className="swarm-choice"><input type="checkbox" checked={draft.enabled}
        onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />在本项目启用为 Swarm 专家</label>
      <Field label="专长"><input value={draft.specialty} maxLength={500} placeholder="例如 审查证据质量"
        onChange={(event) => setDraft({ ...draft, specialty: event.target.value })} /></Field>
      <label className="swarm-choice"><input type="checkbox" checked={draft.can_spawn}
        onChange={(event) => setDraft({ ...draft, can_spawn: event.target.checked })} />允许此专家派生临时助手</label>
    </fieldset>
    <fieldset className="swarm-fieldset" disabled={locked}>
      <legend>委托权限</legend>
      <p className="hint">双方都勾选同一方向才允许委托。此设置与派生临时助手相互独立。</p>
      {peers.length ? <div className="swarm-permissions">
        {peers.map((peer) => <div className="swarm-permission" key={peer.id}>
          <strong>{describe(peer)}</strong>
          <label className="swarm-choice"><input type="checkbox" checked={draft.allow_from.includes(peer.id)}
            onChange={(event) => setDraft({ ...draft, allow_from: updateList(draft.allow_from, peer.id, event.target.checked) })} />
            <span>允许 {peer.label} → {agent.label}</span></label>
          <label className="swarm-choice"><input type="checkbox" checked={draft.allow_to.includes(peer.id)}
            onChange={(event) => setDraft({ ...draft, allow_to: updateList(draft.allow_to, peer.id, event.target.checked) })} />
            <span>允许 {agent.label} → {peer.label}</span></label>
        </div>)}
      </div> : <p>项目还没有其他 Agent。</p>}
    </fieldset>
    <div className="formfoot"><Button type="submit" variant="solid" disabled={locked}>保存专家配置</Button></div>
  </form>;
}
