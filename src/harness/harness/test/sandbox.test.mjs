import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { execPath } from 'node:process';
import { join } from 'node:path';
import test from 'node:test';
import { createSocketToolSandbox, runLocalTool, toolProcessArgs } from '../src/sandbox/client.mjs';
import { createToolRegistry } from '../src/tools/registry.mjs';
import { temp } from './fixtures.mjs';

const runInput = { allowed_tools: ['write_draft'] };
const draft = { name: 'write_draft', arguments: { logical_key: 'main', filename: 'server-settings.json', content: 'draft' } };

test('sandbox process denies reads and writes to server files and cannot start other processes', async t => {
  const dir = temp(t);
  const guarded = join(dir, 'server-settings.json');
  const probe = join(dir, 'probe.mjs');
  await writeFile(guarded, 'server sentinel');
  await writeFile(probe, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const attempt = action => {
      try { action(); return 'allowed'; } catch (error) { return error.code; }
    };
    const file = ${JSON.stringify(guarded)};
    process.stdout.write(JSON.stringify([
      attempt(() => readFileSync(file)),
      attempt(() => writeFileSync(file, 'modified')),
      attempt(() => spawnSync(process.execPath, ['--version'])),
    ]));
  `);
  const child = spawnSync(execPath, toolProcessArgs(probe), {
    encoding: 'utf8', env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), Array(3).fill('ERR_ACCESS_DENIED'));
  assert.equal(await readFile(guarded, 'utf8'), 'server sentinel');
  assert.deepEqual(await runLocalTool('health', {}), { restricted: true });
});

test('tool broker rejects paths and keeps draft data separate from a same-named server file', async t => {
  const dir = temp(t);
  const guarded = join(dir, 'server-settings.json');
  await writeFile(guarded, 'server sentinel');
  const registry = createToolRegistry();
  const drafts = new Map();
  const saved = [];
  const context = { runInput, drafts, writeDraft: (...args) => saved.push(args) };
  await assert.rejects(registry.execute({
    ...draft, arguments: { ...draft.arguments, filename: '../server-settings.json' },
  }, context), { status: 422 });
  await assert.rejects(registry.execute({ name: 'exec_shell', arguments: {} }, context), { status: 403 });
  assert.equal(drafts.size, 0);
  await registry.execute(draft, context);
  assert.deepEqual(saved, [['main', { name: 'server-settings.json', bytes: 'draft' }]]);
  assert.equal(drafts.get('main').content, 'draft');
  assert.equal(await readFile(guarded, 'utf8'), 'server sentinel');
});

test('unavailable sandbox and a cancelled tool call cannot persist a draft', async t => {
  const dir = temp(t);
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\neral-missing-' + process.pid : join(dir, 'missing.sock');
  const sandbox = createSocketToolSandbox(path);
  const registry = createToolRegistry({ runTool: sandbox.run });
  const writeDraft = t.mock.fn();
  const context = { runInput, drafts: new Map(), writeDraft };
  await assert.rejects(registry.execute(draft, context), { code: 'tool_sandbox_unavailable', status: 503 });
  const cancelled = new AbortController();
  cancelled.abort(new Error('test cancellation'));
  await assert.rejects(registry.execute(draft, { ...context, signal: cancelled.signal }), /test cancellation/);
  assert.equal(writeDraft.mock.callCount(), 0);
  assert.equal(context.drafts.size, 0);
});
