import { createConfiguredProject, integer, openConfiguredStore, readConfig } from './config.mjs';
import { createRuntimeRoutes } from './providers/runtime-routes.mjs';
import { startRuntime } from './runtime.mjs';
import { createSafeLogRecord } from './security/redaction.mjs';
import { createSocketToolSandbox } from './sandbox/client.mjs';
import { configureCoding } from './coding/runtime.mjs';

const emit = data => console.log(JSON.stringify(createSafeLogRecord(data)));

async function main() {
  const [{ port: project, allowedInternalHosts }, routeConfig] = await Promise.all([
    createConfiguredProject(), readConfig(process.env.HARNESS_ROUTES_FILE),
  ]);
  if (!await project.ready()) throw new Error('Shared project server needs Harness runtime control support');
  if (!Array.isArray(routeConfig) || !routeConfig.some(route => route.enabled !== false)) throw new Error('No model routes configured');
  const maxRounds = integer('HARNESS_MAX_TURNS', 12);
  const modelTimeoutMs = integer('HARNESS_CALL_TIMEOUT_MS', 60_000);
  const maxRunMs = integer('HARNESS_TOTAL_DEADLINE_MS', 600_000);
  const slots = integer('HARNESS_WORKER_CONCURRENCY', 2);
  const socket = process.env.HARNESS_SANDBOX_SOCKET;
  if (!socket && !process.env.HARNESS_SQLITE_PATH) throw new Error('A sandbox service is required for deployment');
  const sandbox = socket && createSocketToolSandbox(socket, { authToken: process.env.HARNESS_SANDBOX_TOKEN });
  if (sandbox && !await sandbox.ready()) throw new Error('Sandbox service unavailable');
  const defaultRoutePolicy = process.env.HARNESS_DEFAULT_ROUTE_POLICY || 'internal_only';
  const plugins = process.env.HARNESS_PLUGINS_FILE && await (await import('./plugins/bootstrap.mjs')).configurePlugins({
    filename: process.env.HARNESS_PLUGINS_FILE, socket: process.env.HARNESS_PLUGIN_SOCKET, allowedInternalHosts,
    authToken: process.env.HARNESS_PLUGIN_HOST_TOKEN, defaultRoutePolicy,
  });
  const coding = process.env.HARNESS_CODING_FILE && await configureCoding({
    filename: process.env.HARNESS_CODING_FILE, socket: process.env.HARNESS_CODING_SOCKET,
    authToken: process.env.HARNESS_CODING_HOST_TOKEN,
  });
  const routes = createRuntimeRoutes({
    routes: routeConfig.filter(route => defaultRoutePolicy === 'cloud_allowed' || route.zone === 'internal'),
    allowedInternalHosts, limits: { maxTurns: maxRounds, callTimeoutMs: modelTimeoutMs, totalDeadlineMs: maxRunMs },
    runTool: sandbox?.run, plugins, coding,
  });
  if (!routes.size) throw new Error('No routes match the deployment policy');
  const store = await openConfiguredStore();
  const runtime = startRuntime({
    store, project, routes, slots, refTimers: true,
    maxRunMs, limits: { maxRounds, modelTimeoutMs },
    onError: error => emit({ timestamp: new Date().toISOString(), stage: 'runtime_error', error_code: error.code ?? 'INTERNAL_ERROR' }),
    onBlocked: data => emit({
      timestamp: new Date().toISOString(), stage: 'dispatch_blocked',
      project_id: data.project_id, task_id: data.task_id, error_code: data.code,
    }),
    onLog: emit,
  });
  emit({ stage: 'worker_started' });
  let stopping;
  const stop = () => stopping ??= (async () => {
    runtime.pauseDispatch();
    await runtime.drain();
    await store.close();
  })();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    stop().catch(() => { process.exitCode = 1; });
  });
}

main().catch(() => {
  emit({ stage: 'worker_start_failed', error_code: 'STARTUP_FAILED' });
  process.exitCode = 1;
});
