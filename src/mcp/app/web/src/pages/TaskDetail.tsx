import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, ApiError, isMock } from '../api/client';
import type { Claimed, FileVersion, Page, Submission, Task } from '../api/types';
import { CategoryPicker } from '../components/CategoryPicker';
import { DeliveryFileInput, type DeliverySelection } from '../components/DeliveryFileInput';
import { MemberChip } from '../components/ProjectShell';
import { Button, Dialog, Empty, Field, FormError, FormFoot, Mark, Notice, useToast } from '../components/ui';
import { clock, isTaskComplete, rememberScheduleClaim, submissionLabel, taskStatusLabel } from '../lib/format';
import { normalizeCategory } from '../lib/category';
import { supports, useCapabilities } from '../lib/capabilities';
import { uploadedFileTask, uploadTaskFile } from '../lib/upload';
import { fileHeads } from '../lib/files';
import { Link } from '../router';
import { useDownloads } from '../state/downloads';
import { allPages, useProject } from '../state/project';
import { errorMessage, useSession } from '../state/session';
import { useT } from '../state/settings';

interface Lease {
  lease_id: string;
  fence: number;
  task_rev: number;
  expires_at: string;
}

const leaseKey = (projectId: string, taskId: string) => `neral.lease.${projectId}.${taskId}`;

export function TaskDetail({ projectId, taskId }: { projectId: string; taskId: string }) {
  return <TaskBody projectId={projectId} taskId={taskId} />;
}

type DialogKind = 'block' | 'unblock' | 'submit' | 'complete' | 'return' | 'reopen';

function TaskBody({ projectId, taskId }: { projectId: string; taskId: string }) {
  const { data } = useProject();
  const t = useT();
  const task = data!.tasks.find((item) => item.id === taskId);
  if (task) return <TaskRecord key={task.id} projectId={projectId} task={task} />;

  return (
    <main className="pane">
      <Link to={`/p/${encodeURIComponent(projectId)}/tasks`} className="back"><span className="back-icon" aria-hidden="true">‹</span>{t('返回任务列表')}</Link>
      <Empty>{t('任务不存在或已被移除。')}</Empty>
    </main>
  );
}

