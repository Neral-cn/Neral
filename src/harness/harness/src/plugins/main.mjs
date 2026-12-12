import { readConfig } from '../config.mjs';
import { listenPrivateSocket } from '../sandbox/server.mjs';
import { parsePluginHostConfig } from './config.mjs';
import { createPluginHost } from './host.mjs';

try {
  const socket = process.env.HARNESS_PLUGIN_SOCKET;
  if (!socket) throw new Error('Plugin socket required');
  process.umask(0o077);
  const config = parsePluginHostConfig(await readConfig(process.env.HARNESS_PLUGIN_HOST_FILE));
  const host = await createPluginHost(config, { authToken: process.env.HARNESS_PLUGIN_HOST_TOKEN });
  const server = await listenPrivateSocket(host, socket);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  console.log(JSON.stringify({ stage: 'plugin_host_ready' }));
} catch {
  console.error(JSON.stringify({ stage: 'plugin_host_start_failed' }));
  process.exitCode = 1;
}
