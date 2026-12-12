import { readConfig } from '../config.mjs';
import { listenPrivateSocket } from '../sandbox/server.mjs';
import { parseCodeHostConfig } from './config.mjs';
import { createCodingHost } from './host.mjs';

try {
  const socket = process.env.HARNESS_CODING_SOCKET;
  if (!socket) throw new Error('A coding host socket is required');
  process.umask(0o077);
  const config = parseCodeHostConfig(await readConfig(process.env.HARNESS_CODING_HOST_FILE));
  const host = await createCodingHost(config, { authToken: process.env.HARNESS_CODING_HOST_TOKEN });
  const server = await listenPrivateSocket(host, socket);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  console.log(JSON.stringify({ stage: 'coding_host_ready' }));
} catch {
  console.error(JSON.stringify({ stage: 'coding_host_start_failed' }));
  process.exitCode = 1;
}
