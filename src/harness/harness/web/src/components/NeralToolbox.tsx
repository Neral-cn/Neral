import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, ApiError } from '../api/client';
import type { Page, Progress, ProjectSummary, Run, RunDetail, Task } from '../api/types';
import type { Route } from '../router';
import { toggleToolbox, useToolbox } from '../lib/stage';

/**
 * 六芒星工具箱的弹窗：现在几点、当前项目的步骤，以及和 Neral 娘闲聊。
 * 角色趴在弹窗上沿（由舞台绘制），这里只负责内容和开合动画。
 */

interface Msg { role: 'user' | 'assistant'; content: string; error?: boolean }
interface StepRow { key: string; name: string; summary: string; status: string }
interface Status {
  project: ProjectSummary | null;
  projects: number;
  progress: Progress | null;
  taskTitle: string;
  runState: string;
  steps: StepRow[];
}

const ACTIVE_RUN: Run['state'][] = ['queued', 'executing', 'waiting_user', 'retry_wait'];
const TASK_ORDER: Record<string, number> = { running: 0, ready: 1, in_review: 2, blocked: 3, planned: 4, accepted: 5 };
const RUN_LABEL: Record<string, string> = {
  queued: '排队中', executing: '执行中', waiting_user: '等待人工处理', retry_wait: '等待重试', succeeded: '已完成', failed: '失败', cancelled: '已取消',
};
const STEP_NAMES: Record<string, string> = {
  checkpoint: '保存检查点', question: '提出问题', answer: '收到回答', model_finished: '模型执行完成', submitted: '提交交付', tool: '调用工具',
};
const STEP_STATUS: Record<string, string> = { ok: '完成', running: '进行中', waiting: '等待', error: '出错' };

/** 当前项目的进度和最近一次运行的步骤。运行中的任务优先。 */
async function loadStatus(projectId: string | null, signal: AbortSignal): Promise<Status> {
  const { items: projects } = await api<Page<ProjectSummary>>('GET', '/projects', { signal });
  if (!projectId) return { project: null, projects: projects.length, progress: null, taskTitle: '', runState: '', steps: [] };
  const project = projects.find((item) => item.id === projectId) ?? null;
  const path = '/projects/' + encodeURIComponent(projectId);
  const [progress, { items: tasks }] = await Promise.all([
    api<Progress>('GET', path + '/progress', { signal }),
    api<Page<Task>>('GET', path + '/tasks', { query: { limit: 100 }, signal }),
  ]);
  const ranked = tasks
    .filter((task) => task.state !== 'cancelled')
    .sort((a, b) => (TASK_ORDER[a.state] ?? 9) - (TASK_ORDER[b.state] ?? 9));
  for (const task of ranked.slice(0, 4)) {
    const { items: runs } = await api<Page<Run>>('GET', path + '/runs', { query: { task_id: task.id }, signal });
    const run = runs.find((item) => ACTIVE_RUN.includes(item.state)) ?? runs[0];
    if (!run) continue;
    const detail = await api<RunDetail>('GET', `${path}/runs/${encodeURIComponent(run.id)}/detail`, { signal });
    const steps = (detail.steps ?? []).map((step, index) => {
      const native = 'step_no' in step;
      return {
        key: String(index),
        name: native ? STEP_NAMES[step.kind] ?? step.kind : step.name,
        summary: native ? String(step.details?.name ?? '') : step.summary,
        status: native ? 'ok' : step.status,
      };
    });
    return { project, projects: projects.length, progress, taskTitle: task.title, runState: run.state, steps: steps.slice(-6) };
  }
  return { project, projects: projects.length, progress, taskTitle: '', runState: '', steps: [] };
}

const timeText = (date: Date) => date.toLocaleTimeString('zh-CN', { hour12: false });
const dateText = (date: Date) => date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });

