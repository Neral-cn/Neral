import { useRef } from 'react';
import { api, ApiError, newKey } from '../api/client';

export function isTerminalWriteError(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status >= 400 && cause.status < 500 && ![408, 425, 429].includes(cause.status);
}

/** Keep the key for each action while its request body and outcome are unchanged. */
export function useRetryableWrite() {
  const pending = useRef(new Map<string, { signature: string | undefined; key: string }>());

  return async <T,>(method: 'POST' | 'PATCH' | 'PUT', path: string, body?: unknown): Promise<T> => {
    const action = [method, path].join(' ');
    const signature = JSON.stringify(body);
    const current = pending.current.get(action);
    const intent = current && current.signature === signature ? current : { signature, key: newKey() };
    pending.current.set(action, intent);
    const clear = () => {
      if (pending.current.get(action) === intent) pending.current.delete(action);
    };
    try {
      const result = await api<T>(method, path, { body, key: intent.key });
      clear();
      return result;
    } catch (cause) {
      if (isTerminalWriteError(cause)) clear();
      throw cause;
    }
  };
}
