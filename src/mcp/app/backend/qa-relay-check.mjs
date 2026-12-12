import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EndpointTicket } from '@number0/iroh';
import { defaultRelay, openTransport } from './src/net/transport.mjs';
import { readHeader, reply, request } from './src/net/protocol.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const evidenceDir = join(here, '..', '..', 'qa-runtime', 'evidence');
await mkdir(evidenceDir, { recursive: true });
const out = { started_at: new Date().toISOString(), relay_mode: defaultRelay, steps: [] };
let listener;
let client;
try {
  listener = await openTransport({
    relayUrl: defaultRelay,
    async onStream({ stream }) {
      await readHeader(stream);
      await reply(stream, { ok: true, mode: 'relay_only' });
    },
  });
  out.listener_status = listener.status();
  out.steps.push({ name: 'listener_status', value: out.listener_status });

  // relayOnly ticket carries no direct addresses, forcing the relay path.
  const ticket = listener.ticket({ relayOnly: true });
  const address = EndpointTicket.fromString(ticket).endpointAddr();
  out.ticket = { relay_url: address.relayUrl(), direct_addresses: address.directAddresses().length };
  out.steps.push({ name: 'relay_only_ticket', value: out.ticket });

  client = await openTransport({ relayUrl: defaultRelay });
  out.client_status = client.status();
  out.steps.push({ name: 'client_status', value: out.client_status });

  const response = await request(client, ticket, { op: 'relay_only' }, listener.id);
  out.response = response;
  out.steps.push({ name: 'response', value: response });
  out.ok = response?.path === 'relay';
} catch (error) {
  out.ok = false;
  out.error = error?.message ?? String(error);
  out.steps.push({ name: 'error', value: out.error });
} finally {
  await Promise.allSettled([listener?.close(), client?.close()]);
  out.finished_at = new Date().toISOString();
  await writeFile(join(evidenceDir, 'relay-only-result.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
