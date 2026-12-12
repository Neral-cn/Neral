import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAdapter, problem, readJson, send, WebProblem } from './adapter.mjs';
import { createBridge } from './bridge.mjs';

const idPattern = /^[a-f0-9-]{36}$/;

function parseLink(originValue, linkValue) {
  try {
    const origin = new URL(originValue);
    const link = new URL(linkValue);
    const secret = new URLSearchParams(link.hash.slice(1)).get('setup');
    if (origin.protocol !== 'https:' || origin.username || origin.password ||
        origin.pathname !== '/' || origin.search || origin.hash ||
        link.origin !== origin.origin || link.username || link.password ||
        link.pathname !== '/' || link.search || !/^[A-Za-z0-9_-]{43}$/.test(secret ?? '')) throw Error();
    return { origin: origin.origin, secret };
  } catch {
    throw new WebProblem(422, 'PRIVATE_LINK_INVALID', '请填写 HTTPS 地址，并粘贴同一服务器签发的负责人链接。');
  }
}

async function fetchHost(origin, pathname, setup) {
  try {
    return await fetch(origin + pathname, {
      method: setup ? 'POST' : 'GET',
      ...(setup ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ setup }) } : {}),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw new WebProblem(503, 'PRIVATE_HOST_UNAVAILABLE', '无法连接私有服务器，请核对地址和 TLS 证书。', {
      reason: error.cause?.code ?? error.name,
    });
  }
}

export function createPrivateHosts(directory, backendRoot) {
  const adapters = new Map();
  let connecting = false;
  const recordPath = (id) => join(directory, id, 'connection.json');
  const read = (id) => readFile(recordPath(id), 'utf8')
    .then(JSON.parse).catch(() => null);
  const view = (id, record) => ({ path: '/private/' + id + '/', origin: record.origin });

  async function list() {
    const names = await readdir(directory).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const entries = await Promise.all(names.filter((name) => idPattern.test(name)).map(async (id) => ({ id, record: await read(id) })));
    return entries.filter(({ record }) => record);
  }

  function open(id, record) {
    if (!adapters.has(id)) {
      const pending = (async () => {
        let bridge;
        const adapter = createAdapter({
          hostUrl: record.origin, ownerSession: record.cookie, expectedHostId: record.hostId,
          deviceDirectory: join(directory, id, 'devices'), backendRoot, bridgeAvailable: () => Boolean(bridge),
        });
        await adapter.ready();
        bridge = createBridge({ adapter, backendRoot });
        return { adapter, bridge };
      })().catch((error) => {
        adapters.delete(id);
        throw error;
      });
      adapters.set(id, pending);
    }
    return adapters.get(id);
  }

  return {
    async handleSettings(req, res) {
      if (req.method === 'GET') {
        send(res, 200, { items: (await list()).map(({ id, record }) => view(id, record)) });
        return;
      }
      if (req.method !== 'POST') {
        problem(res, new WebProblem(405, 'METHOD_NOT_ALLOWED'));
        return;
      }
      try {
        if (connecting) throw new WebProblem(409, 'PRIVATE_CONNECTION_IN_PROGRESS');
        connecting = true;
        try {
          const body = await readJson(req, 16 * 1024);
          const { origin, secret } = parseLink(body.origin, body.link);
          const health = await fetchHost(origin, '/api/health');
          const info = health.ok ? await health.json().catch(() => null) : null;
          if (info?.service !== 'neral' || info.status !== 'ready' || !/^neral-[A-Za-z0-9_-]{43}$/.test(info.host_id)) {
            await health.body?.cancel().catch(() => {});
            throw new WebProblem(503, 'PRIVATE_HOST_UNAVAILABLE', '该地址没有就绪的 Neral 主机。');
          }
          const grant = await fetchHost(origin, '/api/session/bootstrap', secret);
          const cookie = grant.headers.getSetCookie().find((value) => value.startsWith('neral_operator='))?.split(';')[0];
          await grant.body?.cancel().catch(() => {});
          if (!grant.ok || !cookie) throw new WebProblem(401, 'PRIVATE_LINK_REJECTED', '负责人链接无效、已使用或已过期。');
          const saved = (await list()).find(({ record }) => record.origin === origin && record.hostId === info.host_id);
          const id = saved?.id ?? randomUUID();
          const record = { origin, hostId: info.host_id, cookie };
          const old = adapters.get(id);
          if (old) {
            adapters.delete(id);
            const { adapter, bridge } = await old;
            await Promise.allSettled([adapter.close(), bridge.close()]);
          }
          const target = recordPath(id);
          const temporary = target + '.tmp';
          await mkdir(join(directory, id), { recursive: true, mode: 0o700 });
          try {
            await open(id, record);
            await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
            await rename(temporary, target);
          } finally {
            await rm(temporary, { force: true }).catch(() => {});
          }
          send(res, 201, view(id, record));
        } finally {
          connecting = false;
        }
      } catch (error) {
        problem(res, error);
      }
    },
    read,
    open,
    async close() {
      const connections = await Promise.allSettled(adapters.values());
      await Promise.allSettled(connections.flatMap((outcome) => outcome.status === 'fulfilled'
        ? [outcome.value.adapter.close(), outcome.value.bridge.close()] : []));
    },
  };
}
