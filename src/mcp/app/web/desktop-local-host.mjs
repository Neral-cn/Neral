import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export function createDesktopHost(directory, backend, deviceDirectory = join(directory, 'web-devices')) {
  const portFile = join(directory, 'integrated-http.port');
  let running;

  function hasWork() {
    try {
      const devices = JSON.parse(readFileSync(join(deviceDirectory, 'devices.json'), 'utf8'));
      if (Object.values(devices).some(entry => entry && existsSync(entry.stateFile) && existsSync(entry.identityFile))) return true;
    } catch {
      // A missing or invalid web device index does not prevent startup for SQLite projects.
    }
    const database = join(directory, 'neral.sqlite');
    if (!existsSync(database)) return false;
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const columns = db.prepare('PRAGMA table_info(projects)').all();
      if (columns.length) {
        const active = columns.some(({ name }) => name === 'deleted_at') ? ' WHERE deleted_at IS NULL' : '';
        if (db.prepare('SELECT 1 FROM projects' + active + ' LIMIT 1').get()) return true;
      }
      const memberships = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'remote_memberships'").get();
      if (memberships && db.prepare('SELECT 1 FROM remote_memberships LIMIT 1').get()) return true;
      const bindings = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'operator_bindings'").get();
      return Boolean(bindings && db.prepare(`SELECT 1 FROM operator_bindings
        WHERE kind = 'agent' AND revoked_at IS NULL AND expires_at > ? LIMIT 1`).get(new Date().toISOString()));
    } finally {
      db.close();
    }
  }

  function start() {
    running ??= (async () => {
      const { configuredPort, startHost } = await import(pathToFileURL(join(backend, 'src/api/server.mjs')).href);
      const { createNetworkIntegration } = await import(pathToFileURL(join(backend, 'src/net/integration.mjs')).href);
      const savedPort = existsSync(portFile) ? readFileSync(portFile, 'utf8').trim() : '0';
      const port = configuredPort(process.env.NERAL_PORT || savedPort);
      const host = await startHost({ directory, port, integration: createNetworkIntegration() });
      try {
        writeFileSync(portFile, new URL(host.origin).port + '\n');
        return host;
      } catch (error) {
        await host.stop();
        throw error;
      }
    })().catch((error) => { running = undefined; throw error; });
    return running;
  }

  return { hasWork, start, async close() { if (running) await (await running).stop(); } };
}
