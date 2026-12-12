import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import { Endpoint, EndpointAddr, EndpointBuilder, EndpointTicket, RelayMode } from '@number0/iroh';
import { joinMember } from '../src/net/client.mjs';
import { startProjectHost } from '../src/net/project-host.mjs';
import { readHeader, reply, request } from '../src/net/protocol.mjs';
import { defaultRelay, openTransport, ticketPeerId } from '../src/net/transport.mjs';

test('loopback transport preserves identity and completes both halves of a multi-chunk stream', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'neral-m01-transport-'));
  const identityFile = join(directory, 'identity.key');
  let listener;
  let client;
  let reopened;
  const request = randomBytes(174_306);
  const response = randomBytes(210_074);
  let accepted;
  const receipt = new Promise(resolve => { accepted = resolve; });
  try {
    listener = await openTransport({
      identityFile,
      async onStream({ stream, peerId, stats }) {
        const chunks = [];
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) chunks.push(chunk);
        accepted({ inbound: Buffer.concat(chunks), peerId, stats: stats() });
        stream.end(response);
        await finished(stream);
      },
    });
    client = await openTransport();
    const hostId = listener.id;
    assert.equal(ticketPeerId(listener.ticket()), hostId);
    await assert.rejects(client.dial(listener.ticket(), { expectedId: client.id }), /identity mismatch/);
    assert.throws(() => ticketPeerId('bad-ticket'), /Invalid Iroh/);
    assert.throws(() => listener.ticket({ relayOnly: true }), /relay unavailable/);

    const channel = await client.dial(listener.ticket(), { expectedId: hostId });
    assert.equal(channel.peerId, hostId);
    channel.stream.end(request);
    const parts = [];
    for await (const part of channel.stream) parts.push(part);
    assert.deepEqual(Buffer.concat(parts), response);
    assert.equal(channel.path(), 'direct');
    assert.ok(channel.stats().directRxBytes >= response.length);
    assert.equal(channel.stats().relayRxBytes, 0);
    const received = await receipt;
    assert.equal(received.peerId, client.id);
    assert.deepEqual(received.inbound, request);
    assert.ok(received.stats.directRxBytes >= request.length);

    await listener.close();
    reopened = await openTransport({ identityFile });
    assert.equal(reopened.id, hostId);
  } finally {
    await Promise.all([listener?.close(), client?.close(), reopened?.close()]);
    await unlink(identityFile).catch(err => { if (err.code !== 'ENOENT') throw err; });
    await rmdir(directory);
  }
});

test('transport rejects corrupt identity material and malformed bind addresses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'neral-m01-invalid-'));
  const identityFile = join(directory, 'identity.key');
  try {
    await writeFile(identityFile, 'malformed');
    await assert.rejects(openTransport({ identityFile }), /Invalid Iroh identity file/);
    await assert.rejects(openTransport({ bindAddress: 'example.org:0' }), /bind address/);
  } finally {
    await unlink(identityFile);
    await rmdir(directory);
  }
});

test('concurrent streams share one QUIC handshake and survive a sibling cancellation', { timeout: 20000 }, async t => {
  const slow = Promise.withResolvers();
  const listening = await openTransport({
    async onStream({ stream }) {
      const header = await readHeader(stream);
      if (header.op === 'slow') {
        slow.resolve();
        await finished(stream);
      } else await reply(stream, { ok: true, op: header.op });
    },
  });
  const client = await openTransport();
  t.after(() => Promise.all([client.close(), listening.close()]));
  const connect = Endpoint.prototype.connect;
  const connections = [];
  t.mock.method(Endpoint.prototype, 'connect', async function (address, alpn) {
    const connection = await connect.call(this, address, alpn);
    connections.push(connection);
    return connection;
  });
  const call = (op, signal) => request(client, listening.ticket(), { op }, listening.id, { signal });
  const abort = new AbortController();
  const cancelled = assert.rejects(call('slow', abort.signal), { name: 'AbortError' });
  const responses = await Promise.all(Array.from({ length: 8 }, (_, op) => call(op)));
  assert.deepEqual(responses.map(({ op }) => op), [0, 1, 2, 3, 4, 5, 6, 7]);
  await slow.promise;
  abort.abort();
  await cancelled;
  assert.equal((await call('still connected')).op, 'still connected');
  assert.equal(connections.length, 1);
  connections[0].close(7n, []);
  assert.equal((await call('reconnected')).op, 'reconnected');
  assert.equal(connections.length, 2);
});

