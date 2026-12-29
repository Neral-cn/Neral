import { tr } from '../lib/language';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, download, isMock, isSelfHosted } from '../api/client';
import type { Claimed, Page, Run, RunDetail, Submission, Task } from '../api/types';
import { MemberChip, ProjectShell } from '../components/ProjectShell';
import { Button, Dialog, Empty, Field, FormError, FormFoot, Mark, Notice, useToast } from '../components/ui';
import { EXECUTOR_LABEL, RUN_LABEL, STATE_LABEL, SUBMISSION_LABEL, clock } from '../lib/format';
import { uploadFile, type UploadResume } from '../lib/upload';
import { fileHeads } from '../lib/files';
import { useRetryableWrite } from '../lib/idempotency';
import { Link } from '../router';
import { useProject } from '../state/project';
import { errorMessage, useSession } from '../state/session';
import { loaderHtml } from '../components/NeralLoader';
import { morph, shake, wait } from '../lib/fx';

interface Lease {
  lease_id: string;
  fence: number;
  task_rev: number;
  expires_at: string;
}

const leaseKey = (projectId: string, taskId: string) => `neral.lease.${projectId}.${taskId}`;
const ACTIVE_RUN = ['queued', 'executing', 'waiting_user', 'retry_wait'];
const LEASE_EXPIRED = '领取已失效。请关闭窗口，重新领取任务后再提交。';
const leaseIsLive = (lease: Lease | null): lease is Lease => Boolean(lease && Date.parse(lease.expires_at) > Date.now());

export function TaskDetail({ projectId, taskId }: { projectId: string; taskId: string }) {
  return (
    <ProjectShell projectId={projectId} tab="tasks">
      <TaskBody projectId={projectId} taskId={taskId} />
    </ProjectShell>
  );
}

