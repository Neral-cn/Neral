import { createContext, createElement, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { api, ApiError, getToken, newKey } from '../api/client';
import type { AiChatResult, ChatActivity, ChatStage } from '../api/types';

export interface WorkbenchMessage {
  role: '你' | 'Neral';
  text: string;
  actions?: AiChatResult['actions'];
  browser?: AiChatResult['browser'];
  activity?: ChatActivity;
  /** 本轮回答引用的项目资料（文件 / 任务），用于「参考 n 项资料」手风琴。 */
  sources?: { kind: 'file' | 'task'; id: string; label: string }[];
}

type CachedMessage = WorkbenchMessage & { id?: string; sequence?: number };
type ServerMessage = Omit<WorkbenchMessage, 'role'> & { role: 'user' | 'assistant'; id: string; sequence: number };

const serverEnabled = import.meta.env.VITE_HARNESS_CONVERSATIONS === 'true' || Boolean(document.querySelector('meta[name="neral-conversations"]'));
const displayMessage = ({ role, text, actions, browser, activity, sources, id, sequence }: ServerMessage): CachedMessage => ({
  role: role === 'user' ? '你' : 'Neral', text, actions, browser, activity, sources, id, sequence,
});

const pendingWrite = (message: CachedMessage) => Boolean(message.id) && message.sequence === undefined;
const retainMessages = (messages: CachedMessage[]) => [
  ...messages.slice(0, -100).filter(pendingWrite),
  ...messages.slice(-100),
];

function readMessages(key: string): CachedMessage[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(saved)) {
      return retainMessages(saved.filter((message) => typeof message?.text === 'string' &&
        ['你', 'Neral'].includes(message.role) && (!message.actions || Array.isArray(message.actions))));
    }
  } catch {
    // A missing or unreadable cache does not prevent loading the server history.
  }
  return [];
}

interface ConversationSnapshot {
  messages: CachedMessage[];
  loading: boolean;
  syncFailed: boolean;
  turn: { startedAt: number; stages: ChatStage[] } | null;
  model: string;
}

function createConversation(userId: string, projectId: string, token: string) {
  const key = `neral.conversation.${JSON.stringify([userId, projectId])}`;
  const path = `/projects/${encodeURIComponent(projectId)}/conversation`;
  const scope = new AbortController();
  const listeners = new Set<() => void>();
  let messages = readMessages(key);
  let snapshot: ConversationSnapshot = {
    messages: messages.slice(-100), loading: serverEnabled, syncFailed: false, turn: null, model: '',
  };
  let readNeeded = serverEnabled;
  let syncing = false;

  const active = () => !scope.signal.aborted && getToken() === token;

  function update(change: Partial<ConversationSnapshot>) {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  }

  function save(next: CachedMessage[], change?: Partial<ConversationSnapshot>) {
    messages = retainMessages(next);
    try {
      localStorage.setItem(key, JSON.stringify(messages));
    } catch {
      // The active session can still synchronize these messages to the server.
    }
    update({ ...change, messages: messages.slice(-100) });
  }

  async function sync() {
    if (syncing || !serverEnabled || !active()) return;
    syncing = true;
    try {
      if (readNeeded) {
        readNeeded = false;
        try {
          const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(5000)]);
          const { items } = await api<{ items: ServerMessage[] }>('GET', path, { signal });
          if (!active()) return;
          const ids = new Set(items.map(message => message.id));
          const latest = items.at(-1)?.sequence ?? 0;
          const localActivity = new Map(messages.filter(message => message.activity).map(message => [message.id, message.activity]));
          save([
            ...messages.filter(message => !message.id),
            ...items.map(message => displayMessage({ ...message, activity: message.activity ?? localActivity.get(message.id) })),
            ...messages.filter(message => message.id && !ids.has(message.id) &&
              (pendingWrite(message) || (message.sequence ?? 0) > latest)),
          ], { syncFailed: false });
        } catch {
          if (active()) update({ syncFailed: true });
        } finally {
          if (active()) update({ loading: false });
        }
      }

      while (active()) {
        const pending = messages.find(pendingWrite);
        if (!pending) break;
        const { id, role, text, actions, browser, activity } = pending;
        const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(5000)]);
        const body = { role: role === '你' ? 'user' : 'assistant', text, actions, browser };
        let result: ServerMessage;
        try {
          result = await api<ServerMessage>('POST', path, { key: id, body: { ...body, activity }, signal });
        } catch (error) {
          if (!active() || !activity || !(error instanceof ApiError) || error.status !== 422) throw error;
          result = await api<ServerMessage>('POST', path, { key: id, body, signal });
        }
        if (!active()) return;
        save(messages.map(message => message.id === id ? { ...message, sequence: result.sequence } : message), { syncFailed: false });
      }
    } catch {
      if (active()) update({ syncFailed: true });
    } finally {
      syncing = false;
      if (readNeeded && active()) void sync();
    }
  }

  function retry() {
    readNeeded = true;
    void sync();
  }

  function cached(message: WorkbenchMessage): CachedMessage {
    return { ...message, text: message.text.slice(0, 12_000), id: serverEnabled ? newKey() : undefined };
  }

  function begin(text: string) {
    if (!active() || snapshot.loading || snapshot.turn) return;
    const startedAt = Date.now();
    const stages: ChatStage[] = ['prepare'];
    save([...messages, cached({ role: '你', text })], { turn: { startedAt, stages: [...stages] } });
    void sync();
    let finished = false;
    return {
      signal: scope.signal,
      record(stage: ChatStage) {
        if (!active() || finished || stages.includes(stage)) return;
        stages.push(stage);
        update({ turn: { startedAt, stages: [...stages] } });
      },
      finish(message?: Omit<WorkbenchMessage, 'role' | 'activity'>, model?: string) {
        if (!active() || finished) return;
        finished = true;
        if (!message) {
          update({ turn: null });
          return;
        }
        const activity = { duration_ms: Math.min(600_000, Date.now() - startedAt), stages: [...stages] };
        save([...messages, cached({ role: 'Neral', ...message, activity })], { turn: null, ...(model && { model }) });
        void sync();
      },
    };
  }

  return {
    begin, sync, retry,
    close: () => scope.abort(),
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

type Conversation = ReturnType<typeof createConversation>;
const ConversationContext = createContext<((projectId: string) => Conversation) | null>(null);

export function ConversationProvider({ userId, token, children }: { userId: string; token: string; children: ReactNode }) {
  const [threads] = useState(() => new Map<string, Conversation>());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const onOnline = () => threads.forEach(thread => thread.retry());
    window.addEventListener('online', onOnline);
    return () => {
      mounted.current = false;
      window.removeEventListener('online', onOnline);
      // Strict Mode runs a setup/cleanup cycle before the provider is mounted for real.
      queueMicrotask(() => { if (!mounted.current) threads.forEach(thread => thread.close()); });
    };
  }, [threads]);
  return createElement(ConversationContext.Provider, {
    value(projectId) {
      const existing = threads.get(projectId);
      if (existing) return existing;
      const thread = createConversation(userId, projectId, token);
      threads.set(projectId, thread);
      return thread;
    },
  }, children);
}

export function useConversation(projectId: string) {
  const getThread = useContext(ConversationContext);
  if (!getThread) throw new Error('缺少 ConversationProvider');
  const thread = getThread(projectId);
  const snapshot = useSyncExternalStore(thread.subscribe, thread.snapshot);
  useEffect(() => { void thread.sync(); }, [thread]);
  return { ...snapshot, begin: thread.begin, retry: thread.retry };
}
