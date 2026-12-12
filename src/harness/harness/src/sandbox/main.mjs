import { createToolSandboxServer, listenToolSandbox } from './server.mjs';

const socket = process.env.HARNESS_SANDBOX_SOCKET;
try {
  if (!socket) throw new Error('Sandbox socket required');
  process.umask(0o077);
  const server = await listenToolSandbox(createToolSandboxServer({ authToken: process.env.HARNESS_SANDBOX_TOKEN }), socket);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  console.log(JSON.stringify({ stage: 'tool_sandbox_ready' }));
} catch {
  console.error(JSON.stringify({ stage: 'tool_sandbox_start_failed' }));
  process.exitCode = 1;
}
