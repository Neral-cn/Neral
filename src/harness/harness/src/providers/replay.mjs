import { setTimeout as delay } from 'node:timers/promises';
import { ERROR_CODES, HarnessError } from '../domain/types.mjs';

function aborted() {
  return new HarnessError(ERROR_CODES.CANCELLED, 'Provider stream aborted');
}

// Fixtures may yield from a pending iterator that does not implement cancellation.
async function nextOrAbort(start, signal) {
  if (!signal) return start();
  if (signal.aborted) throw aborted();
  let rejectAbort;
  const onAbort = () => rejectAbort(aborted());
  const interruption = new Promise((_, reject) => { rejectAbort = reject; });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([interruption, start()]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function createReplayProvider({
  name = 'replay', dialect = 'replay', turns = [], capabilities = {}, persistentTurnIndex = false,
} = {}) {
  const requests = [];
  return {
    name, dialect, requests,
    capabilities: { tools: true, streaming: true, network: false, ...capabilities },
    async *stream(request, { signal } = {}) {
      const index = persistentTurnIndex ? request.run_turn - 1 : requests.length;
      requests.push(structuredClone(request));
      if (signal?.aborted) throw aborted();
      if (index >= turns.length) {
        throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Replay turns exhausted', {
          details: { replay_exhausted: true },
        });
      }
      const turn = turns[index];
      const fixture = typeof turn === 'function'
        ? await nextOrAbort(() => turn(request, index), signal)
        : turn;
      const events = fixture?.events ?? fixture;
      const iterator = events?.[Symbol.asyncIterator]?.() ?? events?.[Symbol.iterator]?.();
      let done = false;
      try {
        if (signal?.aborted) throw aborted();
        if (fixture?.throwError) throw fixture.throwError;
        if (!iterator) throw new HarnessError(ERROR_CODES.VALIDATION_ERROR, 'Invalid replay turn');
        while (true) {
          const item = await nextOrAbort(() => iterator.next(), signal);
          if (item.done) { done = true; break; }
          if (fixture.delayMs > 0) await delay(fixture.delayMs, undefined, { signal });
          if (signal?.aborted) throw aborted();
          yield item.value;
        }
      } catch (error) {
        if (signal?.aborted) throw aborted();
        throw error;
      } finally {
        if (!done && iterator?.return) {
          // An uncooperative iterator must not hold up cancellation.
          Promise.resolve(iterator.return()).catch(() => {});
        }
      }
    },
  };
}
