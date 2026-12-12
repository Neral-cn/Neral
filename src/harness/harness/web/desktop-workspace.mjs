import path from 'node:path';
import { documentSummary, extractChatActions, requestsDocument, resolveChatDocuments } from './chat-actions.mjs';
import { companionPrompt, companionSystem } from './companion.mjs';
import { createAiService } from './mock/ai.mjs';
import { chatResponse } from './chat-response.mjs';
import { chatPluginContext, installChatPlugin, listChatPlugins } from './chat-plugins.mjs';
import { desktopWorkspaceAccess, pickWorkspaceFolder, workspaceDocumentBytes, writeWorkspaceDocument } from './workspace-document.mjs';
import { workbenchModelHistory } from './chat-history.mjs';
import { browserTurnResponse, workbenchBrowse, workbenchBrowserTurn } from './workbench-browser.mjs';

const API = '/api/v1';
const WORKSPACE = API + '/workspace';
const CHAT = API + '/ai/chat';
const COMPANION = API + '/ai/companion';
const PLUGINS = API + '/chat-plugins';

// 工具箱闲聊：优先走主机（共享服务）的对话接口；主机没有接入或没有配置模型时，退回本机保存的模型配置。
async function companionReply(upstream, forward, headers, userId, input) {
  const message = typeof input?.message === 'string' ? input.message.trim().slice(0, 2000) : '';
  if (!message) return { status: 422, body: { message: '请先输入想说的话' } };
  const history = Array.isArray(input.history)
    ? input.history.filter((turn) => turn && ['user', 'assistant'].includes(turn.role) && typeof turn.content === 'string')
      .slice(-12).map(({ role, content }) => ({ role, content: content.slice(0, 4000) }))
    : [];
  try {
    const response = await forward(CHAT, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: companionPrompt(message, input.context), history }),
    });
    if (response.ok) {
      const result = await response.json().catch(() => null);
      const reply = typeof result?.reply === 'string' ? extractChatActions(result.reply).reply.trim() : '';
      if (reply) return { status: 200, body: { reply, model: result.model ?? '', via: 'host' } };
    }
  } catch {
    // 主机连不上：继续试本机配置。
  }
  const ai = createAiService();
  const status = ai.status(userId);
  if (!status.configured) {
    return { status: 409, body: { code: 'AI_NOT_CONFIGURED', message: '主机和本机都还没有配置大模型 API。请在主机上配置对话模型，或在本机保存模型配置。' } };
  }
  const reply = await ai.complete(userId, [...history, { role: 'user', content: message }], { system: companionSystem(input.context), maxTokens: 600 });
  return { status: 200, body: { reply, model: status.model, via: 'local' } };
}

