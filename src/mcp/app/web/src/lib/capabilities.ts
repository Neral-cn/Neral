import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { Capabilities } from '../api/types';

export type CapabilityState =
  | { status: 'loading' }
  | { status: 'ready'; caps: Capabilities }
  | { status: 'missing' }
  | { status: 'error'; message: string };

let pending: Promise<CapabilityState> | null = null;

/** 版本握手：新版演示服务声明能力；旧驻留实例没有该接口，不能只凭 isMock 猜版本。 */
export function capabilities(): Promise<CapabilityState> {
  pending ??= (async () => {
    try {
      const caps = await api<Capabilities>('GET', '/capabilities');
      return { status: 'ready', caps } as CapabilityState;
    } catch (cause) {
      if (cause instanceof ApiError && [404, 405, 501].includes(cause.status)) return { status: 'missing' } as CapabilityState;
      return { status: 'error', message: cause instanceof Error ? cause.message : 'unknown' } as CapabilityState;
    }
  })();
  return pending;
}

export function resetCapabilities() {
  pending = null;
}

export function useCapabilities(enabled = true) {
  const [state, setState] = useState<CapabilityState>({ status: 'loading' });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    capabilities().then((value) => { if (alive) setState(value); });
    return () => { alive = false; };
  }, [enabled]);
  return state;
}

export function supports(state: CapabilityState, feature: string) {
  return state.status === 'ready' && Array.isArray(state.caps.features) && state.caps.features.includes(feature);
}
