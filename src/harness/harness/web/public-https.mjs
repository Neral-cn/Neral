import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix);

const problem = (message, status = 422) => Object.assign(new Error(message), { status });

export async function readPublicHttps(source, {
  accept = 'text/html, text/plain', maxBytes = 256 * 1024, redirects = 0, excerpt = false,
  signal = AbortSignal.timeout(12_000),
} = {}) {
  let url;
  try { url = new URL(source); } catch { throw problem('请输入有效的公开 HTTPS 链接'); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(url.hostname) || url.hostname.includes(':')) {
    throw problem('请输入有效的公开 HTTPS 链接');
  }
  if (signal.aborted) throw problem('联网请求超时，请重试', 504);
  const addresses = await lookup(url.hostname, { family: 4, all: true }).catch(() => []);
  if (!addresses.length || addresses.some(({ address }) => blocked.check(address))) throw problem('无法访问该外部地址');
  const pinned = addresses[0];
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      agent: false, family: 4, signal,
      headers: { Accept: accept, 'Accept-Encoding': 'identity', 'User-Agent': 'Neral' },
      lookup: (_name, options, done) => options.all ? done(null, [pinned]) : done(null, pinned.address, 4),
    }, async (response) => {
      if (redirects > 0 && [301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.destroy();
        try {
          resolve(await readPublicHttps(new URL(response.headers.location, url), { accept, maxBytes, redirects: redirects - 1, excerpt, signal }));
        } catch (error) { reject(error); }
        return;
      }
      if (response.statusCode !== 200) {
        response.destroy();
        reject(problem(response.statusCode === 429 ? '网站请求过于频繁，请稍后重试' : `网站返回 HTTP ${response.statusCode}`, response.statusCode));
        return;
      }
      const type = String(response.headers['content-type'] ?? '').toLowerCase();
      if (excerpt && !/^(?:text\/|application\/(?:json|xhtml\+xml))/.test(type)) {
        response.destroy();
        reject(problem('该地址未返回可读取的网页文本'));
        return;
      }
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          if (length + chunk.length > maxBytes) {
            if (!excerpt) throw problem('网站返回的内容过长', 413);
            chunks.push(chunk.subarray(0, maxBytes - length));
            break;
          }
          length += chunk.length;
          chunks.push(chunk);
        }
        const text = new TextDecoder('utf-8', { fatal: !excerpt }).decode(Buffer.concat(chunks));
        resolve({ text, url: url.href, type });
      } catch (error) {
        reject(error.status ? error : problem('无法读取网站返回的内容', 502));
      }
    });
    request.once('error', () => reject(problem(signal.aborted ? '联网请求超时，请重试' : '无法连接外部网站，请检查当前网络', signal.aborted ? 504 : 502)));
  });
}
