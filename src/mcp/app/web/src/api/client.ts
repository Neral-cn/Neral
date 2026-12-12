import type { Problem, ProjectEvent } from './types';
import { Sha256 } from '../lib/sha256';

const scopedApi = document.querySelector<HTMLMetaElement>('meta[name="neral-api-base"]')?.content;
export const BASE = scopedApi || import.meta.env.VITE_API_BASE || '/api/v1';
export const isPrivateWorkspace = Boolean(scopedApi);
let token: string | null = null;

export const setToken = (value: string | null) => {
  token = value;
};
export const getToken = () => token;
export const newKey = () => crypto.randomUUID();
export const isMock = import.meta.env.VITE_MOCK !== 'false' && !document.querySelector('meta[name="neral-mode"][content="production"]');
export const isIntegrated = Boolean(document.querySelector('meta[name="neral-runtime"][content="integrated"]'));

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
  base?: string;
  query?: Query;
  body?: unknown;
  /** 为项目身份确认指定凭证，不切换已经打开的项目会话。 */
  authToken?: string | null;
  /** 写请求的幂等键；同一次动作重试时复用同一个键。 */
  key?: string;
  /** 上传字节的 PUT 不带幂等键。 */
  noKey?: boolean;
  signal?: AbortSignal;
}

function headersFor(method: string, options: Options): Record<string, string> {
  const headers: Record<string, string> = {};
  const credential = options.authToken === undefined ? token : options.authToken;
  if (credential) headers.Authorization = `Bearer ${credential}`;
  if (method !== 'GET' && !options.noKey) headers['Idempotency-Key'] = options.key ?? newKey();
  return headers;
}

export async function api<T>(method: string, path: string, options: Options = {}): Promise<T> {
  const url = new URL((options.base ?? BASE) + path, location.origin);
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
  const response = await fetch(url, { method, headers, body, signal: options.signal });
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

/** 读取 SSE 事件流：带上访问令牌，从 after 游标开始，收到事件即回调。返回停止函数。
 *  onExpired：游标过期（410）时回调，调用方可用新快照的游标重新订阅。
 *  onEnd：连接结束（服务重启或网络中断）时回调，调用方可以稍后重连。
 *  onDenied：项目身份失效或访问被拒，终止本次订阅，不触发 onEnd。 */
export function subscribeEvents(projectId: string, after: number, onEvent: (event: ProjectEvent) => void,
  onExpired?: () => void, onEnd?: () => void, onDenied?: (status: 401 | 403) => void): () => void {
  const controller = new AbortController();
  (async () => {
    try {
      const response = await fetch(`${BASE}/projects/${encodeURIComponent(projectId)}/events?after=${after}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        controller.abort();
        onDenied?.(response.status);
        return;
      }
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
          const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          if (data) {
            try {
              onEvent(JSON.parse(data) as ProjectEvent);
            } catch {
              // 忽略无法解析的帧。
            }
          }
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

export async function sha256Hex(file: Blob): Promise<string> {
  const hash = new Sha256();
  if (typeof file.stream === 'function') {
    const reader = file.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) hash.update(value);
    }
  } else {
    hash.update(new Uint8Array(await file.arrayBuffer()));
  }
  return hash.hex();
}
