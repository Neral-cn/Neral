import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { openTransport, updatedHostTicket } from './transport.mjs';
import { createSeed, downloadSeed, inspectTorrent, referenceHash, serveSeed, verifySeedFile } from '../torrent/torrent.mjs';
import { ProtocolError, readHeader, request, sendFailure, writeHeader } from './protocol.mjs';
import { trackerAddress } from './project-host.mjs';

async function seedStamp(filePath) {
  const file = await stat(filePath, { bigint: true });
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

async function assertSeedUnchanged(seed) {
  if (await seedStamp(seed.path).catch(() => null) !== seed.stamp) {
    throw new ProtocolError('SOURCE_FILE_CHANGED');
  }
}

function selectedTicket(invitation, relayOnly) {
  const ticket = relayOnly ? invitation.relayTicket : invitation.hostTicket;
  if (typeof ticket !== 'string' || !ticket.length) {
    throw new ProtocolError(relayOnly ? 'RELAY_UNAVAILABLE' : 'INVALID_INVITATION');
  }
  return ticket;
}

function inviteTicket(invitation, relayOnly) {
  if (invitation?.format !== 'neral-m01-invite-v1' || typeof invitation.hostId !== 'string' ||
      typeof invitation.projectId !== 'string' || typeof invitation.invite !== 'string' ||
      !Number.isSafeInteger(invitation.expiresAt)) {
    throw new ProtocolError('INVITE_INVALID');
  }
  if (invitation.expiresAt <= Date.now()) throw new ProtocolError('INVITE_EXPIRED');
  return selectedTicket(invitation, relayOnly);
}

async function redeem(transport, invitation, hostTicket, { relayOnly = false, profile }) {
  const result = await request(transport, hostTicket, {
    op: 'join',
    projectId: invitation.projectId,
    invite: invitation.invite,
    name: profile?.name,
    alias: profile?.alias,
    role: profile?.role,
  }, invitation.hostId);
  if (result.project?.id !== invitation.projectId || typeof result.memberId !== 'string' || typeof result.token !== 'string') {
    throw new ProtocolError('INVALID_MEMBER_STATE');
  }
  return {
    format: 'neral-m01-member-v1',
    peerId: transport.id,
    projectId: result.project.id,
    projectName: result.project.name,
    memberId: result.memberId,
    token: result.token,
    hostId: invitation.hostId,
    hostTicket: relayOnly ? hostTicket : updatedHostTicket(hostTicket, result.hostTicket, invitation.hostId),
    relayOnly,
    ...(invitation.relayUrl ? { relayUrl: invitation.relayUrl } : {}),
  };
}

export async function joinProject(invitation, options) {
  const hostTicket = inviteTicket(invitation, options.relayOnly);
  const transport = await openTransport({ identityFile: options.identityFile, relayUrl: invitation.relayUrl, bindAddress: options.bindAddress });
  try {
    return await redeem(transport, invitation, hostTicket, options);
  } finally {
    await transport.close();
  }
}

export async function joinMember(invitation, options) {
  const hostTicket = inviteTicket(invitation, options.relayOnly);
  return startMember(invitation.relayUrl, options, transport => redeem(transport, invitation, hostTicket, options));
}

export async function openMember(state, options) {
  if (state?.format !== 'neral-m01-member-v1' || typeof state.token !== 'string') {
    throw new ProtocolError('INVALID_MEMBER_STATE');
  }
  return (await startMember(state.relayUrl, options, () => state)).member;
}

async function startMember(relayUrl, { identityFile, bindAddress, multiSeed = false }, resolveState) {
  const seeds = new Map();
  let state;
  let opening = false;
  let closing;

  const transport = await openTransport({
    identityFile,
    bindAddress,
    relayUrl,
    waitForRelayOnBind: false,
    async onStream({ stream, peerId }) {
      stream.on('error', () => {});
      let granted = false;
      let leaseTimer;
      let leaseDeadline;
      let seed;
      try {
        const header = await readHeader(stream);
        seed = seeds.get(header.infoHash);
        if (header.op !== 'peer' || !seed || seed.stopping || header.projectId !== state?.projectId) {
          throw new ProtocolError('PEER_ACCESS_DENIED');
        }
        seed.serving.add(stream);
        await assertSeedUnchanged(seed);
        const permission = await onHost('grant', {
          grant: header.grant,
          infoHash: header.infoHash,
          downloader: peerId,
        });
        if (permission.lease) {
          const { lease, leaseMs } = permission;
          const expire = () => stream.destroy(new ProtocolError('PEER_ACCESS_DENIED'));
          let checking = false;
          leaseDeadline = setTimeout(expire, leaseMs).unref();
          leaseTimer = setInterval(async () => {
            if (checking || stream.destroyed) return;
            checking = true;
            try {
              await onHost('lease', { lease, infoHash: header.infoHash, downloader: peerId });
              if (!stream.destroyed) leaseDeadline.refresh();
            } catch {
              expire();
            } finally {
              checking = false;
            }
          }, Math.max(200, Math.floor(leaseMs / 2))).unref();
        }
        await writeHeader(stream, { ok: true });
        granted = true;
        await serveSeed(stream, seed.path, seed.metadata);
      } catch (error) {
        if (granted) stream.destroy(error);
        else await sendFailure(stream, error);
      } finally {
        clearInterval(leaseTimer);
        clearTimeout(leaseDeadline);
        seed?.serving.delete(stream);
      }
    },
  });
  try {
    state = await resolveState(transport);
    if (transport.id !== state.peerId) throw new ProtocolError('DEVICE_ID_CHANGED');
  } catch (error) {
    await transport.close();
    throw error;
  }

  function onHost(op, fields = {}, signal) {
    return request(transport, state.hostTicket, {
      ...fields,
      op,
      projectId: state.projectId,
      token: state.token,
    }, state.hostId, { signal });
  }

  async function openHostFile(op, versionId, signal) {
    const link = await transport.dial(state.hostTicket, { expectedId: state.hostId, signal });
    link.stream.on('error', () => {});
    try {
      await writeHeader(link.stream, { op, projectId: state.projectId, versionId, token: state.token });
      const response = await readHeader(link.stream);
      if (!response.ok) throw new ProtocolError(response.code ?? 'HOST_FILE_UNAVAILABLE', response.code, response);
      return { link, response };
    } catch (error) {
      link.stream.end();
      link.stream.resume();
      throw error;
    }
  }

  async function downloadVersion(versionId, outputPath, options = {}) {
    let hosted;
    try { hosted = await openHostFile('host_file_get', versionId, options.signal); }
    catch (error) {
      if (error.code === 'HOST_FILE_UNAVAILABLE' || error.code === 'UNSUPPORTED_REQUEST') {
        return download({ versionId }, outputPath, options);
      }
      throw error;
    }
    const { link, response } = hosted;
    try {
      const torrent = Buffer.from(response.torrent, 'base64');
      const data = inspectTorrent(torrent);
      if (data.announce !== trackerAddress(state.hostId, state.projectId)) throw new ProtocolError('WRONG_TRACKER_RESULT');
      return { ...await downloadSeed(link.stream, { ...data, torrent, sha256: response.sha256 }, outputPath, options), source: 'host', peerPath: link.path() };
    } finally {
      if (!link.stream.destroyed) link.stream.end();
    }
  }

  async function announceSeed(seed, version) {
    await transport.waitRelay();
    await assertSeedUnchanged(seed);
    while (seed.publishing) await seed.publishing.catch(() => {});
    if (seed.stopping || seeds.get(seed.metadata.infoHash) !== seed) throw new ProtocolError('SEED_STOPPED');
    const publishing = onHost('publish', {
      torrent: seed.metadata.torrent.toString('base64'),
      sha256: seed.metadata.sha256,
      peerTicket: transport.ticket({ relayOnly: state.relayOnly }),
      ...(version ? { version } : {}),
    });
    seed.publishing = publishing;
    try {
      return await publishing;
    } finally {
      if (seed.publishing === publishing) seed.publishing = undefined;
    }
  }

  function stopSeed(seed) {
    const { infoHash } = seed.metadata;
    if (seeds.get(infoHash) !== seed) return;
    seed.stopping ??= (async () => {
      clearInterval(seed.timer);
      for (const stream of seed.serving) stream.destroy(new ProtocolError('SEED_STOPPED'));
      if (seed.publishing) await Promise.race([seed.publishing.catch(() => {}), delay(1200, undefined, { ref: false })]);
      await onHost('unpublish', { infoHash }, AbortSignal.timeout(1200)).catch(() => {});
    })().finally(() => seeds.delete(infoHash));
    return seed.stopping;
  }

  async function download(fields, outputPath, options = {}) {
    const { signal } = options;
    const lookup = await onHost('announce', fields, signal);
    const infoHash = fields.infoHash ?? lookup.infoHash;
    const torrent = Buffer.from(lookup.torrent, 'base64');
    const metadata = inspectTorrent(torrent);
    if (metadata.infoHash !== infoHash || metadata.announce !== trackerAddress(state.hostId, state.projectId)) {
      throw new ProtocolError('WRONG_TRACKER_RESULT');
    }
    const link = await transport.dial(lookup.source.ticket, { expectedId: lookup.source.peerId, signal });
    link.stream.on('error', () => {});
    try {
      await writeHeader(link.stream, {
        op: 'peer',
        projectId: state.projectId,
        infoHash,
        grant: lookup.grant,
      });
      const grant = await readHeader(link.stream);
      if (!grant.ok) throw new ProtocolError(grant.code ?? 'PEER_ACCESS_DENIED');
      const result = await downloadSeed(link.stream, { ...metadata, torrent, sha256: lookup.sha256 }, outputPath, options);
      return {
        ...result,
        infoHash,
        trackerPath: lookup.path,
        peerPath: link.path(),
        ...(link.stats ? { trackerStats: lookup.stats, peerStats: link.stats() } : {}),
      };
    } finally {
      if (!link.stream.destroyed) link.stream.end();
    }
  }

  async function seedPath(infoHash, sha256) {
    const seed = seeds.get(infoHash);
    if (!seed || seed.stopping || (sha256 && seed.metadata.sha256 !== sha256)) return null;
    try {
      await assertSeedUnchanged(seed);
      return !seed.stopping && seeds.get(infoHash) === seed ? seed.path : null;
    } catch {
      await stopSeed(seed);
      return null;
    }
  }

  const member = {
    id: transport.id,
    isClosed: () => Boolean(closing) || transport.isClosed(),
    project: () => onHost('project'),
    files: (cursor, { signal } = {}) => onHost('files', cursor ? { cursor } : {}, signal),
    command: async (operation, input, key, { signal } = {}) => (await onHost('command', { operation, input, key }, signal)).result,
    seedPath,
    hasSeed: async infoHash => Boolean(await seedPath(infoHash)),
    async seed(filePath, onRenewalError = () => {}, version, { torrent } = {}) {
      if (closing) throw new ProtocolError('SEED_STOPPED');
      if (!multiSeed && (opening || seeds.size)) throw new ProtocolError('SEED_ALREADY_OPEN');
      opening = true;
      try {
        const announce = trackerAddress(state.hostId, state.projectId);
        const stamp = await seedStamp(filePath);
        const metadata = torrent ? await verifySeedFile(torrent, filePath, { announce }) : await createSeed(filePath, { announce });
        const { infoHash } = metadata;
        let existing = seeds.get(infoHash);
        while (existing?.stopping) {
          await existing.stopping;
          existing = seeds.get(infoHash);
        }
        if (closing) throw new ProtocolError('SEED_STOPPED');
        if (existing) {
          await existing.ready;
          if (existing.metadata.sha256 !== metadata.sha256) throw new ProtocolError('FILE_HASH_CONFLICT');
          return { ...metadata, ...await announceSeed(existing, version) };
        }
        const seed = { path: filePath, metadata, stamp, serving: new Set() };
        seeds.set(infoHash, seed);
        seed.ready = announceSeed(seed, version);
        let result;
        try {
          result = await seed.ready;
        } catch (error) {
          if (!seed.stopping && seeds.get(infoHash) === seed) seeds.delete(infoHash);
          throw error;
        }
        if (closing || seed.stopping || seeds.get(infoHash) !== seed) throw new ProtocolError('SEED_STOPPED');
        seed.timer = setInterval(async () => {
          if (seed.renewing) return;
          seed.renewing = true;
          try {
            await announceSeed(seed);
          } catch (error) {
            onRenewalError(error);
            if (['SOURCE_FILE_CHANGED', 'PROJECT_ACCESS_DENIED'].includes(error.code)) await stopSeed(seed);
          } finally {
            seed.renewing = false;
          }
        }, 15_000).unref();
        return { ...metadata, ...result };
      } finally {
        opening = false;
      }
    },
    async storeOnHost(versionId, filePath, metadata) {
      const { link, response } = await openHostFile('host_file_put', versionId);
      try {
        if (response.stored) return;
        await serveSeed(link.stream, filePath, metadata);
      } finally {
        if (!link.stream.destroyed) link.stream.end();
        link.stream.resume();
      }
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if ((await onHost('host_file_status', { versionId })).stored) return;
        await delay(150);
      }
      throw new ProtocolError('HOST_FILE_NOT_COMMITTED');
    },
    async hostFileAvailable(versionId, { signal } = {}) {
      return (await onHost('host_file_status', { versionId }, signal).catch((error) => {
        if (error.code === 'UNSUPPORTED_REQUEST') return {};
        throw error;
      })).stored === true;
    },
    downloadVersion,
    download: (reference, outputPath) => download({ infoHash: referenceHash(reference) }, outputPath),
    close() {
      closing ??= Promise.all([...seeds.values()].map(stopSeed)).finally(() => transport.close());
      return closing;
    },
  };
  return { state, member };
}
