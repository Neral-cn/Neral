import { lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadSeed, inspectTorrent, serveSeed } from '../torrent/torrent.mjs';
import { ProtocolError, writeHeader } from './protocol.mjs';

export async function createHostedFiles({ directory, db, capacity, getVersion }) {
  const folder = join(directory, 'enterprise-seeds');
  const pending = new Map();
  const destination = (id) => join(folder, id + '.bin');
  const assigned = db.prepare('SELECT assignee_member_id, state FROM tasks WHERE project_id = ? AND task_id = ?');
  const retained = db.prepare(`SELECT COALESCE(SUM(v.size_bytes), 0) AS bytes FROM network_versions n
    JOIN file_versions v USING (project_id, version_id) WHERE n.server_wanted = 1`);
  const enable = db.prepare('UPDATE network_versions SET server_wanted = 1 WHERE project_id = ? AND version_id = ?');
  const requested = db.prepare('SELECT 1 FROM network_versions WHERE version_id = ? AND server_wanted = 1');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // A shutdown between saving a fully verified file and committing its record
  // can leave an unreferenced file behind. Retained versions remain untouched.
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const match = /^([a-f0-9-]{36})\.bin$/.exec(entry.name);
    if (entry.isFile() && match && !requested.get(match[1])) await rm(join(folder, entry.name), { force: true });
    if (entry.isDirectory() && /^\.neral-transfer-[A-Za-z0-9]{6}$/.test(entry.name)) {
      const transfer = join(folder, entry.name);
      const contents = await readdir(transfer);
      if (contents.every((name) => name === 'payload')) {
        await rm(join(transfer, 'payload'), { force: true });
        await rmdir(transfer);
      }
    }
  }

  const available = async (row) => {
    if (!row?.server_wanted) return false;
    const info = await lstat(destination(row.version_id)).catch(() => null);
    return Boolean(info?.isFile() && info.size === row.size_bytes);
  };

  const metadata = (row) => {
    const torrent = Buffer.from(row.torrent, 'base64');
    const data = inspectTorrent(torrent);
    if (data.infoHash !== row.info_hash || data.length !== row.size_bytes) throw new ProtocolError('FILE_VERSION_METADATA_CONFLICT');
    return { ...data, torrent, sha256: row.sha256 };
  };

  function canWrite(row, member) {
    if (!row || row.member_id !== member.id || !row.task_id) throw new ProtocolError('TASK_NOT_ASSIGNED', undefined, { status: 403 });
    const task = assigned.get(row.project_id, row.task_id);
    if (task?.assignee_member_id !== member.id) throw new ProtocolError('TASK_NOT_ASSIGNED', undefined, { status: 403 });
    if (task.state !== 'open') throw new ProtocolError('TASK_NOT_OPEN', undefined, { status: 409 });
  }

  async function protectedTransfer(stream, confirm, action) {
    const timer = setInterval(() => {
      try { confirm(); } catch (error) { stream.destroy(error); }
    }, 2000).unref();
    try {
      confirm();
      await action(confirm);
    } finally { clearInterval(timer); }
  }

  return {
    available,
    async status(header) {
      return { stored: await available(getVersion(header.projectId, header.versionId)) };
    },
    async put(header, member, confirm, stream) {
      const row = getVersion(header.projectId, header.versionId);
      if (!row || row.member_id !== member.id) throw new ProtocolError('PROJECT_ACCESS_DENIED', undefined, { status: 403 });
      if (await available(row)) {
        confirm();
        await writeHeader(stream, { ok: true, stored: true });
        stream.end();
        return;
      }
      canWrite(row, member);
      const id = row.version_id;
      if (pending.has(id)) throw new ProtocolError('HOST_FILE_BUSY', undefined, { status: 409 });
      const reserved = [...pending.values()].reduce((sum, size) => sum + size, 0);
      const cost = row.server_wanted ? 0 : row.size_bytes;
      if (row.size_bytes > 1024 ** 3 || retained.get().bytes + reserved + cost > capacity) {
        throw new ProtocolError('HOST_STORAGE_FULL', undefined, { status: 413 });
      }
      pending.set(id, cost);
      const target = destination(id);
      let written = false;
      try {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await protectedTransfer(stream, confirm, async () => {
          await writeHeader(stream, { ok: true, stored: false });
          await downloadSeed(stream, metadata(row), target);
          written = true;
          confirm();
          canWrite(row, member);
          enable.run(header.projectId, id);
        });
      } catch (error) {
        if (written) await rm(target, { force: true });
        throw error;
      } finally { pending.delete(id); }
    },
    async get(header, _member, confirm, stream) {
      const row = getVersion(header.projectId, header.versionId);
      if (!await available(row)) throw new ProtocolError('HOST_FILE_UNAVAILABLE');
      await protectedTransfer(stream, confirm, async () => {
        const data = metadata(row);
        await writeHeader(stream, { ok: true, torrent: row.torrent, sha256: row.sha256 });
        await serveSeed(stream, destination(row.version_id), data);
      });
    },
  };
}
