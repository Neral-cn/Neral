import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { Member } from '../api/types';
import type { ReviewInbox, SwarmLimits, SwarmExpert } from '../api/swarm';
import { useRetryableWrite } from '../lib/idempotency';
import { errorMessage } from '../state/session';
import { Button } from './ui';

const yuan = (micro: number) => (micro / 1e6).toFixed(6);
const sharedFields = [
  ['max_calls', '总调用次数'], ['max_input_tokens', '总输入 Token'],
  ['max_output_tokens', '总输出 Token'], ['max_cost', '总金额（元）'],
] as const;
const fields = [
  ['assistants', '助手总数'], ['max_calls', '调用次数'], ['max_output_tokens', '输出 Token'],
] as const;

type Props = { path: string; agents: SwarmExpert[]; reviewers: Member[] };
const materialLabels = { pending: '待审核', approved: '已同意，待本人启用', enabled: '已启用，待运行',
  used: '已绑定运行', declined: '已拒绝', revoked: '已撤销' };

export function SwarmReviews(props: Props) {
  const [open, setOpen] = useState(false);
  return <section className="swarm-history">
    <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>扩权审核与预算</Button>
    {open && <Inbox {...props} />}
  </section>;
}

function Inbox({ path, agents, reviewers }: Props) {
  const write = useRetryableWrite();
  const [data, setData] = useState<ReviewInbox>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    api<ReviewInbox>('GET', path + '/reviews', { signal })
      .then(result => { if (!signal.aborted) setData(result); })
      .catch(cause => { if (!signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [path, version]);

  function refresh() {
    setData(undefined);
    setVersion(v => v + 1);
  }

  async function save(route: string, body: unknown, message: string) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await write('PUT', path + route, body);
      setNotice(message);
    } catch (cause) {
      setNotice(errorMessage(cause) + ' 请核对最新状态。');
    } finally {
      setBusy(false);
      refresh();
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, scope: keyof ReviewInbox['limits'], limits: SwarmLimits) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const body = { ...limits };
    for (const [key] of fields) {
      const raw = values.get(key);
      body[key] = raw === '' ? null : Number(raw);
    }
    void save('/limits/' + scope, body, '上限已保存。已发出的调用仍会结算。');
  }

  return <>
    <Button disabled={busy} onClick={refresh}>刷新审核与预算</Button>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="err" role="alert">{error}</p>}
    {!data && !error && <p role="status">加载中…</p>}
    {data && <>
      <h3>待我审核 · {data.items.length}{data.items.length === 50 && '+'}</h3>
      <p className="hint">只记录决定。不会修改上限、补跑任务或发送结果。</p>
      {!data.items.length && <p>暂无指定给你的申请。</p>}
      {data.items.map(({ ticket, requested_limit, can_approve }) => <article key={ticket}>
        <strong>申请助手总上限 {requested_limit} 人</strong> · 票号 {ticket.slice(0, 8)}
        {!can_approve && <p>现有授权不足，暂不能同意。</p>}
        <div>
          <Button disabled={busy || !can_approve} onClick={() => save('/reviews/' + ticket,
            { decision: 'approved' }, '已同意，未执行。')}>同意</Button>
          <Button disabled={busy} onClick={() => save('/reviews/' + ticket,
            { decision: 'declined' }, '已拒绝。')}>拒绝</Button>
        </div>
      </article>)}
      {data.materials && <>
        <h3>项目资料授权</h3>
        <p className="hint">仅限项目内无冲突的 UTF-8 文本版本，每份最多 32 KiB。审核人可见版本和专家编号。批准后由本人启用，供一次内部运行及其续跑使用，禁止转委派。</p>
        {data.materials.files.length && agents.length && reviewers.length ? <form onSubmit={event => {
          event.preventDefault();
          void save('/materials', Object.fromEntries(new FormData(event.currentTarget)), '资料申请已提交。');
        }}>
          <fieldset disabled={busy} className="swarm-fieldset">
            <legend>申请读取资料</legend>
            <label>文件版本<select name="version" required defaultValue="">
              <option value="" disabled>选择具体版本</option>
              {data.materials.files.map(f => <option key={f.version_id} value={f.version_id}>
                {f.name} · v{f.version_no} · {f.version_id}</option>)}
            </select></label>
            <label>本人专家<select name="agent" required defaultValue="">
              <option value="" disabled>选择接单专家</option>
              {agents.map(a => <option key={a.id} value={a.id}>{a.label} · {a.id}</option>)}
            </select></label>
            <label>审核管理员<select name="reviewer" required defaultValue="">
              <option value="" disabled>选择审核人</option>
              {reviewers.map(m => <option key={m.user_id} value={m.user_id}>{m.username}</option>)}
            </select></label>
            <Button type="submit" variant="outline">提交资料申请</Button>
          </fieldset>
        </form> : <p>申请需要可用的项目文本、本人已启用的专家和另一名管理员。</p>}
        {data.materials.items.map(item => {
          const file = data.materials?.files.find(f => f.version_id === item.version);
          const action = (value: string) => save('/materials/' + item.id, { action: value }, '资料申请状态已更新。');
          return <article key={item.id}>
            <strong>{item.mine ? '我的申请' : '指定我审核'} · {materialLabels[item.state]}</strong>
            <p>{file?.name} v{file?.version_no} · {item.version}</p>
            <p>专家 {item.agent}{item.mine && ' · 审核人 ' + (reviewers.find(m => m.user_id === item.reviewer)?.username ?? '已离开')}</p>
            {!item.valid && <p>当前授权或文件版本不可用。</p>}
            {item.mine && item.state === 'enabled' && <p>内部运行授权编号 {item.id}</p>}
            {!item.mine && item.state === 'pending' && <>
              <Button disabled={busy} onClick={() => action('approved')}>同意读取</Button>
              <Button disabled={busy} onClick={() => action('declined')}>拒绝读取</Button>
            </>}
            {item.mine && item.valid && item.state === 'approved' &&
              <Button disabled={busy} onClick={() => action('enabled')}>启用一次</Button>}
            {!['revoked','declined'].includes(item.state) &&
              <Button disabled={busy} onClick={() => action('revoked')}>撤销资料授权</Button>}
          </article>;
        })}
      </>}
      {data.shared && <>
        <h3>跨运行共享预算{data.shared.linked && ' · 已跨库同步'}</h3>
        <form onSubmit={event => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          void save('/rates', { revision: data.shared?.rates?.revision ?? 0,
            input_rate: Number(values.get('input_rate')), output_rate: Number(values.get('output_rate')) },
          '费率已保存，仅影响新调用。');
        }}>
          <fieldset disabled={busy} className="swarm-fieldset">
            <legend>模拟计费 · 元／百万 Token</legend>
            <p>按每次预留时的单价结算。缺少用量回执时按预留估算，不代表供应商账单。</p>
            {!data.shared.rates && <p>尚未定价。设置金额上限后将阻止未定价调用。</p>}
            <div className="swarm-limits">
              {(['input_rate','output_rate'] as const).map(key => <label key={key}>
                {key === 'input_rate' ? '输入单价' : '输出单价'}
                <input required type="number" min="0" max="100000" step="0.000001" name={key}
                  defaultValue={data.shared?.rates?.[key] ?? ''} />
              </label>)}
            </div>
            <Button type="submit" variant="outline">保存项目费率</Button>
          </fieldset>
        </form>
        <p className="hint">累计本项目已有记录，续跑仅累计新增用量。留空不限，0 停止新调用。调整上限不会清零用量，已发出的调用继续结算。</p>
        {(['personal','team'] as const).map(scope => {
          const { usage, billing, revision, ...caps } = data.shared![scope];
          const left = (limit: number | null, used: number) => limit === null ? '不限' : Math.max(0, limit - used);
          return <form key={scope} onSubmit={event => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const value = (name: string) => values.get(name) === '' ? null : Number(values.get(name));
            void save('/shared/' + scope, { revision, max_calls: value('max_calls'),
              max_output_tokens: value('max_output_tokens'), max_input_tokens: value('max_input_tokens'),
              max_cost: values.get('max_cost') === '' ? null : Math.round(Number(values.get('max_cost')) * 1e6) }, '共享预算已保存。');
          }}>
            <fieldset className="swarm-fieldset" disabled={busy}>
              <legend>{scope === 'team' ? '项目全员' : '仅本人'} · 共享总额</legend>
              <p>已调用 {usage.calls} 次，剩余 {left(caps.max_calls, usage.calls)} 次</p>
              <p>已扣 {usage.spent} · 预留 {usage.reserved} · 剩余 {left(caps.max_output_tokens, usage.spent + usage.reserved)} Token</p>
              <p>输入已扣 {billing.input} · 预留 {billing.held_input} · 剩余 {left(caps.max_input_tokens, billing.input + billing.held_input)} Token</p>
              <p>金额已扣 ¥{yuan(billing.cost)} · 预留 ¥{yuan(billing.held_cost)} · 剩余 {caps.max_cost === null ? '不限' : '¥' + yuan(Math.max(0, caps.max_cost - billing.cost - billing.held_cost))}</p>
              <p>估算 {billing.estimated} 次 · 未定价 {billing.unpriced} 次 · 缺少历史输入和金额 {billing.legacy} 次</p>
              {usage.unknown > 0 && <p>其中 {usage.unknown} 次用量未知，按预留扣除。</p>}
              <div className="swarm-limits">
                {sharedFields.map(([key, label]) => <label key={key}>
                  {label}
                  <input type="number" min="0" max={key === 'max_cost' ? 1000000000 : Number.MAX_SAFE_INTEGER}
                    step={key === 'max_cost' ? 0.000001 : 1} name={key}
                    placeholder="不限" defaultValue={key === 'max_cost' && caps.max_cost !== null ? yuan(caps.max_cost) : caps[key] ?? ''} />
                </label>)}
              </div>
              <Button type="submit" variant="outline">保存{scope === 'team' ? '项目' : '本人'}共享预算</Button>
            </fieldset>
          </form>;
        })}
      </>}
      <h3>每次运行的上限</h3>
      <p className="hint">团队、个人和运行设置取最低值。留空表示此层不限，0 表示禁用该项。续跑继承累计用量和已生效的较严上限。</p>
      {(['personal', 'team'] as const).map(scope => {
        const limits = data.limits[scope];
        return <form key={scope} onSubmit={event => submit(event, scope, limits)}>
          <fieldset className="swarm-fieldset" disabled={busy}>
            <legend>{scope === 'team' ? '团队 · 影响整个项目' : '个人 · 仅自己'}</legend>
            <div className="swarm-limits">
              {fields.map(([key, label]) => <label key={key}>{label}
                <input type="number" min="0" max={Number.MAX_SAFE_INTEGER} step="1" name={key}
                  placeholder="不限" defaultValue={limits[key] ?? ''} />
              </label>)}
            </div>
            <Button type="submit" variant="outline">保存{scope === 'team' ? '团队' : '个人'}上限</Button>
          </fieldset>
        </form>;
      })}
    </>}
  </>;
}
