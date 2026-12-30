import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { RunDetail, RunStatus, SwarmState } from '../api/swarm';
import { errorMessage } from '../state/session';
import type { Member } from '../api/types';
import { useRetryableWrite } from '../lib/idempotency';
import { Button } from './ui';

const labels: Record<SwarmState, string> = {
  queued: '排队中', running: '运行中', waiting_children: '等待子任务',
  succeeded: '已完成', failed: '失败', cancelled: '已取消',
};
const status = (run: RunStatus) => run.interrupted ? '服务中断'
  : run.partial && run.state === 'succeeded' ? '部分完成' : labels[run.state];
const reviews = { pending: '待审核', approved: '已同意，尚未执行', declined: '已拒绝' };

type HistoryProps = { path: string; reviewers?: Member[] };

export function SwarmHistory({ path, reviewers }: HistoryProps) {
  const [open, setOpen] = useState(false);
  return <section className="swarm-history">
    <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>我的运行记录</Button>
    {open && <HistoryList key={path} path={path} reviewers={reviewers} />}
  </section>;
}

function HistoryList({ path, reviewers }: HistoryProps) {
  const write = useRetryableWrite();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function assign(request: string, reviewer_id: string | null) {
    setBusy(true);
    setNotice('');
    try {
      await write('PUT', path + '/' + encodeURIComponent(id) + '/requests/' + encodeURIComponent(request) + '/reviewer', { reviewer_id });
      setNotice(reviewer_id ? '已指定审核人。' : '已撤回，旧审核票已失效。');
    } catch (cause) {
      setNotice(errorMessage(cause));
    } finally {
      setDetail(undefined);
      setVersion(v => v + 1);
      setBusy(false);
    }
  }
  const [items, setItems] = useState<RunStatus[]>([]);
  const [id, setId] = useState('');
  const [detail, setDetail] = useState<RunDetail>();
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function load() {
      try {
        const result = await api<{ items: RunStatus[] }>('GET', path, { signal });
        if (signal.aborted) return;
        setItems(result.items);
        const selected = result.items.find(item => item.id === id);
        const info = selected ? await api<RunDetail>('GET', path + '/' + encodeURIComponent(id), { signal }) : undefined;
        if (signal.aborted) return;
        setDetail(info);
        setError('');
        if (result.items.some(item => ['queued', 'running', 'waiting_children'].includes(item.state))) {
          timer = window.setTimeout(load, 2000);
        }
      } catch (cause) {
        if (!signal.aborted) {
          setDetail(undefined);
          setError(errorMessage(cause));
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, id, version]);
  return <>
    <Button onClick={() => setVersion(v => v + 1)}>刷新记录</Button>
    {notice && <p role="status">{notice}</p>}
    {error && <p className="err" role="alert">{error}</p>}
    {loading && <p role="status">正在加载记录…</p>}
    {!loading && !error && !items.length && <p>本项目暂无你的运行记录。</p>}
    {items.length > 0 && <p className="hint">最近 20 次运行，按发起时间倒序排列。时间为最后更新时间。</p>}
    {items.map(run => <article key={run.id}>
      <button type="button" aria-expanded={run.id === id} onClick={() => {
        setDetail(undefined); setError(''); setId(id === run.id ? '' : run.id);
      }}>
        <strong>{status(run)}</strong> · {new Date(run.updated_at).toLocaleString()} · {run.id.slice(0, 8)}
      </button>
      <p>调用 {run.usage.calls}/{run.limits.max_calls} 次 · 输出 {run.usage.spent}/{run.limits.max_output_tokens} Token · 预留 {run.usage.reserved}</p>
      {run.usage.unknown > 0 && <p className="hint">{run.usage.unknown} 次调用用量未知，已按预留计入。</p>}
      {id === run.id && detail?.id === id && <div>
        <strong>{detail.goal}</strong>
        {detail.interrupted && <p>已保留完成的结果，未自动重试。</p>}
        {detail.expansion_requests?.map(item => <details key={item.id} open>
          <summary>助手扩权申请 · {reviews[item.status]}</summary>
          <p>申请将助手上限从 {item.current_limit} 调至 {item.requested_limit}。以下任务未执行，本次结果不包含这些任务。</p>
          {reviewers && !detail.interrupted && ['failed', 'succeeded'].includes(detail.state) && item.status === 'pending' &&
            (item.reviewer_id ? <p>已指定 {reviewers.find(m => m.user_id === item.reviewer_id)?.username ?? '原审核人'}
              <Button disabled={busy} onClick={() => assign(item.id, null)}>撤回审核</Button></p> :
              reviewers.length ? <form onSubmit={event => {
                event.preventDefault();
                const reviewer = new FormData(event.currentTarget).get('reviewer');
                if (typeof reviewer === 'string' && reviewer) void assign(item.id, reviewer);
              }}>
                <p className="hint">对方仅看到审核票号、申请的助手总上限和能否同意。任务内容仅自己可见。</p>
                <select required name="reviewer" aria-label="指定审核管理员" defaultValue="">
                  <option value="" disabled>选择其他管理员</option>
                  {reviewers.map(m => <option key={m.user_id} value={m.user_id}>{m.username}</option>)}
                </select>
                <Button type="submit" disabled={busy}>提交审核</Button>
              </form> : <p>暂无其他项目管理员可审核。</p>)}
          <ul>{item.tasks.map((task, index) => <li key={index}>{task.goal}</li>)}</ul>
        </details>)}
        <p>{detail.result || detail.error}</p>
        {detail.nodes.slice(1).map(node => <details key={node.id}>
          <summary>{labels[node.state]} · {node.goal}</summary>
          <p>{node.result || node.error}</p>
        </details>)}
      </div>}
    </article>)}
  </>;
}