async function requestBody(req, maxBytes = 128 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw Object.assign(new Error('请求内容过长'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 项目数据和模型调用继续走共享服务。只有本机目录由桌面端管理。
export function createDesktopWorkspaceProxy(upstream, proxy) {
  const workspaces = new Map();
  return async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!desktopWorkspaceAccess(req) || ![WORKSPACE, WORKSPACE + '/pick', CHAT, COMPANION, PLUGINS].includes(pathname)) return proxy(req, res);
    const headers = { Accept: 'application/json' };
    for (const key of ['authorization', 'cookie', 'idempotency-key']) {
      if (req.headers[key]) headers[key] = req.headers[key];
    }
    const forward = (url, options) => fetch(new URL(url, upstream), { headers, redirect: 'error', signal: AbortSignal.timeout(120_000), ...options });
    const chat = chatResponse(req, res, send);
    const problem = (status, message) => chat.finish(status, { message });
    try {
      const me = await forward(API + '/me');
      if (!me.ok) return problem(me.status, me.status === 401 ? '登录已失效，请重新登录' : '无法验证当前成员身份');
      const { user_id: userId } = await me.json();
      if (typeof userId !== 'string' || !userId) return problem(502, '共享服务未返回有效的成员身份');
      if (pathname === PLUGINS && req.method === 'GET') return send(res, 200, { items: await listChatPlugins(userId) });
      if (pathname === PLUGINS && req.method === 'POST') return send(res, 201, await installChatPlugin(userId, JSON.parse(await requestBody(req, 200 * 1024))));
      const workspace = workspaces.get(userId);
      if (pathname === WORKSPACE && req.method === 'GET') return send(res, 200, workspace ?? { path: null, name: null });
      if (pathname === WORKSPACE && req.method === 'PUT') {
        const input = JSON.parse(await requestBody(req));
        const folder = typeof input.path === 'string' ? input.path.trim() : '';
        const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : path.basename(folder) || folder;
        if (!path.isAbsolute(folder) || folder.length > 400 || name.length > 120 || [folder, name].some((value) => value.includes('\uFFFD'))) {
          return problem(422, '请选择有效的本机工作区');
        }
        workspaces.set(userId, { path: folder, name });
        return send(res, 200, workspaces.get(userId));
      }
      if (pathname === WORKSPACE + '/pick' && req.method === 'POST') {
        let picked;
        try {
          picked = await pickWorkspaceFolder();
        } catch {
          return problem(500, '文件夹选择失败');
        }
        if (!picked) return problem(409, '没有选择文件夹');
        workspaces.set(userId, picked);
        return send(res, 200, picked);
      }
      if (pathname === COMPANION) {
        if (req.method !== 'POST') return problem(405, '不支持的请求方式');
        const result = await companionReply(upstream, forward, headers, userId, JSON.parse(await requestBody(req, 64 * 1024)));
        return send(res, result.status, result.body);
      }
      if (pathname !== CHAT || req.method !== 'POST') return problem(405, '不支持的请求方式');
      headers['Content-Type'] = 'application/json';
      const body = await requestBody(req);
      const input = JSON.parse(body);
      const { plugin_id: pluginId, plugin_context: _clientContext, browser_enabled: browserEnabled, ...chatInput } = input;
      const turn = workbenchBrowserTurn(chatInput.message, chatInput.history);
      if (turn?.reply) return send(res, 200, { reply: turn.reply, model: '', actions: [], browser: turn.browser });
      if (turn?.action) {
        if (typeof chatInput.project_id !== 'string' || !chatInput.project_id.trim() || chatInput.project_id.length > 160 || ['.', '..'].includes(chatInput.project_id)) {
          return problem(422, '请先打开需要联网的项目工作台');
        }
        const runtime = await forward(API + '/projects/' + encodeURIComponent(chatInput.project_id) + '/runtime');
        if (!runtime.ok) return problem(runtime.status, '无法读取此项目的浏览器权限');
        const enabled = (await runtime.json()).tools?.browser === true;
        if (enabled && browserEnabled !== false) chat.progress('browse');
        const result = enabled
          ? await workbenchBrowse(turn.action, browserEnabled !== false)
          : { status: 'disabled', reply: '此项目的内置浏览器未启用。请让项目管理员在运行设置中开启浏览器。' };
        return chat.finish(200, browserTurnResponse(turn, result));
      }
      if (chatInput.history !== undefined) chatInput.history = workbenchModelHistory(chatInput.history);
      if (requestsDocument(input.message)) {
        chatInput.message += '\n\n请交付实际文件，保留所请求的扩展名，完整文件只通过 documents 返回。文本正文直接写入 content，省略 encoding 或填 utf8。二进制文件使用实际生成的 Base64，标记 encoding: "base64"。聊天只回复简短摘要。';
      }
      const plugin = await chatPluginContext(userId, pluginId);
      chat.progress('model');
      const response = await forward(CHAT, { method: 'POST', body: JSON.stringify(plugin ? { ...chatInput, plugin_context: plugin } : chatInput) });
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        return problem(response.status, response.status === 404 ? '共享项目服务尚未接入工作台对话接口' : (detail?.message || '对话服务请求失败'));
      }
      const result = await response.json();
      const parsed = extractChatActions(typeof result.reply === 'string' ? result.reply : '');
      if (parsed.malformed) return chat.finish(200, { model: result.model, reply: '模型的文件输出不完整，未写入工作区。请重新发送请求。', actions: [] });
      const documents = resolveChatDocuments(Array.isArray(result.documents) ? result.documents :
        parsed.actions.filter((action) => action?.type === 'save_document'), parsed.reply, chatInput.message);
      const actions = Array.isArray(result.actions)
        ? result.actions.filter((action) => action?.type !== 'save_document' && typeof action?.summary === 'string')
          .map(({ type, summary }) => ({ type, summary }))
        : [];
      let failed = false;
      if (documents.length) chat.progress('write');
      for (const document of documents.slice(0, 8)) {
        try {
          const requestedName = String(document?.name ?? '').trim().slice(0, 120) || '文档.md';
          const name = await writeWorkspaceDocument(workspace?.path, requestedName, workspaceDocumentBytes({ ...document, name: requestedName }));
          actions.push({ type: 'save_document', summary: '已保存文档', file: { name } });
        } catch (error) {
          failed = true;
          actions.push({ type: 'save_document', summary: error.message });
        }
      }
      const upstreamSaved = Array.isArray(result.actions) && result.actions.some((action) => action?.type === 'save_document');
      if ((upstreamSaved || requestsDocument(input?.message)) && !documents.length) {
        failed = true;
        actions.push({ type: 'save_document', summary: '共享服务没有返回文档正文，无法写入工作区' });
      }
      const reply = failed ? '部分或全部文档未能写入，请查看下方结果。' : (documents.length ? documentSummary(parsed.reply) : parsed.reply);
      return chat.finish(200, { model: result.model, reply, actions });
    } catch (error) {
      if (typeof error.status === 'number') return problem(error.status, error.message);
      if (error instanceof SyntaxError) return problem(400, '请求或共享服务返回的 JSON 无效');
      return problem(502, '无法连接共享项目服务');
    }
  };
}