function TaskBody({ projectId, taskId }: { projectId: string; taskId: string }) {
  const { data, refresh } = useProject();
  const { profile } = useSession();
  const toast = useToast();
  const write = useRetryableWrite();
  const task = data!.tasks.find((item) => item.id === taskId);
  const [lease, setLease] = useState<Lease | null>(() => {
    const stored = sessionStorage.getItem(leaseKey(projectId, taskId));
    return stored ? (JSON.parse(stored) as Lease) : null;
  });
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [submissionError, setSubmissionError] = useState('');
  const [submissionsUnavailable, setSubmissionsUnavailable] = useState(false);
  const [expiredLeaseId, setExpiredLeaseId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'block' | 'unblock' | 'submit' | 'review' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = encodeURIComponent(projectId);
  const tid = encodeURIComponent(taskId);
  const taskPath = `/projects/${id}/tasks/${tid}`;
  const submissionSeq = [...data!.events].reverse().find((event) => event.task_id === taskId && /^(task\.|run\.|submission\.)/.test(event.type))?.seq;

  useEffect(() => {
    if (!task) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<Page<Submission>>('GET', taskPath + '/submissions', { signal })
      .then((result) => {
        if (signal.aborted) return;
        setSubmissions(result.items);
        setSubmissionError('');
        setSubmissionsUnavailable(false);
      })
      .catch((cause) => {
        if (signal.aborted) return;
        const missing = cause instanceof ApiError && [404, 501].includes(cause.status);
        setSubmissions([]);
        setSubmissionsUnavailable(missing);
        setSubmissionError(missing ? '' : errorMessage(cause));
      });
    return () => controller.abort();
  }, [taskPath, task?.state, task?.task_rev, submissionSeq]);

  useEffect(() => {
    if (!leaseIsLive(lease)) return;
    const timer = window.setTimeout(() => setExpiredLeaseId(lease.lease_id), Date.parse(lease.expires_at) - Date.now());
    return () => window.clearTimeout(timer);
  }, [lease]);

  const saveLease = (value: Lease | null) => {
    setExpiredLeaseId(null);
    setLease(value);
    if (value) sessionStorage.setItem(leaseKey(projectId, taskId), JSON.stringify(value));
    else sessionStorage.removeItem(leaseKey(projectId, taskId));
  };

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
      setDialog(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!task) {
    return (
      <main className="pane">
        <Empty>任务不存在或已被移除。</Empty>
        <Link to={`/p/${id}/tasks`}>返回任务列表</Link>
      </main>
    );
  }

  const role = data!.project.role;
  const isManager = role === 'manager';
  const isOwner = task.owner_id === profile!.user_id;
  const canWork = isOwner || isManager;
  const canReview = isManager || role === 'reviewer';
  const matchingLease = lease?.task_rev === task.task_rev ? lease : null;
  const validLease = task.state === 'running' && leaseIsLive(matchingLease) && expiredLeaseId !== matchingLease.lease_id ? matchingLease : null;
  const canReclaim = task.state === 'running' && !validLease && (matchingLease !== null || (isSelfHosted && canWork));
  const pending = submissions.find((item) => item.state === 'in_review' && item.task_rev === task.task_rev);
  const fileName = (versionId: string) => data!.files.find((file) => file.version_id === versionId);
  const downloadFile = (versionId: string) => {
    const file = fileName(versionId);
    if (file) download(projectId, versionId, file.name).catch((cause) => toast(errorMessage(cause)));
  };

  const claim = async (button?: HTMLButtonElement) => {
    if (busy) return;
    const original = button?.innerHTML ?? '';
    setBusy(true);
    setError('');
    if (button) void morph(button, `${loaderHtml({ label: '领取中' })}领取中…`, 'is-busy');
    try {
      const claimed = await write<Claimed>('POST', taskPath + '/claims', { task_rev: task.task_rev });
      saveLease({ lease_id: claimed.lease_id, fence: claimed.fence, task_rev: claimed.task_rev, expires_at: claimed.expires_at });
      if (button) {
        await wait(180);
        await morph(button, '<i class="fx-check" aria-hidden="true"></i>已领取', 'is-done');
        await wait(160);
      }
      toast('已领取任务');
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
      if (button) {
        void morph(button, original);
        void shake(button);
      }
    } finally {
      setBusy(false);
    }
  };
  const heartbeat = () =>
    run(async () => {
      if (!leaseIsLive(validLease)) throw new Error('领取已过期，请重新领取任务。');
      const renewed = await write<Claimed>('POST', taskPath + '/heartbeat', { task_rev: task.task_rev, lease_id: validLease.lease_id, fence: validLease.fence });
      saveLease({ lease_id: renewed.lease_id, fence: renewed.fence, task_rev: renewed.task_rev, expires_at: renewed.expires_at });
      toast('已延长领取时间');
    });

  return (
    <main className="pane task-detail">
      <Link to={`/p/${id}/tasks`} className="back">‹ 任务</Link>
        <div className="pane-head">
          <div>
            <h1>{task.title}</h1>
            <p>{STATE_LABEL[task.state]} · 修订 {task.task_rev} · {task.points} 点 · 预计 {task.effort_hours} 小时</p>
          </div>
          <div className="actions">
            {(task.state === 'ready' || canReclaim) && task.executor === 'mcp' && canWork ? <Button variant="solid" disabled={busy} onClick={(event) => void claim(event.currentTarget)}>{canReclaim ? tr("重新领取任务", "Reclaim task") : tr("领取任务", "Claim task")}</Button> : null}
            {task.state === 'running' && task.executor === 'mcp' && validLease && canWork ? (
              <>
                <Button disabled={busy} onClick={heartbeat}>{tr("延长领取", "Renew lease")}</Button>
                <Button disabled={busy} onClick={() => setDialog('block')}>{tr("报告阻塞", "Report blocker")}</Button>
                <Button variant="solid" disabled={busy} onClick={() => setDialog('submit')}>{tr("提交交付", "Submit work")}</Button>
              </>
            ) : null}
            {task.state === 'blocked' && canWork ? <Button variant="solid" disabled={busy} onClick={() => setDialog('unblock')}>{tr("解除阻塞", "Unblock")}</Button> : null}
            {task.state === 'in_review' && canReview && pending ? <Button variant="solid" disabled={busy} onClick={() => setDialog('review')}>{tr("验收", "Review")}</Button> : null}
          </div>
        </div>

        {task.hold_reason ? <Notice tone="error">阻塞原因：{task.hold_reason}</Notice> : null}
        {task.state === 'running' && task.executor === 'mcp' && !validLease ? <Notice>{canReclaim ? '领取到期后可重新领取，仍有效的领取不会被覆盖。' : '任务正在执行，由领取它的成员处理；要重新领取，需要对方先结束或报告阻塞。'}</Notice> : null}
        {validLease ? <Notice tone="ok">你已领取这个任务，领取状态保留到 {clock(validLease.expires_at)}，到期前可以点「延长领取」。</Notice> : null}
        <FormError>{error}</FormError>

        <div className="cols">
          <div className="col-main">
            <section>
              <h2>{tr("验收条件", "Acceptance criteria")}</h2>
              <p className="prose">{task.acceptance}</p>
            </section>

            {task.executor === 'harness' ? (
              <section>
                <h2>{tr("托管运行", "Managed")}</h2>
                <RunPanel projectId={projectId} task={task} isManager={isManager} />
              </section>
            ) : null}

            <section>
              <h2>{tr("交付记录", "Submissions")}</h2>
              {submissionsUnavailable && <Notice>当前服务未提供交付记录查询。</Notice>}
              {submissionError && <Notice tone="error">交付记录加载失败。{submissionError}</Notice>}
              {submissions.length ? (
                submissions.map((submission) => (
                  <div className="entry" key={submission.id}>
                    <div className="linewrap">
                      <strong>{SUBMISSION_LABEL[submission.state]} · {clock(submission.created_at)}</strong>
                      <span className="meta">{submission.summary}</span>
                      <span className="meta">
                        {submission.file_version_ids.map((versionId) => {
                          const file = fileName(versionId);
                          return file ? (
                            <button type="button" className="link" key={versionId} onClick={() => downloadFile(versionId)}>{file.name} v{file.version_no}</button>
                          ) : (
                            <span key={versionId}>文件已不可见</span>
                          );
                        })}
                      </span>
                      {submission.note ? <span className="meta">验收意见：{submission.note}</span> : null}
                    </div>
                  </div>
                ))
              ) : (
                !submissionError && !submissionsUnavailable && <Empty>还没有交付。</Empty>
              )}
            </section>
          </div>

          <aside className="col-side">
            <section>
              <h2>{tr("任务信息", "Task details")}</h2>
              <dl className="kv">
                <dt>{tr("负责人", "Owner")}</dt><dd><MemberChip userId={task.owner_id} /></dd>
                <dt>Agent</dt><dd>{data!.agents.find((agent) => agent.id === task.agent_id)?.label ?? (task.agent_id ? '其他成员的 Agent' : '未指派')}</dd>
                <dt>{tr("执行方式", "Executor")}</dt><dd>{EXECUTOR_LABEL[task.executor]}</dd>
                <dt>权重</dt><dd>{task.points} 点</dd>
                <dt>预计工时</dt><dd>{task.effort_hours} 小时</dd>
                <dt>优先级</dt><dd>{task.priority}</dd>
                <dt>技能</dt><dd>{task.skills.join('、') || '不限'}</dd>
                <dt>必需工具</dt><dd>{task.required_tools.join('、') || '不限'}</dd>
                <dt>截止</dt><dd>{task.deadline ?? '未设置'}</dd>
                <dt>负责人锁定</dt><dd>{task.assignment_locked ? '已锁定' : '可重排'}</dd>
              </dl>
            </section>
            <section>
              <h2>{tr("前置任务", "Dependencies")}</h2>
              {task.depends_on.length ? (
                <ul className="plain-list">
                  {task.depends_on.map((depId) => {
                    const dep = data!.tasks.find((item) => item.id === depId);
                    return (
                      <li key={depId}>
                        <Mark state={dep?.state ?? 'cancelled'} />
                        {dep ? <Link to={`/p/${id}/tasks/${encodeURIComponent(depId)}`}>{dep.title}</Link> : <span>已移除的任务</span>}
                        <span className="meta">{dep ? STATE_LABEL[dep.state] : ''}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="meta">没有前置任务。</p>
              )}
            </section>
            <section>
              <h2>{tr("输入版本", "Inputs")}</h2>
              {task.input_version_ids.length ? (
                <ul className="plain-list">
                  {task.input_version_ids.map((versionId) => {
                    const file = fileName(versionId);
                    return (
                      <li key={versionId}>
                        {file ? <button type="button" className="link" onClick={() => downloadFile(versionId)}>{file.name} v{file.version_no}</button> : <span className="meta">文件已不可见</span>}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="meta">没有锁定输入。</p>
              )}
            </section>
          </aside>
        </div>

        <Dialog open={dialog === 'block'} title={tr("报告阻塞", "Report blocker")} onClose={() => setDialog(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const reason = String(new FormData(event.currentTarget).get('reason'));
              run(async () => {
                if (!leaseIsLive(validLease)) throw new Error('领取已过期，请重新领取任务。');
                await write<Task>('POST', taskPath + '/block', { task_rev: task.task_rev, lease_id: validLease.lease_id, fence: validLease.fence, reason });
                saveLease(null);
                toast('已记录阻塞，任务已交回');
              });
            }}
          >
            <Field label="阻塞原因" hint="负责人会在任务详情里看到这段说明。"><textarea className="field" name="reason" required maxLength={500} rows={3} /></Field>
            <FormError>{error}</FormError>
            <FormFoot>
              <Button onClick={() => setDialog(null)}>{tr("取消", "Cancel")}</Button>
              <Button type="submit" variant="solid" disabled={busy}>{tr("提交", "Submit")}</Button>
            </FormFoot>
          </form>
        </Dialog>

        <Dialog open={dialog === 'unblock'} title={tr("解除阻塞", "Unblock")} onClose={() => setDialog(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const resolution = String(new FormData(event.currentTarget).get('resolution'));
              run(async () => {
                await write<Task>('POST', taskPath + '/unblock', { task_rev: task.task_rev, resolution });
                toast('已解除阻塞');
              });
            }}
          >
            <Field label="解决说明"><textarea className="field" name="resolution" required maxLength={500} rows={3} placeholder="补充了什么条件，或确认按新修订继续" /></Field>
            <FormError>{error}</FormError>
            <FormFoot>
              <Button onClick={() => setDialog(null)}>{tr("取消", "Cancel")}</Button>
              <Button type="submit" variant="solid" disabled={busy}>解除</Button>
            </FormFoot>
          </form>
        </Dialog>

        {dialog === 'submit' ? (
          <SubmitDialog projectId={projectId} task={task} lease={validLease} onClose={() => setDialog(null)} onDone={() => { saveLease(null); setDialog(null); }} />
        ) : null}

        {dialog === 'review' && pending ? (
          <ReviewDialog projectId={projectId} task={task} submission={pending} onClose={() => setDialog(null)} onDone={() => setDialog(null)} />
        ) : null}
      </main>
  );
}

interface LocalDelivery { id: string; result: string; rev: number }
interface DeliveryBridge { readDelivery?: (projectId: string, taskId: string, rev: number) => Promise<LocalDelivery | null> }

function SubmitDialog({ projectId, task, lease, onClose, onDone }: { projectId: string; task: Task; lease: Lease | null; onClose: () => void; onDone: () => void }) {
  const { data, refresh } = useProject();
  const toast = useToast();
  const write = useRetryableWrite();
  const resume = useRef<UploadResume>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [retryFile, setRetryFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const summaryRef = useRef<HTMLTextAreaElement | null>(null);
  const [delivery, setDelivery] = useState<LocalDelivery | null>(null);
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [deliveryError, setDeliveryError] = useState('');
  const deliveryBridge = typeof window === 'undefined' ? undefined : (window as unknown as { neralDesktop?: DeliveryBridge }).neralDesktop;
  const canImport = typeof deliveryBridge?.readDelivery === 'function';
  // 任务版本变化后，旧版本的本地交付不能再被导入或提交。
  useEffect(() => {
    setDelivery(null);
    setDeliveryError('');
  }, [task.id, task.task_rev]);
  const id = encodeURIComponent(projectId);
  const latest = useMemo(() => {
    const heads = fileHeads(data!.files);
    const available = new Set(heads.map((file) => file.version_id));
    return [...heads, ...data!.files.filter((file) => selected.includes(file.version_id) && !available.has(file.version_id))];
  }, [data, selected]);

  const upload = async (file: File): Promise<boolean> => {
    if (busy) return false;
    if (!leaseIsLive(lease)) { setError(LEASE_EXPIRED); return false; }
    setBusy(true);
    setError('');
    setRetryFile(file);
    try {
      const version = await uploadFile(projectId, file, 'report', undefined, resume.current);
      setRetryFile(null);
      await refresh();
      setSelected((current) => [...current, version.version_id]);
      toast(`已上传 ${version.name}`);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const loadDelivery = async () => {
    if (!deliveryBridge?.readDelivery || deliveryBusy) return;
    if (!leaseIsLive(lease)) return setError(LEASE_EXPIRED);
    setDeliveryBusy(true);
    setDeliveryError('');
    try {
      const found = await deliveryBridge.readDelivery(projectId, task.id, task.task_rev);
      if (!found) {
        setDelivery(null);
        setDeliveryError('没有可导入的本地交付：需要已在本机批准，且任务版本一致。');
        return;
      }
      if (found.rev !== task.task_rev) {
        setDelivery(null);
        setDeliveryError('本地交付属于旧任务版本，已忽略。');
        return;
      }
      setDelivery({ id: String(found.id), result: String(found.result), rev: Number(found.rev) });
    } catch (cause) {
      setDelivery(null);
      setDeliveryError(errorMessage(cause));
    } finally {
      setDeliveryBusy(false);
    }
  };

  const importDelivery = async () => {
    if (!delivery || delivery.rev !== task.task_rev || busy) return;
    if (!leaseIsLive(lease)) return setError(LEASE_EXPIRED);
    const safe = String(delivery.id).replace(/[^\w.-]+/g, '_').slice(0, 60) || 'delivery';
    const content = `本地交付 ${delivery.id}\n任务版本 ${delivery.rev}\n\n${delivery.result}`;
    const file = new File([content], `本地交付-${safe}.txt`, { type: 'text/plain' });
    const uploaded = await upload(file);
    if (!uploaded) return;
    // 只在摘要为空时填入，绝不覆盖用户已输入的内容。
    const area = summaryRef.current;
    if (area && area.value.trim() === '') area.value = delivery.result.slice(0, 1000);
    setDelivery(null);
    setDeliveryError('');
    toast('本地交付已上传为报告文件；确认摘要与文件后再提交验收');
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!leaseIsLive(lease)) return setError(LEASE_EXPIRED);
    const form = event.currentTarget;
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const original = button?.innerHTML ?? '';
    const summary = String(new FormData(form).get('summary'));
    setBusy(true);
    setError('');
    if (button) void morph(button, `${loaderHtml({ label: '提交中' })}提交中…`, 'is-busy');
    try {
      await write<Submission>('POST', `/projects/${id}/tasks/${encodeURIComponent(task.id)}/submissions`, {
        task_rev: task.task_rev, lease_id: lease.lease_id, fence: lease.fence, summary, file_version_ids: selected,
      });
      await refresh();
      if (button) {
        await morph(button, '<i class="fx-check" aria-hidden="true"></i>已提交', 'is-done');
        await wait(160);
      }
      toast('交付已提交，等待验收');
      onDone();
    } catch (cause) {
      setError(errorMessage(cause));
      if (button) {
        void morph(button, original);
        void shake(button);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open title={tr("提交交付", "Submit work")} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="交付说明"><textarea ref={summaryRef} className="field" name="summary" required maxLength={1000} rows={3} /></Field>
        <fieldset className="pick">
          <legend>交付文件</legend>
          {latest.map((file) => (
            <label key={file.version_id} className="check">
              <input type="checkbox" checked={selected.includes(file.version_id)} onChange={(event) => setSelected((current) => (event.target.checked ? [...current, file.version_id] : current.filter((item) => item !== file.version_id)))} />
              <span>{file.name} <span className="tag">v{file.version_no}</span></span>
            </label>
          ))}
          {!latest.length ? <p className="meta">项目里还没有文件。</p> : null}
        </fieldset>
        <Field label="或上传新文件" hint="作为任务交付归档，并自动选中。">
          <input type="file" disabled={busy || !leaseIsLive(lease)} onChange={(event) => { const file = event.target.files?.[0]; if (file) upload(file); event.target.value = ''; }} />
        </Field>
        {retryFile && !busy && leaseIsLive(lease) && <Button onClick={() => upload(retryFile)}>重试上传 {retryFile.name}</Button>}
        {leaseIsLive(lease) && canImport ? (
          <Field label="导入本地交付" hint="读取本机已批准且同版本的交付摘要；只有你明确点击才会上传为文本报告。">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button onClick={() => void loadDelivery()} disabled={busy || deliveryBusy}>{deliveryBusy ? '读取中…' : '读取本地交付'}</Button>
              {delivery ? <Button variant="solid" onClick={() => void importDelivery()} disabled={busy || deliveryBusy || delivery.rev !== task.task_rev}>上传为报告文件</Button> : null}
            </div>
            {deliveryError ? <p className="meta">{deliveryError}</p> : null}
            {delivery ? (
              <div className="meta" style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>
                <div>本地交付 {delivery.id} · 任务版本 {delivery.rev}</div>
                <div>{delivery.result}</div>
              </div>
            ) : null}
          </Field>
        ) : null}
        <FormError>{leaseIsLive(lease) ? error : LEASE_EXPIRED}</FormError>
        <FormFoot>
          <Button onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button type="submit" variant="solid" disabled={busy || !selected.length || !leaseIsLive(lease)}>提交验收</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}

function ReviewDialog({ projectId, task, submission, onClose, onDone }: { projectId: string; task: Task; submission: Submission; onClose: () => void; onDone: () => void }) {
  const { refresh } = useProject();
  const toast = useToast();
  const write = useRetryableWrite();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const decide = async (decision: 'accept' | 'return', form: HTMLFormElement, button?: HTMLButtonElement | null) => {
    if (busy) return;
    const note = String(new FormData(form).get('note'));
    const original = button?.innerHTML ?? '';
    setBusy(true);
    setError('');
    if (button) void morph(button, `${loaderHtml({ label: '验收中' })}${decision === 'accept' ? '验收中…' : '退回中…'}`, 'is-busy');
    try {
      await write<Submission>('POST', `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}/reviews`, { task_rev: task.task_rev, submission_id: submission.id, decision, note });
      await refresh();
      if (button) {
        await morph(button, decision === 'accept' ? '<i class="fx-check" aria-hidden="true"></i>已通过' : '已退回', 'is-done');
        await wait(160);
      }
      toast(decision === 'accept' ? '验收通过' : '已退回修改');
      onDone();
    } catch (cause) {
      setError(errorMessage(cause));
      if (button) {
        void morph(button, original);
        void shake(button);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open title={tr("验收交付", "Review delivery")} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void decide('accept', event.currentTarget, event.currentTarget.querySelector<HTMLButtonElement>('button[type="submit"]'));
        }}
      >
        <p className="prose">{submission.summary}</p>
        <Field label="验收意见" hint="退回时建议写明需要修改的内容。"><textarea className="field" name="note" maxLength={500} rows={3} /></Field>
        <FormError>{error}</FormError>
        <FormFoot>
          <Button onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button disabled={busy} onClick={(event) => { event.preventDefault(); void decide('return', event.currentTarget.form!, event.currentTarget); }}>退回修改</Button>
          <Button type="submit" variant="solid" disabled={busy}>验收通过</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}

function RunPanel({ projectId, task, isManager }: { projectId: string; task: Task; isManager: boolean }) {
  const { data, refresh } = useProject();
  const { profile } = useSession();
  const toast = useToast();
  const write = useRetryableWrite();
  const [runs, setRuns] = useState<Run[]>([]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [selected, setSelected] = useState('');
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = encodeURIComponent(projectId);
  const runPath = `/projects/${id}/runs`;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const load = async () => {
      let poll = task.state === 'ready' || task.state === 'running';
      try {
        const { items } = await api<Page<Run>>('GET', runPath, { query: { task_id: task.id }, signal });
        const active = items.find((run) => ACTIVE_RUN.includes(run.state));
        poll ||= Boolean(active);
        const target = items.find((run) => run.id === selected) ?? active ?? items[0];
        const info = target ? await api<RunDetail>('GET', `${runPath}/${encodeURIComponent(target.id)}/detail`, { signal }) : null;
        if (signal.aborted) return;
        setRuns(items);
        setDetail(info);
        setLoadError('');
      } catch (cause) {
        if (!signal.aborted) setLoadError(errorMessage(cause));
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          if (poll) timer = window.setTimeout(load, 2500);
        }
      }
    };
    load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [runPath, task.id, task.state, task.task_rev, selected, reload]);

  const act = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
      setReload((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause));
      setReload((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };
  const current = detail?.run;
  const question = typeof detail?.question === 'string' ? detail.question : detail?.question?.prompt;
  const canControl = isManager || (detail?.owner_id ?? task.owner_id) === profile!.user_id;
  const actionPath = current ? `${runPath}/${encodeURIComponent(current.id)}` : '';
  const committedIds = detail?.delivery?.file_version_ids ?? [];
  const staged = detail?.artifacts?.filter((file) => !file.version_id || !committedIds.includes(file.version_id)) ?? [];

  if (loading) return <Empty>正在读取托管运行…</Empty>;
  if (loadError) return <Notice tone="error">{loadError} <Button onClick={() => setReload((value) => value + 1)}>{tr("重试", "Retry")}</Button></Notice>;

  if (!runs.length) {
    return (
      <>
        <Empty>{task.state === 'ready' ? '任务已就绪，等待调度器派发。' : '还没有运行记录。'}</Empty>
        {isMock && task.state === 'ready' && isManager ? <Button disabled={busy} onClick={() => act(async () => { await write('POST', `/projects/${id}/tasks/${encodeURIComponent(task.id)}/dispatch`); toast('已重新派发'); })}>重新派发</Button> : null}
        <FormError>{error}</FormError>
      </>
    );
  }

  return (
    <div className="run">
      {runs.length > 1 ? (
        <div className="subnav" role="group" aria-label="运行记录">
          {runs.map((run) => (
            <button key={run.id} type="button" className={current?.id === run.id ? 'on' : ''} onClick={() => setSelected(run.id)}>{run.id.slice(0, 8)} · {RUN_LABEL[run.state]}</button>
          ))}
        </div>
      ) : null}
      {detail && current ? (
        <>
          <div className="run-head">
            <span className={`pill run-${current.state}`}>{detail.cancellation_pending ? '取消处理中' : RUN_LABEL[current.state]}</span>
            <span className="meta">步骤 {current.step} · 路由 {current.route_id}{detail.agent_id && ` · Agent ${detail.agent_id}`}{detail.updated_at && ` · 更新于 ${clock(detail.updated_at)}`}</span>
            {detail.tools ? <span className="meta">工具：{[detail.tools.browser ? '内置浏览器' : null, detail.tools.terminal ? '终端' : null].filter(Boolean).join('、') || '无'}</span> : null}
            {canControl && ACTIVE_RUN.includes(current.state) && !detail.cancellation_pending ? <Button disabled={busy} onClick={() => act(() => write('POST', `${actionPath}/cancel`))}>取消运行</Button> : null}
          </div>
          <ol className="steps">
            {(detail.steps ?? []).map((step) => {
              const native = 'step_no' in step;
              return <li key={native ? step.step_no : step.step}>
                <span className="step-dot" aria-hidden="true" />
                <span className="step-name">{native ? (STEP_NAMES[step.kind] ?? step.kind) : step.name}</span>
                <span className="meta">{native ? String(step.details?.name ?? '') : step.summary}</span>
                <span className="meta">{runClock(native ? step.created_at : step.at)}</span>
              </li>;
            })}
            {current.state === 'waiting_user' ? <li className="waiting"><span className="step-dot" aria-hidden="true" />{detail.pending_approval ? '等待人工批准' : '等待人工回答'}</li> : null}
          </ol>
          {question && current.state === 'waiting_user' && canControl && !detail.cancellation_pending ? (
            detail.pending_approval ? (
              <section className="question">
                <p className="prose">{question}</p>
                <FormFoot>
                  <Button disabled={busy} onClick={() => act(() => write('POST', `${actionPath}/resume`, { answer: '拒绝', expected_step: current.step }))}>拒绝</Button>
                  <Button variant="solid" disabled={busy} onClick={() => act(() => write('POST', `${actionPath}/resume`, { answer: '批准', expected_step: current.step }))}>批准执行</Button>
                </FormFoot>
              </section>
            ) : <form
              key={`${current.id}:${current.step}`}
              className="question"
              onSubmit={(event) => {
                event.preventDefault();
                const answer = String(new FormData(event.currentTarget).get('answer')).trim();
                if (!answer) return;
                act(() => write('POST', `${actionPath}/resume`, { answer, expected_step: current.step }));
              }}
            >
              <p className="prose">{question}</p>
              <Field label="回答"><textarea className="field" name="answer" required maxLength={2000} rows={3} /></Field>
              <FormFoot><Button type="submit" variant="solid" disabled={busy}>回复并继续</Button></FormFoot>
            </form>
          ) : question && current.state === 'waiting_user' ? <p className="prose">{question}</p> : null}
          {detail.events?.length ? (
            <section>
              <h3>运行事件</h3>
              <ol className="plain-list">
                {detail.events.map((event, index) => <li key={event.seq ?? index}>
                  <strong>{event.kind}</strong>
                  <span className="meta">{runClock(event.created_at)}</span>
                  {event.details && <span className="meta">{JSON.stringify(event.details)}</span>}
                </li>)}
              </ol>
            </section>
          ) : null}
          {detail.delivery && (
            <section>
              <h3>已提交的交付</h3>
              {detail.delivery.submission_id && <p className="meta">提交编号 {detail.delivery.submission_id}</p>}
              {detail.delivery.changes?.length ? (
                <ul className="plain-list">
                  {detail.delivery.changes.map((change, index) => <li key={index}>改动：{change}</li>)}
                </ul>
              ) : null}
              {detail.delivery.checks?.length ? (
                <ul className="plain-list">
                  {detail.delivery.checks.map((check, index) => (
                    <li key={index}>
                      检查「{check.name}」：{check.passed ? '通过' : '未通过'}
                      {check.details ? `（${check.details}）` : ''}
                    </li>
                  ))}
                </ul>
              ) : null}
              {committedIds.length > 0 && <ul className="plain-list">
                {committedIds.map((versionId) => {
                  const version = data!.files.find((file) => file.version_id === versionId);
                  const artifact = detail.artifacts?.find((file) => file.version_id === versionId);
                  const name = version?.name ?? artifact?.name ?? versionId;
                  return <li key={versionId}>
                    <button type="button" className="link" onClick={() => download(projectId, versionId, name).catch((cause) => toast(errorMessage(cause)))}>{name}{version && ` v${version.version_no}`}</button>
                    {name !== versionId && <span className="meta">{versionId}</span>}
                  </li>;
                })}
              </ul>}
            </section>
          )}
          {staged.length > 0 && <p className="meta">运行产物（草稿或暂存）
            {staged.map((file) => <span className="artifact-draft" key={file.key ?? file.version_id ?? file.name}>{file.name}</span>)}
          </p>}
          <p className="meta">{detail.usage && (Number.isFinite(detail.usage.input_tokens) || Number.isFinite(detail.usage.output_tokens))
            ? `Token 用量 · 输入 ${detail.usage.input_tokens ?? '未报告'} · 输出 ${detail.usage.output_tokens ?? '未报告'}${Number.isFinite(detail.usage.rounds) ? ` · ${detail.usage.rounds} 轮` : ''}`
            : 'Token 用量未报告'}</p>
          {(detail.error_detail || detail.error) && (
            <Notice tone="error">
              {detail.error_detail
                ? `${detail.error_detail.message}（${detail.error_detail.code}，${detail.error_detail.retryable ? '可重试' : '不可重试'}）`
                : (typeof detail.error === 'string' ? detail.error : detail.error?.message || detail.error?.code)}
            </Notice>
          )}
        </>
      ) : null}
      <FormError>{error}</FormError>
    </div>
  );
}

const STEP_NAMES: Record<string, string> = {
  checkpoint: '保存检查点', question: '提出问题', answer: '收到回答', model_finished: '模型执行完成',
  submitted: tr("提交交付", "Submit work"), tool: '调用工具',
};

function runClock(value?: number | string) {
  if (value === undefined) return '';
  const date = new Date(typeof value === 'number' && Math.abs(value) < 1e12 ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? clock(date.toISOString()) : '';
}
