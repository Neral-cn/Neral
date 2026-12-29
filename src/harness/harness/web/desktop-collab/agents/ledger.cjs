'use strict';

// 通用本地 JSON 持久化事务层。
//
// 只解决一件事：把「读快照 → 改草稿 → 原子落盘 → 对读方可见」做成事务。
// 不实现任何业务语义，不认识 sessions / messages / jobs / receipts 的内容。
//
// 单进程单实例：不做跨进程文件锁。同一实例内的 transact 严格串行；
// 同机另一个进程写同一 root 不在保证范围内。

const fs = require('node:fs');
const path = require('node:path');

// 账本文件名固定，调用方只给 root 目录。
const STATE_FILE = 'ledger.json';
// 落盘格式版本。读到未知版本一律视为损坏，不猜测迁移。
const FORMAT = 1;

// 空账本的形状。业务通过 transact 在其上追加自己的键。
function defaults() {
  return { sessions: {}, messages: [], jobs: [], receipts: {} };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function corrupt(reason) {
  const error = new Error('ledger corrupt: ' + reason);
  error.code = 'LEDGER_CORRUPT';
  return error;
}

// createLedger(root) 同步返回控制器；磁盘读写都在返回的方法里异步完成。
function createLedger(root) {
  if (typeof root !== 'string' || !root) throw new TypeError('root required');
  const file = path.join(root, STATE_FILE);

  let committed = null; // 已在磁盘确认过的数据；null 表示尚未加载
  let ready = null; // 初次加载的 promise，失败后复用同一个 rejection
  let queue = Promise.resolve(); // transact 串行链
  let seq = 0; // 临时文件名序号，避免同进程内重名

  async function load() {
    let raw;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      // 文件不存在是正常的首次启动，用默认值；其它 IO 错误照实抛出。
      if (error.code === 'ENOENT') return defaults();
      throw error;
    }
    // 空文件通常意味着上次写入未完成，按损坏处理而不是静默重置。
    if (!raw.trim()) throw corrupt('empty file');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt('invalid JSON');
    }
    if (!isPlainObject(parsed)) throw corrupt('root is not an object');
    if (parsed.format !== FORMAT) throw corrupt('unexpected format ' + String(parsed.format));
    if (!isPlainObject(parsed.data)) throw corrupt('data is not an object');
    return parsed.data;
  }

  function ensure() {
    if (committed !== null) return Promise.resolve(committed);
    ready ??= load().then((data) => {
      committed = data;
      return data;
    });
    return ready;
  }

  // 写唯一临时文件再 rename，保证读方永远看到完整的旧版本或完整的新版本。
  async function persist(data) {
    const payload = JSON.stringify({ format: FORMAT, data }, null, 2);
    await fs.promises.mkdir(root, { recursive: true });
    const tmp = file + '.' + process.pid + '.' + (++seq) + '.tmp';
    try {
      await fs.promises.writeFile(tmp, payload, 'utf8');
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    // 以落盘内容回填内存：JSON 会丢弃 undefined 等不可序列化值，
    // 用解析结果作为新状态可保证内存与磁盘不会分叉。
    return JSON.parse(payload).data;
  }

  async function read() {
    const data = await ensure();
    // 深拷贝：调用方拿到的是快照，改它不会影响账本。
    return structuredClone(data);
  }

  function transact(fn) {
    if (typeof fn !== 'function') throw new TypeError('fn required');
    const run = queue.then(async () => {
      const base = await ensure();
      // 草稿与已提交状态完全隔离：fn 里的任何改动在落盘前都不可见。
      const draft = structuredClone(base);
      const result = await fn(draft);
      // 落盘成功才切换可见状态；失败时 committed 保持原值。
      committed = await persist(draft);
      return result;
    });
    // 队列只吸收 rejection，避免一次失败永久卡死后续事务；
    // run 本身仍向调用方抛出原错误。
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return { read, transact };
}

module.exports = { createLedger };
