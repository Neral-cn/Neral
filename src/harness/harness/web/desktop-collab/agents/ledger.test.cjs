'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLedger } = require('./ledger.cjs');

// 与 ledger.cjs 内的常量保持一致；控制器只暴露 createLedger，故此处重复一次。
const STATE_FILE = 'ledger.json';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'neral-ledger-'));
}

function statePath(root) {
  return path.join(root, STATE_FILE);
}

test('首次启动返回默认账本形状', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  assert.deepEqual(await ledger.read(), {
    sessions: {},
    messages: [],
    jobs: [],
    receipts: {},
  });
  // 只读不会凭空创建文件。
  assert.equal(fs.existsSync(statePath(root)), false);
});

test('read 返回深拷贝，改动不影响账本内部状态', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  const first = await ledger.read();
  first.messages.push({ id: 'x' });
  first.sessions.abc = { state: 'running' };

  const second = await ledger.read();
  assert.deepEqual(second.messages, []);
  assert.deepEqual(second.sessions, {});
});

test('transact 返回 fn 的返回值并落盘', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);

  const result = await ledger.transact((draft) => {
    draft.sessions.s1 = { id: 's1', state: 'running' };
    draft.messages.push({ id: 'm1', text: 'hello' });
    return { ok: true, count: draft.messages.length };
  });

  assert.deepEqual(result, { ok: true, count: 1 });
  assert.deepEqual(await ledger.read(), {
    sessions: { s1: { id: 's1', state: 'running' } },
    messages: [{ id: 'm1', text: 'hello' }],
    jobs: [],
    receipts: {},
  });
  // 磁盘上确实是可解析的 JSON。
  const onDisk = JSON.parse(fs.readFileSync(statePath(root), 'utf8'));
  assert.equal(onDisk.format, 1);
  assert.deepEqual(onDisk.data.sessions.s1.state, 'running');
});

test('重启后能从磁盘读回已提交数据', async () => {
  const root = tempRoot();
  const first = createLedger(root);
  await first.transact((draft) => {
    draft.jobs.push({ id: 'j1', status: 'queued' });
    draft.receipts.r1 = { key: 'k1', result: 'ok' };
  });

  const reopened = createLedger(root);
  assert.deepEqual(await reopened.read(), {
    sessions: {},
    messages: [],
    jobs: [{ id: 'j1', status: 'queued' }],
    receipts: { r1: { key: 'k1', result: 'ok' } },
  });
});

test('transact 支持异步 fn，且提交前改动对 read 不可见', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const pending = ledger.transact(async (draft) => {
    draft.messages.push({ id: 'slow' });
    await gate;
    return 'done';
  });

  // 尚未提交：read 看不到草稿里的内容。
  assert.deepEqual((await ledger.read()).messages, []);
  release();
  assert.equal(await pending, 'done');
  assert.deepEqual((await ledger.read()).messages, [{ id: 'slow' }]);
});

test('fn 抛错时不污染已提交状态与磁盘', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  await ledger.transact((draft) => {
    draft.sessions.keep = { id: 'keep' };
  });
  const before = fs.readFileSync(statePath(root), 'utf8');

  await assert.rejects(
    () =>
      ledger.transact((draft) => {
        draft.sessions.keep = { id: 'mutated' };
        draft.sessions.ghost = { id: 'ghost' };
        throw new Error('boom');
      }),
    /boom/,
  );

  // 内存里仍是旧值。
  assert.deepEqual(await ledger.read(), {
    sessions: { keep: { id: 'keep' } },
    messages: [],
    jobs: [],
    receipts: {},
  });
  // 磁盘未被写。
  assert.equal(fs.readFileSync(statePath(root), 'utf8'), before);
});

test('异步 fn reject 同样不落盘，且不影响后续事务', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  await assert.rejects(
    () =>
      ledger.transact(async (draft) => {
        draft.messages.push({ id: 'rejected' });
        await Promise.resolve();
        throw new Error('async boom');
      }),
    /async boom/,
  );
  assert.deepEqual((await ledger.read()).messages, []);

  // 队列没有被一次失败卡死。
  const ok = await ledger.transact((draft) => {
    draft.messages.push({ id: 'after' });
    return 'recovered';
  });
  assert.equal(ok, 'recovered');
  assert.deepEqual((await ledger.read()).messages, [{ id: 'after' }]);
});

