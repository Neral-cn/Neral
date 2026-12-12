// 从回复里取出动作，文档正文随动作解析，不进入聊天渲染。
function balancedEnd(text, start) {
  const pairs = { '{': '}', '[': ']' };
  const stack = [pairs[text[start]]];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1;
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}
export function extractChatActions(raw) {
  if (raw.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.actions)) {
        return { reply: typeof parsed.reply === 'string' ? parsed.reply.trim() : '', actions: parsed.actions };
      }
    } catch {
      // The reply may contain a complete actions object followed by ordinary text.
    }
  }
  const start = /```[ \t]*action\b[ \t]*\s*|(?:```[ \t]*(?:json|md|markdown)?[ \t]*\r?\n[ \t]*)?\{\s*"actions"\s*:/gi;
  const actions = [];
  let reply = '';
  let offset = 0;
  let match;
  while ((match = start.exec(raw))) {
    const objectStart = match[0].includes('{') ? match.index + match[0].indexOf('{') : start.lastIndex;
    const end = raw[objectStart] === '{' ? balancedEnd(raw, objectStart) : -1;
    if (end < 0) return { malformed: true };
    try {
      const parsed = JSON.parse(raw.slice(objectStart, end));
      if (!Array.isArray(parsed?.actions)) return { malformed: true };
      actions.push(...parsed.actions);
    } catch {
      return { malformed: true };
    }
    reply += raw.slice(offset, match.index);
    const closingFence = match[0].startsWith('```') ? /^\s*```/.exec(raw.slice(end)) : null;
    offset = start.lastIndex = end + (closingFence?.[0].length ?? 0);
  }
  return { reply: (reply + raw.slice(offset)).trim(), actions };
}

export function documentSummary(reply) {
  return reply.length > 1200 || reply.includes('```') || /<(?:!doctype\s+html|html\b)/i.test(reply) ? '' : reply;
}

export function requestsHtml(message) {
  if (typeof message !== 'string') return false;
  if (/(?:做|制作|写|生成|创建|保存|新建|导出|交付|build|create|save|generate).{0,80}(?:\bHTML\b|网页)/i.test(message)) return true;
  return /(?:做|制作|生成|创建|重制|build|create|generate).{0,80}(?:动画|\banimation\b)/i.test(message) &&
    !/(?:视频|分镜|脚本|剧本|方案|教程|\b(?:GIF|MP4|MOV|WebM|SVG|Lottie)\b)/i.test(message);
}

export function requestsDocument(message) {
  return requestsHtml(message) || typeof message === 'string' &&
    /(?:做|制作|写|生成|创建|保存|新建|导出|交付|build|create|save|generate).{0,80}(?:文档|文件|报告|方案|简历|说明书|表格|幻灯片|演示稿|Markdown|PDF|Word|Excel|PPT|\b(?:CSV|TSV|JSON|XML|YAML|TXT|SVG)\b|\.[a-z0-9]{1,16}\b)/i.test(message);
}

export function resolveChatDocuments(documents, reply, message) {
  if (!requestsDocument(message)) return documents;
  const filenameMatch = /[\p{L}\p{N}_-][\p{L}\p{N}_-]{0,79}\.(?:[a-z][a-z0-9]{0,15})\b/iu.exec(message);
  const requestedName = filenameMatch?.index === 0
    ? filenameMatch[0].replace(/^(?:请)?(?:制作|生成|导出|交付|创建|保存|新建|写|做)(?:一个|一份)?/, '')
    : filenameMatch?.[0];
  const format = requestedName?.split('.').at(-1).toLowerCase() ??
    (requestsHtml(message) ? 'html' : /\b(?:pdf|docx|xlsx|pptx|csv|tsv|json|xml|yaml|txt|svg|rtf|odt|ods|odp)\b/i.exec(message)?.[0].toLowerCase() ??
      (/Markdown/i.test(message) ? 'md' : undefined) ??
      (/Word/i.test(message) ? 'docx' : /Excel/i.test(message) ? 'xlsx' : /PPT|幻灯片/i.test(message) ? 'pptx' : undefined));
  const complete = text => typeof text === 'string' && /^(?:<!doctype\s+html[^>]*>\s*)?<html\b[\s\S]*<\/html>$/i.test(text.trim());
  const normalized = documents.filter(document => typeof document?.content === 'string' &&
      (format !== 'html' || complete(document.content))).map(document => {
    if (!format) return document;
    const name = String(document.name || (format === 'html' ? 'index' : '文档'));
    if (name.toLowerCase().endsWith('.' + format)) return document;
    return { ...document, name: requestedName ?? name.replace(/\.[a-z0-9]{1,16}$/i, '') + '.' + format };
  });
  if (normalized.length) return normalized;
  const blocks = [...reply.matchAll(/```[ \t]*([a-z0-9+-]*)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/gi)];
  const aliases = { md: ['md', 'markdown'], yaml: ['yaml', 'yml'], txt: ['txt', 'text'], js: ['js', 'javascript'], py: ['py', 'python'] };
  let content;
  if (format === 'html') {
    const candidates = blocks.map(([, , body]) => body).filter(complete);
    content = complete(reply) ? reply : candidates.length === 1 ? candidates[0] : null;
  } else if (format && !/^(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|png|jpe?g|gif|webp|zip)$/.test(format)) {
    const labels = Object.hasOwn(aliases, format) ? aliases[format] : [format];
    const candidates = blocks.filter(([, lang]) => labels.includes(lang.toLowerCase()));
    content = candidates.length === 1 ? candidates[0][2] : null;
  }
  if (!content) return [];
  const name = requestedName ?? (format === 'html' ? 'index.html' : '文档.' + format);
  return [{ type: 'save_document', name, content, category: 'report' }];
}

