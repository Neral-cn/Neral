import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openTransport } from '../net/transport.mjs';
import { downloadSeed, inspectTorrent, serveSeed } from './torrent.mjs';
import { ProtocolError, readHeader, sendFailure, writeHeader } from '../net/protocol.mjs';

const seedFile = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.bin$/;
const transferDirectory = /^\.neral-transfer-[a-zA-Z0-9]{6}$/;

async function verify(path, record) {
  const stats = await lstat(path).catch(() => null);
  if (!stats?.isFile() || stats.size !== record.length) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === record.sha256;
}

function torrentMetadata(record) {
  const torrent = Buffer.from(record.torrent, 'base64');
  const metadata = inspectTorrent(torrent);
  if (metadata.infoHash !== record.infoHash || metadata.length !== record.length) {
    throw new ProtocolError('FILE_VERSION_METADATA_CONFLICT');
  }
  return { ...metadata, torrent, sha256: record.sha256 };
}

export async function startEnterpriseSeeder({ directory, capacity, relayUrl, bindAddress, advertiseAddress, wanted, tracker }) {
  const active = new Map();
  const statuses = new Map();
  const retryAt = new Map();
  let closed = false;
  let task;
  let outgoing;
  let nextJob;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await access(directory, constants.W_OK);
  const pathFor = id => join(directory, `${id}.bin`);
  const firstWanted = new Set(wanted().map(record => record.versionId));
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const match = seedFile.exec(entry.name);
    if (match && !firstWanted.has(match[1])) await rm(join(directory, entry.name), { force: true });
    if (entry.isDirectory() && transferDirectory.test(entry.name)) {
      const scratch = join(directory, entry.name);
      const contents = await readdir(scratch);
      if (contents.every(name => name === 'payload')) {
        await rm(join(scratch, 'payload'), { force: true });
        await rmdir(scratch);
      }
    }
  }

  const transport = await openTransport({
    identityFile: join(directory, '.iroh-key'),
    relayUrl,
    bindAddress,
    advertiseAddress,
    async onStream({ stream, peerId }) {
      let granted = false;
      let selected;
      let timer;
      try {
        const header = await readHeader(stream);
        if (header.op !== 'peer') throw new ProtocolError('PEER_ACCESS_DENIED');
        selected = [...active.values()].find(({ record }) =>
          record.projectId === header.projectId && record.infoHash === header.infoHash && isWanted(record));
        if (!selected) throw new ProtocolError('PEER_ACCESS_DENIED');
        const transfer = { ...header, downloader: peerId };
        const { lease, leaseMs } = tracker.acceptGrant(transfer, transport.id);
        selected.streams.add(stream);
        timer = setInterval(() => {
          try {
            tracker.renewLease({ ...transfer, lease }, transport.id);
          } catch (error) {
            stream.destroy(error);
          }
        }, Math.floor(leaseMs / 3)).unref();
        await writeHeader(stream, { ok: true });
        granted = true;
        await serveSeed(stream, selected.path, selected.metadata);
      } catch (error) {
        if (granted) stream.destroy(error);
        else await sendFailure(stream, error);
      } finally {
        clearInterval(timer);
        selected?.streams.delete(stream);
      }
    },
  });

  function isWanted(record) {
    return !closed && wanted().some(entry => entry.versionId === record.versionId);
  }

  function allowed(projectId, infoHash) {
    return !closed && wanted().some(record => record.projectId === projectId && record.infoHash === infoHash);
  }

  function advertise() {
    if (closed || !active.size) return;
    const ticket = transport.ticket();
    for (const { record } of active.values()) {
      if (isWanted(record)) tracker.advertise(record, transport.id, ticket);
    }
  }

  async function fetchCopy(record, metadata, path) {
    let diskUsage = 0;
    for (const filename of await readdir(directory)) {
      if (!seedFile.test(filename)) continue;
      const stats = await lstat(join(directory, filename)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (stats?.isFile()) diskUsage += stats.size;
    }
    if (diskUsage + record.length > capacity) throw new ProtocolError('SEED_QUOTA_EXCEEDED');
    if (!isWanted(record)) return;
    const lookup = tracker.findSeed(record.projectId, record.infoHash, transport.id);
    if (lookup.sha256 !== record.sha256) throw new ProtocolError('FILE_HASH_CONFLICT');
    const link = await transport.dial(lookup.source.ticket, { expectedId: lookup.source.peerId });
    outgoing = { record, stream: link.stream };
    try {
      if (!isWanted(record)) return;
      await writeHeader(link.stream, {
        op: 'peer', projectId: record.projectId, infoHash: record.infoHash, grant: lookup.grant,
      });
      const acknowledgement = await readHeader(link.stream);
      if (!acknowledgement.ok) throw new ProtocolError(acknowledgement.code ?? 'PEER_ACCESS_DENIED');
      await downloadSeed(link.stream, metadata, path);
    } finally {
      if (!link.stream.destroyed) link.stream.end();
      outgoing = undefined;
    }
  }

  async function prepare(record) {
    const path = pathFor(record.versionId);
    const metadata = torrentMetadata(record);
    if (!(await verify(path, record))) {
      await rm(path, { force: true });
      if (!isWanted(record)) return;
      await fetchCopy(record, metadata, path);
    }
    if (!isWanted(record)) return;
    active.set(record.versionId, { record, metadata, path, streams: new Set() });
    advertise();
  }

  function reconcile() {
    if (closed) return;
    const desired = wanted();
    const ids = new Set(desired.map(record => record.versionId));
    if (outgoing && !ids.has(outgoing.record.versionId)) outgoing.stream.destroy();
    for (const [id, seed] of active) {
      if (ids.has(id)) continue;
      active.delete(id);
      if (![...active.values()].some(({ record }) =>
        record.projectId === seed.record.projectId && record.infoHash === seed.record.infoHash && ids.has(record.versionId))) {
        tracker.unpublish(seed.record.projectId, seed.record.infoHash, transport.id);
      }
      for (const stream of seed.streams) stream.destroy();
    }
    for (const [id, status] of statuses) {
      if (ids.has(id) || nextJob === id || status === 'deleting') continue;
      retryAt.delete(id);
      statuses.set(id, 'deleting');
      void rm(pathFor(id), { force: true })
        .then(() => statuses.delete(id))
        .catch(() => statuses.set(id, 'error'));
    }
    try {
      advertise();
    } catch {
      // The relay may be registering this endpoint. The next tick re-announces.
    }
    if (task) return;
    const record = desired.find(entry => !active.has(entry.versionId) &&
      statuses.get(entry.versionId) !== 'deleting' && (retryAt.get(entry.versionId) ?? 0) <= Date.now());
    if (!record) return;
    nextJob = record.versionId;
    statuses.set(nextJob, 'warming');
    task = prepare(record)
      .catch(error => {
        statuses.set(record.versionId, error.code === 'WAITING_FOR_SEED' ? 'waiting' : 'error');
        retryAt.set(record.versionId, Date.now() + 3000);
      })
      .finally(() => {
        task = undefined;
        nextJob = undefined;
      });
  }

  const tick = setInterval(reconcile, 1000).unref();
  return {
    allowed,
    serving(projectId, infoHash) {
      return [...active.values()].some(({ record }) =>
        record.projectId === projectId && record.infoHash === infoHash && isWanted(record));
    },
    status(record) {
      if (!isWanted(record)) return 'off';
      if (active.has(record.versionId)) return 'active';
      return statuses.get(record.versionId) === 'deleting' ? 'waiting' : statuses.get(record.versionId) ?? 'warming';
    },
    async close() {
      closed = true;
      clearInterval(tick);
      if (outgoing) outgoing.stream.destroy();
      for (const seed of active.values()) {
        for (const stream of seed.streams) stream.destroy();
      }
      await transport.close();
      await task;
    },
  };
}
