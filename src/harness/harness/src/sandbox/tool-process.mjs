import { executeSandboxTool, maxWireBytes, readSandboxMessage } from './protocol.mjs';

try {
  const { name, input } = await readSandboxMessage(process.stdin);
  const output = JSON.stringify(executeSandboxTool(name, input));
  if (Buffer.byteLength(output) > maxWireBytes) throw new RangeError('Sandbox result too large');
  process.stdout.write(output);
} catch {
  process.exitCode = 1;
}
