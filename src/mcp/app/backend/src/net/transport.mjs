import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { addAbortSignal, Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { queryObjects } from 'node:v8';
import { Endpoint, EndpointAddr, EndpointTicket, RelayMode, SecretKey } from '@number0/iroh';

const multiplexAlpn = [...Buffer.from('neral/m01/2')];
const legacyAlpn = [...Buffer.from('neral/m01/1')];
const unsupportedAlpn = /peer doesn't support any known protocol/i;
const chunkLimit = 64 * 1024;
const handshakeTimeout = 15_000;
const relayTimeout = 5_000;
export const defaultRelay = 'default';

function withDeadline(promise, timeoutMs, label, signal) {
  let timer;
  let abort;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    if (signal) {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  });
}

function stopStream({ send, recv }, writing = true, reading = true) {
  if (writing) void send.reset(1n).catch(() => {});
  if (reading) void recv.stop(1n).catch(() => {});
}

function socketHost(address) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(address);
  if (!match || !isIP(match[1] || match[2]) || Number(match[3]) > 65535) {
    throw new Error('Iroh bind address must be an IPv4:port or [IPv6]:port');
  }
  return match[1] || match[2];
}

function relayAddress(value) {
  if (!value) return null;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Iroh relay requires an HTTP(S) URL without credentials, query or fragment');
  }
  return url.href;
}

async function persistentKey(path) {
  if (!path) return SecretKey.generate().toBytes();
  let stored;
  try {
    stored = await readFile(path);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await mkdir(dirname(path), { recursive: true });
    const key = Buffer.from(SecretKey.generate().toBytes());
    const staging = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(staging, key, { flag: 'wx', mode: 0o600, flush: true });
    try {
      // A hard link publishes the finished identity without replacing another process's key.
      await link(staging, path);
      stored = key;
    } catch (publishError) {
      if (publishError.code !== 'EEXIST') throw publishError;
      stored = await readFile(path);
    } finally {
      await unlink(staging);
    }
  }
  if (stored.length !== 32) throw new Error('Invalid Iroh identity file; expected exactly 32 bytes');
  return [...stored];
}

function decodeTicket(ticket) {
  if (typeof ticket !== 'string' || ticket.length < 1 || ticket.length > 8_192) {
    throw new Error('Invalid Iroh endpoint ticket');
  }
  try {
    return EndpointTicket.fromString(ticket).endpointAddr();
  } catch {
    throw new Error('Invalid Iroh endpoint ticket');
  }
}

export function ticketPeerId(ticket) {
  return decodeTicket(ticket).id().toString();
}

// Derive both routes from one address snapshot. The relay may go offline
// between two endpoint.addr() calls, even after a successful readiness check.
export function relayTicketFor(ticket) {
  const address = decodeTicket(ticket);
  const url = address.relayUrl();
  return url ? EndpointTicket.fromAddr(new EndpointAddr(address.id(), url, [])).toString() : undefined;
}

export function updatedHostTicket(previous, current, id) {
  if (!current) return previous;
  try {
    const next = decodeTicket(current);
    if (next.id().toString() === id && next.relayUrl()) return current;
  } catch { /* An optional route hint must not invalidate an existing session. */ }
  return previous;
}

