import type { AiChatResult, ChatStage, Problem, ProjectEvent } from './types';
import { newKey } from '../lib/crypto';

export { newKey, sha256Hex } from '../lib/crypto';

const BASE = import.meta.env.VITE_API_BASE || '/api/v1';
let token: string | null = null;
let onUnauthorized: ((rejectedToken: string) => void) | undefined;

export const setToken = (value: string | null) => {
  token = value;
};
export const getToken = () => token;
export const subscribeUnauthorized = (listener: (rejectedToken: string) => void) => {
  onUnauthorized = listener;
  return () => {
    if (onUnauthorized === listener) onUnauthorized = undefined;
  };
};
export const isProduction = Boolean(document.querySelector('meta[name="neral-mode"][content="production"]'));
/** 正式自托管模式：服务端会话 Cookie，不使用 localStorage 令牌。 */
export const isSelfHosted = Boolean(document.querySelector('meta[name="neral-selfhosted"]'));
export const isMock = import.meta.env.VITE_MOCK !== 'false' && !isProduction && !isSelfHosted;
export const cookieSession = isSelfHosted;

function csrfToken(): string {
  const match = /(?:^|;\s*)neral_csrf=([^;]*)/.exec(document.cookie);
  return match ? decodeURIComponent(match[1]) : '';
}

async function authenticatedFetch(url: string | URL, options: RequestInit) {
  const requestToken = token;
  const response = await fetch(url, { ...options, credentials: 'same-origin' });
  if (response.status === 401 && !options.signal?.aborted && requestToken && token === requestToken) {
    setToken(null);
    onUnauthorized?.(requestToken);
  }
  return response;
}

export class ApiError extends Error {
  status: number;
  problem: Problem;

  constructor(status: number, problem: Problem) {
    super(problem?.message || `请求失败（${status}）`);
    this.status = status;
    this.problem = problem ?? { code: 'INTERNAL_ERROR', message: `请求失败（${status}）`, request_id: '' };
  }
}

type Query = Record<string, string | number | boolean | null | undefined>;
interface Options {
  query?: Query;
  body?: unknown;
  /** 写请求的幂等键；同一次动作重试时复用同一个键。 */
  key?: string;
  /** 上传字节的 PUT 不带幂等键。 */
  noKey?: boolean;
  signal?: AbortSignal;
}

function headersFor(method: string, options: Options): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token && !cookieSession) headers.Authorization = `Bearer ${token}`;
  if (method !== 'GET' && !options.noKey) headers['Idempotency-Key'] = options.key ?? newKey();
  if (cookieSession && method !== 'GET') {
    const csrf = csrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  return headers;
}

export async function api<T>(method: string, path: string, options: Options = {}): Promise<T> {
  const url = new URL(BASE + path, location.origin);
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
  }
  const headers = headersFor(method, options);
  let body: BodyInit | undefined;
  if (options.body instanceof Blob) {
    body = options.body;
    headers['Content-Type'] = 'application/octet-stream';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  const response = await authenticatedFetch(url, { method, headers, body, signal: options.signal });
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!response.ok) throw new ApiError(response.status, data as Problem);
  return data as T;
}

export async function sendChat(body: unknown, onProgress: (stage: ChatStage) => void, signal: AbortSignal) {
  const response = await authenticatedFetch(BASE + '/ai/chat', {
    method: 'POST', signal, body: JSON.stringify(body),
    headers: { ...headersFor('POST', {}), Accept: 'application/x-ndjson, application/json', 'Content-Type': 'application/json' },
  });
  if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => null));
  if (!response.headers.get('content-type')?.startsWith('application/x-ndjson')) return response.json() as Promise<AiChatResult>;
  if (!response.body) throw new Error('对话服务没有返回内容');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      if (buffer.length > 2_000_000) throw new Error('对话响应超过长度限制');
      let end = buffer.indexOf('\n');
      while (end !== -1) {
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (frame.type === 'error') throw new ApiError(frame.status, frame.body);
        if (frame.type === 'result') return frame.body as AiChatResult;
        if (frame.type === 'progress' && ['model', 'browse', 'apply', 'write'].includes(frame.stage)) onProgress(frame.stage);
        end = buffer.indexOf('\n');
      }
    }
    throw new Error('对话连接中断，未收到交付结果');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** 用访问令牌下载固定版本，再交给浏览器保存。 */
export async function download(projectId: string, versionId: string, fileName: string) {
  const response = await authenticatedFetch(`${BASE}/projects/${encodeURIComponent(projectId)}/file-versions/${encodeURIComponent(versionId)}/content`, {
    headers: token && !cookieSession ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as Problem | null;
    throw new ApiError(response.status, problem ?? { code: 'NOT_FOUND', message: '文件无法下载', request_id: '' });
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

/** 通过 fetch 读取 SSE，以便携带 Bearer 令牌并识别 HTTP 410。 */
export function subscribeEvents(projectId: string, after: number, onEvent: (event: ProjectEvent) => void, onExpired?: () => void, onEnd?: () => void): () => void {
  const controller = new AbortController();
  (async () => {
    try {
      const response = await authenticatedFetch(`${BASE}/projects/${encodeURIComponent(projectId)}/events?after=${after}`, {
        headers: { Accept: 'text/event-stream', ...(token && !cookieSession ? { Authorization: `Bearer ${token}` } : {}) },
        signal: controller.signal,
      });
      if (response.status === 410) {
        controller.abort();
        onExpired?.();
        return;
      }
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = /\r?\n\r?\n/.exec(buffer);
        while (boundary) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const lines = frame.split(/\r?\n/);
          const kind = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
          const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          let event: (ProjectEvent & { code?: string; kind?: string }) | undefined;
          try {
            if (data) event = JSON.parse(data) ?? undefined;
          } catch {
            // 忽略无法解析的帧。
          }
          if ([kind, event?.type, event?.kind, event?.code].some((value) => typeof value === 'string' && value.toLowerCase() === 'cursor_expired')) {
            controller.abort();
            onExpired?.();
            return;
          }
          if (event && Number.isSafeInteger(event.seq)) onEvent({ ...event, type: event.type ?? event.kind ?? kind ?? 'message' });
          boundary = /\r?\n\r?\n/.exec(buffer);
        }
      }
    } catch {
      // 网络中断后从最后一个游标重连。
    } finally {
      if (!controller.signal.aborted) onEnd?.();
    }
  })();
  return () => controller.abort();
}

