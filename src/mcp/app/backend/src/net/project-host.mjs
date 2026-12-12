import { randomBytes } from 'node:crypto';
import { openTransport, ticketPeerId, relayTicketFor } from './transport.mjs';
import { inspectTorrent, magnetFor } from '../torrent/torrent.mjs';
import { ProtocolError, readHeader, reply, sendFailure } from './protocol.mjs';

const peerLifetime = 45_000;
const grantLifetime = 30_000;
const transferLifetime = 8_000;
const sha256 = /^[a-f0-9]{64}$/;
const infoHash = /^[a-f0-9]{40}$/;
const token = () => randomBytes(32).toString('base64url');
const qualified = (projectId, hash) => JSON.stringify([projectId, hash]);

function publicVersion({ torrent, ...version }) { return version; }

export function trackerAddress(hostId, projectId) {
  return `neral://${hostId}/${encodeURIComponent(projectId)}/announce`;
}

function acceptsPeerTicket(ticket, peerId) {
  try {
    return typeof ticket === 'string' && ticket.length <= 4096 && ticketPeerId(ticket) === peerId;
  } catch {
    return false;
  }
}

export async function startProjectHost({
  identityFile,
  relayUrl,
  bindAddress,
  advertiseAddress,
  redeemInvite,
  previewInvite,
  command,
  authenticate,
  hasActivePeer,
  getProject,
  listVersions = () => [],
  memberIdFor = (_projectId, userId) => userId,
  registerVersion,
  enterprise,
  hostedFiles,
}) {
  // Seed availability and grants are ephemeral. A connected source periodically
  // announces after the host restarts. Invitations and device sessions persist in SQLite.
  const swarms = new Map();
  const grants = new Map();
  const leases = new Map();
  let seeder;

  function prune(map, now) {
    for (const [key, grant] of map) {
      if (grant.expiresAt <= now) map.delete(key);
    }
  }

  function allowed(projectId, hash, entry, asSource = false) {
    return entry.enterprise
      ? (asSource ? seeder?.serving(projectId, hash) : seeder?.allowed(projectId, hash))
      : hasActivePeer(projectId, entry.memberId, entry.peerId);
  }

  function livePeers(projectId, hash) {
    const key = qualified(projectId, hash);
    const swarm = swarms.get(key);
    const now = Date.now();
    for (const entry of swarm?.peers.values() ?? []) {
      if (entry.expiresAt <= now || !allowed(projectId, hash, entry, true)) swarm.peers.delete(entry.peerId);
    }
    if (swarm && !swarm.peers.size) swarms.delete(key);
    return swarm?.peers;
  }

  function versionView(record) {
    const peers = [...(livePeers(record.projectId, record.infoHash)?.values() ?? [])];
    const enterpriseStatus = seeder?.status(record) ?? 'off';
    return {
      ...publicVersion(record),
      memberId: memberIdFor(record.projectId, record.memberId),
      status: peers.length ? 'available' : 'waiting_for_seed',
      memberSeeders: peers.filter(entry => !entry.enterprise).length,
      serverSeed: enterpriseStatus === 'active' && !peers.some(entry => entry.enterprise) ? 'warming' : enterpriseStatus,
    };
  }

  function versionList({ projectId, cursor, limit }) {
    const records = listVersions(projectId);
    const pageSize = limit === undefined ? 50 : Number(limit);
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new ProtocolError('INVALID_FILE_PAGE');
    }
    const index = cursor ? records.findIndex(record => record.versionId === cursor) : -1;
    if (cursor && index < 0) throw new ProtocolError('INVALID_FILE_CURSOR');
    const page = records.slice(index + 1, index + 1 + pageSize);
    return {
      versions: page.map(versionView),
      nextCursor: index + 1 + pageSize < records.length ? page.at(-1).versionId : null,
      enterpriseEnabled: !!seeder,
    };
  }

  function putSeed(projectId, hash, bytes, sha, entry) {
    const key = qualified(projectId, hash);
    let swarm = swarms.get(key);
    if (!swarm) {
      swarm = { torrent: bytes, sha256: sha, peers: new Map() };
      swarms.set(key, swarm);
    }
    swarm.peers.set(entry.peerId, entry);
  }

  function registerSeed(header, peerId, member) {
    if (!acceptsPeerTicket(header.peerTicket, peerId) ||
        typeof header.sha256 !== 'string' || !sha256.test(header.sha256) ||
        typeof header.torrent !== 'string' || header.torrent.length > 320 * 1024 ||
        !/^[a-zA-Z0-9+/]+={0,2}$/.test(header.torrent)) {
      throw new ProtocolError('INVALID_SEED');
    }
    let metadata;
    try {
      metadata = inspectTorrent(Buffer.from(header.torrent, 'base64'));
    } catch {
      throw new ProtocolError('INVALID_TORRENT');
    }
    if (metadata.announce !== trackerAddress(transport.id, header.projectId)) {
      throw new ProtocolError('WRONG_PRIVATE_TRACKER');
    }
    const key = qualified(header.projectId, metadata.infoHash);
    livePeers(header.projectId, metadata.infoHash);
    const swarm = swarms.get(key);
    const known = listVersions(header.projectId).find(record => record.infoHash === metadata.infoHash);
    if ((swarm && swarm.sha256 !== header.sha256) || (known && known.sha256 !== header.sha256)) {
      throw new ProtocolError('FILE_HASH_CONFLICT');
    }
    const version = header.version === undefined ? null
      : registerVersion?.(header, member, metadata) ?? null;
    putSeed(header.projectId, metadata.infoHash, header.torrent, header.sha256, {
      peerId,
      memberId: member.id,
      ticket: header.peerTicket,
      expiresAt: Date.now() + peerLifetime,
    });
    return {
      infoHash: metadata.infoHash,
      magnet: magnetFor(metadata),
      leaseMs: peerLifetime,
      ...(version ? { version: versionView(version) } : {}),
    };
  }

  function findSeed(header, peerId, member) {
    let hash = header.infoHash;
    if (header.versionId !== undefined) {
      const record = listVersions(header.projectId).find(version => version.versionId === header.versionId);
      if (!record) throw new ProtocolError('FILE_VERSION_NOT_FOUND');
      if (hash && hash !== record.infoHash) throw new ProtocolError('INVALID_INFO_HASH');
      hash = record.infoHash;
    }
    if (typeof hash !== 'string' || !infoHash.test(hash)) {
      throw new ProtocolError('INVALID_INFO_HASH');
    }
    const swarm = swarms.get(qualified(header.projectId, hash));
    const now = Date.now();
    const source = [...(livePeers(header.projectId, hash)?.values() ?? [])].find(entry => entry.peerId !== peerId);
    if (!source) throw new ProtocolError('WAITING_FOR_SEED');
    prune(grants, now);
    if (grants.size >= 4096) throw new ProtocolError('TRACKER_BUSY');
    const grant = token();
    grants.set(grant, {
      projectId: header.projectId,
      infoHash: hash,
      downloader: { memberId: member.id, peerId, enterprise: member.enterprise },
      source: source.peerId,
      expiresAt: now + grantLifetime,
    });
    return {
      torrent: swarm.torrent,
      sha256: swarm.sha256,
      infoHash: hash,
      source: { peerId: source.peerId, ticket: source.ticket },
      grant,
    };
  }

  function validTransfer(grant, header, sourcePeerId) {
    return grant && grant.expiresAt > Date.now() && grant.projectId === header.projectId &&
      grant.infoHash === header.infoHash && grant.source === sourcePeerId &&
      grant.downloader.peerId === header.downloader &&
      livePeers(grant.projectId, grant.infoHash)?.has(sourcePeerId) &&
      allowed(grant.projectId, grant.infoHash, grant.downloader);
  }

  function acceptGrant(header, sourcePeerId) {
    const grant = grants.get(header.grant);
    if (!validTransfer(grant, header, sourcePeerId)) {
      throw new ProtocolError('PEER_ACCESS_DENIED');
    }
    grants.delete(header.grant);
    const now = Date.now();
    prune(leases, now);
    if (leases.size >= 4096) throw new ProtocolError('TRACKER_BUSY');
    const lease = token();
    leases.set(lease, { ...grant, expiresAt: now + transferLifetime });
    return { lease, leaseMs: transferLifetime };
  }

  function renewLease(header, sourcePeerId) {
    const lease = leases.get(header.lease);
    if (!validTransfer(lease, header, sourcePeerId)) throw new ProtocolError('PEER_ACCESS_DENIED');
    lease.expiresAt = Date.now() + transferLifetime;
    return { leaseMs: transferLifetime };
  }

  function unpublish(projectId, hash, peerId) {
    swarms.get(qualified(projectId, hash))?.peers.delete(peerId);
    return { unpublished: true };
  }

  function revokeMember(projectId, memberId) {
    for (const [key, swarm] of swarms) {
      if (JSON.parse(key)[0] !== projectId) continue;
      for (const entry of swarm.peers.values()) {
        if (entry.memberId === memberId) swarm.peers.delete(entry.peerId);
      }
    }
    for (const map of [grants, leases]) {
      for (const [key, entry] of map) {
        if (entry.projectId === projectId && entry.downloader.memberId === memberId) map.delete(key);
      }
    }
  }

  async function handle(header, peerId) {
    if (header.op === 'join') {
      const result = await redeemInvite(header, peerId);
      return { ...result, hostTicket: transport.ticket() };
    }
    if (header.op === 'preview_invite' && previewInvite) return { result: previewInvite(header) };
    const member = authenticate(header, peerId);
    if (!member) throw new ProtocolError('PROJECT_ACCESS_DENIED');
    switch (header.op) {
      case 'command':
        if (command) return { result: await command(header, member) };
        throw new ProtocolError('UNSUPPORTED_REQUEST');
      case 'project': return { project: getProject(header.projectId, member) };
      case 'publish': return registerSeed(header, peerId, member);
      case 'announce': return findSeed(header, peerId, member);
      case 'grant': return acceptGrant(header, peerId);
      case 'lease': return renewLease(header, peerId);
      case 'unpublish': return unpublish(header.projectId, header.infoHash, peerId);
      case 'files': return versionList(header);
      case 'host_file_status': if (hostedFiles) return hostedFiles.status(header); break;
      default: throw new ProtocolError('UNSUPPORTED_REQUEST');
    }
    throw new ProtocolError('UNSUPPORTED_REQUEST');
  }

  const transport = await openTransport({
    identityFile,
    persistPort: true,
    // Let local project work start immediately. Invitations still await readiness.
    waitForRelayOnBind: false,
    relayUrl,
    bindAddress,
    advertiseAddress,
    async onStream({ stream, peerId }) {
      stream.on('error', () => {});
      try {
        const header = await readHeader(stream);
        if (hostedFiles && (header.op === 'host_file_put' || header.op === 'host_file_get')) {
          const member = authenticate(header, peerId);
          if (!member) throw new ProtocolError('PROJECT_ACCESS_DENIED');
          const confirm = () => {
            if (!authenticate(header, peerId)) throw new ProtocolError('PROJECT_ACCESS_DENIED');
          };
          await hostedFiles[header.op === 'host_file_put' ? 'put' : 'get'](header, member, confirm, stream);
          return;
        }
        const result = await handle(header, peerId);
        await reply(stream, { ok: true, ...result });
      } catch (error) {
        await sendFailure(stream, error);
      }
    },
  });

  if (enterprise) {
    try {
      seeder = await enterprise({
        findSeed(projectId, hash, peerId) {
          return findSeed({ projectId, infoHash: hash }, peerId, { id: '$neral-enterprise', enterprise: true });
        },
        advertise(record, peerId, ticket) {
          if (!acceptsPeerTicket(ticket, peerId)) throw new ProtocolError('INVALID_SEED');
          putSeed(record.projectId, record.infoHash, record.torrent, record.sha256, {
            peerId, memberId: '$neral-enterprise', ticket, expiresAt: Date.now() + peerLifetime, enterprise: true,
          });
        },
        unpublish,
        acceptGrant,
        renewLease,
      });
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  const sweep = setInterval(() => {
    for (const key of swarms.keys()) livePeers(...JSON.parse(key));
    const now = Date.now();
    prune(grants, now);
    prune(leases, now);
  }, peerLifetime).unref();

  return {
    id: transport.id,
    connectionStatus: transport.status,
    async makeInvite(projectId, invite, expiresAt) {
      await transport.waitRelay();
      const hostTicket = transport.ticket();
      const relayTicket = relayTicketFor(hostTicket);
      return {
        format: 'neral-m01-invite-v1',
        projectId,
        invite,
        expiresAt,
        hostId: transport.id,
        hostTicket,
        ...(relayUrl ? { relayUrl } : {}),
        ...(relayTicket ? { relayTicket } : {}),
      };
    },
    versionList,
    versionView,
    revokeMember,
    close: async () => {
      clearInterval(sweep);
      try {
        await seeder?.close();
      } finally {
        await transport.close();
      }
    },
  };
}
