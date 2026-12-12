import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EndpointBuilder, Endpoint, EndpointTicket, EndpointAddr, RelayMode } from '@number0/iroh';
import { runNetworkCheck } from '../src/net/network-check.mjs';

// Exercise the actual transport, stream framing, challenges and checksum on
// loopback. Substitute only the public relay discovery and address selection.
function localNetwork(t) {
  const routes = new Map();
  const relay = RelayMode.defaultMode().relayMap().urls()[0];
  const configure = EndpointBuilder.prototype.relayMode;
  t.mock.method(EndpointBuilder.prototype, 'applyN0', EndpointBuilder.prototype.applyMinimal);
  t.mock.method(EndpointBuilder.prototype, 'relayMode', function () {
    return configure.call(this, RelayMode.disabled());
  });
  const address = Endpoint.prototype.addr;
  t.mock.method(Endpoint.prototype, 'addr', function () {
    const current = address.call(this);
    const port = this.boundSockets().find(s => !s.startsWith('[')).split(':').at(-1);
    routes.set(current.id().toString(), new EndpointAddr(current.id(), null, ['127.0.0.1:' + port]));
    return new EndpointAddr(current.id(), relay, current.directAddresses());
  });
  const connect = Endpoint.prototype.connect;
  t.mock.method(Endpoint.prototype, 'connect', function (remote, alpn) {
    return connect.call(this, routes.get(remote.id().toString()), alpn);
  });
}

test('network checks reject malformed codes and respect pre-cancellation without binding', async t => {
  const bind = t.mock.method(EndpointBuilder.prototype, 'bind', () => { throw Error('unexpected bind'); });
  for (const code of ['', 'neral://invite?code=example', 'a'.repeat(8193), 'neral-check-v1:' + '0'.repeat(48) + ':bad']) {
    await assert.rejects(runNetworkCheck({mode:'join', code}), {code:'INVALID_CODE'});
  }
  await assert.rejects(runNetworkCheck({mode:'self',signal:AbortSignal.abort()}), {code:'CANCELLED'});
  assert.equal(bind.mock.callCount(), 0);
});

test('self check verifies bytes and never exposes a code', {timeout:12000}, async t => {
  localNetwork(t);
  const updates = [];
  const result = await runNetworkCheck({mode:'self',onUpdate:u => updates.push(u)});
  assert.deepEqual(updates, [{phase:'connecting'},{phase:'transferring'}]);
  assert.equal(result.bytes, 131072);
  assert.equal(result.path, 'direct');
  assert.ok(result.directRxBytes >= result.bytes);
});

test('host waiting can be cancelled and invalid routes are refused', {timeout:12000}, async t => {
  localNetwork(t);
  const controller = new AbortController();
  let code;
  await assert.rejects(runNetworkCheck({mode:'host', signal:controller.signal, onUpdate:update => {
    if (update.code) { code = update.code; controller.abort(); }
  }}), {code:'CANCELLED'});
  const [label, key, ticket] = code.split(':');
  const address = EndpointTicket.fromString(ticket).endpointAddr();
  assert.deepEqual(address.directAddresses(), []);
  for (const addr of [
    new EndpointAddr(address.id(), 'https://relay.example.test/', []),
    new EndpointAddr(address.id(), address.relayUrl(), ['127.0.0.1:1'])
  ]) {
    const forged = [label,key,EndpointTicket.fromAddr(addr).toString()].join(':');
    await assert.rejects(runNetworkCheck({mode:'join', code:forged}), {code:'INVALID_CODE'});
  }
});

test('only one competing peer may redeem a check code', {timeout:12000}, async t => {
  localNetwork(t);
  const ready = Promise.withResolvers();
  const host = runNetworkCheck({mode:'host',onUpdate:u => { if (u.code) ready.resolve(u.code); }});
  const code = await ready.promise;
  const [sent, peers] = await Promise.all([host,Promise.allSettled([1,2].map(() => runNetworkCheck({mode:'join',code})))]);
  assert.equal(sent.bytes, 131072);
  assert.equal(peers.filter(p => p.status === 'fulfilled').length, 1);
  assert.equal(peers.find(p => p.status === 'fulfilled').value.bytes,sent.bytes);
});