test('a newer transport uses separate streams and connections with an older single-stream listener', { timeout: 20000 }, async t => {
  const builder = Endpoint.builder();
  builder.applyMinimal();
  builder.relayMode(RelayMode.disabled());
  builder.bindAddr('127.0.0.1:0');
  builder.alpns([[...Buffer.from('neral/m01/1')]]);
  const older = await builder.bind();
  const client = await openTransport();
  let accepted = 0;
  const listener = (async () => {
    for (let incoming; (incoming = await older.acceptNext()); ) {
      let connection;
      try { connection = await (await incoming.accept()).connect(); }
      catch { continue; }
      accepted += 1;
      const { recv, send } = await connection.acceptBi();
      const length = Buffer.from(await recv.readExact(4)).readUInt32BE();
      const message = JSON.parse(Buffer.from(await recv.readExact(length)));
      const reply = Buffer.from(JSON.stringify({ ok: true, op: message.op }));
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32BE(reply.length);
      await send.writeAll([...Buffer.concat([prefix, reply])]);
      await send.finish();
    }
  })();
  t.after(() => Promise.all([client.close(), older.close(), listener]));
  const ticket = EndpointTicket.fromAddr(older.addr()).toString();
  const expectedId = older.id().toString();
  for (const op of ['first', 'second']) {
    assert.equal((await request(client, ticket, { op }, expectedId)).op, op);
  }
  assert.equal(accepted, 2);
});

function offlineRelays(t) {
  const relayMode = EndpointBuilder.prototype.relayMode;
  t.mock.method(EndpointBuilder.prototype, 'relayMode', function () {
    return relayMode.call(this, RelayMode.disabled());
  });
  t.mock.method(EndpointBuilder.prototype, 'applyN0', EndpointBuilder.prototype.applyMinimal);
}

test('cold invite and first seed wait for a relay, and disabled mode skips readiness checks', { timeout: 20000 }, async t => {
  offlineRelays(t);
  const relay = RelayMode.defaultMode().relayMap().urls()[0];
  const readyAt = new Map();
  const addr = Endpoint.prototype.addr;
  t.mock.method(Endpoint.prototype, 'addr', function () {
    const address = addr.call(this);
    const id = address.id().toString();
    if (!readyAt.has(id)) readyAt.set(id, performance.now() + 1150);
    return performance.now() >= readyAt.get(id) ? new EndpointAddr(address.id(), relay, address.directAddresses()) : address;
  });
  const connect = Endpoint.prototype.connect;
  t.mock.method(Endpoint.prototype, 'connect', function (address, alpn) {
    return connect.call(this, new EndpointAddr(address.id(), undefined, address.directAddresses()), alpn);
  });
  const disabled = await openTransport({ relayUrl: '' });
  assert.equal(await disabled.waitRelay(), false);
  assert.equal(readyAt.size, 0);
  const host = await startProjectHost({
    relayUrl: defaultRelay,
    redeemInvite: header => ({ project: { id: header.projectId, name: 'test' }, memberId: 'seed', token: 'token' }),
    authenticate: () => ({ id: 'seed' }),
    hasActivePeer: () => true,
    registerVersion(header, _member, metadata) {
      const peer = EndpointTicket.fromString(header.peerTicket).endpointAddr();
      assert.equal(peer.relayUrl(), relay);
      return { projectId: header.projectId, infoHash: metadata.infoHash };
    },
  });
  const directory = await mkdtemp(join(tmpdir(), 'neral-relay-wait-'));
  let member;
  t.after(async () => {
    await member?.close();
    await Promise.all([host.close(), disabled.close()]);
    await unlink(join(directory, 'seed.txt'));
    await rmdir(directory);
  });
  const invite = await host.makeInvite('project', 'invite', Date.now() + 60000);
  assert.equal(host.connectionStatus().state, 'relay_configured');
  assert.equal(EndpointTicket.fromString(invite.hostTicket).endpointAddr().relayUrl(), relay);
  const relayOnly = EndpointTicket.fromString(invite.relayTicket).endpointAddr();
  assert.equal(relayOnly.relayUrl(), relay);
  assert.deepEqual(relayOnly.directAddresses(), []);
  ({ member } = await joinMember(invite, {}));
  const file = join(directory, 'seed.txt');
  await writeFile(file, 'the first announcement should be reachable');
  const seeded = await member.seed(file, undefined, { operationKey: 'register' });
  assert.equal(seeded.version.infoHash, seeded.infoHash);
  await assert.rejects(member.seed(file), { code: 'SEED_ALREADY_OPEN' });
  assert.equal(readyAt.size, 2);
});

