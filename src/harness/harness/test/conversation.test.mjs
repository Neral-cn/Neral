import assert from 'node:assert/strict';
import http from 'node:http';
import { backup, DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConversationHttpHandler } from '../src/api/conversation-http.mjs';
import { createRunHttpServer } from '../src/api/run-http-server.mjs';
import { createServiceIdentityValidator } from '../src/security/policy.mjs';
import { openSQLite } from '../src/store/run-store.mjs';
import { createApiProxy } from '../web/server.mjs';

const checkpointKey = '31'.repeat(32);
const requirement = { role: 'user', text: '请保留报告标题，只改短第二段。' };
const result = { role: 'assistant', text: '会保留标题。', actions: [{ type: 'save_document', summary: '已准备报告', file: { name: '报告.md', version_id: 'version-1' } }] };

test('conversation is encrypted, ordered, and preserved by a database backup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'neral-conversation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'runtime.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const first = await openSQLite(filename, { checkpointKey });
  const second = await openSQLite(filename, { checkpointKey });
  let firstMessage;
  try {
    const [firstWrite, repeated] = await Promise.all([
      first.conversations.append('project-a', 'alice', 'message-1', requirement),
      second.conversations.append('project-a', 'alice', 'message-1', requirement),
    ]);
    firstMessage = firstWrite;
    assert.deepEqual(repeated, firstMessage);
    assert.equal(firstMessage.sequence, 1);
    await assert.rejects(second.conversations.append('project-a', 'alice', 'message-1', result), { code: 'idempotency_conflict' });
    const sent = await Promise.all([
      first.conversations.append('project-a', 'alice', 'message-2', result),
      second.conversations.append('project-a', 'alice', 'message-3', requirement),
    ]);
    assert.deepEqual(sent.map(message => message.sequence).sort(), [2, 3]);
    assert.deepEqual(await first.conversations.latest('project-a', 'bob'), []);
    assert.deepEqual(await first.conversations.latest('project-b', 'alice'), []);
    await second.conversations.append('project-b', 'alice', 'message-1', result);
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      const records = db.prepare("SELECT payload FROM conversation_messages WHERE owner_id='alice'").all();
      assert.equal(records.length, 4);
      assert.ok(records.every(({ payload }) => !payload.includes('报告')));
      await backup(db, restored);
    } finally {
      db.close();
    }
  } finally {
    await Promise.all([first.close(), second.close()]);
  }

  const fromBackup = await openSQLite(restored, { checkpointKey });
  try {
    const messages = await fromBackup.conversations.latest('project-a', 'alice');
    assert.deepEqual(messages.map(message => message.sequence), [1, 2, 3]);
    assert.deepEqual(messages[0], firstMessage);
    assert.deepEqual(messages.find(message => message.id === 'message-2').actions, result.actions);
    assert.equal((await fromBackup.conversations.latest('project-b', 'alice'))[0].text, result.text);
    const continued = await fromBackup.conversations.append('project-a', 'alice', 'message-4', requirement);
    assert.equal(continued.sequence, 4);
  } finally {
    await fromBackup.close();
  }
});

test('conversation API uses the authenticated account and keeps project data separate through the web proxy', async t => {
  const store = await openSQLite(':memory:', { checkpointKey });
  t.after(() => store.close());
  const identityValidator = createServiceIdentityValidator([
    { token: 'alice-key', subject_id: 'alice', subject_type: 'user', project_ids: ['project-a', 'project-b'] },
    { token: 'bob-key', subject_id: 'bob', subject_type: 'user', project_ids: ['project-a'], roles: ['manager'] },
    { token: 'service-key', subject_id: 'worker', subject_type: 'service', project_ids: ['project-a'] },
  ]);
  const harness = createRunHttpServer({
    identityValidator,
    conversationHandler: createConversationHttpHandler({ conversations: store.conversations, identityValidator }),
  });
  const { port } = await harness.start();
  t.after(() => harness.close());
  const shared = http.createServer((_req, res) => res.writeHead(418).end());
  await new Promise(resolve => shared.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => shared.close(resolve)));
  const proxy = http.createServer(createApiProxy(`http://127.0.0.1:${shared.address().port}`, `http://127.0.0.1:${port}`));
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const request = (token, project, body, id = 'message-1') => fetch(`${origin}/api/v1/projects/${project}/conversation`, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': id } : {}),
    },
    body: body && JSON.stringify(body),
  });
  assert.equal((await request(null, 'project-a')).status, 401);
  assert.equal((await request('service-key', 'project-a')).status, 403);
  assert.equal((await request('bob-key', 'project-b')).status, 403);
  assert.equal((await request('bob-key', 'project-a', { ...requirement, owner_id: 'alice' })).status, 422);
  const created = await request('alice-key', 'project-a', requirement);
  assert.equal(created.status, 201);
  const message = await created.json();
  assert.equal(message.text, requirement.text);
  assert.deepEqual(await request('alice-key', 'project-a', requirement).then(response => response.json()), message);
  assert.equal((await request('alice-key', 'project-a', result)).status, 409);
  assert.deepEqual(await request('bob-key', 'project-a').then(response => response.json()), { items: [] });
  assert.deepEqual(await request('alice-key', 'project-b').then(response => response.json()), { items: [] });
  assert.deepEqual(await request('alice-key', 'project-a').then(response => response.json()), { items: [message] });
  assert.equal((await fetch(origin + '/api/v1/projects')).status, 418);
});
