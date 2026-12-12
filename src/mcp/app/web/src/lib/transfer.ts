/** 客户端只做早检查，真正的规范校验在项目服务/演示 mock 内完成。 */
export interface MagnetInfo {
  infoHash?: string;
  name?: string;
  announce?: string;
  error?: string;
}

export function magnetInfo(value: string): MagnetInfo {
  const magnet = value.trim();
  if (!magnet) return { error: 'empty' };
  let url: URL;
  try {
    url = new URL(magnet);
  } catch {
    return { error: 'format' };
  }
  if (url.protocol !== 'magnet:' || url.hostname || url.pathname || url.hash) return { error: 'format' };
  for (const key of url.searchParams.keys()) {
    if (!['xt', 'dn', 'tr'].includes(key)) return { error: 'source' };
  }
  const identities = url.searchParams.getAll('xt');
  const match = identities.length === 1 && /^urn:btih:([0-9a-f]{40}|[A-Z2-7]{32})$/i.exec(identities[0]);
  if (!match) return { error: 'hash' };
  const trackers = url.searchParams.getAll('tr');
  if (trackers.length !== 1) return { error: 'tracker' };
  if (!trackers[0].startsWith('neral://')) return { error: 'public-tracker' };
  const infoHash = match[1].length === 40 ? match[1].toLowerCase() : undefined;
  return { infoHash, name: url.searchParams.getAll('dn')[0], announce: trackers[0] };
}

export const shortHash = (hash: string) => hash.slice(0, 12);