async function rememberedSockets(file, defaults) {
  if (!file) return null;
  let saved;
  try {
    saved = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
  try {
    const sockets = JSON.parse(saved);
    if (!Array.isArray(sockets) || sockets.length !== defaults.length) return null;
    const hosts = sockets.map(socketHost);
    if (!defaults.every(value => hosts.includes(socketHost(value)))) return null;
    if (sockets.some(value => Number(value.split(':').at(-1)) === 0)) return null;
    return sockets;
  } catch {
    return null;
  }
}

async function saveSockets(file, sockets) {
  const staged = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    await writeFile(staged, JSON.stringify(sockets), { flag: 'wx', mode: 0o600 });
    await rename(staged, file);
  } finally {
    await unlink(staged).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

class IrohDuplex extends Duplex {
  constructor({ send, recv }, captureStats, closeLegacy) {
    super({ allowHalfOpen: true });
    this.send = send;
    this.recv = recv;
    this.captureStats = captureStats;
    this.closeLegacy = closeLegacy;
    // Callers may attach their own error handlers after receiving an accepted stream.
    this.on('error', () => {});
  }

  _read(size) {
    this.recv.read(Math.max(1, Math.min(size, chunkLimit))).then(bytes => {
      if (this.destroyed) return;
      this.captureStats();
      this.push(bytes.length ? Buffer.from(bytes) : null);
    }, err => this.destroy(err));
  }

  async writeChunks(chunk) {
    for (let offset = 0; offset < chunk.length; offset += chunkLimit) {
      await this.send.writeAll([...chunk.subarray(offset, offset + chunkLimit)]);
    }
    this.captureStats();
  }

  _write(chunk, _encoding, callback) {
    this.writeChunks(chunk).then(() => callback(), callback);
  }

  _final(callback) {
    this.send.finish().then(() => callback(), callback);
  }

  _destroy(err, callback) {
    const complete = this.writableFinished && this.readableEnded;
    if (this.closeLegacy) {
      if (complete) void this.send.stopped().then(this.closeLegacy, this.closeLegacy);
      else this.closeLegacy();
    } else if (!complete) stopStream(this, !this.writableFinished, !this.readableEnded);
    callback(err);
  }
}

export async function openTransport({ identityFile, relayUrl, bindAddress, advertiseAddress, persistPort, onStream, waitForRelayOnBind = true } = {}) {
  const automatic = relayUrl === defaultRelay;
  const relay = automatic ? null : relayAddress(relayUrl);
  const mode = automatic ? RelayMode.defaultMode()
    : relay ? RelayMode.customFromUrls([relay]) : RelayMode.disabled();
  const relayMap = mode.relayMap();
  const family = bindAddress ? isIP(socketHost(bindAddress)) : 0;
  if (advertiseAddress && (['0.0.0.0', '::'].includes(socketHost(advertiseAddress)) || Number(advertiseAddress.split(':').at(-1)) === 0)) {
    throw new Error('Iroh advertised address must identify a reachable IP and port');
  }
  const sockets = [
    family === 4 ? bindAddress : automatic && !bindAddress ? '0.0.0.0:0' : '127.0.0.1:0',
    family === 6 ? bindAddress : automatic && !bindAddress ? '[::]:0' : '[::1]:0',
  ];
  const portFile = persistPort && identityFile && !bindAddress ? identityFile + '.listeners' : null;
  const previous = await rememberedSockets(portFile, sockets);
  const secret = await persistentKey(identityFile);
  function bind(addresses) {
    const builder = Endpoint.builder();
    if (automatic) builder.applyN0();
    else builder.applyMinimal();
    builder.secretKey(secret);
    for (const address of addresses) builder.bindAddr(address);
    builder.alpns(onStream ? [multiplexAlpn, legacyAlpn] : []);
    builder.relayMode(mode);
    return builder.bind();
  }
  async function bindWithHistory() {
    if (!previous) return bind(sockets);
    try {
      return await bind(previous);
    } catch (error) {
      if (process.platform === 'win32' && /os error 10048/.test(error.message)) {
        // Iroh 1.2 can retain a closed UDP socket until its unreachable JS handle is collected.
        queryObjects(IrohDuplex);
      }
      await wait(250);
    }
    try {
      return await bind(previous);
    } catch (error) {
      console.warn('Neral Iroh could not reuse its saved UDP listeners. Retrying with new ports:', error.message);
      return bind(sockets);
    }
  }
  let endpoint = await bindWithHistory();
  const boundSockets = endpoint.boundSockets();
  if (!automatic && !bindAddress && (boundSockets.length === 0 ||
      !boundSockets.every(address => ['127.0.0.1', '::1'].includes(socketHost(address))))) {
    await endpoint.close();
    throw new Error('Default Iroh endpoint must bind only to loopback');
  }
  if (portFile) {
    try {
      await saveSockets(portFile, boundSockets);
    } catch (error) {
      await endpoint.close();
      throw error;
    }
  }

  const id = endpoint.id().toString();
  const connections = new Set();
  const accepting = new Set();
  const receiving = new Set();
  const outgoing = new Map();
  const legacyPeers = new Map();
  let closed = false;
  let closing;

  function track(connection, onClose = () => {}) {
    if (closed) {
      connection.close(0n, []);
      throw new Error('Iroh endpoint is closed');
    }
    connections.add(connection);
    const forget = () => {
      connections.delete(connection);
      onClose();
    };
    void connection.closed().then(forget, forget);
    return connection;
  }

  function channel(connection, stream, arrival = 'unknown', closeLegacy) {
    const observations = new Map();
    let path = arrival;
    const captureStats = () => {
      for (const current of connection.paths()) {
        observations.set(current.id, current);
        if (current.isSelected) path = current.isRelay ? 'relay' : current.isIp ? 'direct' : 'unknown';
      }
    };
    captureStats();
    return {
      stream: new IrohDuplex(stream, captureStats, closeLegacy),
      peerId: connection.remoteId().toString(),
      path: () => { captureStats(); return path; },
      stats: () => {
        // Native UDP counters measure the QUIC connection, including its other streams.
        captureStats();
        const stats = { directRxBytes: 0, relayRxBytes: 0 };
        for (const seen of observations.values()) {
          if (seen.isRelay) stats.relayRxBytes += seen.stats.udpRxBytes;
          else if (seen.isIp) stats.directRxBytes += seen.stats.udpRxBytes;
        }
        return stats;
      },
    };
  }

  async function waitRelay(timeoutMs = relayTimeout) {
    if (closed || !(automatic || relay)) return false;
    const deadline = performance.now() + timeoutMs;
    while (!closed) {
      if (endpoint.addr().relayUrl()) return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      // The native online() wait cannot be cancelled when a relay stays offline.
      await wait(Math.min(100, remaining));
    }
    return false;
  }

  async function timedConnection(attempt, timeoutMs) {
    try {
      return await withDeadline(attempt, timeoutMs, 'Iroh connection');
    } catch (err) {
      // The native pending handshake cannot be cancelled. Close a late connection.
      void attempt.then(connection => connection.close(0n, []), () => {});
      throw err;
    }
  }

  async function receive(connection, arrival) {
    try {
      let first = true;
      while (!closed) {
        const pending = connection.acceptBi();
        const accepted = await (first ? withDeadline(pending, handshakeTimeout, 'Iroh incoming stream') : pending);
        if (closed) break;
        first = false;
        const link = channel(connection, accepted, arrival);
        void Promise.resolve().then(() => onStream(link)).catch(error => link.stream.destroy(error));
      }
    } catch {
      if (!connection.closeReason()) connection.close(0n, []);
    }
  }

  async function accept(incoming) {
    const { kind } = await incoming.remoteAddr();
    const connection = track(await timedConnection((await incoming.accept()).connect(), handshakeTimeout));
    const arrival = kind === 'ip' ? 'direct' : kind === 'relay' ? 'relay' : 'unknown';
    const pending = receive(connection, arrival);
    receiving.add(pending);
    void pending.then(() => receiving.delete(pending));
  }

  async function listen() {
    while (!closed) {
      const incoming = await endpoint.acceptNext();
      if (!incoming) return;
      if (accepting.size >= 32 || connections.size >= 64) {
        await incoming.refuse();
        continue;
      }
      const pending = accept(incoming).catch(() => {});
      accepting.add(pending);
      void pending.then(() => accepting.delete(pending));
    }
  }

  const listener = onStream ? listen() : Promise.resolve();
  // Observe failure now; close() still awaits the original listener and surfaces it.
  void listener.catch(() => {});
  if (onStream && waitForRelayOnBind && (automatic || relay) && !await waitRelay()) {
    console.warn('Neral Iroh relay is not ready; direct connections remain available while Iroh reconnects.');
  }

  async function connect(address, targetId, discover, timeoutMs, alpn, onClose) {
    if (closed) throw new Error('Iroh endpoint is closed');
    const until = performance.now() + timeoutMs;
    let connection;
    try {
      const firstBudget = discover ? Math.min(relayTimeout, Math.max(1, timeoutMs / 2)) : timeoutMs;
      connection = await timedConnection(endpoint.connect(address, alpn), firstBudget);
    } catch (error) {
      const remaining = until - performance.now();
      if (!discover || closed || remaining <= 0 || unsupportedAlpn.test(error.message)) throw error;
      connection = await timedConnection(endpoint.connect(new EndpointAddr(address.id(), undefined, []), alpn), remaining);
    }
    if (connection.remoteId().toString() !== targetId) {
      connection.close(0n, []);
      throw new Error('Iroh peer identity mismatch');
    }
    return track(connection, onClose);
  }

  function getConnection(key, address, targetId, discover, timeoutMs) {
    const existing = outgoing.get(key);
    if (existing && !existing.connection?.closeReason()) return existing;
    const entry = {};
    const forget = () => { if (outgoing.get(key) === entry) outgoing.delete(key); };
    entry.ready = connect(address, targetId, discover, timeoutMs, multiplexAlpn, forget)
      .then(connection => (entry.connection = connection));
    outgoing.set(key, entry);
    void entry.ready.catch(forget);
    return entry;
  }

  return {
    id,
    waitRelay,
    isClosed: () => closed || endpoint.isClosed(),
    status() {
      if (closed) return { state: 'offline' };
      if (endpoint.addr().relayUrl()) return { state: 'relay_configured' };
      return { state: 'direct', ...(automatic || relay ? { reason: 'relay_unavailable' } : {}) };
    },
    ticket({ relayOnly = false } = {}) {
      if (closed) throw new Error('Iroh endpoint is closed');
      const address = endpoint.addr();
      const homeRelay = address.relayUrl();
      if (relayOnly && !homeRelay) throw new Error('Iroh relay unavailable for relay-only ticket');
      const direct = new Set(address.directAddresses());
      if (automatic && !bindAddress) {
        for (const socket of boundSockets) {
          const loopback = isIP(socketHost(socket)) === 6 ? '[::1]' : '127.0.0.1';
          direct.add(loopback + ':' + socket.split(':').at(-1));
        }
      }
      if (advertiseAddress) direct.add(advertiseAddress);
      return EndpointTicket.fromAddr(new EndpointAddr(endpoint.id(), homeRelay,
        relayOnly ? [] : [...direct])).toString();
    },
    async dial(ticket, { expectedId, timeoutMs = handshakeTimeout, signal } = {}) {
      if (closed) throw new Error('Iroh endpoint is closed');
      signal?.throwIfAborted();
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
        throw new Error('Iroh timeout must be an integer between 1 and 120000 milliseconds');
      }
      let address = decodeTicket(ticket);
      const targetId = address.id().toString();
      if (expectedId !== undefined && targetId !== expectedId) throw new Error('Iroh host identity mismatch');
      const originalRelay = address.relayUrl();
      let homeRelay = originalRelay;
      const direct = address.directAddresses();
      if (homeRelay && !relayMap.contains(relayAddress(homeRelay))) {
        if (direct.length === 0) throw new Error('Iroh ticket uses an unconfigured relay');
        homeRelay = null;
        address = new EndpointAddr(address.id(), undefined, direct);
      }
      // Reuse only after validating the ticket, and keep relay-only and direct routes separate.
      const key = JSON.stringify([targetId, Boolean(homeRelay), Boolean(direct.length)]);
      const deadline = performance.now() + timeoutMs;
      const remaining = () => Math.max(1, deadline - performance.now());
      // A cold invite can contain only yesterday's IPs. Discover by the same
      // pinned identity even when the host did not yet have a relay at issue.
      const discover = automatic && (Boolean(homeRelay) ||
        (expectedId === targetId && direct.length > 0 && !originalRelay));
      for (let attempt = 0; ; attempt += 1) {
        let entry;
        let connection;
        let legacy = legacyPeers.get(key) > performance.now();
        if (!legacy) {
          legacyPeers.delete(key);
          entry = getConnection(key, address, targetId, discover, remaining());
          try {
            connection = await withDeadline(entry.ready, remaining(), 'Iroh connection', signal);
          } catch (error) {
            if (signal?.aborted || !unsupportedAlpn.test(error.message)) throw error;
            legacy = true;
            if (legacyPeers.size >= 64) legacyPeers.delete(legacyPeers.keys().next().value);
            legacyPeers.set(key, performance.now() + 60_000);
          }
        }
        const closeLegacy = () => connection.close(0n, []);
        if (legacy) {
          const pending = connect(address, targetId, discover, remaining(), legacyAlpn);
          try {
            connection = await withDeadline(pending, remaining(), 'Iroh legacy connection', signal);
          } catch (error) {
            void pending.then(late => late.close(0n, []), () => {});
            throw error;
          }
        }
        let stream;
        const pending = Promise.resolve().then(() => connection.openBi());
        try {
          stream = await withDeadline(pending, remaining(), 'Iroh outgoing stream', signal);
        } catch (error) {
          void pending.then(stopStream, () => {});
          if (legacy) closeLegacy();
          if (attempt || !connection.closeReason() || closed || signal?.aborted || performance.now() >= deadline) throw error;
          if (outgoing.get(key) === entry) outgoing.delete(key);
          continue;
        }
        const link = channel(connection, stream, 'unknown', legacy ? closeLegacy : undefined);
        if (signal) addAbortSignal(signal, link.stream);
        return link;
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        for (const connection of connections) connection.close(0n, []);
        try {
          await endpoint.close();
          await listener;
          await Promise.all([...accepting, ...receiving]);
        } finally {
          endpoint = null;
          connections.clear();
          outgoing.clear();
          legacyPeers.clear();
        }
      })();
      return closing;
    },
  };
}
