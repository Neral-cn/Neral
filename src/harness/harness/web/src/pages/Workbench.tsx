import { tr } from '../lib/language';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, download, isMock, isSelfHosted, sendChat } from '../api/client';
import { requestsDocument } from '../../chat-actions.mjs';
import { trimChatHistory } from '../../chat-history.mjs';
import type { AiChatResult, ChatActivity, ChatPlugin, ChatStage, WorkspaceInfo } from '../api/types';
import { dateLabel, deriveSchedule } from '../lib/format';
import { uploadFile } from '../lib/upload';
import { Markdown } from '../components/Markdown';
import { ProjectShell, useChat, useTech } from '../components/ProjectShell';
import { SchedulePanel } from '../components/Schedule';
import { Button, Dialog, Empty, Field, FormError, FormFoot, useToast } from '../components/ui';
import { NeralLoader } from '../components/NeralLoader';
import { TaskGraph } from '../features/task-graph/TaskGraph';
import { useProject } from '../state/project';
import { useConversation } from '../state/conversation';
import { useRuntime } from '../state/runtime';
import { errorMessage, useSession } from '../state/session';
import { accordion, reduce } from '../lib/fx';
import { Link } from '../router';

// 输入框「+」菜单的小图标，统一 16px 线稿。
const icon = (path: ReactNode) => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{path}</svg>
);
const IconClip = () => icon(<path d="m20 11.5-7.9 7.9a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.8 1.8 0 0 1-2.5-2.5l7.8-7.8" />);
const IconFolder = () => icon(<><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2.5h8.5A1.5 1.5 0 0 1 21 10v7.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5Z" /></>);
const IconSlash = () => icon(<><rect x="4" y="4" width="16" height="16" rx="2.5" /><path d="m14 8-4 8" /></>);
const IconPlug = () => icon(<><path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0Z" /><path d="M12 16v5" /></>);
const IconPuzzle = () => icon(<path d="M10 4a2 2 0 0 1 4 0v1h3.5A1.5 1.5 0 0 1 19 6.5V10h1a2 2 0 0 1 0 4h-1v3.5a1.5 1.5 0 0 1-1.5 1.5H14v-1a2 2 0 0 0-4 0v1H6.5A1.5 1.5 0 0 1 5 17.5V14H4a2 2 0 0 1 0-4h1V6.5A1.5 1.5 0 0 1 6.5 5H10Z" />);
const IconMonitor = () => icon(<><rect x="3" y="4.5" width="18" height="12" rx="1.6" /><path d="M9 20h6M12 16.5V20" /></>);
const IconChevron = () => icon(<path d="m9 6 6 6-6 6" />);
const IconDocument = () => icon(<><path d="M6 3h8l4 4v14H6zM14 3v5h4M9 13h6M9 17h6" /></>);
const desktop = Boolean(document.querySelector('meta[name="neral-desktop"]'));

const stageLabels: Record<ChatStage, string> = {
  prepare: '提交对话请求',
  model: '等待模型生成回复',
  browse: '查阅网页',
  apply: '执行项目操作',
  write: '写入工作区文件',
  plugin: '安装插件',
};

function ActivityTimeline({ stages, duration_ms, running = false }: ChatActivity & { running?: boolean }) {
  const seconds = Math.floor(duration_ms / 1000);
  const time = seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  return (
    <details className="wb-activity" open={running || undefined}>
      <summary>{running ? '处理中' : '用时'} {time}</summary>
      <ol aria-live={running ? 'polite' : undefined}>
        {stages.map(stage => <li key={stage}>{stageLabels[stage]}</li>)}
      </ol>
    </details>
  );
}

// 「参考 n 项资料」：回答上方的手风琴，引用的文件 / 任务显示为可点胶囊。
function Sources({ sources, projectId, onError }: { sources: { kind: 'file' | 'task'; id: string; label: string }[]; projectId: string; onError: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void accordion(list.current, open);
  }, [open]);
  return (
    <>
      <button type="button" className="wb-sources-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        参考 {sources.length} 项资料
      </button>
      <div className="wb-sources" ref={list} hidden={!open}>
        {sources.map((source) => (
          <span key={`${source.kind}:${source.id}`}>
            {source.kind === 'file' ? (
              <button type="button" className="wb-cite" title={source.label} onClick={() => download(projectId, source.id, source.label).catch((cause) => onError(errorMessage(cause)))}>
                <i aria-hidden="true">文</i>{source.label}
              </button>
            ) : (
              <Link className="wb-cite" title={source.label} to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(source.id)}`}>
                <i className="is-task" aria-hidden="true">任</i>{source.label}
              </Link>
            )}
          </span>
        ))}
      </div>
    </>
  );
}

function WorkspaceFiles({ actions, projectId, onError }: { actions: AiChatResult['actions']; projectId: string; onError: (text: string) => void }) {  const files = actions?.flatMap((item) => item.file ? [item.file] : []) ?? [];
  if (!files.length) return null;
  const row = (file: (typeof files)[number]) => (
    <li key={file.version_id ?? file.name}>
      <span>{file.name}</span>
      {file.version_id ? (
        <button type="button" onClick={() => void download(projectId, file.version_id!, file.name).catch((cause) => onError(errorMessage(cause)))}>下载</button>
      ) : null}
    </li>
  );
  return (
    <section className="wb-created-files" aria-label="工作区文件">
      <header><IconDocument /><span>{isSelfHosted ? '已保存到项目文件' : '已在工作区新建'} {files.length} 个文件</span></header>
      <ul>{files.slice(0, 3).map(row)}</ul>
      {files.length > 3 ? <details><summary>再显示 {files.length - 3} 个文件</summary><ul>{files.slice(3).map(row)}</ul></details> : null}
    </section>
  );
}

const SLASH_COMMANDS: [string, string][] = [
  ['/进度', '汇总项目进度与验收点'],
  ['/任务', '列出待完成的任务'],
  ['/排期', '按工时推算排期'],
  ['/github', '搜索 GitHub 公开仓库'],
  ['/打开', '读取公开 HTTPS 网页'],
];

export function Workbench({ projectId, runtimeControls }: { projectId: string; runtimeControls: ReactNode }) {
  return (
    <ProjectShell projectId={projectId} tab="overview">
      <WorkbenchBody runtimeControls={runtimeControls} />
    </ProjectShell>
  );
}

// 放在 ProjectShell 内部：只有项目数据就绪后才渲染。
function WorkbenchBody({ runtimeControls }: { runtimeControls: ReactNode }) {
  const { data } = useProject();
  const { profile } = useSession();
  const { project, tasks, members } = data!;
  const userId = profile!.user_id;
  const schedule = useMemo(() => deriveSchedule(tasks, members, project.created_at, userId), [tasks, members, project.created_at, userId]);
  return (
    <main className="wb-workbench">
      <SchedulePanel items={schedule} createdAt={project.created_at} />
      <ChatPanel schedule={schedule} runtimeControls={runtimeControls} />
    </main>
  );
}

function isBlank(event: MouseEvent) {
  const target = event.target as Element;
  if (target.closest('button, a, input, textarea, select, summary, label, [contenteditable], dialog, .wb-quick')) return false;
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (event.clientX >= rect.left - 1 && event.clientX <= rect.right + 1 && event.clientY >= rect.top - 1 && event.clientY <= rect.bottom + 1) return false;
    }
  }
  return true;
}

function ChatPanel({ schedule, runtimeControls }: { schedule: ReturnType<typeof deriveSchedule>; runtimeControls: ReactNode }) {
  const { data, refresh } = useProject();
  const { profile } = useSession();
  const chat = useChat();
  const tech = useTech();
  const toast = useToast();
  const { messages, turn, model, begin, loading: historyLoading, syncFailed, retry: retryHistory } = useConversation(data!.project.id);
  const [draft, setDraft] = useState('');
  const busy = turn !== null;
  const startedAt = turn?.startedAt ?? 0;
  const [now, setNow] = useState(Date.now);
  const [quick, setQuick] = useState<{ x: number; y: number } | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const quickInput = useRef<HTMLInputElement>(null);
  const { ai, modelLabel, reportModel, settings, reasoningEffort, boostEnabled } = useRuntime();
  const [plusOpen, setPlusOpen] = useState(false);
  const [plusView, setPlusView] = useState<'root' | 'slash' | 'connectors' | 'plugins'>('root');
  const [uploading, setUploading] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceInfo>({ path: null, name: null });
  const pluginKey = `neral.chat-plugin.${profile?.user_id}.${data!.project.id}`;
  const [plugins, setPlugins] = useState<ChatPlugin[]>([]);
  const [pluginId, setPluginId] = useState(() => localStorage.getItem(pluginKey) ?? '');
  const [installOpen, setInstallOpen] = useState(false);
  const [pluginBusy, setPluginBusy] = useState(false);
  const [pluginError, setPluginError] = useState('');
  const pluginInput = useRef<HTMLInputElement>(null);
  const selectedPlugin = plugins.find((plugin) => plugin.id === pluginId);
  const [wsDialog, setWsDialog] = useState(false);
  const [wsError, setWsError] = useState('');
  const plusRoot = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dirInput = useRef<HTMLInputElement>(null);
  const composeInput = useRef<HTMLTextAreaElement>(null);
  const attached = data!.files.filter((file) => chat.attached.includes(file.version_id));
  const progress = data!.progress;
  const [freshUser, setFreshUser] = useState<number | null>(null);
  // 流式逐字：只对刚到达的助手回复播放，历史消息与刷新不会重放。
  const [stream, setStream] = useState<{ index: number; shown: number; text: string } | null>(null);
  const pendingStream = useRef<string | null>(null);

  useEffect(() => {
    const pending = pendingStream.current;
    if (!pending) return;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'Neral' || last.text !== pending) return;
    pendingStream.current = null;
    if (reduce()) return;
    setStream({ index: messages.length - 1, shown: 0, text: last.text });
  }, [messages]);

  useEffect(() => {
    if (!stream) return;
    let frame = 0;
    const started = performance.now();
    const total = stream.text.length;
    const tick = (now: number) => {
      const k = Math.min(1, (now - started) / 700);
      const shown = Math.min(total, Math.ceil(total * (1 - Math.pow(1 - k, 2))));
      setStream((current) => (current && current.index === stream.index ? { ...current, shown } : current));
      if (k < 1) frame = requestAnimationFrame(tick);
      else setStream(null);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [stream?.index]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!stream) return;
    thread.current?.scrollTo(0, thread.current.scrollHeight);
  }, [stream?.shown]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  useEffect(() => {
    if (model) reportModel(model);
  }, [model, reportModel]);

  useEffect(() => {
    if (!isSelfHosted) api<WorkspaceInfo>('GET', '/workspace').then(setWorkspace).catch(() => undefined);
    if (!isMock && !desktop) return;
    const request = new AbortController();
    api<{ items: ChatPlugin[] }>('GET', '/chat-plugins', { signal: request.signal })
      .then(({ items }) => setPlugins((current) => [...items, ...current.filter((entry) => !items.some((item) => item.id === entry.id))]))
      .catch((cause) => { if (!request.signal.aborted) setPluginError(errorMessage(cause)); });
    return () => request.abort();
  }, []);
  useEffect(() => {
    dirInput.current?.setAttribute('webkitdirectory', '');
    dirInput.current?.setAttribute('directory', '');
  }, []);
  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (event: PointerEvent) => {
      if (!plusRoot.current?.contains(event.target as Node)) {
        setPlusOpen(false);
        setPlusView('root');
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPlusOpen(false);
        setPlusView('root');
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [plusOpen]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'u') return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      fileInput.current?.click();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const closePlus = () => {
    setPlusOpen(false);
    setPlusView('root');
  };

  // 选中的文件先上传到项目文件，再引用到对话上下文。
  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    closePlus();
    const limited = files.slice(0, 20);
    if (files.length > limited.length) toast(`一次最多添加 20 个文件，已取前 ${limited.length} 个`);
    const ids: string[] = [];
    for (const [index, file] of limited.entries()) {
      setUploading(`正在添加 ${index + 1}/${limited.length}：${file.name}`);
      try {
        const version = await uploadFile(data!.project.id, file, 'input');
        ids.push(version.version_id);
      } catch (cause) {
        toast(`${file.name} 添加失败：${errorMessage(cause)}`);
      }
    }
    setUploading('');
    if (ids.length) {
      try {
        await refresh();
      } catch {
        // 刷新失败时仍保留引用，下次同步会补上文件信息。
      }
      ids.forEach((id) => chat.attach(id));
      toast(`已添加 ${ids.length} 个文件并引用到对话`);
    }
  };

  const pickWorkspace = async (signal?: AbortSignal) => {
    closePlus();
    setWsError('');
    try {
      const value = await api<WorkspaceInfo>('POST', '/workspace/pick', { signal });
      setWorkspace(value);
      toast(`工作区：${value.name ?? value.path}`);
      return value;
    } catch (cause) {
      if (signal?.aborted) return;
      if (cause instanceof ApiError && cause.status === 501) setWsDialog(true);
      else if (!(cause instanceof ApiError && cause.status === 409)) toast(errorMessage(cause));
    }
  };

  const saveWorkspace = (form: FormData) =>
    api<WorkspaceInfo>('PUT', '/workspace', { body: { path: String(form.get('path') ?? ''), name: String(form.get('name') ?? '') } })
      .then((value) => {
        setWorkspace(value);
        setWsDialog(false);
        toast('工作区已保存');
      })
      .catch((cause) => setWsError(errorMessage(cause)));

  const runSlash = (command: string) => {
    setDraft(command + ' ');
    closePlus();
    composeInput.current?.focus();
  };

  const choosePlugin = (id: string) => {
    setPluginId(id);
    if (id) localStorage.setItem(pluginKey, id);
    else localStorage.removeItem(pluginKey);
  };

  const installPlugin = async (body: { source: string } | { content: string }, signal?: AbortSignal) => {
    setPluginBusy(true);
    setPluginError('');
    try {
      const plugin = await api<ChatPlugin>('POST', '/chat-plugins', { body, signal });
      signal?.throwIfAborted();
      setPlugins((current) => [...current.filter(({ id }) => id !== plugin.id), plugin]);
      choosePlugin(plugin.id);
      setInstallOpen(false);
      return plugin;
    } catch (cause) {
      setPluginError(errorMessage(cause));
      throw cause;
    } finally {
      setPluginBusy(false);
    }
  };

  const reply = (input: string) => {
    const summary = `「${data!.project.name}」已验收 ${progress.accepted_points} / ${progress.total_points} 点，总进度 ${progress.percent ?? '—'}%。`;
    if (/排期|日程|哪天|日期/.test(input)) {
      return schedule.length ? '按工时推算的排期：\n' + schedule.map(({ task, by, start, end }) =>
        `${task.title}（${by}）：${dateLabel(start)}–${dateLabel(end)}`).join('\n') : '这个项目还没有排期。';
    }
    if (/进度|完成了|多少/.test(input)) return summary;
    if (/任务|下一步/.test(input)) {
      const open = data!.tasks.filter((task) => !['accepted', 'cancelled'].includes(task.state));
      return open.length ? `待完成的任务有：\n${open.map((task) => `· ${task.title}`).join('\n')}` : '当前任务已全部验收。';
    }
    if (attached.length) return `当前引用了 ${attached.map((file) => `「${file.name}」`).join('、')}。可以从项目目录下载原文件，或询问项目进度和任务。`;
    return `${summary}\n你可以问我项目进度、排期或待完成的任务。`;
  };
  // 没配置模型时，开发服务仍可回答项目进度和排期。
  const send = async (text: string) => {
    const request = begin(text);
    if (!request) return;
    setFreshUser(messages.length);
    const sourcesNow = attached.map((file) => ({ kind: 'file' as const, id: file.version_id, label: file.name }));
    const { signal, finish, record } = request;
    const history = trimChatHistory(messages.slice(-24).map((item) => ({
      role: item.role === '你' ? 'user' : 'assistant', content: item.text, browser: item.browser,
    })));
    try {
      if (desktop && !workspace.path && requestsDocument(text) && !(await pickWorkspace(signal))?.path) {
        setDraft(text);
        pendingStream.current = '请选择保存文件的工作区，然后重新发送。';
        finish({ text: '请选择保存文件的工作区，然后重新发送。' });
        return;
      }
      if (!isSelfHosted && /^\s*(?:\/安装插件(?:\s|$)|(?:请\s*)?(?:(?:让\s*)?Neral\s*)?(?:帮我)?安装(?:这个|该)?插件)/i.test(text)) {
        const source = text.match(/https?:\/\/[^\s\u3000，。！？、<>]+/i)?.[0].replace(/[)）]+$/, '');
        if (!source) {
          setInstallOpen(true);
          return;
        }
        try {
          record('plugin');
          const plugin = await installPlugin({ source }, signal);
          pendingStream.current = `已安装并选中「${plugin.name}」。`;
          finish({ text: `已安装并选中「${plugin.name}」。` });
        } catch (cause) {
          const text = `插件安装失败。\n\n${errorMessage(cause)}`;
          pendingStream.current = text;
          finish({ text });
        }
        return;
      }
      const result = await sendChat({
        project_id: data!.project.id, message: text, history, file_ids: [...chat.attached], plugin_id: selectedPlugin?.id, browser_enabled: settings.browser,
        ...(reasoningEffort !== 'auto' && { reasoning_effort: reasoningEffort }),
        ...(boostEnabled && { output_budget_multiplier: 1.5 }),
      }, record, AbortSignal.any([signal, AbortSignal.timeout(130_000)]));
      pendingStream.current = result.reply;
      finish({ text: result.reply, actions: result.actions, browser: result.browser, sources: sourcesNow }, result.model);
    } catch (cause) {
      if (signal.aborted) return;
      const noModel = isMock && cause instanceof ApiError && cause.problem.code === 'AI_NOT_CONFIGURED';
      const answer = noModel
        ? reply(text) + '\n\n（还没有配置 API。可在输入框下方的「运行设置」里配置。）'
        : cause instanceof Error ? cause.message : errorMessage(cause);
      pendingStream.current = answer;
      finish({ text: answer, sources: noModel ? sourcesNow : undefined });
    } finally {
      finish();
    }
  };

  // 快速唤起：双击空白处或 Ctrl/⌘ + I，在指针旁弹出输入框。
  useEffect(() => {
    if (!isMock && !desktop && !isSelfHosted) return;
    let pointer = { x: window.innerWidth / 2, y: window.innerHeight / 3 };
    const onMove = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY }; };
    const onDouble = (event: MouseEvent) => {
      if (document.querySelector('dialog[open]') || !isBlank(event)) return;
      event.preventDefault();
      setQuick({ x: event.clientX, y: event.clientY });
    };
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]') || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'i') return;
      event.preventDefault();
      setQuick({ ...pointer });
    };
    const onDown = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.wb-quick')) setQuick(null);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setQuick(null);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('dblclick', onDouble);
    document.addEventListener('keydown', onKey);
    document.addEventListener('keydown', onEscape);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('dblclick', onDouble);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', onEscape);
      document.removeEventListener('pointerdown', onDown);
    };
  }, []);
  useEffect(() => {
    if (quick) quickInput.current?.focus();
  }, [quick]);
  useEffect(() => {
    thread.current?.scrollTo(0, thread.current.scrollHeight);
  }, [messages, turn]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy || historyLoading) return;
    setDraft('');
    void send(text);
  };
  const submitQuick = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = quickInput.current?.value.trim();
    if (!text || busy || historyLoading) return;
    setQuick(null);
    void send(text);
  };

  return (
    <section className="wb-chat" aria-label="项目对话">
      {!isMock && !desktop && !isSelfHosted ? <Empty>当前环境尚未接入项目对话服务。</Empty> : <>
      {syncFailed ? <button type="button" className="wb-sync-error" onClick={retryHistory}>对话暂存在本机，点击重试同步</button> : null}
      <div className={`wb-chat-stage${tech.open ? ' has-tech' : ''}`}>
      {messages.length ? (
        <div className="wb-thread" role="log" aria-label="对话记录" ref={thread}>
          {messages.map((message, index) => {
            const otherActions = message.actions?.filter((item) => !item.file) ?? [];
            const streaming = Boolean(stream && stream.index === index);
            return (
              <div
                className={['wb-message', message.role === '你' ? 'mine' : '', index === freshUser ? 'wb-msg-in' : '', streaming ? 'is-streaming' : ''].filter(Boolean).join(' ')}
                key={message.id ?? index}
              >
                <strong>{message.role}</strong>
                {message.activity ? <ActivityTimeline {...message.activity} /> : null}
                {message.role === 'Neral' && message.sources?.length ? (
                  <Sources sources={message.sources} projectId={data!.project.id} onError={toast} />
                ) : null}
                {message.role === 'Neral'
                  ? (streaming
                    ? (
                      <>
                        {/* 完整文本保留在无障碍树里，视觉上逐字揭示；粘贴/读屏/回归测试都能拿到全文。 */}
                        <span className="sr-only">{message.text}</span>
                        <div aria-hidden="true"><Markdown text={message.text.slice(0, stream?.shown ?? 0)} /></div>
                      </>
                    )
                    : message.text ? <Markdown text={message.text} /> : null)
                  : <p>{message.text}</p>}
                <WorkspaceFiles actions={message.actions} projectId={data!.project.id} onError={toast} />
                {otherActions.length ? (
                  <ul className="wb-actions">
                    {otherActions.map((item, actionIndex) => <li key={actionIndex}>{item.summary}</li>)}
                  </ul>
                ) : null}
              </div>
            );
          })}
          {turn ? <div className="wb-message wb-thinking"><strong>Neral</strong><ActivityTimeline stages={turn.stages} duration_ms={Math.max(0, now - turn.startedAt)} running /></div> : null}
        </div>
      ) : (
        <p className="wb-chat-hint">{historyLoading ? '正在读取对话记录…' : tr("双击空白处或按 Ctrl + I 快速发起对话", "Double-click a blank area or press Ctrl + I to chat")}</p>
      )}
      <TaskGraph open={tech.open} onClose={tech.close} />
      </div>
      <form className="wb-compose" onSubmit={submit}>
        <div className="wb-context">
          {selectedPlugin ? <button type="button" aria-label={`取消选择插件 ${selectedPlugin.name}`} onClick={() => choosePlugin('')}><IconPuzzle /> {selectedPlugin.name} ×</button> : null}
          {attached.map((file) => (
            <button type="button" key={file.version_id} data-wb-remove={file.version_id} onClick={() => chat.detach(file.version_id)} aria-label={`移除引用 ${file.name}`}>{file.name} ×</button>
          ))}
        </div>
        <div className="wb-compose-row">
          <div className="wb-plus-wrap" ref={plusRoot}>
            <button
              type="button"
              className="wb-plus"
              aria-label={isSelfHosted ? "添加项目资料" : "添加文件、工作区或插件"}
              aria-haspopup="menu"
              aria-expanded={plusOpen}
              title="添加文件、文件夹、斜杠命令或连接器"
              onClick={() => { setPlusOpen((value) => !value); setPlusView('root'); }}
            >+</button>
            {plusOpen ? (
              <div className={`wb-plus-menu${plusView === 'plugins' ? ' wb-plus-plugins-open' : ''}`} role="menu" aria-label="添加内容">
                {plusView === 'root' || plusView === 'plugins' ? (
                  <div className="wb-plus-root">
                    <button type="button" role="menuitem" className="wb-plus-item" onClick={() => fileInput.current?.click()}>
                      <IconClip /><span>{tr("添加文件或照片", "Add files")}</span><kbd>Ctrl+U</kbd>
                    </button>
                    <button type="button" role="menuitem" className="wb-plus-item" onClick={() => dirInput.current?.click()}>
                      <IconFolder /><span>{tr("添加文件夹", "Add folder")}</span>
                    </button>
                    <button type="button" role="menuitem" className="wb-plus-item" onClick={() => setPlusView('slash')}>
                      <IconSlash /><span>{tr("斜杠命令", "Commands")}</span><span className="wb-plus-chevron"><IconChevron /></span>
                    </button>
                    <button type="button" role="menuitem" className="wb-plus-item" onClick={() => setPlusView('connectors')}>
                      <IconPlug /><span>{tr("连接器", "Connections")}</span><span className="wb-plus-chevron"><IconChevron /></span>
                    </button>
                    {!isSelfHosted && <>
                    <button type="button" role="menuitem" className="wb-plus-item" aria-haspopup="menu" aria-expanded={plusView === 'plugins'} onClick={() => setPlusView(plusView === 'plugins' ? 'root' : 'plugins')}>
                      <IconPuzzle /><span>插件</span><span className="wb-plus-chevron"><IconChevron /></span>
                    </button>
                    <div className="wb-plus-sep" role="separator" />
                    <button type="button" role="menuitem" className="wb-plus-item" onClick={() => void pickWorkspace()}>
                      <IconMonitor /><span>选择工作区</span><em className="wb-plus-note">{workspace.name ?? '未选择'}</em>
                    </button>
                    </>}
                  </div>
                ) : (
                  <>
                    <button type="button" className="wb-plus-back" onClick={() => setPlusView('root')}><span aria-hidden="true">‹</span> 返回</button>
                    {plusView === 'slash' ? (
                      <div className="wb-plus-list">
                        {SLASH_COMMANDS.slice(0, isSelfHosted ? 3 : undefined).map(([command, hint]) => (
                          <button key={command} type="button" role="menuitem" className="wb-plus-item" onClick={() => runSlash(command)}>
                            <span className="wb-slash-cmd">{command}</span><span className="wb-plus-hint">{hint}</span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="wb-plus-list">
                        <p className="wb-plus-row"><span>{tr("项目文件", "Project files")}</span><em>已连接 · {data!.files.length} 个版本</em></p>
                        <p className="wb-plus-row"><span>工作区</span><em title={workspace.path ?? undefined}>{isSelfHosted ? tr("项目主机", "Project host") : workspace.name ?? '未选择'}</em></p>
                        <p className="wb-plus-row"><span>{tr("模型 API", "Model API")}</span><em>{ai === null ? tr("未检查", "Not checked") : ai.configured ? tr("已连接", "Connected") : tr("未配置", "Not configured")}</em></p>
                        <p className="wb-plus-hint-line">网盘、代码仓库等更多连接器暂未接入。</p>
                      </div>
                    )}
                  </>
                )}
                {plusView === 'plugins' ? (
                      <div className="wb-plus-list wb-plugins-menu" role="menu" aria-label="插件">
                        <button type="button" className="wb-plus-back wb-plugin-back" onClick={() => setPlusView('root')}><span aria-hidden="true">‹</span> 返回</button>
                        <p className="wb-plus-row wb-plugin-model"><span>当前模型</span><em title={modelLabel}>{modelLabel}</em></p>
                        <div className="wb-plugin-list" role="group" aria-label="已安装插件">
                          {plugins.length ? plugins.map((plugin) => (
                            <button key={plugin.id} type="button" role="menuitemradio" aria-checked={plugin.id === pluginId} className="wb-plus-item wb-plugin-item" title={plugin.description}
                              onClick={() => { choosePlugin(plugin.id === pluginId ? '' : plugin.id); closePlus(); }}>
                              <IconPuzzle /><span>{plugin.name}</span>{plugin.id === pluginId ? <em className="wb-plus-note">已选中</em> : null}
                            </button>
                          )) : <p className="wb-plus-row">还没有安装插件</p>}
                        </div>
                        <div className="wb-plus-sep" role="separator" />
                        <button type="button" role="menuitem" className="wb-plus-item" disabled={pluginBusy} onClick={() => pluginInput.current?.click()}><IconFolder /><span>导入外部插件</span></button>
                        <button type="button" role="menuitem" className="wb-plus-item" disabled={pluginBusy} onClick={() => { setPluginError(''); setInstallOpen(true); closePlus(); }}><IconPuzzle /><span>让 Neral 安装插件</span></button>
                        {pluginError ? <FormError>{pluginError}</FormError> : null}
                      </div>
                ) : null}
                {uploading ? <p className="wb-plus-status" role="status">{uploading}</p> : null}
              </div>
            ) : null}
            <input ref={fileInput} type="file" hidden multiple onChange={(event) => { const files = [...(event.currentTarget.files ?? [])]; event.currentTarget.value = ''; void addFiles(files); }} />
            <input ref={dirInput} type="file" hidden multiple onChange={(event) => { const files = [...(event.currentTarget.files ?? [])]; event.currentTarget.value = ''; void addFiles(files); }} />
          </div>
          <textarea
            ref={composeInput}
            name="message"
            rows={1}
            maxLength={1000}
            aria-label={tr("输入项目消息", "Project message")}
            placeholder={isSelfHosted ? "输入项目消息…（＋ 添加资料）" : "输入项目消息…（＋ 添加文件、工作区或插件）"}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button className="solid wb-send" type="submit" aria-label={tr("发送消息", "Send message")} disabled={!draft.trim() || busy || historyLoading}>{busy ? <NeralLoader label="正在回复…" /> : '↑'}</button>
        </div>
      </form>
      <input type="file" hidden ref={pluginInput} accept=".md,.json" onChange={async (event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        if (file.size > 32 * 1024) {
          setPluginError('插件文件不能超过 32 KB');
          return;
        }
        try {
          const plugin = await installPlugin({ content: await file.text() });
          toast(`已导入并选中「${plugin.name}」`);
        } catch (cause) {
          setPluginError(errorMessage(cause));
        }
      }} />
      <Dialog open={installOpen} title="让 Neral 安装插件" onClose={() => { if (!pluginBusy) setInstallOpen(false); }}>
        <form onSubmit={(event) => {
          event.preventDefault();
          const source = String(new FormData(event.currentTarget).get('source')).trim();
          void installPlugin({ source }).then((plugin) => toast(`已安装并选中「${plugin.name}」`)).catch(() => undefined);
        }}>
          <Field label="插件地址" hint="输入直接指向 SKILL.md 或 Neral 插件 JSON 的公开 HTTPS 链接。">
            <input name="source" type="url" required maxLength={2048} disabled={pluginBusy} placeholder="https://" />
          </Field>
          <FormError>{pluginError}</FormError>
          <FormFoot>
            <Button disabled={pluginBusy} onClick={() => setInstallOpen(false)}>{tr("取消", "Cancel")}</Button>
            <Button type="submit" variant="solid" disabled={pluginBusy}>{pluginBusy ? '正在安装…' : '安装'}</Button>
          </FormFoot>
        </form>
      </Dialog>
      <Dialog open={wsDialog} title="选择工作区" onClose={() => setWsDialog(false)}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveWorkspace(new FormData(event.currentTarget));
          }}
        >
          <p className="hint">当前运行方式不能打开系统文件夹选择框，可以手动填写本机文件夹。</p>
          <Field label="文件夹路径"><input name="path" maxLength={400} defaultValue={workspace.path ?? ''} placeholder="D:\项目\调研" /></Field>
          <Field label="名称（可选）"><input name="name" maxLength={120} defaultValue={workspace.name ?? ''} placeholder="留空则取文件夹名" /></Field>
          <FormError>{wsError}</FormError>
          <FormFoot>
            <Button onClick={() => setWsDialog(false)}>{tr("取消", "Cancel")}</Button>
            <Button type="submit" variant="solid">保存工作区</Button>
          </FormFoot>
        </form>
      </Dialog>
      {quick ? (
        <form className="wb-quick" onSubmit={submitQuick} style={{ left: Math.max(12, Math.min(quick.x - 210, window.innerWidth - 432)), top: Math.max(12, Math.min(quick.y + 14, window.innerHeight - 84)) }}>
          <input ref={quickInput} name="prompt" maxLength={1000} placeholder="输入项目消息，回车发送到对话" aria-label="快速对话" autoComplete="off" />
          <span>Enter 发送　Esc 取消</span>
        </form>
      ) : null}
      </>}
      <div className="wb-compose-foot">
        {isMock || desktop ? (
          <button type="button" className="wb-workspace" onClick={() => void pickWorkspace()} title={workspace.path ?? '选择工作区'}>
            <IconMonitor /><span>本机 · {workspace.name ?? '未选择工作区'}</span>
          </button>
        ) : null}
        {isSelfHosted && <a className="wb-workspace" href={`#/p/${data!.project.id}/files`}><IconMonitor /> {tr('主机工作区','Host workspace')}</a>}
        {runtimeControls}
      </div>
    </section>
  );
}
