const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { inspectFolder, inspectRepo, createWorktree, statusWorktree } = require('./worktrees.cjs');

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

function run(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, encoding: 'utf8', env: cleanEnv(), ...options },
      (error, stdout, stderr) => {
        if (!error || options.okExit?.includes(error.code)) return resolve({ code: error ? error.code : 0, stdout, stderr });
        reject(new Error('git ' + args.join(' ') + ': ' + (stderr || error.message)));
      });
  });
}

async function fixture() {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neral-wt-test-')));
  const repo = path.join(tmp, 'repo');
  const root = path.join(tmp, 'sessions');
  await fs.mkdir(repo);
  await fs.mkdir(root);
  await run(repo, ['init', '-q', '-b', 'main']);
  await run(repo, ['config', 'user.email', 'test@neral.local']);
  await run(repo, ['config', 'user.name', 'Neral Test']);
  await fs.writeFile(path.join(repo, 'app.js'), 'console.log(1);\n');
  await fs.mkdir(path.join(repo, 'src'));
  await fs.writeFile(path.join(repo, 'src', 'index.js'), 'module.exports = 1;\n');
  await run(repo, ['add', '.']);
  await run(repo, ['commit', '-q', '-m', 'base']);
  return { tmp, repo, root };
}

const cleanup = tmp => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });

