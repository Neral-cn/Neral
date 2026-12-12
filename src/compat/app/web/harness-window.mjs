import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const executable = fileURLToPath(new URL('../../Neral-Harness.exe', import.meta.url));
export async function launchHarness(req, res) {
  const reply = status => res.writeHead(status, { 'Cache-Control': 'no-store' }).end();
  if (req.method !== 'POST' || req.headers.origin !== 'http://' + req.headers.host ||
      req.headers['x-neral-window'] !== 'harness' || req.headers['sec-fetch-site'] !== 'same-origin') {
    return reply(403);
  }
  const child = spawn(executable, [], { stdio: 'ignore', detached: true, windowsHide: false });
  child.once('error', () => reply(503));
  child.once('spawn', () => { child.unref(); reply(204); });
}