test('损坏的 JSON 被拒绝，不静默重置', async () => {
  const root = tempRoot();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(statePath(root), '{not json', 'utf8');
  const ledger = createLedger(root);
  await assert.rejects(() => ledger.read(), (error) => error.code === 'LEDGER_CORRUPT');
  // 损坏文件保持原样，没有被覆盖成默认值。
  assert.equal(fs.readFileSync(statePath(root), 'utf8'), '{not json');
});

test('空文件、非对象、版本不符都算损坏', async () => {
  const cases = [
    ['empty', ''],
    ['array', '[]'],
    ['no-format', JSON.stringify({ data: {} })],
    ['bad-version', JSON.stringify({ format: 99, data: {} })],
    ['bad-data', JSON.stringify({ format: 1, data: [] })],
    ['null-data', JSON.stringify({ format: 1, data: null })],
  ];
  for (const [name, content] of cases) {
    const root = tempRoot();
    fs.writeFileSync(statePath(root), content, 'utf8');
    const ledger = createLedger(root);
    await assert.rejects(
      () => ledger.read(),
      (error) => error.code === 'LEDGER_CORRUPT',
      name + ' 应被判为损坏',
    );
  }
});

test('损坏后 transact 也拒绝，且不写坏文件', async () => {
  const root = tempRoot();
  fs.writeFileSync(statePath(root), 'broken', 'utf8');
  const ledger = createLedger(root);
  await assert.rejects(
    () => ledger.transact((draft) => {
      draft.jobs.j = { id: 'j' };
    }),
    (error) => error.code === 'LEDGER_CORRUPT',
  );
  assert.equal(fs.readFileSync(statePath(root), 'utf8'), 'broken');
});

test('并发 transact 串行执行，全部计入且不丢更新', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  const total = 20;

  const results = await Promise.all(
    Array.from({ length: total }, (_, i) =>
      ledger.transact(async (draft) => {
        // 人为让出事件循环，串行断链会在这里暴露丢更新。
        await Promise.resolve();
        draft.jobs.push({ id: 'job-' + i, seq: i });
        draft.messages.push({ id: 'msg-' + i });
        return i;
      }),
    ),
  );

  assert.deepEqual(results, Array.from({ length: total }, (_, i) => i));
  const data = await ledger.read();
  assert.equal(data.jobs.length, total);
  assert.equal(data.messages.length, total);
  // 落盘顺序即提交顺序。
  assert.deepEqual(
    data.messages.map((m) => m.id),
    Array.from({ length: total }, (_, i) => 'msg-' + i),
  );
});

test('并发批次中单个失败不影响其余事务提交', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);

  const outcome = await Promise.allSettled([
    ledger.transact((draft) => {
      draft.messages.push({ id: 'a' });
    }),
    ledger.transact((draft) => {
      draft.messages.push({ id: 'b-should-not-land' });
      throw new Error('mid batch');
    }),
    ledger.transact((draft) => {
      draft.messages.push({ id: 'c' });
    }),
  ]);

  assert.equal(outcome[0].status, 'fulfilled');
  assert.equal(outcome[1].status, 'rejected');
  assert.equal(outcome[2].status, 'fulfilled');
  assert.deepEqual(
    (await ledger.read()).messages.map((m) => m.id),
    ['a', 'c'],
  );
});

test('未定义或不可序列化的值不会让内存与磁盘分叉', async () => {
  const root = tempRoot();
  const ledger = createLedger(root);
  const value = await ledger.transact((draft) => {
    draft.messages.push({ id: 'm', missing: undefined, keep: 1 });
    return 'ok';
  });
  assert.equal(value, 'ok');
  const data = await ledger.read();
  // JSON 丢弃 undefined，read 的结果应与重启后一致。
  assert.deepEqual(data.messages, [{ id: 'm', keep: 1 }]);
  const reopened = createLedger(root);
  assert.deepEqual((await reopened.read()).messages, [{ id: 'm', keep: 1 }]);
});

test('参数校验：root 与 fn 必填', async () => {
  assert.throws(() => createLedger(), TypeError);
  assert.throws(() => createLedger(''), TypeError);
  assert.throws(() => createLedger(42), TypeError);

  const ledger = createLedger(tempRoot());
  assert.throws(() => ledger.transact(), TypeError);
  assert.throws(() => ledger.transact('not a function'), TypeError);
});
