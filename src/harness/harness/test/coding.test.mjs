import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { configureCoding } from '../src/coding/runtime.mjs';
import { parseCodeHostConfig } from '../src/coding/config.mjs';
import { createCodingHost } from '../src/coding/host.mjs';
import { createRuntimeRoutes } from '../src/providers/runtime-routes.mjs';
import { RunService } from '../src/run-service.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { listenPrivateSocket } from '../src/sandbox/server.mjs';
import { openSQLite } from '../src/store/run-store.mjs';
import { Worker } from '../src/worker.mjs';
import { fixturePort, own, seed, temp } from './fixtures.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
const call = (id, name, args) => ({ type: 'tool_call', call_id: id, name, arguments_json: JSON.stringify(args) });
const turn = (...calls) => [...calls, { type: 'usage', input_tokens: 60, output_tokens: 20 },
  { type: 'stop', finish_reason: 'tool_calls' }];
const results = request => Object.fromEntries(request.messages.filter(item => item.role === 'tool')
  .map(item => [item.call_id, JSON.parse(item.content)]));

test('repository task restores edits, rejects stale checks, and delivers an applicable Git patch', { timeout: 45_000 }, async t => {
  const dir = temp(t);
  seed(dir);
  const source = join(dir, 'source');
  const scratch = join(dir, 'scratch');
  await mkdir(source);
  await mkdir(scratch);
  git(source, 'init', '-q');
  await writeFile(join(source, 'AGENTS.md'), 'Run verify before finishing.\n');
  await writeFile(join(source, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(source, 'value.mjs'), 'export const value = 1;\n');
  await writeFile(join(source, 'verify.mjs'), `
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { value } from './value.mjs';
assert.equal(value, 2);
writeFileSync('test-output.txt', 'This file belongs to the check copy.');
console.log('verified value');
`);
  git(source, 'add', '.');
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial fixture');
  const base_commit = git(source, 'rev-parse', 'HEAD').trim();
  const binding = { project_id: 'bookstore', repository_id: 'sample', base_commit };
  const host = await createCodingHost(parseCodeHostConfig({
    ...binding, source, checks: [{ id: 'verify', command: process.execPath, args: ['verify.mjs'] }],
  }), { workspaceRoot: scratch });
  const socket = process.platform === 'win32'
    ? '\\\\.\\pipe\\neral-coding-test-' + process.pid : join(dir, 'coding.sock');
  await listenPrivateSocket(host, socket);
  own(dir, () => new Promise(resolve => { host.close(resolve); host.closeAllConnections(); }));
  const filename = join(dir, 'coding.json');
  await writeFile(filename, JSON.stringify({ repositories: [{ ...binding, task_ids: ['t2'], agent_ids: ['agent'] }] }));
  const coding = await configureCoding({ filename, socket });
  assert.equal(coding.attach({ project_id: 'bookstore', agent_id: 'other', task_id: 't2' }).code, undefined);
  assert.equal(coding.attach({ project_id: 'other', agent_id: 'agent', task_id: 't2' }).code, undefined);
  const { port, state } = fixturePort(dir);
  const database = join(dir, 'coding-test.sqlite');
  let store = await openSQLite(database, { checkpointKey: 'ab'.repeat(32) });
  own(dir, () => store.close());
  const routes = createRuntimeRoutes({
    routes: [{ id: 'demo-template', zone: 'internal', dialect: 'replay' }], coding,
    replayConfig: { 'demo-template': { turns: [
      request => {
        const instructions = JSON.parse(request.system).coding_workspace;
        assert.equal(instructions.base_commit, base_commit);
        assert.equal(instructions.instructions.file, 'AGENTS.md');
        assert.match(instructions.instructions.content, /Run verify/);
        return turn(
          call('list', 'code_list', {}), call('grep', 'code_search', { query: 'value = 1' }),
          call('read', 'code_read', { path: 'value.mjs' }), call('escape', 'code_read', { path: '../workspace.json' }),
          call('ignored', 'code_create', { path: 'ignored.txt', content: 'This file cannot accompany the patch.' }),
          call('wrong_check', 'code_check', { check: 'unregistered' }),
          call('red', 'code_check', { check: 'verify' }),
          call('empty', 'finish', { summary: 'Missing patch.' }),
        );
      },
      request => {
        const output = results(request);
        assert.ok(output.list.files.includes('value.mjs'));
        assert.match(output.grep.matches, /value\.mjs:1/);
        assert.match(output.read.content, /value = 1/);
        assert.equal(output.escape.code, 'coding_path_denied');
        assert.equal(output.ignored.code, 'coding_path_ignored');
        assert.equal(output.wrong_check.code, 'coding_check_denied');
        assert.equal(output.red.exit_code, 1);
        assert.equal(output.empty.code, 'coding_changes_required');
        return turn(
          call('edit', 'code_edit', { path: 'value.mjs', old_text: 'value = 1', new_text: 'value = 2' }),
          call('green', 'code_check', { check: 'verify' }),
          call('ask', 'ask_user', { question: 'Should a note be included?' }),
        );
      },
      request => {
        assert.match(request.messages.find(item => item.call_id === 'ask').content, /Add a note/);
        return turn(
          call('restored', 'code_diff', {}),
          call('note', 'code_create', { path: 'docs/change.md', content: 'The value is now two.\n' }),
          call('stale', 'finish', { summary: 'A stale test must not authorize delivery.' }),
        );
      },
      request => {
        const output = results(request);
        assert.match(output.restored.patch, /\+export const value = 2/);
        assert.equal(output.stale.code, 'coding_required_checks_pending');
        return turn(call('verified', 'code_check', { check: 'verify' }), call('finish', 'finish', { summary: 'Verified the repository change.' }));
      },
    ] } },
  });
  await new Scheduler({ project: port, store, routes }).scan();
  assert.equal(await new Worker({ project: port, store, routes }).once(), true);
  const [waiting] = await new RunService(store).list(binding.project_id, 't2');
  assert.equal(waiting.state, 'waiting_user', JSON.stringify(await new RunService(store).detail(binding.project_id, waiting.id)));
  assert.deepEqual(await readdir(scratch), []);
  await store.close();
  store = await openSQLite(database, { checkpointKey: 'ab'.repeat(32) });
  const service = new RunService(store);
  await service.resume(binding.project_id, waiting.id, { expected_step: waiting.step, answer: 'Add a note.' });
  assert.equal(await new Worker({ project: port, store, routes }).once(), true);
  const detail = await service.detail(binding.project_id, waiting.id);
  assert.equal(detail.run.state, 'succeeded', JSON.stringify(detail));
  const project = state().projects[binding.project_id];
  const task = project.tasks.find(item => item.id === 't2');
  assert.equal(task.status, 'review');
  const delivered = project.files.filter(file => task.outputs.includes(file.id));
  const data = name => readFile(join(dir, delivered.find(file => file.name === name).hash + '.blob'), 'utf8');
  const patch = await data('changes.patch');
  const evidence = JSON.parse(await data('checks.json'));
  assert.match(patch, /new file mode 100644/);
  assert.doesNotMatch(patch, /test-output\.txt|ignored\.txt/);
  assert.equal(evidence.base_commit, base_commit);
  assert.equal(evidence.checks[0].patch_sha256, delivered.find(file => file.name === 'changes.patch').hash);
  assert.match(evidence.checks[0].stdout, /verified value/);
  assert.equal(evidence.checks[0].exit_code, 0);
  assert.equal(git(source, 'status', '--porcelain'), '');
  assert.equal(await readFile(join(source, 'value.mjs'), 'utf8'), 'export const value = 1;\n');
  assert.deepEqual(await readdir(scratch), []);

  const independent = join(dir, 'independent');
  git(dir, 'clone', '-q', '--', source, independent);
  const patchFile = join(dir, 'delivery.patch');
  await writeFile(patchFile, patch);
  git(independent, 'apply', '--check', patchFile);
  git(independent, 'apply', patchFile);
  assert.match(execFileSync(process.execPath, ['verify.mjs'], { cwd: independent, encoding: 'utf8' }), /verified value/);
});
