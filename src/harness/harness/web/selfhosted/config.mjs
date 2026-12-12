import os from 'node:os';
import path from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.NERAL_DATA_DIR || path.join(os.homedir(), '.neral-selfhosted'));
  const host = env.NERAL_HOST || env.HOST || '127.0.0.1';
  const port = Number(env.NERAL_PORT || env.PORT || 8787);
  const publicUrl = String(env.NERAL_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const tlsCert = env.NERAL_TLS_CERT || '';
  const tlsKey = env.NERAL_TLS_KEY || '';
  const allowInsecure = env.NERAL_ALLOW_INSECURE_HTTP === '1';
  const explicitSecure = env.NERAL_COOKIE_SECURE;
  const secureCookies = explicitSecure === undefined || explicitSecure === ''
    ? publicUrl.startsWith('https://') || Boolean(tlsCert && tlsKey)
    : explicitSecure === '1';

  if (!LOOPBACK.has(host) && !allowInsecure && !secureCookies) {
    throw new Error('非回环地址必须使用 HTTPS（NERAL_TLS_CERT/KEY 或反向代理）或在明确接受风险时设置 NERAL_ALLOW_INSECURE_HTTP=1');
  }
  if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error('NERAL_TLS_CERT 与 NERAL_TLS_KEY 需要同时配置');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');

  return {
    dataDir,
    dbFile: path.join(dataDir, 'db.sqlite'),
    workspaceRoot: path.resolve(env.NERAL_WORKSPACE_ROOT || path.join(dataDir, 'workspaces')),
    filesDir: path.join(dataDir, 'files'),
    uploadsDir: path.join(dataDir, 'uploads'),
    host,
    port,
    publicUrl,
    tlsCert,
    tlsKey,
    secureCookies,
    allowInsecure,
    trustProxy: env.NERAL_TRUST_PROXY === '1',
    sessionHours: Math.max(1, Math.min(24 * 30, Number(env.NERAL_SESSION_HOURS) || 12)),
    eventRetention: Math.max(10, Number(env.NERAL_EVENT_RETENTION) || 1000),
    loginWindowMs: Math.max(60_000, Number(env.NERAL_LOGIN_WINDOW_SECONDS || 900) * 1000),
    loginUserLimit: Math.max(1, Number(env.NERAL_LOGIN_USER_LIMIT) || 5),
    loginIpLimit: Math.max(1, Number(env.NERAL_LOGIN_IP_LIMIT) || 20),
    webRoot: env.NERAL_WEB_ROOT || '',
    maxUploadBytes: Math.max(1, Number(env.NERAL_MAX_UPLOAD_MIB) || 100) * 1024 * 1024,
    logRequests: env.NERAL_LOG_HTTP === '1',
  };
}

export function isLoopback(host) {
  return LOOPBACK.has(host);
}
