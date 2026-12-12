import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Connection, Endpoint, EndpointBuilder } from '@number0/iroh';
import { createAdapter, localWebRequest } from '../../web/adapter.mjs';
import { createBridge } from '../../web/bridge.mjs';
import { createDesktopHost } from '../../web/desktop-local-host.mjs';
import { startHost } from '../src/api/server.mjs';
import { createNetworkIntegration } from '../src/net/integration.mjs';

const backendRoot = fileURLToPath(new URL('../', import.meta.url));
const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function browser(host, dataDir, deviceDirectory) {
  const adapter = createAdapter({ hostUrl: host.origin, dataDir, backendRoot, deviceDirectory });
  await adapter.ready();
  const bridge = createBridge({ adapter, backendRoot });
  const server = createServer(async (req, res) => {
    if (!localWebRequest(req)) { res.writeHead(403).end(); return; }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!await bridge.handle(req, res, url) && !await adapter.handle(req, res, url)) res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    fetch: (path, init) => fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, init),
    async close() {
      server.close();
      server.closeAllConnections();
      await Promise.all([bridge.close(), adapter.close()]);
    },
  };
}

test('desktop redemption, concurrent workbench calls, multiple seeds and bridge jobs reuse their device endpoint', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'neral-desktop-workbench-'));
  const ownerDir = join(directory, 'owner');
  const desktopDir = join(directory, 'desktop');
  const publisherDir = join(directory, 'publisher-devices');
  const start = directory => startHost({ directory, port: 0, integration: createNetworkIntegration({ relayUrl: '' }) });
  const [owner, local] = await Promise.all([start(ownerDir), start(desktopDir)]);
  let desktop = local;
  let publisher = await browser(desktop, desktopDir, publisherDir);
  const reader = await browser(desktop, desktopDir, join(directory, 'reader-devices'));
  t.after(async () => {
    await Promise.all([publisher.close(), reader.close()]);
    await Promise.all([desktop.stop(), owner.stop()]);
    await rm(directory, { recursive: true, force: true });
  });

  const endpoints = [];
  const bind = EndpointBuilder.prototype.bind;
  t.mock.method(EndpointBuilder.prototype, 'bind', async function () {
    const endpoint = await bind.call(this);
    endpoints.push(endpoint.id().toString());
    return endpoint;
  });
  const connections = new Map();
  const connect = Endpoint.prototype.connect;
  t.mock.method(Endpoint.prototype, 'connect', async function (address, alpn) {
    const connection = await connect.call(this, address, alpn);
    connections.set(connection.stableId(), { from: this.id().toString(), to: address.id().toString() });
    return connection;
  });
  let failOpen = ({ from }) => from === endpoints[0] && ++publisherStreams === 2;
  let publisherStreams = 0;
  let holdOpen = () => null;
  const openBi = Connection.prototype.openBi;
  t.mock.method(Connection.prototype, 'openBi', function () {
    const route = connections.get(this.stableId());
    if (route && failOpen(route)) throw new Error('Simulated transient stream failure');
    const pending = route && holdOpen(route);
    if (pending) return pending.then(() => openBi.call(this));
    return openBi.call(this);
  });

  const cookie = 'neral_operator=' + owner.access.issueBrowser().credential;
  async function command(operation, input) {
    const init = json({ input, idempotency_key: randomUUID() });
    const response = await fetch(`${owner.origin}/api/commands/${operation}`, { ...init, headers: { ...init.headers, cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const { project_id: projectId } = await command('create_project', {
    name: 'Desktop shares one endpoint', goal: 'Run in a local Iroh fixture',
    identity: { display_name: 'Owner', handle: 'owner' },
  });
  const project = `/projects/${projectId}`;
  const hasWork = () => createDesktopHost(desktopDir, backendRoot, publisherDir).hasWork();
  assert.equal(hasWork(), false);

  async function joinProject(web, name) {
    const { invite_url: invite } = await command('create_invite', { project_id: projectId });
    const response = await web.fetch('/invites/redeem', json({ invite, identity: { display_name: name, handle: name } }));
    assert.equal(response.status, 200, await response.clone().text());
    const joined = await response.json();
    return { userId: joined.profile.user_id, headers: { Authorization: `Bearer ${joined.access_token}` } };
  }

  const author = await joinProject(publisher, 'publisher');
  assert.equal(publisherStreams, 3, 'join, failed context stream, retried context stream');
  failOpen = () => false;
  assert.equal(endpoints.length, 1, 'redemption and context share the original endpoint');
  assert.equal(connections.size, 1, 'redemption and context share the original QUIC connection');
  assert.equal(hasWork(), true, 'a remote web membership starts a desktop with no local projects');

  const viewer = await joinProject(reader, 'reader');
  const [authorPeer, readerPeer] = endpoints;

  async function upload(name, bytes) {
    const create = json({ name, size_bytes: bytes.length, category: 'test', sha256: digest(bytes) });
    create.headers = { ...create.headers, ...author.headers };
    const declared = await publisher.fetch(`${project}/uploads`, create);
    assert.equal(declared.status, 201, await declared.clone().text());
    const { upload_id } = await declared.json();
    const path = `${project}/uploads/${upload_id}`;
    const put = await publisher.fetch(`${path}/content`, { method: 'PUT', headers: author.headers, body: bytes });
    assert.equal(put.status, 204, await put.clone().text());
    const committed = await publisher.fetch(`${path}/commit`, { method: 'POST', headers: author.headers });
    assert.equal(committed.status, 201, await committed.clone().text());
    return committed.json();
  }
  const payloads = [Buffer.alloc(196608, 65), Buffer.alloc(147456, 66)];
  const versions = await Promise.all(payloads.map((bytes, i) => upload(`seed-${i}.bin`, bytes)));
  const snapshots = await Promise.all(['/me', '/projects', ...['progress', 'tasks', 'members', 'file-versions'].map(path => `${project}/${path}`)]
    .map(path => reader.fetch(path, { headers: viewer.headers })));
  assert.deepEqual(snapshots.map(response => response.status), Array(6).fill(200));
  assert.equal((await snapshots.at(-1).json()).items.length, 2);
  await Promise.all(snapshots.slice(0, -1).map(response => response.body.cancel()));
  assert.equal(endpoints.length, 2, 'uploads and concurrent RPCs do not bind new endpoints');
  assert.equal(connections.size, 2, 'each member has one host QUIC connection');

  const events = await reader.fetch(`${project}/events`, { headers: viewer.headers });
  assert.equal(events.status, 200);
  const stream = events.body.pipeThrough(new TextDecoderStream()).getReader();
  const failedPoll = Promise.withResolvers();
  failOpen = ({ from }) => {
    if (from !== readerPeer) return false;
    failOpen = () => false;
    failedPoll.resolve();
    return true;
  };
  await failedPoll.promise;
  await command('update_member', { project_id: projectId, member_id: viewer.userId, display_name: 'Retried event' });
  try {
    let received = '';
    while (!received.includes('member.profile_updated')) {
      const chunk = await stream.read();
      assert.equal(chunk.done, false, 'transient poll failure must not end SSE');
      received += chunk.value;
    }
  } finally { await stream.cancel(); }

  async function download(web, session, version, bytes) {
    const base = `${project}/file-versions/${version.version_id}/bridge-downloads`;
    const start = await web.fetch(base, { method: 'POST', headers: session.headers });
    assert.equal(start.status, 202, await start.clone().text());
    const { id } = await start.json();
    const job = `${base}/${id}`;
    for (let attempt = 0; ; attempt += 1) {
      const status = await web.fetch(job, { headers: session.headers }).then(response => response.json());
      if (status.state === 'done') {
        assert.equal(status.received, bytes.length);
        break;
      }
      assert.ok(attempt < 80 && status.state === 'downloading', JSON.stringify(status));
      await delay(100);
    }
    const response = await web.fetch(`${job}/content`, { headers: session.headers });
    assert.equal(response.status, 200, response.status === 200 ? undefined : await response.clone().text());
    assert.equal(response.headers.get('x-file-sha256'), digest(bytes));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    return `${job}/content`;
  }
  const [cached] = await Promise.all([
    ...versions.map((version, i) => download(reader, viewer, version, payloads[i])),
    download(publisher, author, versions[0], payloads[0]),
  ]);
  assert.equal(endpoints.length, 2, 'bridge download and content authorization stay in the member sessions');
  assert.equal([...connections.values()].filter(({ from, to }) => from === readerPeer && to === authorPeer).length, 1);

  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  holdOpen = ({ from, to }) => {
    if (from !== readerPeer || to !== authorPeer) return null;
    blocked.resolve();
    return release.promise;
  };
  const base = `${project}/file-versions/${versions[0].version_id}/bridge-downloads`;
  try {
    const queued = await reader.fetch(base, { method: 'POST', headers: viewer.headers });
    assert.equal(queued.status, 202, await queued.clone().text());
    const pending = `${base}/${(await queued.json()).id}`;
    await blocked.promise;
    const cancelled = await reader.fetch(pending, { method: 'DELETE', headers: viewer.headers });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).state, 'cancelled');
    assert.equal((await reader.fetch(pending, { headers: viewer.headers })).status, 404);
    assert.equal((await reader.fetch('/me', { headers: viewer.headers })).status, 200);
  } finally {
    holdOpen = () => null;
    release.resolve();
  }
  await command('revoke_member', { project_id: projectId, member_id: viewer.userId });
  assert.equal((await reader.fetch(cached, { headers: viewer.headers })).status, 401);
  assert.equal((await publisher.fetch('/me', { headers: { ...author.headers, 'X-Forwarded-For': '192.0.2.1' } })).status, 403);

  const saved = JSON.parse(await readFile(join(publisherDir, 'devices.json'), 'utf8'));
  assert.ok(saved[`${projectId}/${author.userId}`]);
  await publisher.close();
  await desktop.stop();
  assert.equal(hasWork(), true);
  desktop = await start(desktopDir);
  publisher = await browser(desktop, desktopDir, publisherDir);
  const restored = await publisher.fetch('/me', { headers: author.headers });
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal((await restored.json()).user_id, author.userId);
  assert.equal(endpoints.length, 4);
  assert.equal(endpoints.at(-1), authorPeer);
});
