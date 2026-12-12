import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const input = () => readFile('提纲.md', 'utf8');
if (process.argv.includes('--wait')) {
  await writeFile('running', 'temporary', { flag: 'wx' });
  setInterval(() => {}, 1000);
} else if (process.argv.includes('--verify')) {
  await writeFile('scratch.txt', 'temporary', { flag: 'wx' });
  process.stdout.write('verified ' + await input());
} else {
  const methods = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stdio-fixture', version: '1.0.0' },
    }),
    'tools/list': () => ({ tools: [
      { name: 'read_outline', description: 'Read the staged outline.', inputSchema: { type: 'object', additionalProperties: false } },
      { name: 'hidden_tool', inputSchema: { type: 'object' } },
    ] }),
    'tools/call': async ({ name }) => {
      if (name !== 'read_outline') throw new Error('Unexpected tool');
      return { content: [{ type: 'text', text: await input() + ' | has_service_token=' + Boolean(process.env.HARNESS_SERVICE_TOKEN) }] };
    },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.id === undefined) continue;
    const handler = methods[frame.method];
    const reply = handler ? { result: await handler(frame.params) }
      : { error: { code: -32601, message: 'Method not found' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...reply }) + '\n');
  }
}