test('an automatic stale relay retries discovery for the original identity only', { timeout: 20000 }, async t => {
  offlineRelays(t);
  const listener = await openTransport({ async onStream({ stream }) {
    await readHeader(stream);
    await reply(stream, { ok: true });
  } });
  const client = await openTransport({ relayUrl: defaultRelay });
  const custom = await openTransport({ relayUrl: 'https://relay.example.test/' });
  t.after(() => Promise.all([listener.close(), client.close(), custom.close()]));
  const live = EndpointTicket.fromString(listener.ticket()).endpointAddr();
  const staleRelay = RelayMode.defaultMode().relayMap().urls()[0];
  const ticket = relay => EndpointTicket.fromAddr(new EndpointAddr(live.id(), relay, [])).toString();
  const attempts = [];
  const connect = Endpoint.prototype.connect;
  t.mock.method(Endpoint.prototype, 'connect', function (address, alpn) {
    attempts.push([address.id().toString(), address.relayUrl(), address.directAddresses()]);
    if (address.relayUrl()) return Promise.reject(new Error('Old relay unreachable'));
    return connect.call(this, live, alpn);
  });
  await assert.rejects(client.dial(ticket(staleRelay), { expectedId: client.id }), /identity mismatch/);
  await assert.rejects(client.dial(ticket('https://relay.example.test/')), /unconfigured relay/);
  assert.deepEqual(attempts, []);
  assert.equal((await request(client, ticket(staleRelay), { op: 'ping' }, listener.id)).ok, true);
  assert.deepEqual(attempts, [[listener.id, staleRelay, []], [listener.id, null, []]]);
  await assert.rejects(custom.dial(ticket('https://relay.example.test/')), /Old relay unreachable/);
  assert.equal(attempts.length, 3);
});
test('cold direct-only invitations can rediscover a pinned host after its address changes', { timeout: 20000 }, async t => {
  offlineRelays(t);
  const listener = await openTransport({ async onStream({ stream }) {
    await readHeader(stream);
    await reply(stream, { ok: true });
  } });
  const client = await openTransport({ relayUrl: defaultRelay });
  const local = await openTransport();
  t.after(() => Promise.all([listener.close(), client.close(), local.close()]));
  const live = EndpointTicket.fromString(listener.ticket()).endpointAddr();
  const old = EndpointTicket.fromAddr(new EndpointAddr(live.id(), null, ['127.0.0.1:1'])).toString();
  const attempts = [];
  const connect = Endpoint.prototype.connect;
  t.mock.method(Endpoint.prototype, 'connect', function (target, alpn) {
    attempts.push([target.id().toString(), target.directAddresses().length]);
    if (target.directAddresses().length) return Promise.reject(new Error('Old IP unreachable'));
    return connect.call(this, live, alpn);
  });
  await assert.rejects(client.dial(old, { expectedId: client.id }), /identity mismatch/);
  await assert.rejects(local.dial(old, { expectedId: listener.id }), /Old IP/);
  await assert.rejects(client.dial(old), /Old IP/);
  assert.equal((await request(client, old, { op: 'ping' }, listener.id)).ok, true);
  assert.deepEqual(attempts, [1,1,1,0].map(n => [listener.id, n]));
});

test('invite routes use one snapshot and optional host updates keep the pinned identity', async t => {
  const { updatedHostTicket, relayTicketFor } = await import('../src/net/transport.mjs');
  const host = await openTransport();
  t.after(() => host.close());
  const initial = host.ticket();
  assert.equal(relayTicketFor(initial), undefined);
  const addr = EndpointTicket.fromString(initial).endpointAddr();
  const next = EndpointTicket.fromAddr(new EndpointAddr(addr.id(), RelayMode.defaultMode().relayMap().urls()[0], addr.directAddresses())).toString();
  assert.equal(updatedHostTicket(initial, next, 'wrong'), initial);
  assert.equal(updatedHostTicket(initial, 'corrupt', host.id), initial);
  assert.equal(updatedHostTicket(initial, undefined, host.id), initial);
  assert.equal(updatedHostTicket(initial, next, host.id), next);
  assert.equal(updatedHostTicket(next, initial, host.id), next);
  const only = EndpointTicket.fromString(relayTicketFor(next)).endpointAddr();
  assert.deepEqual(only.directAddresses(), []);
  assert.equal(only.id().toString(), host.id);
});
