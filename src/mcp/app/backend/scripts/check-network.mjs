import { createInterface } from 'node:readline/promises';
import { runNetworkCheck } from '../src/net/network-check.mjs';

const messages = {
  INVALID_CODE: '请输入完整的网络测试码，仅支持内置公网中继。',
  RELAY_UNAVAILABLE: '20 秒内未取得公网中继地址。请检查网络，稍后重试。',
  TIMEOUT: '等待对端超时。', CHECKSUM_MISMATCH: '数据长度或校验结果异常。',
  CANCELLED: '已取消。', CONNECTION_FAILED: '无法连接对端，请检查网络和测试码。',
};
const ui = createInterface({ input: process.stdin, output: process.stdout });
const stop = new AbortController();
ui.once('SIGINT', () => stop.abort());
const prompt = question => ui.question(question, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(180000)]) });
try {
  const choice = process.argv[2] || (await prompt('1 本机公网自检   2 发起双机测试   3 加入双机测试\n请选择  ')).trim();
  const mode = {1:'self', 2:'host', 3:'join'}[choice];
  if (!mode) throw Error('选项无效');
  const code = mode === 'join' ? await prompt('请粘贴一次性网络测试码  ') : undefined;
  const result = await runNetworkCheck({mode, code, signal: stop.signal, onUpdate(status) {
    if (status.phase === 'connecting') console.log('正在连接内置公网中继…');
    if (status.phase === 'waiting') console.log('请将以下一次性测试码发给对端，三分钟内有效，不含项目权限。\n'+status.code);
  }});
  console.log('128 KiB 随机数据校验通过，传输校验用时', result.elapsedMs, 'ms');
  console.log('连接结束时路径', ({direct:'直连',relay:'中继'})[result.path] || '未知');
  console.log('握手后接收增量（包含协议开销） 中继', result.relayRxBytes, 'B，直连', result.directRxBytes, 'B');
  if (mode === 'self') console.log('本机自检完成，此结果不能证明两台设备异网可达。');
  if (mode === 'host') console.log('对端已回传正确摘要。');
} catch(e) {
  console.error('网络测试未通过',stop.signal.aborted ? '已取消' : e.name==='AbortError'?'已超时':messages[e.code] ?? e.message);
  process.exitCode=1;
} finally {
  ui.close();
}
