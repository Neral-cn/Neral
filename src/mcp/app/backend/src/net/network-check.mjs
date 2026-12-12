import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { EndpointTicket, RelayMode } from '@number0/iroh';
import { openTransport, defaultRelay } from './transport.mjs';
import { readHeader, writeHeader, reply } from './protocol.mjs';

const label = 'neral-check-v1';
const bytes = 128 * 1024;
const digest = data => createHash('sha256').update(data).digest('hex');
const failure = code => Object.assign(new Error(code), { code });
const known = new Set(['INVALID_CODE', 'RELAY_UNAVAILABLE', 'TIMEOUT', 'CHECKSUM_MISMATCH', 'CANCELLED']);

function parseCode(code) {
  try {
    if (typeof code !== 'string' || code.length > 8192) throw Error();
    const [tag, key, ticket, ...extra] = code.trim().split(':');
    if (tag !== label || !/^[0-9a-f]{48}$/.test(key) || !ticket || extra.length) throw Error();
    const addr = EndpointTicket.fromString(ticket).endpointAddr();
    if (addr.directAddresses().length || !addr.relayUrl() ||
        !RelayMode.defaultMode().relayMap().contains(addr.relayUrl())) throw Error();
    return { key, ticket, expectedId: addr.id().toString() };
  } catch {
    throw failure('INVALID_CODE');
  }
}

function measure(link) {
  const start = performance.now();
  const before = link.stats();
  return () => {
    const after = link.stats();
    return {
      path: link.path(), elapsedMs: Math.round(performance.now() - start), bytes,
      relayRxBytes: after.relayRxBytes - before.relayRxBytes,
      directRxBytes: after.directRxBytes - before.directRxBytes,
    };
  };
}

// A new, short-lived identity per endpoint. Never open a project or read credentials.
export async function runNetworkCheck({ mode, code, signal, onUpdate = () => {} }) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 180000);
  const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const endpoints = [];
  const done = Promise.withResolvers();
  // Cancellation may arrive before we reach the wait for an incoming peer.
  done.promise.catch(() => {});
  const cancel = () => {
    done.reject(failure('CANCELLED'));
    for (const endpoint of endpoints) void endpoint.close().catch(() => {});
  };
  stop.addEventListener('abort', cancel, { once: true });
  function update(phase, code) {
    stop.throwIfAborted();
    onUpdate(code ? { phase, code } : { phase });
  }
  async function open(onStream) {
    stop.throwIfAborted();
    const endpoint = await openTransport({ relayUrl: defaultRelay, waitForRelayOnBind: false, onStream });
    endpoints.push(endpoint);
    stop.throwIfAborted();
    return endpoint;
  }
  async function dial({ key, ticket, expectedId }) {
    const peer = await open();
    const link = await peer.dial(ticket, { expectedId, signal: stop, timeoutMs: 30000 });
    try {
      const result = measure(link);
      update('transferring');
      await writeHeader(link.stream, { op: label, key });
      const { payload } = await readHeader(link.stream, 30000);
      if (typeof payload !== 'string' || Buffer.from(payload, 'base64').length !== bytes) {
        throw failure('CHECKSUM_MISMATCH');
      }
      await writeHeader(link.stream, { hash: digest(payload) });
      if ((await readHeader(link.stream)).ok !== true) throw failure('CHECKSUM_MISMATCH');
      return result();
    } finally {
      link.stream.end();
      link.stream.resume();
    }
  }
  try {
    update('connecting');
    if (mode === 'join') return await dial(parseCode(code));
    if (mode !== 'self' && mode !== 'host') throw failure('INVALID_CODE');
    const key = randomBytes(24).toString('hex');
    let taken = false;
    const host = await open(async link => {
      const { stream } = link;
      const hello = await readHeader(stream, 5000);
      if (taken || hello.op !== label || hello.key !== key) return stream.destroy();
      taken = true;
      try {
        const result = measure(link);
        if (mode === 'host') update('transferring');
        const payload = randomBytes(bytes).toString('base64');
        await writeHeader(stream, { payload });
        if ((await readHeader(stream, 30000)).hash !== digest(payload)) throw failure('CHECKSUM_MISMATCH');
        await reply(stream, { ok: true });
        done.resolve(result());
      } catch (error) {
        done.reject(error);
        stream.destroy();
      }
    });
    if (!await host.waitRelay(20000)) throw failure('RELAY_UNAVAILABLE');
    const ticket = host.ticket({ relayOnly: true });
    if (mode === 'self') {
      const [, result] = await Promise.all([done.promise, dial({ key, ticket, expectedId: host.id })]);
      return result;
    }
    update('waiting', [label, key, ticket].join(':'));
    const result = await done.promise;
    // Keep the host alive long enough for the final reply to reach a remote client.
    await sleep(800, undefined, { signal: stop });
    return result;
  } catch (e) {
    if (signal?.aborted) throw failure('CANCELLED');
    if (deadline.signal.aborted || e.code === 'HEADER_TIMEOUT' || /timed out/i.test(e.message)) throw failure('TIMEOUT');
    throw failure(known.has(e.code) ? e.code : 'CONNECTION_FAILED');
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', cancel);
    await Promise.allSettled(endpoints.map(endpoint => endpoint.close()));
  }
}