export function NeralToolbox({ route }: { route: Route }) {
  const state = useToolbox();
  const projectId = route.segments[0] === 'p' ? route.segments[1] ?? null : null;
  const [visible, setVisible] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState('');
  const [messages, setMessages] = useState<Msg[]>([{ role: 'assistant', content: '我在～想聊点什么？' }]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  // 收起时先淡出再隐藏，聊天记录保留到下次打开。
  useEffect(() => {
    if (state.open) {
      setVisible(true);
      setNow(new Date());
      return;
    }
    if (!visible) return;
    const timer = window.setTimeout(() => setVisible(false), 180);
    return () => window.clearTimeout(timer);
  }, [state.open, visible]);

  useEffect(() => {
    if (!state.open) return;
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, [state.open]);

  // 打开期间定时刷新项目步骤。
  useEffect(() => {
    if (!state.open) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let stopped = false;
    const load = async () => {
      try {
        const next = await loadStatus(projectId, controller.signal);
        if (stopped) return;
        setStatus(next);
        setStatusError('');
      } catch (cause) {
        if (stopped) return;
        setStatusError(cause instanceof ApiError ? cause.message : '读取项目状态失败');
      }
      if (!stopped) timer = window.setTimeout(load, 8000);
    };
    void load();
    return () => {
      stopped = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [state.open, projectId]);

  useEffect(() => {
    if (!state.open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') toggleToolbox();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [state.open]);

  useEffect(() => {
    if (state.open && visible) input.current?.focus();
  }, [state.open, visible]);

  useEffect(() => {
    const element = list.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, sending, visible]);

  const context = [
    `现在是 ${dateText(now)} ${timeText(now)}。`,
    status?.project
      ? `当前项目「${status.project.name}」，总进度 ${status.progress?.percent ?? '尚未规划'}%，已验收 ${status.progress?.accepted_points ?? 0}/${status.progress?.total_points ?? 0} 点。`
      : `当前在首页，没有打开项目；共有 ${status?.projects ?? 0} 个项目。`,
    status?.taskTitle
      ? `正在处理的任务：「${status.taskTitle}」（${RUN_LABEL[status.runState] ?? status.runState}）。最近步骤：${status.steps.map((step) => `${step.name}（${STEP_STATUS[step.status] ?? step.status}）`).join('、')}。`
      : '',
  ].filter(Boolean).join('\n');

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    const history = [...messages, { role: 'user' as const, content: text }];
    setMessages(history);
    setDraft('');
    setSending(true);
    try {
      const result = await api<{ reply: string }>('POST', '/ai/companion', {
        body: { project_id: projectId, message: text, history: history.slice(-9, -1).map(({ role, content }) => ({ role, content })), context },
      });
      setMessages((current) => [...current, { role: 'assistant', content: result.reply }]);
    } catch (cause) {
      setMessages((current) => [...current, {
        role: 'assistant',
        content: cause instanceof ApiError ? cause.message : '我这边没连上模型，稍后再试试。',
        error: true,
      }]);
    } finally {
      setSending(false);
    }
  };

  const percent = status?.progress?.percent ?? null;
  return (
    <section
      className={`ns-toolbox${state.open ? ' is-open' : ''}`}
      style={{ left: state.x, top: state.y, maxHeight: `min(470px, calc(100vh - ${state.y}px - 12px))`, '--ns-notch': `${state.notch}px` } as CSSProperties}
      hidden={!visible}
      role="dialog"
      aria-label="Neral 工具箱"
    >
      <header className="ns-toolbox-head">
        <strong>Neral 的工具箱</strong>
        <button type="button" className="ns-toolbox-close" aria-label="收起工具箱" onClick={toggleToolbox}>×</button>
      </header>
      <div className="ns-toolbox-now">
        <time className="ns-clock" dateTime={now.toISOString()}>{timeText(now)}</time>
        <span className="ns-date">{dateText(now)}</span>
      </div>
      <div className="ns-toolbox-project">
        {statusError ? <p className="ns-muted">{statusError}</p>
          : !status ? <p className="ns-muted">正在看项目进度…</p>
          : !status.project ? <p className="ns-muted">现在在首页，没有打开项目 · 共 {status.projects} 个项目</p>
          : (
            <>
              <div className="ns-project-row">
                <strong title={status.project.name}>{status.project.name}</strong>
                <span>{percent === null ? '待规划' : `${percent}%`}</span>
              </div>
              <div className="ns-bar" role="progressbar" aria-label="项目总进度" aria-valuenow={percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                <i style={{ width: `${percent ?? 0}%` }} />
              </div>
              {status.taskTitle ? (
                <>
                  <p className="ns-task" title={status.taskTitle}>正在处理：{status.taskTitle}<em>{RUN_LABEL[status.runState] ?? status.runState}</em></p>
                  <ol className="ns-steps">
                    {status.steps.map((step) => (
                      <li key={step.key} className={`is-${step.status}`} title={step.summary}>
                        <i aria-hidden="true" />
                        <span>{step.name}</span>
                        <small>{step.summary}</small>
                      </li>
                    ))}
                  </ol>
                </>
              ) : <p className="ns-muted">已验收 {status.progress?.accepted_points ?? 0} / {status.progress?.total_points ?? 0} 点 · 还没有运行中的任务</p>}
            </>
          )}
      </div>
      <div className="ns-chat" ref={list} aria-live="polite">
        {messages.map((message, index) => (
          <p key={index} className={`ns-msg ${message.role === 'user' ? 'is-me' : 'is-her'}${message.error ? ' is-error' : ''}`}>{message.content}</p>
        ))}
        {sending ? <p className="ns-msg is-her is-thinking">让我想想…</p> : null}
      </div>
      <form className="ns-ask" onSubmit={send}>
        <input
          ref={input}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="和她聊点什么…"
          aria-label="和 Neral 娘说话"
          maxLength={2000}
        />
        <button type="submit" disabled={sending || !draft.trim()}>发送</button>
      </form>
    </section>
  );
}
