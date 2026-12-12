import { RunError } from '../domain/run.mjs';
import { loadPluginConfig } from './config.mjs';
import { createLocalPluginClient } from './local.mjs';
import { createPluginRuntime } from './runtime.mjs';

export async function configurePlugins({ filename, socket, allowedInternalHosts,
  authToken = process.env.HARNESS_PLUGIN_HOST_TOKEN, defaultRoutePolicy = 'internal_only',
}) {
  const config = await loadPluginConfig(filename);
  const needsLocal = config.commands.length || config.mcp.some(entry => entry.transport === 'stdio');
  const local = socket && createLocalPluginClient(socket, { authToken });
  if (needsLocal && (!local || !await local.ready())) throw new RunError('plugin_host_unavailable', 503);
  return createPluginRuntime({ config, local, allowedInternalHosts, defaultRoutePolicy });
}
