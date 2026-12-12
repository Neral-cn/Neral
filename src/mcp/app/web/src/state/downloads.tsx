import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, BASE, getToken, sha256Hex } from '../api/client';
import type { Problem, TransferInfo } from '../api/types';
import { capabilities } from '../lib/capabilities';
import { useSession } from './session';
import { useSettings } from './settings';
import { t } from '../i18n';

export type DownloadStatus = 'downloading' | 'waiting' | 'unavailable' | 'done' | 'failed' | 'cancelled';

export interface DownloadRequest {
  projectId: string;
  versionId: string;
  name: string;
  /** 磁力/种子版本的私有传输登记；普通文件没有。 */
  transfer?: TransferInfo | null;
}

export interface DownloadItem extends DownloadRequest {
  id: string;
  status: DownloadStatus;
  /** 已收到的字节数。 */
  received: number;
  /** 服务声明的总长度；缺失时为 null，界面显示不确定进度。 */
  total: number | null;
  /** 最近一次统计的速率，字节每秒。 */
  speed: number;
  /** 失败/等待原因，界面按「无法下载 - 原因」展示。 */
  message: string;
  startedAt: number;
  finishedAt: number | null;
}

type SaveResult = 'saved' | 'default' | 'cancelled' | 'missing' | 'failed';

interface DownloadsValue {
  items: DownloadItem[];
  /** 正在下载的条目数。 */
  active: number;
  panelOpen: boolean;
  setPanelOpen: (value: boolean) => void;
  start: (request: DownloadRequest) => string;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  remove: (id: string) => void;
  clearFinished: () => void;
  clearAll: () => void;
  /** 在新标签页打开受支持的非活动格式。 */
  open: (id: string) => boolean;
  /** 保存到浏览器默认下载目录。 */
  save: (id: string) => boolean;
  /** 让用户选择保存位置；浏览器不支持时退回默认下载目录。 */
  saveAs: (id: string) => Promise<SaveResult>;
}

const DownloadsContext = createContext<DownloadsValue | null>(null);

// Blob links inherit the app origin. Serve text as plain text and never preview active formats.
const PREVIEW_TYPES: Record<string, string> = {
  md: 'text/plain;charset=utf-8', markdown: 'text/plain;charset=utf-8', txt: 'text/plain;charset=utf-8',
  log: 'text/plain;charset=utf-8', csv: 'text/plain;charset=utf-8', json: 'text/plain;charset=utf-8',
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};

function previewType(name: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(PREVIEW_TYPES, extension) ? PREVIEW_TYPES[extension] : null;
}

export function canPreviewDownload(name: string) {
  return previewType(name) !== null;
}

function reasonOf(cause: unknown, problem?: Problem | null) {
  const code = problem?.code;
  if (code === 'SEED_UNAVAILABLE') return t('种源当前未连接，等待做种');
  if (code === 'BRIDGE_VERSION_UNREGISTERED') return t('私网中没有这个 info hash 的已登记版本，请先由种源端登记');
  if (code === 'BRIDGE_MEMBER_STATE_MISSING') return t('本机没有此成员的私网状态，传输不可用');
  if (code === 'BRIDGE_UNAVAILABLE') return t('本机未配置私网桥接，无法通过应用内下载');
  if (cause instanceof ApiError) {
    if (cause.status === 401 || cause.status === 403) return t('没有下载权限');
    if (cause.status === 404) return t('文件不存在');
    if (cause.status >= 500) return t('服务器错误');
    return cause.message || t('请求失败');
  }
  if (cause instanceof TypeError) return t('网络问题');
  return cause instanceof Error ? cause.message : t('未知错误');
}

type WritableFile = { write: (data: Blob) => Promise<void>; close: () => Promise<void> };
type SaveHandle = { createWritable: () => Promise<WritableFile> };
type SavePicker = (options: { suggestedName: string }) => Promise<SaveHandle>;

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal.throwIfAborted();
  const abort = () => {
    window.clearTimeout(timer);
    reject(new DOMException('Aborted', 'AbortError'));
  };
  const timer = window.setTimeout(() => {
    signal.removeEventListener('abort', abort);
    resolve();
  }, ms);
  signal.addEventListener('abort', abort, { once: true });
});

