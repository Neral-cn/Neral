import { readPublicHttps } from './public-https.mjs';

export function workbenchBrowserAction(message) {
  if (typeof message !== 'string') return null;
  const text = message.trim();
  if (/^(?:刚才\s*)?(?:为什么|怎么(?:会|就|又)).*(?:失败|报错|搜不到|没有结果)[？?。\s]*$/u.test(text)) return null;
  const command = /^\/(github|打开)(?:\s+|$)(.*)$/is.exec(text);
  if (command?.[1].toLowerCase() === 'github') return { kind: 'github', query: command[2] };
  const url = text.match(/https?:\/\/[^\s<>"，。！？、]+/i)?.[0].replace(/[)）\]]+$/, '');
  const asksToRead = /^(?:https?:\/\/|(?:请|帮我|给我|麻烦你|你能|\s)*(?:打开|读取|阅读|查看|浏览|总结|分析|看一下|看看|open\b|read\b|summari[sz]e\b))/i.test(text);
  if (command?.[1] === '打开' || (url && asksToRead)) {
    return { kind: 'page', url };
  }
  if (/\bgithub\b/i.test(text) && /找|搜|查|有没有|推荐|search|find/i.test(text)) {
    const [before, after] = text.split(/\bgithub\b/i, 2);
    const query = after.replace(/^[\s上、：:，]*(?:帮我\s*)?(?:(?:搜索|搜搜|找找|查找|找|搜|查)(?:一下)?|search(?: for)?|find)?\s*(?:看看|有没有|是否有)?\s*(?:几个|一些|几款)?\s*/i, '').trim();
    return { kind: 'github', query: query || before.replace(/^(?:请|帮我|找|搜索|find|search|在|上|\s)+/gi, '').trim() };
  }
  return null;
}

export function workbenchBrowserTurn(message, history) {
  const request = typeof message === 'string' ? message.trim() : '';
  const direct = workbenchBrowserAction(request);
  if (direct) return { action: direct, request };

  const previous = Array.isArray(history) ? history.at(-1) : null;
  const browser = previous?.role === 'assistant' ? previous.browser : null;
  if (typeof browser?.request !== 'string' || browser.request.length > 4000 || typeof previous.content !== 'string') return null;
  const action = workbenchBrowserAction(browser.request);
  if (!action || action.kind !== browser.kind || !['ok', 'failed', 'empty', 'disabled'].includes(browser.status)) return null;
  if (/^(?:请|帮我|那就)?\s*(?:重试|再试(?:一下|一次)?|(?:重新|再)(?:搜索|搜|查|打开)(?:一下|一次)?|继续搜索)[。！？?！\s]*$/u.test(request)) {
    return { action, request: browser.request };
  }
  if (!/^(?:[？?]+|(?:刚才\s*)?(?:为什么|怎么了|什么意思|能联网吗|有浏览器权限吗|(?:为什么|怎么(?:会|就|又)).*(?:失败|报错|搜不到|没有结果))[？?。\s]*)$/u.test(request)) return null;
  const subject = action.kind === 'github' ? 'GitHub 搜索' : '公开网页读取';
  const details = (typeof browser.details === 'string' ? browser.details : previous.content).slice(0, 550);
  const reply = browser.status === 'ok'
    ? `上一轮${subject}已完成，结果和来源链接就在上一条回复里。可以继续问其中的项目或页面。`
    : `上一轮用的是工作台的${subject}。\n\n${details}\n\n发送「重试」可以接着执行同一个查询。`;
  return { reply, browser: { kind: browser.kind, status: browser.status, request: browser.request, details } };
}

export function browserTurnResponse(turn, result) {
  return {
    reply: result.reply,
    model: '',
    actions: [],
    browser: {
      kind: turn.action.kind, request: turn.request, status: result.status,
      ...(result.status !== 'ok' ? { details: result.reply } : {}),
    },
  };
}

function plainText(value) {
  return String(value ?? '').replace(/[\[\]<>*`\\]/g, '').replace(/\s+/g, ' ').trim();
}

function extractHtml(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|nav|footer|header)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|quot|apos|lt|gt|#39);/gi, (code) => ({ '&amp;': '&', '&quot;': '"', '&apos;': "'", '&#39;': "'" }[code.toLowerCase()] ?? ' '));
}

export async function workbenchBrowse(action, enabled, read = readPublicHttps) {
  if (!enabled) return { status: 'disabled', reply: '工作台的内置浏览器已关闭。请在输入框下方开启浏览器开关后重试。' };
  try {
    if (action.kind === 'github') {
      let query = action.query.trim().replace(/[。！？?！]+$/, '').trim().slice(0, 160);
      if (!query || /^(?:上的)?(?:仓库|项目|插件)$/.test(query)) return { status: 'empty', reply: '请提供要在 GitHub 搜索的仓库关键词。' };
      if (/^(?:(?:悬浮宠物|桌面宠物|桌宠)(?:的)?(?:插件|项目|仓库|应用)?|宠物插件)(?:吗)?$/u.test(query)) query = 'desktop pet';
      const endpoint = new URL('https://api.github.com/search/repositories');
      endpoint.searchParams.set('q', query);
      const signal = AbortSignal.timeout(12_000);
      const fetchPage = async (size) => {
        const url = new URL(endpoint);
        url.searchParams.set('per_page', String(size));
        return read(url, { accept: 'application/vnd.github+json', maxBytes: 1024 * 1024, signal });
      };
      let response;
      for (const size of [6, 3, 1]) {
        try {
          response = await fetchPage(size);
          break;
        } catch (error) {
          if (error.status !== 413 || size === 1) throw error;
        }
      }
      const { text } = response;
      const { items } = JSON.parse(text);
      if (!Array.isArray(items)) return { status: 'failed', reply: 'GitHub 未返回可用的仓库列表，请稍后重试。' };
      const repositories = items.filter((item) => item?.private === false && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(item.full_name ?? ''));
      if (!repositories.length) return { status: 'empty', reply: `GitHub 没有返回匹配「${plainText(query)}」的公开仓库。可以换一组关键词再试。` };
      const rows = repositories.slice(0, 6).map((item) => {
        const stats = [item.language && plainText(item.language), Number.isFinite(item.stargazers_count) ? `${item.stargazers_count} 星标` : '', item.archived ? '已归档' : ''].filter(Boolean).join(' · ');
        const details = plainText(item.description).slice(0, 210);
        return `- [${item.full_name}](https://github.com/${item.full_name})${stats ? ` · ${stats}` : ''}${details ? `。 ${details}` : ''}`;
      });
      return { status: 'ok', reply: `在 GitHub 搜索「${plainText(query)}」找到了这些公开仓库。\n\n${rows.join('\n')}` };
    }
    if (!action.url) return { status: 'empty', reply: '请提供要读取的公开 HTTPS 链接。' };
    const { text, type, url } = await read(action.url, { redirects: 3, excerpt: true });
    const isHtml = /html/i.test(type);
    const titleText = isHtml ? /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(text)?.[1] : '';
    const title = plainText(extractHtml(titleText ?? '')).slice(0, 120) || '查看原网页';
    const content = isHtml ? /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(text)?.[1] ?? text : text;
    const excerpt = plainText(isHtml ? extractHtml(content) : content).slice(0, 1800);
    const link = url.replace(/[()]/g, (value) => value === '(' ? '%28' : '%29');
    return excerpt
      ? { status: 'ok', reply: `[${title}](${link})\n\n网页摘录\n\n${excerpt}` }
      : { status: 'empty', reply: `已打开[${title}](${link})，网页未返回可读取的正文。` };
  } catch (error) {
    const site = action.kind === 'github'
      ? 'GitHub 搜索'
      : `网页读取${action.url ? `（${plainText(action.url)}）` : ''}`;
    const detail = error.status === 403 && action.kind === 'github'
      ? 'GitHub 暂时拒绝了搜索请求，可能触发了频率限制，请稍后重试'
      : error.status ? error.message : '网站未返回可处理的结果';
    return { status: 'failed', reply: `${site}失败。 ${detail}。` };
  }
}
