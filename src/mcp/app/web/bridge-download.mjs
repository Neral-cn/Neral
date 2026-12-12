// 子进程：用当前成员自己的 neral-m01-member-v1 状态打开私网客户端，按 info hash 找到
// 该项目已登记的版本，调用 downloadVersion 校验分片与 SHA-256 后写入临时文件。
// 结果通过 stdout 的 JSON 行报告；取消由父进程终止本进程并清理临时目录。
import { copyFile, readFile, rm, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');

try {
  const root = process.env.NERAL_BACKEND_ROOT;
  if (!root) throw Object.assign(new Error('缺少 NERAL_BACKEND_ROOT'), { code: 'BRIDGE_UNAVAILABLE' });
  const { openMember } = await import(pathToFileURL(join(root, 'src', 'net', 'client.mjs')).href);
  const state = JSON.parse(await readFile(process.env.NERAL_MEMBER_STATE, 'utf8'));
  if (state.projectId !== process.env.NERAL_EXPECTED_PROJECT
      || (process.env.NERAL_EXPECTED_MEMBER && state.memberId !== process.env.NERAL_EXPECTED_MEMBER)) {
    throw Object.assign(new Error('本机成员状态与配置的项目或成员不匹配'), { code: 'BRIDGE_MEMBER_MISMATCH' });
  }
  const { trackerAddress } = await import(pathToFileURL(join(root, 'src', 'net', 'project-host.mjs')).href);
  if (process.env.NERAL_EXPECTED_TRACKER && trackerAddress(state.hostId, state.projectId) !== process.env.NERAL_EXPECTED_TRACKER) {
    throw Object.assign(new Error('该种子引用不属于当前私网项目'), { code: 'BRIDGE_MEMBER_MISMATCH' });
  }
  const checkOnly = process.env.NERAL_BRIDGE_CHECK_ONLY === '1';
  const infoHash = String(process.env.NERAL_EXPECTED_INFO_HASH || '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(infoHash)) throw Object.assign(new Error('缺少合法的 info hash'), { code: 'VALIDATION_ERROR' });
  const output = process.env.NERAL_OUTPUT;
  if (!checkOnly && !output) throw Object.assign(new Error('缺少输出路径'), { code: 'BRIDGE_FAILED' });
  const member = await openMember(state, { identityFile: process.env.NERAL_MEMBER_IDENTITY });
  const findVersion = async () => {
    let cursor;
    let found;
    do {
      const page = await member.files(cursor);
      found = (page.versions ?? []).find((item) => String(item.infoHash).toLowerCase() === infoHash
        && (!process.env.NERAL_EXPECTED_VERSION || item.versionId === process.env.NERAL_EXPECTED_VERSION));
      cursor = page.nextCursor ?? undefined;
    } while (!found && cursor);
    if (found && found.status !== 'available' && await member.hostFileAvailable(found.versionId)) {
      found = { ...found, status: 'available' };
    }
    return found;
  };
  let version;
  try {
    version = await findVersion();
    if (!version) throw Object.assign(new Error('私网中没有这个 info hash 的已登记版本'), { code: 'BRIDGE_VERSION_UNREGISTERED' });
    if (process.env.NERAL_EXPECTED_SHA256 && version.sha256 !== process.env.NERAL_EXPECTED_SHA256) {
      throw Object.assign(new Error('文件与登记的 SHA-256 不一致'), { code: 'CHECKSUM_MISMATCH' });
    }
    if (checkOnly) {
      send({ event: 'authorized' });
    } else {
      if (version.status !== 'available') throw Object.assign(new Error('种源当前未连接，等待做种'), { code: 'SEED_UNAVAILABLE' });
      send({ event: 'version', name: version.name, length: version.length, sha256: version.sha256 });
      let result;
      try {
        const localSource = process.env.NERAL_LOCAL_SEED;
        if (localSource && process.env.NERAL_EXPECTED_SHA256) {
          // 本机正在做种的原始副本可以直接复制，父进程仍校验复制结果的 SHA-256。
          const size = await copyFile(localSource, output).then(() => stat(output)).then((file) => file.size).catch(() => null);
          if (size === version.length) result = { name: version.name, length: size, sha256: version.sha256 };
          else await rm(output, { force: true });
        }
        result ??= await member.downloadVersion(version.versionId, output);
      } catch (cause) {
        // 种源可能刚离线（例如提供做种的成员设备已关闭）：稍候按登记状态如实报告等待做种，
        // 而不是把连接超时留在失败列表里让用户无从判断。
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const fresh = await findVersion().catch(() => null);
        if (!fresh || fresh.status !== 'available') {
          throw Object.assign(new Error('种源当前未连接，等待做种'), { code: 'SEED_UNAVAILABLE' });
        }
        throw cause;
      }
      send({ event: 'done', name: result.name, size: result.length, sha256: result.sha256 });
    }
  } finally {
    await member.close();
  }
} catch (error) {
  send({ event: 'error', code: error.code ?? 'BRIDGE_DOWNLOAD_FAILED', message: error.message ?? String(error) });
  process.exitCode = 1;
}
