import assert from 'node:assert/strict';
import test from 'node:test';
import { trimChatHistory, workbenchModelHistory } from './chat-history.mjs';
import { browserTurnResponse, workbenchBrowse, workbenchBrowserAction, workbenchBrowserTurn } from './workbench-browser.mjs';

test('recognizes explicit browse requests without changing ordinary chat', () => {
  assert.deepEqual(workbenchBrowserAction('帮我上GitHub找找有没有悬浮宠物的插件'), { kind: 'github', query: '悬浮宠物的插件' });
  assert.deepEqual(workbenchBrowserAction('去GitHub找几个宠物插件'), { kind: 'github', query: '宠物插件' });
  assert.deepEqual(workbenchBrowserAction('帮我在 GitHub 搜索一下 React calendar'), { kind: 'github', query: 'React calendar' });
  assert.deepEqual(workbenchBrowserAction('/Github react language:typescript'), { kind: 'github', query: 'react language:typescript' });
  assert.deepEqual(workbenchBrowserAction('帮我打开 https://example.com/docs。'), { kind: 'page', url: 'https://example.com/docs' });
  assert.equal(workbenchBrowserAction('GitHub 是什么？'), null);
  assert.equal(workbenchBrowserAction('请更新项目介绍，并引用 https://example.com/docs'), null);
});

test('GitHub search reads public repositories and returns validated source links', async () => {
  const action = workbenchBrowserAction('帮我上GitHub找找有没有悬浮宠物的插件');
  const { reply } = await workbenchBrowse(action, true, async (url, options) => {
    assert.equal(url.hostname, 'api.github.com');
    assert.equal(url.pathname, '/search/repositories');
    assert.equal(url.searchParams.get('q'), 'desktop pet');
    assert.equal(options.accept, 'application/vnd.github+json');
    return { text: JSON.stringify({ items: [
      { private: false, full_name: 'sample/desktop-pet', stargazers_count: 25, language: 'TypeScript', description: 'Example project.' },
      { private: true, full_name: 'sample/private' },
      { private: false, full_name: 'https://example.com/path' },
    ] }) };
  });
  assert.match(reply, /\[sample\/desktop-pet\]\(https:\/\/github\.com\/sample\/desktop-pet\)/);
  assert.match(reply, /25 星标/);
  assert.doesNotMatch(reply, /sample\/private|example\.com/);
});

test('oversized GitHub response retries with a smaller page and keeps complete JSON', async () => {
  const action = workbenchBrowserAction('去GitHub找几个宠物插件');
  const requested = [];
  const { status, reply } = await workbenchBrowse(action, true, async (url, options) => {
    assert.equal(url.searchParams.get('q'), 'desktop pet');
    assert.ok(options.maxBytes > 256 * 1024);
    const size = url.searchParams.get('per_page');
    requested.push(size);
    if (size === '6') throw Object.assign(new Error('网站返回的内容过长'), { status: 413 });
    return { text: JSON.stringify({ items: [{ private: false, full_name: 'sample/pet' }] }) };
  });
  assert.deepEqual(requested, ['6', '3']);
  assert.equal(status, 'ok');
  assert.match(reply, /https:\/\/github\.com\/sample\/pet/);
});

test('follow-up preserves actual tool status, retry query, and model history', () => {
  const request = '去GitHub找几个宠物插件';
  const response = browserTurnResponse(workbenchBrowserTurn(request, []), { status: 'failed', reply: 'GitHub 搜索失败。网站返回的内容过长。' });
  const history = [{ role: 'user', content: request }, { role: 'assistant', content: response.reply, browser: response.browser }];
  const question = workbenchBrowserTurn('？', history);
  assert.match(question.reply, /工作台的GitHub 搜索/);
  assert.match(question.reply, /内容过长/);
  assert.match(workbenchBrowserTurn('为什么 GitHub 搜索失败？', history).reply, /内容过长/);
  assert.deepEqual(workbenchBrowserTurn('重试', [...history, { role: 'assistant', content: question.reply, browser: question.browser }]).action,
    { kind: 'github', query: '宠物插件' });
  assert.match(workbenchModelHistory(history).at(-1).content, /实际 GitHub 搜索记录/);
  assert.equal(workbenchBrowserTurn('？', [{ role: 'assistant', content: '普通对话' }]), null);
  assert.equal(trimChatHistory(Array.from({ length: 30 }, (_, index) => ({ role: 'user', content: String(index) }))).length, 24);
});

test('browser off avoids network and page excerpts leave scripts and styles out', async () => {
  const action = workbenchBrowserAction('/打开 https://example.com/docs');
  assert.match((await workbenchBrowse(action, false, () => assert.fail('Disabled browser made a network request'))).reply, /已关闭/);
  const { reply } = await workbenchBrowse(action, true, async () => ({
    url: 'https://example.com/docs', type: 'text/html',
    text: '<title>Example docs</title><main><h1>Welcome</h1><script>bad()</script><style>.test {}</style><p>Visible content.</p></main>',
  }));
  assert.match(reply, /\[Example docs\]\(https:\/\/example\.com\/docs\)/);
  assert.match(reply, /Welcome Visible content/);
  assert.doesNotMatch(reply, /bad|\.test/);
  const denied = await workbenchBrowse(workbenchBrowserAction('/打开 https://127.0.0.1/private'), true);
  assert.match(denied.reply, /公开 HTTPS/);
});