test('inspectRepo 返回规范根与 HEAD，子目录与尾部斜杠结果一致', async () => {
  const { tmp, repo } = await fixture();
  try {
    const head = (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    const direct = await inspectRepo(repo);
    assert.equal(direct.repo, repo);
    assert.equal(direct.base, head);
    assert.match(direct.base, /^[0-9a-f]{40}$/);

    const nested = await inspectRepo(path.join(repo, 'src'));
    assert.equal(nested.repo, repo);
    assert.equal(nested.base, head);

    await run(repo, ['checkout', '-q', '-b', 'next']);
    await fs.writeFile(path.join(repo, 'app.js'), 'console.log(2);\n');
    await run(repo, ['commit', '-q', '-am', 'next']);
    const moved = await inspectRepo(repo);
    assert.notEqual(moved.base, head);
    assert.equal(moved.base, (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim());
  } finally { await cleanup(tmp); }
});

test('三个 worktree 并行创建后各自独立，改动互不可见', async () => {
  const { tmp, repo, root } = await fixture();
  try {
    const { base } = await inspectRepo(repo);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const made = await Promise.all(ids.map(id => createWorktree({ repo, id, base, root })));

    assert.deepEqual(made.map(item => path.dirname(item.cwd)).filter(dir => dir !== root), []);
    assert.equal(new Set(made.map(item => item.cwd)).size, 3);
    assert.equal(new Set(made.map(item => item.branch)).size, 3);
    for (const [index, item] of made.entries()) {
      assert.equal(item.cwd, path.join(root, ids[index]));
      assert.equal(item.base, base);
      assert.equal(item.branch, 'neral/' + ids[index]);
      assert.equal(await fs.readFile(path.join(item.cwd, 'app.js'), 'utf8'), 'console.log(1);\n');
      assert.equal(await fs.readFile(path.join(item.cwd, 'src', 'index.js'), 'utf8'), 'module.exports = 1;\n');
      assert.deepEqual(await statusWorktree(item.cwd), { dirty: false, files: [] });
    }

    const listed = (await run(repo, ['worktree', 'list', '--porcelain'])).stdout
      .split(/\r?\n/).filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
    assert.equal(listed.length, 4);

    await fs.writeFile(path.join(made[0].cwd, 'app.js'), 'console.log(9);\n');
    await fs.writeFile(path.join(made[0].cwd, 'src', 'extra.js'), 'export default 0;\n');
    assert.deepEqual(await statusWorktree(made[0].cwd),
      { dirty: true, files: ['app.js', 'src/extra.js'] });
    assert.deepEqual(await statusWorktree(made[1].cwd), { dirty: false, files: [] });
    assert.deepEqual(await statusWorktree(made[2].cwd), { dirty: false, files: [] });
    assert.deepEqual(await statusWorktree(repo), { dirty: false, files: [] });

    await run(made[0].cwd, ['add', 'app.js', 'src/extra.js']);
    assert.deepEqual(await statusWorktree(made[0].cwd),
      { dirty: true, files: ['app.js', 'src/extra.js'] });
    await run(made[0].cwd, ['commit', '-q', '-m', 'session one']);
    assert.deepEqual(await statusWorktree(made[0].cwd), { dirty: false, files: [] });
    assert.equal((await run(made[0].cwd, ['rev-parse', 'HEAD'])).stdout.trim() !== base, true);
    assert.equal((await run(made[1].cwd, ['rev-parse', 'HEAD'])).stdout.trim(), base);
    assert.equal((await run(repo, ['rev-parse', 'main'])).stdout.trim(), base);
  } finally { await cleanup(tmp); }
});

test('外部 GIT_* 环境变量不会把命令引到另一个仓库', async () => {
  const one = await fixture();
  const two = await fixture();
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.GIT_DIR = path.join(two.repo, '.git');
  process.env.GIT_WORK_TREE = two.repo;
  process.env.GIT_INDEX_FILE = path.join(two.repo, '.git', 'index');
  process.env.GIT_OBJECT_DIRECTORY = path.join(two.repo, '.git', 'objects');
  try {
    const info = await inspectRepo(one.repo);
    assert.equal(info.repo, one.repo);
    assert.equal(info.base, (await run(one.repo, ['rev-parse', 'HEAD'])).stdout.trim());

    const made = await createWorktree({ repo: one.repo, id: randomUUID(), root: one.root });
    assert.equal(made.cwd, path.join(one.root, path.basename(made.cwd)));
    assert.deepEqual(await statusWorktree(made.cwd), { dirty: false, files: [] });

    const branches = (await run(one.repo, ['branch', '--list', made.branch])).stdout.trim();
    assert.ok(branches.endsWith(made.branch));
    assert.equal((await run(two.repo, ['branch', '--list', made.branch])).stdout.trim(), '');
    assert.equal((await run(two.repo, ['worktree', 'list'])).stdout.trim().split(/\r?\n/).length, 1);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await cleanup(one.tmp);
    await cleanup(two.tmp);
  }
});

test('仓库 hooks 不会执行，失败 hook 也不影响创建', async () => {
  const { tmp, repo, root } = await fixture();
  try {
    const hooks = path.join(repo, '.git', 'hooks');
    await fs.mkdir(hooks, { recursive: true });
    const hook = path.join(hooks, 'post-checkout');
    await fs.writeFile(hook, '#!/bin/sh\nexit 1\n');
    await fs.chmod(hook, 0o755);

    const control = await run(repo, ['worktree', 'add', '-b', 'control', path.join(root, 'control'), 'HEAD'],
      { okExit: [0, 1, 128] });
    if (control.code !== 0) {
      assert.ok(control.code !== 0, 'unreachable');
      const created = await createWorktree({ repo, id: randomUUID(), root });
      assert.ok(created.branch.startsWith('neral/'));
      assert.deepEqual(await statusWorktree(created.cwd), { dirty: false, files: [] });
    } else {
      await run(repo, ['worktree', 'remove', path.join(root, 'control')]);
      await run(repo, ['branch', '-d', 'control']);
      const created = await createWorktree({ repo, id: randomUUID(), root });
      assert.deepEqual(await statusWorktree(created.cwd), { dirty: false, files: [] });
    }
  } finally { await cleanup(tmp); }
});

test('拒绝非法 id、仓内 root、已存在路径、未知基准与重名分支', async () => {
  const { tmp, repo, root } = await fixture();
  try {
    const { base } = await inspectRepo(repo);
    const reject = async (input, code) => {
      await assert.rejects(() => createWorktree(input), error => error.code === code);
    };
    await reject({ repo, id: 'not-a-uuid', root }, 'worktree_id_invalid');
    await reject({ repo, id: randomUUID(), root: path.join(repo, 'sessions') }, 'worktree_root_denied');
    await reject({ repo, id: randomUUID(), root: repo }, 'worktree_root_denied');
    await reject({ repo, id: randomUUID(), root: path.join(tmp, 'missing') }, 'root_not_found');
    await reject({ repo, id: randomUUID(), root, base: 'deadbeef' }, 'worktree_base_not_found');

    const id = randomUUID();
    const first = await createWorktree({ repo, id, base, root });
    await fs.rm(first.cwd, { recursive: true, force: true });
    await reject({ repo, id, base, root }, 'worktree_branch_exists');

    const occupied = path.join(root, randomUUID());
    await fs.mkdir(occupied);
    await fs.writeFile(path.join(occupied, 'keep.txt'), 'keep');
    await reject({ repo, id: path.basename(occupied), base, root }, 'worktree_exists');
    assert.equal(await fs.readFile(path.join(occupied, 'keep.txt'), 'utf8'), 'keep');
  } finally { await cleanup(tmp); }
});

test('inspectFolder 区分已有提交、未提交仓库与普通文件夹', async () => {
  const { tmp, repo } = await fixture();
  try {
    const ready = await inspectFolder(repo);
    assert.equal(ready.mode, 'worktree');
    assert.equal(ready.repo, repo);
    assert.equal(ready.base, (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim());

    const unborn = path.join(tmp, '未提交 仓库');
    await fs.mkdir(unborn);
    await run(unborn, ['init', '-q']);
    assert.deepEqual(await inspectFolder(unborn), { repo: unborn, mode: 'unborn' });

    const plain = path.join(tmp, '普通 文件夹');
    await fs.mkdir(plain);
    await fs.writeFile(path.join(plain, '笔记.md'), '# 原文件\n');
    assert.deepEqual(await inspectFolder(plain), { repo: plain, mode: 'folder' });
    // 检查不能创建、初始化或改动任何东西。
    assert.deepEqual(await fs.readdir(plain), ['笔记.md']);
  } finally { await cleanup(tmp); }
});

test('inspectFolder 不会把损坏的 Git 仓库降级为直接写入', async () => {
  const { tmp } = await fixture();
  try {
    const broken = path.join(tmp, '损坏仓库');
    await fs.mkdir(path.join(broken, '.git'), { recursive: true });
    await fs.writeFile(path.join(broken, '.git', 'HEAD'), 'not-a-ref\n');
    await assert.rejects(() => inspectFolder(broken), /无法读取此 Git 仓库/);
  } finally { await cleanup(tmp); }
});
