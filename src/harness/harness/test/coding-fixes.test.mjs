import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createCodingClient } from '../src/coding/client.mjs';
import { parseCodeHostConfig } from '../src/coding/config.mjs';
import { createCodingHost } from '../src/coding/host.mjs';
import { openRepositoryWorkspace } from '../src/coding/workspace.mjs';
import { listenPrivateSocket } from '../src/sandbox/server.mjs';
import { own, temp } from './fixtures.mjs';

function makeRepo(dir) {
  const repo = join(dir, 'repo');
  const git = (...args) => execFileSync('git', args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
    },
    encoding: 'utf8',
  });
  return mkdir(repo, { recursive: true }).then(async () => {
    git('init', '-q');
    await writeFile(join(repo, 'hello.txt'), '你好世界\n'.repeat(20));
    await writeFile(join(repo, 'check.mjs'), 'console.log("你好".repeat(5000));\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').trim();
    return { repo, commit };
  });
}

test('P0-5 & P1-E4: coding host enforces authToken, clips UTF-8 cleanly, and rolls back edits exceeding 64 KiB patch cap', async t => {
  const dir = temp(t);
  const { repo, commit } = await makeRepo(dir);
  const scratch = join(dir, 'scratch');
  await mkdir(scratch);

  const config = parseCodeHostConfig({
    repository_id: 'app',
    project_id: 'bookstore',
    base_commit: commit,
    source: repo,
    checks: [{ id: 'utf8', command: process.execPath, args: ['check.mjs'], required: true }],
  });

  // 1. P0-5: Coding host IPC auth token enforcement
  const host = await createCodingHost(config, { workspaceRoot: scratch, authToken: 'coding-secret-token' });
  const sock = process.platform === 'win32'
    ? '\\\\.\\pipe\\neral-coding-auth-' + randomBytes(6).toString('hex')
    : join(dir, 'coding.sock');
  await listenPrivateSocket(host, sock);
  own(dir, () => new Promise(resolve => { host.close(resolve); host.closeAllConnections(); }));
  const badClient = createCodingClient(sock, { authToken: 'wrong' });
  const goodClient = createCodingClient(sock, { authToken: 'coding-secret-token' });
  await assert.rejects(() => badClient.health(), err => err.status === 401);
  assert.equal((await goodClient.health()).ok, true);

  // 2. P1-E4: Direct workspace check of UTF-8 safe clipping and eager 64 KiB rollback
  const ws = await openRepositoryWorkspace(scratch, config, null, AbortSignal.timeout(15_000));
  own(dir, () => ws.close());

  // Run check emitting >16 KiB of multi-byte Chinese UTF-8: clipped output MUST NOT contain U+FFFD
  const checkRes = await ws.execute('code_check', { check: 'utf8' }, AbortSignal.timeout(15_000));
  assert.equal(checkRes.ok, true);
  assert.ok(!checkRes.stdout.includes('\uFFFD'), 'Clipped UTF-8 output must not split multi-byte characters');

  // Create a valid small file first
  const okCreate = await ws.execute('code_create', { path: 'small.txt', content: 'small ok\n' }, AbortSignal.timeout(15_000));
  assert.ok(okCreate);

  // Attempt a >64 KiB file creation -> must fail immediately with coding_patch_too_large and roll back cleanly!
  await assert.rejects(
    () => ws.execute('code_create', { path: 'huge.txt', content: 'X'.repeat(70 * 1024) }, AbortSignal.timeout(15_000)),
    err => err.code === 'coding_patch_too_large',
  );

  // Snapshot must STILL succeed cleanly with ONLY small.txt (huge.txt was rolled back!)
  const snap = await ws.snapshot(AbortSignal.timeout(15_000));
  assert.match(snap.patch, /small\.txt/);
  assert.doesNotMatch(snap.patch, /huge\.txt/);
});