export function DownloadsProvider({ children }: { children: ReactNode }) {
  const { activeProjectId, profile } = useSession();
  const { autoOpenDownloads } = useSettings();
  const scope = activeProjectId && profile ? JSON.stringify([activeProjectId, profile.user_id]) : '';
  const [items, setItems] = useState<DownloadItem[]>([]);
  const [panelOpen, setPanelOpen] = useState(false);
  const controllers = useRef(new Map<string, AbortController>());
  const requests = useRef(new Map<string, DownloadRequest>());
  const bridgeJobs = useRef(new Map<string, string>());
  const blobs = useRef(new Map<string, Blob>());
  const urls = useRef(new Map<string, string>());

  const patch = useCallback((id: string, change: Partial<DownloadItem>) => {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...change } : item)));
  }, []);

  const drop = useCallback((id: string) => {
    const url = urls.current.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      urls.current.delete(id);
    }
    blobs.current.delete(id);
  }, []);

  const bridgeUrl = (request: DownloadRequest) =>
    `${BASE}/projects/${encodeURIComponent(request.projectId)}/file-versions/${encodeURIComponent(request.versionId)}/bridge-downloads`;

  // 磁力/种子版本先探测本机私网桥接；只有桥接未配置（404/501）才回落到演示种源/上游内容接口。
  // POST 故意不带 abort signal：用户可能在响应返回前就点取消，必须拿到任务 ID 再向桥接撤销，
  // 否则服务端任务会继续跑并留下临时文件。
  const bridgeStart = async (request: DownloadRequest, token: string, signal: AbortSignal) => {
    const response = await fetch(bridgeUrl(request), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ info_hash: request.transfer?.info_hash, name: request.name }),
    });
    if (response.status === 404 || response.status === 501) return { state: 'fallback' as const };
    const body = await response.json().catch(() => null) as (Problem & { id?: string; state?: string }) | null;
    if (response.status === 202 && body?.id) {
      if (signal.aborted) {
        await fetch(`${bridgeUrl(request)}/${encodeURIComponent(body.id)}`, {
          method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
        return { state: 'aborted' as const };
      }
      return { state: 'job' as const, job: body.id };
    }
    if (body?.code === 'SEED_UNAVAILABLE' || body?.state === 'waiting') return { state: 'waiting' as const, message: reasonOf(null, body) };
    if (response.ok) return { state: 'fallback' as const };
    throw new ApiError(response.status, body ?? { code: 'DOWNLOAD_FAILED', message: t('文件无法下载'), request_id: '' });
  };

  const bridgeWait = async (id: string, request: DownloadRequest, token: string, job: string, signal: AbortSignal) => {
    bridgeJobs.current.set(id, job);
    const statusUrl = `${bridgeUrl(request)}/${encodeURIComponent(job)}`;
    for (;;) {
      await wait(400, signal);
      const response = await fetch(statusUrl, { headers: { Authorization: `Bearer ${token}` }, signal });
      const status = await response.json().catch(() => null) as { state?: string; received?: number; total?: number | null; sha256?: string | null; message?: string; code?: string } | null;
      if (!response.ok) throw new ApiError(response.status, (status as Problem | null) ?? { code: 'DOWNLOAD_FAILED', message: t('文件无法下载'), request_id: '' });
      if (status?.state === 'downloading' || status?.state === 'queued') {
        patch(id, { received: Number(status.received) || 0, total: Number.isFinite(Number(status.total)) && Number(status.total) > 0 ? Number(status.total) : null });
        continue;
      }
      if (status?.state === 'cancelled') {
        patch(id, { status: 'cancelled', speed: 0, finishedAt: Date.now() });
        bridgeJobs.current.delete(id);
        return;
      }
      if (status?.state === 'failed') {
        bridgeJobs.current.delete(id);
        if (status.code === 'SEED_UNAVAILABLE') {
          patch(id, { status: 'waiting', speed: 0, message: t('种源当前未连接，等待做种'), finishedAt: Date.now() });
        } else if (status.code === 'BRIDGE_VERSION_UNREGISTERED' || status.code === 'BRIDGE_MEMBER_STATE_MISSING' || status.code === 'BRIDGE_UNAVAILABLE') {
          patch(id, {
            status: 'unavailable', speed: 0, finishedAt: Date.now(),
            message: status.message || reasonOf(null, { code: status.code ?? '', message: '', request_id: '' }),
          });
        } else {
          patch(id, { status: 'failed', speed: 0, message: status.message || t('未知错误'), finishedAt: Date.now() });
        }
        return;
      }
      if (status?.state !== 'done') {
        patch(id, { status: 'failed', speed: 0, message: t('桥接下载返回了未知状态'), finishedAt: Date.now() });
        bridgeJobs.current.delete(id);
        return;
      }
      const content = await fetch(statusUrl + '/content', { headers: { Authorization: `Bearer ${token}` }, signal });
      if (!content.ok) throw new ApiError(content.status, { code: 'DOWNLOAD_FAILED', message: t('文件无法下载'), request_id: '' });
      const blob = await content.blob();
      const expected = (status.sha256 || request.transfer?.sha256 || '').toLowerCase();
      if (expected && (await sha256Hex(blob)).toLowerCase() !== expected) throw new Error(t('下载内容与登记的 SHA-256 不一致'));
      blobs.current.set(id, blob);
      bridgeJobs.current.delete(id);
      patch(id, { status: 'done', received: blob.size, total: blob.size, speed: 0, message: '', finishedAt: Date.now() });
      return;
    }
  };

  const run = useCallback(async (id: string, request: DownloadRequest, token: string) => {
    const controller = new AbortController();
    controllers.current.set(id, controller);
    requests.current.set(id, request);
    let lastTick = performance.now();
    let lastBytes = 0;
    try {
      if (request.transfer) {
        // 能力握手明确声明本机没有私网桥接时，直接走服务端内容接口，避免发出无谓的探测 404。
        const caps = await capabilities();
        const bridgeOff = caps.status === 'ready' && caps.caps.transfer?.bridge === false;
        if (!bridgeOff) {
          const bridge = await bridgeStart(request, token, controller.signal);
          if (bridge.state === 'aborted' || controller.signal.aborted) return;
          if (bridge.state === 'waiting') {
            patch(id, { status: 'waiting', speed: 0, message: bridge.message, finishedAt: Date.now() });
            return;
          }
          if (bridge.state === 'job') {
            await bridgeWait(id, request, token, bridge.job, controller.signal);
            return;
          }
        }
      }
      const response = await fetch(`${BASE}/projects/${encodeURIComponent(request.projectId)}/file-versions/${encodeURIComponent(request.versionId)}/content`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const problem = (await response.json().catch(() => null)) as (Problem & { state?: string }) | null;
        if (problem?.code === 'SEED_UNAVAILABLE' || problem?.state === 'waiting') {
          patch(id, { status: 'waiting', speed: 0, message: t('种源当前未连接，等待做种'), finishedAt: Date.now() });
          return;
        }
        throw new ApiError(response.status, problem ?? { code: 'NOT_FOUND', message: t('文件无法下载'), request_id: '' });
      }
      const declared = Number(response.headers.get('Content-Length') ?? '');
      patch(id, { total: Number.isFinite(declared) && declared > 0 ? declared : null });
      let blob: Blob;
      if (!response.body) {
        blob = (await response.blob()).slice(0, undefined, previewType(request.name) ?? 'application/octet-stream');
      } else {
        const reader = response.body.getReader();
        const chunks: BlobPart[] = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) return;
          if (done) break;
          if (!value) continue;
          chunks.push(value as unknown as BlobPart);
          received += value.byteLength;
          const now = performance.now();
          if (now - lastTick >= 160) {
            patch(id, { received, speed: ((received - lastBytes) * 1000) / (now - lastTick) });
            lastTick = now;
            lastBytes = received;
          }
        }
        blob = new Blob(chunks, { type: previewType(request.name) ?? 'application/octet-stream' });
      }
      if (controller.signal.aborted) return;
      const expected = (request.transfer?.sha256 ?? '').toLowerCase();
      if (expected && (await sha256Hex(blob)).toLowerCase() !== expected) throw new Error(t('下载内容与登记的 SHA-256 不一致'));
      blobs.current.set(id, blob);
      patch(id, { status: 'done', received: blob.size, total: blob.size, speed: 0, message: '', finishedAt: Date.now() });
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        const problem = cause instanceof ApiError ? cause.problem : null;
        if (problem?.code === 'SEED_UNAVAILABLE') {
          patch(id, { status: 'waiting', speed: 0, message: reasonOf(cause, problem), finishedAt: Date.now() });
        } else if (problem?.code === 'BRIDGE_VERSION_UNREGISTERED') {
          patch(id, { status: 'unavailable', speed: 0, message: reasonOf(cause, problem), finishedAt: Date.now() });
        } else if (problem?.code === 'BRIDGE_MEMBER_STATE_MISSING' || problem?.code === 'BRIDGE_UNAVAILABLE') {
          patch(id, { status: 'unavailable', speed: 0, message: reasonOf(cause, problem), finishedAt: Date.now() });
        } else {
          patch(id, { status: 'failed', speed: 0, message: reasonOf(cause, problem), finishedAt: Date.now() });
        }
      }
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id);
    }
  }, [patch]);

  const start = useCallback((request: DownloadRequest) => {
    const token = getToken();
    if (!scope || request.projectId !== activeProjectId || !token) return '';
    const id = crypto.randomUUID();
    setItems((current) => [{ ...request, id, status: 'downloading', received: 0, total: null, speed: 0, message: '', startedAt: Date.now(), finishedAt: null }, ...current]);
    // 关闭自动打开后，下载仍在后台进行，可从文件页面的下载按钮打开面板。
    if (autoOpenDownloads) setPanelOpen(true);
    void run(id, request, token);
    return id;
  }, [activeProjectId, autoOpenDownloads, run, scope]);

  const cancel = useCallback((id: string) => {
    const controller = controllers.current.get(id);
    if (!controller) return;
    controllers.current.delete(id);
    const request = requests.current.get(id);
    const job = bridgeJobs.current.get(id);
    if (job && request) {
      const token = getToken();
      if (token) {
        void fetch(`${bridgeUrl(request)}/${encodeURIComponent(job)}`, {
          method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
      }
      bridgeJobs.current.delete(id);
    }
    controller.abort();
    patch(id, { status: 'cancelled', message: '', speed: 0, finishedAt: Date.now() });
  }, [patch]);

  const retry = useCallback((id: string) => {
    const request = requests.current.get(id);
    const token = getToken();
    if (!scope || !request || request.projectId !== activeProjectId || !token || controllers.current.has(id)) return;
    drop(id);
    bridgeJobs.current.delete(id);
    patch(id, { status: 'downloading', received: 0, total: null, speed: 0, message: '', startedAt: Date.now(), finishedAt: null });
    void run(id, request, token);
  }, [activeProjectId, drop, patch, run, scope]);

  const remove = useCallback((id: string) => {
    controllers.current.get(id)?.abort();
    controllers.current.delete(id);
    requests.current.delete(id);
    bridgeJobs.current.delete(id);
    drop(id);
    setItems((current) => current.filter((item) => item.id !== id));
  }, [drop]);

  const clearFinished = useCallback(() => {
    const ids = new Set(items.filter((item) => item.status !== 'downloading').map((item) => item.id));
    for (const id of ids) {
      requests.current.delete(id);
      bridgeJobs.current.delete(id);
      drop(id);
    }
    setItems((current) => current.filter((item) => !ids.has(item.id)));
  }, [drop, items]);

  const clearAll = useCallback(() => {
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
    requests.current.clear();
    bridgeJobs.current.clear();
    for (const id of [...blobs.current.keys()]) drop(id);
    setItems([]);
  }, [drop]);

  useLayoutEffect(() => {
    clearAll();
    setPanelOpen(false);
  }, [clearAll, scope]);

  const open = useCallback((id: string) => {
    const blob = blobs.current.get(id);
    const request = requests.current.get(id);
    if (!blob || !request || !canPreviewDownload(request.name)) return false;
    let url = urls.current.get(id);
    if (!url) {
      url = URL.createObjectURL(blob);
      urls.current.set(id, url);
    }
    Object.assign(document.createElement('a'), { href: url, target: '_blank', rel: 'noopener' }).click();
    return true;
  }, []);

  const save = useCallback((id: string) => {
    const blob = blobs.current.get(id);
    const request = requests.current.get(id);
    if (!blob || !request) return false;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = request.name;
    link.click();
    // 立即回收会让部分浏览器拿不到内容，延后释放。
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return true;
  }, []);

  const saveAs = useCallback(async (id: string): Promise<SaveResult> => {
    const blob = blobs.current.get(id);
    const request = requests.current.get(id);
    if (!blob || !request) return 'missing';
    const host = window as Window & { showSaveFilePicker?: SavePicker };
    if (!host.showSaveFilePicker) {
      save(id);
      return 'default';
    }
    try {
      const handle = await host.showSaveFilePicker({ suggestedName: request.name });
      if (blobs.current.get(id) !== blob) return 'missing';
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return 'saved';
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return 'cancelled';
      return 'failed';
    }
  }, [save]);

  const value = useMemo<DownloadsValue>(() => ({
    items,
    active: items.filter((item) => item.status === 'downloading').length,
    panelOpen, setPanelOpen,
    start, cancel, retry, remove, clearFinished, clearAll, open, save, saveAs,
  }), [items, panelOpen, start, cancel, retry, remove, clearFinished, clearAll, open, save, saveAs]);

  return <DownloadsContext.Provider value={value}>{children}</DownloadsContext.Provider>;
}

export function useDownloads() {
  const value = useContext(DownloadsContext);
  if (!value) throw new Error('缺少 DownloadsProvider');
  return value;
}