function TaskRecord({ projectId, task }: { projectId: string; task: Task }) {
  const { data, refresh } = useProject();
  const { profile } = useSession();
  const { start: startDownload } = useDownloads();
  const capabilities = useCapabilities();
  const t = useT();
  const toast = useToast();
  const taskId = task.id;
  const key = leaseKey(projectId, taskId);
  const [lease, setLease] = useState<Lease | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? 'null') as Lease | null;
    } catch {
      return null;
    }
  });
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [submissionError, setSubmissionError] = useState('');
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = encodeURIComponent(projectId);
  const tid = encodeURIComponent(taskId);

  useEffect(() => {
    const controller = new AbortController();
    allPages<Submission>((cursor) => api<Page<Submission>>('GET', `/projects/${id}/tasks/${tid}/submissions`, {
      query: { cursor }, signal: controller.signal,
    })).then((items) => {
      if (!controller.signal.aborted) { setSubmissions(items); setSubmissionError(''); }
    }).catch((cause) => {
      if (!controller.signal.aborted) setSubmissionError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [id, tid, task.state, task.task_rev, task.review_state]);

  const saveLease = useCallback((value: Lease | null) => {
    setLease(value);
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  }, [key]);

  useEffect(() => {
    if (task.state !== 'running') saveLease(null);
  }, [task.state, task.task_rev, saveLease]);

  const act = async (action: () => Promise<void>, closeDialog = true) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
      if (closeDialog) setDialog(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const open = (kind: DialogKind) => {
    setError('');
    setDialog(kind);
  };

  const role = data!.project.role;
  const isManager = role === 'owner' || role === 'admin';
  const isOwner = task.owner_id === profile!.user_id;
  const canWork = isMock ? (isOwner || isManager) : (isOwner && task.executor === 'mcp');
  const canReview = isManager || role === 'reviewer';
  const direct = capabilities.status === 'ready' && !supports(capabilities, 'task.claim-state');
  const fileOnly = capabilities.status === 'ready' && !supports(capabilities, 'file.transfer.magnet');
  const sameRevision = lease?.task_rev === task.task_rev;
  const validLease = lease && task.state === 'running' && sameRevision && Date.parse(lease.expires_at) > Date.now() ? lease : null;
  // 只有项目后端确认领取已到期才显示「重新领取」；running 或本机没有凭证都不足以判断。
  const serverClaimExpired = task.state === 'running' && task.claim_expired === true;
  const serverClaimActive = task.state === 'running' && task.claim_active === true;
  const canReclaim = Boolean(serverClaimExpired && canWork && !validLease);
  const pending = isTaskComplete(task) && task.review_state !== 'accepted'
    ? submissions.find((item) => item.state === 'in_review' && item.task_rev === task.task_rev)
    : undefined;
  const directCompletion = pending?.kind === 'completion';
  const submittedVersions = new Set(submissions.flatMap((item) => item.file_version_ids));
  const pendingFiles = data!.files.filter((file) => file.uploader_id === profile!.user_id
    && uploadedFileTask(projectId, file) === task.id && !submittedVersions.has(file.version_id));
  const fileName = (versionId: string) => data!.files.find((file) => file.version_id === versionId);
  const downloadFile = (versionId: string) => {
    const file = fileName(versionId);
    if (file) startDownload({ projectId, versionId, name: file.name, transfer: file.transfer ?? null });
  };
  const historyState = (submission: Submission) => {
    if (submission.kind !== 'completion') return submissionLabel(submission.state);
    if (submission.state === 'in_review') return t('已完成');
    if (submission.state === 'accepted') return t('已验收');
    return t('已退回');
  };

  const claim = () =>
    act(async () => {
      const claimed = await api<Claimed>('POST', `/projects/${id}/tasks/${tid}/claims`, { body: { task_rev: task.task_rev } });
      rememberScheduleClaim(task, profile!.user_id);
      saveLease({ lease_id: claimed.lease_id, fence: claimed.fence, task_rev: claimed.task_rev, expires_at: claimed.expires_at });
      toast(t('已领取任务'));
    }, false);

  const accept = () =>
    act(async () => {
      if (!pending) return;
      await api<Submission>('POST', `/projects/${id}/tasks/${tid}/reviews`, { body: { task_rev: task.task_rev, submission_id: pending.id, decision: 'accept', note: '' } });
      toast(t('验收通过，进度保持不变'));
    });

  useEffect(() => {
    if (!validLease || !canWork) return;
    const controller = new AbortController();
    const remaining = Date.parse(validLease.expires_at) - Date.now();
    // 到期或续期被服务端拒绝时都只重拉服务端状态；不在本地直接把按钮亮出来。
    // 等待一小段时间还能吸收同时续期造成的瞬时 409，避免按钮错误出现。
    let settling = false;
    const confirmExpiry = () => {
      if (settling || controller.signal.aborted) return;
      settling = true;
      window.setTimeout(() => {
        if (controller.signal.aborted) return;
        void refresh().finally(() => { settling = false; });
      }, 350);
    };
    const deadline = window.setTimeout(confirmExpiry, Math.max(1000, remaining + 100));
    const renewal = window.setTimeout(async () => {
      if (controller.signal.aborted) return;
      try {
        const renewed = await api<Claimed>('POST', `/projects/${id}/tasks/${tid}/heartbeat`, {
          signal: controller.signal,
          body: { task_rev: task.task_rev, lease_id: validLease.lease_id, fence: validLease.fence },
        });
        if (!controller.signal.aborted) {
          window.clearTimeout(deadline);
          saveLease({ lease_id: renewed.lease_id, fence: renewed.fence, task_rev: renewed.task_rev, expires_at: renewed.expires_at });
        }
      } catch (cause) {
        if (!controller.signal.aborted && cause instanceof ApiError && [403, 409].includes(cause.status)) {
          window.clearTimeout(deadline);
          confirmExpiry();
        }
      }
    }, Math.max(3000, remaining - 45_000));
    return () => {
      controller.abort();
      window.clearTimeout(renewal);
      window.clearTimeout(deadline);
    };
  }, [canWork, id, refresh, task.task_rev, tid, validLease, saveLease]);

  return (
    <main className="pane task-detail">
      <Link to={`/p/${id}/tasks`} className="back" aria-label={t('返回任务列表')}><span className="back-icon" aria-hidden="true">‹</span>{t('任务')}</Link>
      <div className="pane-head">
        <div>
          <h1>{task.title}</h1>
          <p>{taskStatusLabel(task)} · {t('修订')} {task.task_rev} · {task.points} {t('点')}</p>
        </div>
        <div className="actions">
          {task.state === 'ready' && canWork && !direct ? <Button variant="solid" disabled={busy} onClick={claim}>{t('领取任务')}</Button> : null}
          {canReclaim ? <Button disabled={busy} onClick={claim}>{t('重新领取')}</Button> : null}
          {task.state === 'running' && (validLease || direct) && canWork ? <Button variant="solid" disabled={busy} onClick={() => open('submit')}>{t('提交交付')}</Button> : null}
          {(task.state === 'ready' || (task.state === 'running' && (validLease || direct))) && canWork ? <Button disabled={busy} onClick={() => open('complete')}>{t('标记完成')}</Button> : null}
          {task.state === 'running' && validLease && canWork ? <Button disabled={busy} onClick={() => open('block')}>{t('报告阻塞')}</Button> : null}
          {task.state === 'blocked' && (canWork || isManager) && !direct ? <Button variant="solid" disabled={busy} onClick={() => open('unblock')}>{t('解除阻塞')}</Button> : null}
          {isManager && isTaskComplete(task) ? <Button disabled={busy} onClick={() => open('reopen')}>{t('重新打开任务')}</Button> : null}
        </div>
      </div>

      {task.hold_reason ? <Notice tone="error">{t('阻塞原因：{reason}', { reason: task.hold_reason })}</Notice> : null}
      {task.state === 'running' && !validLease && canWork && !direct ? (
        <Notice tone={canReclaim ? 'error' : undefined}>
          {t(canReclaim ? '领取已过期。重新领取后可继续提交。' : serverClaimActive ? '任务进行中，领取仍有效。' : '任务进行中。')}
        </Notice>
      ) : null}
      {task.state === 'running' && !canWork ? <Notice>{t('任务正在由负责人处理。')}</Notice> : null}
      {task.state === 'accepted' && task.review_state === 'accepted' ? <Notice tone="ok">{t('任务已完成并登记验收。')}</Notice> : null}
      <FormError>{error}</FormError>

      <div className="cols">
        <div className="col-main">
          {pending ? (
            <section className={`review-panel${directCompletion ? ' is-complete' : ''}`} aria-label={directCompletion ? t('已完成') : t('待验收交付')}>
              <header className="review-panel-head">
                <div>
                  <h2>{directCompletion ? t('已完成') : t('待验收交付')}</h2>
                  <p className="meta review-meta">
                    {pending.submitter_id ? <MemberChip userId={pending.submitter_id} /> : t('未记录提交人')}
                    {' · '}{clock(pending.created_at)}
                    {' · '}{pending.kind === 'completion' ? t('无附件，成员直接标记完成') : t('{count} 个附件', { count: pending.file_version_ids.length })}
                  </p>
                </div>
                {canReview && !direct ? (
                  <div className="actions">
                    <Button variant="solid" disabled={busy} onClick={accept}>{t('验收通过')}</Button>
                    <Button disabled={busy} onClick={() => open('return')}>{t('退回修改')}</Button>
                  </div>
                ) : null}
              </header>
              {pending.summary ? <p className="prose">{pending.summary}</p> : null}
              {pending.file_version_ids.length ? (
                <ul className="plain-list review-files">
                  {pending.file_version_ids.map((versionId) => {
                    const file = fileName(versionId);
                    return (
                      <li key={versionId}>
                        {file ? (
                          <button type="button" className="link" onClick={() => downloadFile(versionId)}>
                            {file.name} <span className="tag">v{file.version_no}</span>
                          </button>
                        ) : <span className="meta">{t('文件已不可见')}</span>}
                        {file ? <span className="meta">{clock(file.created_at)}</span> : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {!canReview ? (
                <p className="meta review-wait">
                  {directCompletion ? t('已完成，等待管理员可选的质量验收。') : t('已提交，等待管理员验收。')}
                </p>
              ) : null}
            </section>
          ) : null}

          <section>
            <h2>{t('验收条件')}</h2>
            <p className="prose">{task.acceptance}</p>
          </section>

          {pendingFiles.length > 0 && (
            <section>
              <h2>{t('已上传待提交')}</h2>
              <ul className="plain-list">
                {pendingFiles.map((file) => (
                  <li key={file.version_id}>
                    <button type="button" className="link" onClick={() => downloadFile(file.version_id)}>{file.name} <span className="tag">v{file.version_no}</span></button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section>
            <h2>{t('交付与验收历史')}</h2>
            {submissionError && <Notice tone="error">{t('交付记录加载失败。')}{submissionError}</Notice>}
            {submissions.length ? (
              [...submissions].reverse().map((submission) => (
                <div className="entry submission-entry" key={submission.id}>
                  <div className="linewrap">
                    <strong>{historyState(submission)} · {clock(submission.created_at)}</strong>
                    <span className="meta">
                      {submission.kind === 'completion' ? t('无附件直接完成') : t('提交交付')}
                      {' · '}
                      {submission.submitter_id ? <MemberChip userId={submission.submitter_id} /> : t('未记录提交人')}
                    </span>
                    {submission.summary ? <span className="meta">{submission.summary}</span> : null}
                    {submission.file_version_ids.length ? (
                      <span className="meta submission-files">
                        {submission.file_version_ids.map((versionId) => {
                          const file = fileName(versionId);
                          return file ? (
                            <button type="button" className="link" key={versionId} onClick={() => downloadFile(versionId)}>{file.name} <span className="tag">v{file.version_no}</span></button>
                          ) : (
                            <span key={versionId}>{t('文件已不可见')}</span>
                          );
                        })}
                      </span>
                    ) : null}
                    {submission.reviewer_id ? (
                      <span className="meta">
                        {t('验收人')}：<MemberChip userId={submission.reviewer_id} />
                        {submission.note ? ` · ${t('验收意见：{note}', { note: submission.note })}` : ` · ${t('未填写验收意见')}`}
                      </span>
                    ) : null}
                  </div>
                </div>
              ))
            ) : (
              !submissionError && <Empty>{t('还没有交付。')}</Empty>
            )}
          </section>
        </div>

        <aside className="col-side">
          <section>
            <h2>{t('任务信息')}</h2>
            <dl className="kv">
              <dt>{t('状态')}</dt><dd>{taskStatusLabel(task)}</dd>
              <dt>{t('负责人')}</dt><dd><MemberChip userId={task.owner_id} /></dd>
              <dt>{t('截止')}</dt><dd>{task.deadline ?? t('未设置')}</dd>
              <dt>{t('权重')}</dt><dd>{task.points} {t('点')}</dd>
              <dt>{t('预计工时')}</dt><dd>{task.effort_hours} {t('小时')}</dd>
            </dl>
          </section>
          <section>
            <h2>{t('前置任务')}</h2>
            {(task.depends_on ?? []).length ? (
              <ul className="plain-list">
                {(task.depends_on ?? []).map((depId) => {
                  const dep = data!.tasks.find((item) => item.id === depId);
                  return (
                    <li key={depId}>
                      <Mark state={dep?.state ?? 'cancelled'} />
                      {dep ? <Link to={`/p/${id}/tasks/${encodeURIComponent(depId)}`}>{dep.title}</Link> : <span>{t('已移除的任务')}</span>}
                      <span className="meta">{dep ? taskStatusLabel(dep) : ''}</span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="meta">{t('没有前置任务。')}</p>
            )}
          </section>
          <section>
            <h2>{t('输入版本')}</h2>
            {task.input_version_ids.length ? (
              <ul className="plain-list">
                {task.input_version_ids.map((versionId) => {
                  const file = fileName(versionId);
                  return (
                    <li key={versionId}>
                      {file ? <button type="button" className="link" onClick={() => downloadFile(versionId)}>{file.name} <span className="tag">v{file.version_no}</span></button> : <span className="meta">{t('文件已不可见')}</span>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="meta">{t('没有锁定输入。')}</p>
            )}
          </section>
        </aside>
      </div>

      <Dialog open={dialog === 'block'} title={t('报告阻塞')} onClose={() => setDialog(null)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const reason = String(new FormData(event.currentTarget).get('reason'));
            if (!validLease) return;
            act(async () => {
              await api<Task>('POST', `/projects/${id}/tasks/${tid}/block`, { body: { task_rev: task.task_rev, lease_id: validLease.lease_id, fence: validLease.fence, reason } });
              saveLease(null);
              toast(t('已记录阻塞并释放领取'));
            });
          }}
        >
          <Field label={t('阻塞原因')} hint={t('负责人会在任务详情里看到这段说明。')}><textarea className="field" name="reason" required maxLength={500} rows={3} /></Field>
          <FormError>{error}</FormError>
          <FormFoot>
            <Button onClick={() => setDialog(null)}>{t('取消')}</Button>
            <Button type="submit" variant="solid" disabled={busy || !validLease}>{t('提交')}</Button>
          </FormFoot>
        </form>
      </Dialog>

      <Dialog open={dialog === 'unblock'} title={t('解除阻塞')} onClose={() => setDialog(null)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const resolution = String(new FormData(event.currentTarget).get('resolution'));
            act(async () => {
              await api<Task>('POST', `/projects/${id}/tasks/${tid}/unblock`, { body: { task_rev: task.task_rev, resolution } });
              toast(t('已解除阻塞'));
            });
          }}
        >
          <Field label={t('解决说明')}><textarea className="field" name="resolution" required maxLength={500} rows={3} placeholder={t('补充了什么条件，或确认按新修订继续')} /></Field>
          <FormError>{error}</FormError>
          <FormFoot>
            <Button onClick={() => setDialog(null)}>{t('取消')}</Button>
            <Button type="submit" variant="solid" disabled={busy}>{t('解除')}</Button>
          </FormFoot>
        </form>
      </Dialog>

      <Dialog open={dialog === 'complete'} title={t('标记完成')} onClose={() => setDialog(null)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (task.state === 'running' && !validLease && !direct) return;
            const summary = String(new FormData(event.currentTarget).get('summary') ?? '');
            act(async () => {
              await api<Submission>('POST', `/projects/${id}/tasks/${tid}/complete`, {
                body: { task_rev: task.task_rev, summary, ...(validLease ? { lease_id: validLease.lease_id, fence: validLease.fence } : {}) },
              });
              saveLease(null);
              toast(t('已标记完成，进度已更新'));
            });
          }}
        >
          <p className="prose">{t('标记完成后立即计入进度。管理员的质量验收只会登记结论，不会重复计分。')}</p>
          <Field label={t('完成说明（可选）')}><textarea className="field" name="summary" maxLength={1000} rows={3} /></Field>
          <FormError>{error}</FormError>
          <FormFoot>
            <Button onClick={() => setDialog(null)}>{t('取消')}</Button>
            <Button type="submit" variant="solid" disabled={busy || (task.state === 'running' && !validLease && !direct)}>{t('标记完成')}</Button>
          </FormFoot>
        </form>
      </Dialog>

      {dialog === 'submit' && task.state === 'running' ? (
        <SubmitDialog projectId={projectId} task={task} lease={validLease} direct={direct} fileOnly={fileOnly} pendingFiles={pendingFiles} canReclaim={canReclaim}
          onReclaim={claim} reclaiming={busy} claimError={error} onClose={() => setDialog(null)} onDone={() => { saveLease(null); setDialog(null); }} />
      ) : null}

      {dialog === 'return' && pending ? (
        <ReturnDialog projectId={projectId} task={task} submission={pending} onClose={() => setDialog(null)} onDone={() => setDialog(null)} />
      ) : null}

      <Dialog open={dialog === 'reopen'} title={t('重新打开任务')} onClose={() => setDialog(null)}>
        <p className="prose">{t('重新打开后任务回到未完成，进度立即重算。已提交的文件版本、提交记录和验收历史都会保留。')}</p>
        {capabilities.status === 'missing' ? (
          <Notice>{t('没有检测到当前服务的版本与能力声明。这可能是旧版演示服务，也可能是尚未实现该命令的上游；点击确认会实际调用并给出结果。')}</Notice>
        ) : capabilities.status === 'ready' && !supports(capabilities, 'task.reopen') ? (
          <Notice tone="error">{t('当前服务声明了能力列表，但不包含“重新打开任务”。请升级或重启预览服务。')}</Notice>
        ) : null}
        <FormError>{error}</FormError>
        <FormFoot>
          <Button onClick={() => setDialog(null)}>{t('取消')}</Button>
          <Button variant="solid" disabled={busy} onClick={() => act(async () => {
            try {
                  await api<Task>('POST', `/projects/${id}/tasks/${tid}/reopen`, { body: { task_rev: task.task_rev } });
            } catch (cause) {
              if (cause instanceof ApiError && cause.status === 404 && cause.problem.code === 'NOT_FOUND') {
                throw new Error(t('服务没有“重新打开任务”接口：可能是旧版演示服务，或上游未实现该命令。请升级或重启预览服务后重试。'));
              }
              throw cause;
            }
            toast(t('任务已重新打开'));
          })}>{t('重新打开任务')}</Button>
        </FormFoot>
      </Dialog>
    </main>
  );
}

function SubmitDialog({ projectId, task, lease, direct, fileOnly, pendingFiles, canReclaim, onReclaim, reclaiming, claimError, onClose, onDone }: {
  projectId: string;
  task: Task;
  lease: Lease | null;
  /** 正式后端没有租约：负责人可直接提交。 */
  direct: boolean;
  /** 正式后端没有网页侧磁力/种子登记：交付方式只保留普通文件。 */
  fileOnly: boolean;
  pendingFiles: FileVersion[];
  canReclaim: boolean;
  onReclaim: () => void;
  reclaiming: boolean;
  claimError: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { data, refresh } = useProject();
  const t = useT();
  const toast = useToast();
  const [selected, setSelected] = useState(() => pendingFiles.map((file) => file.version_id));
  const [attachment, setAttachment] = useState<DeliverySelection | null>(null);
  const [category, setCategory] = useState('report');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const categoryError = normalizeCategory(category).error;
  const id = encodeURIComponent(projectId);
  const latest = useMemo(() => {
    const relevantFiles = data!.files.filter((file) => {
      const linkedTask = uploadedFileTask(projectId, file);
      return !linkedTask || linkedTask === task.id;
    });
    const choices = new Map([...pendingFiles, ...fileHeads(relevantFiles)].map((file) => [file.version_id, file]));
    for (const file of relevantFiles) {
      if (selected.includes(file.version_id)) choices.set(file.version_id, file);
    }
    return [...choices.values()];
  }, [data, pendingFiles, projectId, selected, task.id]);

  const upload = async () => {
    if (!attachment || busy || (!lease && !direct) || categoryError) return;
    if (attachment.mode === 'magnet' && !attachment.name.trim()) {
      setError(t('请填写磁力链接对应的原文件名。'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const version = await uploadTaskFile(projectId, task.id, attachment, category);
      setAttachment(null);
      setSelected((current) => [...current, version.version_id]);
      await refresh();
      toast(t('已上传 {name}', { name: version.name }));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || (!lease && !direct) || !selected.length || attachment) return;
    const summary = String(new FormData(event.currentTarget).get('summary'));
    setBusy(true);
    setError('');
    api<Submission>('POST', `/projects/${id}/tasks/${encodeURIComponent(task.id)}/submissions`, {
      body: { task_rev: task.task_rev, ...(lease ? { lease_id: lease.lease_id, fence: lease.fence } : {}), summary, file_version_ids: selected },
    })
      .then(async () => {
        await refresh();
        toast(t('交付已提交，进度已更新'));
        onDone();
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open title={t('提交交付并完成')} onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <p className="prose">{t('提交后任务立即计入进度，交付进入待验收。')}</p>
        {!lease && canReclaim && !direct && (
          <Notice tone="error">
            {t('领取已过期。重新领取后可继续提交。')}{' '}
            <Button disabled={busy || reclaiming} onClick={() => { setError(''); onReclaim(); }}>{t('重新领取')}</Button>
          </Notice>
        )}
        {!lease && !canReclaim && !direct && <Notice>{t('领取状态已变化，请关闭弹窗后刷新。')}</Notice>}
        <Field label={t('交付说明')}><textarea className="field" name="summary" required maxLength={1000} rows={3} /></Field>
        <fieldset className="pick">
          <legend>{t('交付文件')}</legend>
          {latest.map((file) => (
            <label key={file.version_id} className="check">
              <input type="checkbox" disabled={busy} checked={selected.includes(file.version_id)} onChange={(event) => setSelected((current) => (event.target.checked ? [...current, file.version_id] : current.filter((item) => item !== file.version_id)))} />
              <span>{file.name} <span className="tag">v{file.version_no}</span></span>
            </label>
          ))}
          {!latest.length ? <p className="meta">{t('项目里还没有文件。')}</p> : null}
        </fieldset>
        <DeliveryFileInput selection={attachment} onChange={setAttachment} disabled={busy} modes={fileOnly ? ['file'] : undefined} />
        <CategoryPicker value={category} onChange={setCategory} disabled={busy} />
        <Button disabled={busy || (!lease && !direct) || !attachment || Boolean(categoryError)} onClick={upload}>{t('上传附件')}</Button>
        <FormError>{error || claimError || categoryError}</FormError>
        <FormFoot>
          <Button disabled={busy} onClick={onClose}>{t('取消')}</Button>
          <Button type="submit" variant="solid" disabled={busy || (!lease && !direct) || !selected.length || Boolean(attachment)}>{t('提交交付并完成')}</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}

function ReturnDialog({ projectId, task, submission, onClose, onDone }: { projectId: string; task: Task; submission: Submission; onClose: () => void; onDone: () => void }) {
  const { refresh } = useProject();
  const t = useT();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const decide = (form: HTMLFormElement) => {
    const note = String(new FormData(form).get('note') ?? '');
    setBusy(true);
    setError('');
    api<Submission>('POST', `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}/reviews`, { body: { task_rev: task.task_rev, submission_id: submission.id, decision: 'return', note } })
      .then(async () => {
        await refresh();
        toast(t('已退回修改'));
        onDone();
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open title={t('退回修改')} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); decide(event.currentTarget); }}>
        <p className="prose">{submission.summary}</p>
        <Field label={t('退回说明（可选）')} hint={t('写明需要修改的内容，成员会在交付历史中看到。')}><textarea className="field" name="note" maxLength={500} rows={3} /></Field>
        <FormError>{error}</FormError>
        <FormFoot>
          <Button onClick={onClose}>{t('取消')}</Button>
          <Button type="submit" variant="solid" disabled={busy}>{t('退回修改')}</Button>
        </FormFoot>
      </form>
    </Dialog>
  );
}
