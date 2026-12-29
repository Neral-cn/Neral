// P1 智能体协作面板：Electron 真实集成验收。
// 运行：electron team.smoke.cjs
// 只使用临时目录与临时 Git 仓库；不向 CLI 输入模型请求；不修改面板源码。
const { app, dialog, BrowserWindow } = require('electron');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const uuid = () => randomUUID();
const issues = [];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Neral-P1-协作-'));
app.setPath('userData', root);

const repo = path.join(root, '中文 仓库');
fs.mkdirSync(repo);
const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });
git('init', '-q');
git('-c', 'user.name=Neral', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
  'commit', '-q', '--allow-empty', '-m', 'baseline');

const CONTEXT = {
  id: 'p1',
  name: '测试',
  tasks: [{ id: 't1', title: '测试任务', rev: 1, state: 'ready', acceptance: '测试' }],
};
const STALE_CONTEXT = {
  ...CONTEXT,
  tasks: [{ ...CONTEXT.tasks[0], rev: 2 }],
};

const candidates = [...new Set([
  process.env.NERAL_PANEL_DIR,
  __dirname,
  path.resolve(__dirname, '../../../../../../../minimax/src/harness/harness/web/desktop-collab/agents'),
].filter(Boolean))];

function panelReady(dir) {
  try {
    const index = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    const preload = fs.readFileSync(path.join(dir, 'preload.cjs'), 'utf8');
    const windowSource = fs.readFileSync(path.join(dir, 'window.cjs'), 'utf8');
    return index.includes('team-panel') &&
      index.includes('team-toggle') &&
      fs.existsSync(path.join(dir, 'team.js')) &&
      fs.existsSync(path.join(dir, 'team.css')) &&
      fs.existsSync(path.join(dir, 'freefall.cjs')) &&
      preload.includes('api.team') &&
      windowSource.includes('createTeam');
  } catch {
    return false;
  }
}

async function findPanel() {
  const timeout = Number(process.env.PANEL_WAIT_MS || 120000);
  const deadline = Date.now() + timeout;
  for (;;) {
    for (const dir of candidates) if (panelReady(dir)) return dir;
    if (Date.now() >= deadline) {
      throw Error('面板/协作 API 尚未集成，等待超时。候选目录：' + candidates.join(' | '));
    }
    await wait(1000);
  }
}

let bench = null;
let win = null;
let wc = null;

const js = code => wc.executeJavaScript(code);
const team = payload => js(`window.neralAgents.team(${JSON.stringify(payload)})`);
const list = () => team({ op: 'list' });

async function poll(check, label, timeout = 20000, step = 250) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() >= deadline) throw Error('超时: ' + label);
    await wait(step);
  }
}

async function click(selector) {
  return js(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return false;
    element.click();
    return true;
  })()`);
}

async function clickAction(scope, action, label) {
  return js(`(() => {
    const root = document.querySelector(${JSON.stringify(scope)}) || document;
    const direct = root.querySelector('[data-action=${JSON.stringify(action).slice(1, -1)}]');
    const button = direct || [...root.querySelectorAll('button')]
      .find(item => new RegExp(${JSON.stringify(label)}, 'i').test(item.textContent));
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
}

async function clickTab(key, label) {
  const byData = await js(`(() => {
    const tab = document.querySelector(${JSON.stringify(`#team-panel [data-tab="${key}"]`)});
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  if (byData) {
    await wait(150);
    return true;
  }
  const byText = await js(`(() => {
    const tab = [...document.querySelectorAll('#team-panel .team-tabs button')]
      .find(item => new RegExp(${JSON.stringify(label)}, 'i').test(item.textContent));
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  await wait(150);
  return byText;
}

async function fillActionForm(action, label, values) {
  return js(`(() => {
    const panel = document.getElementById('team-panel');
    if (!panel) return false;
    const button = panel.querySelector('[data-action="${action}"]') ||
      [...panel.querySelectorAll('button')]
        .find(item => new RegExp(${JSON.stringify(label)}, 'i').test(item.textContent));
    if (!button) return false;
    const scope = button.closest('form') || button.closest('.team-section') ||
      button.closest('.team-body') || panel;
    const values = ${JSON.stringify(values)};
    let ok = true;
    for (const name of Object.keys(values)) {
      let field = scope.querySelector('[name="' + name + '"]');
      if (!field) {
        field = [...panel.querySelectorAll('[name="' + name + '"]')]
          .find(item => item.offsetParent !== null);
      }
      if (!field) { ok = false; continue; }
      field.value = values[name];
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return ok;
  })()`);
}

async function openPanel() {
  if (await js('document.getElementById("team-panel")?.open === true')) return;
  assert.equal(await click('#team-toggle'), true, '缺少 #team-toggle');
  await poll(() => js('document.getElementById("team-panel")?.open === true'), '协作面板打开');
  assert.equal(await js('document.getElementById("team-toggle").getAttribute("aria-expanded")'), 'true');
}

async function closePanel() {
  const byButton = await js(`(() => {
    const button = document.querySelector('[data-team-close]') ||
      [...document.querySelectorAll('#team-panel .team-head button')]
        .find(item => /关闭|关闭协作/.test(item.textContent));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!byButton) await js('document.getElementById("team-panel").close()');
  await poll(() => js('document.getElementById("team-panel").open === false'), '协作面板关闭');
  await poll(() => js('document.getElementById("team-toggle").getAttribute("aria-expanded") === "false"'),
    '关闭状态同步');
}

async function jobStatus(jobId) {
  const data = await list();
  return data.jobs.find(job => job.id === jobId) || null;
}

async function jobAction(jobId, action, text) {
  const used = await js(`(() => {
    const card = document.querySelector('[data-job-id="${jobId}"]') ||
      [...document.querySelectorAll('#team-panel .team-card')]
        .find(item => item.textContent && item.textContent.includes(${JSON.stringify(jobId)}));
    if (!card) return false;
    if (${JSON.stringify(Boolean(text))}) {
      const field = card.querySelector('[name="text"]') || card.querySelector('textarea');
      if (field) {
        field.value = ${JSON.stringify(text || '')};
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    const button = card.querySelector('[data-action="${action}"]') ||
      [...card.querySelectorAll('button')]
        .find(item => new RegExp(${JSON.stringify({
          accept: '接单|接受',
          deliver: '交付',
          approve: '验收|通过',
          cancel: '撤销|取消',
        }[action] || action)}, 'i').test(item.textContent));
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!used) {
    console.warn(`UI 缺少 ${action} 操作按钮，使用团队 API`);
    await team({ op: action, requestId: uuid(), jobId, ...(text ? { text } : {}) });
  }
  return used;
}

async function run() {
  const panelDir = await findPanel();
  console.log('PANEL', panelDir);
  console.log('QA', root);

  bench = require(path.join(panelDir, 'window.cjs')).createWorkbench(path.join(root, 'agents'));
  bench.show(CONTEXT);
  win = BrowserWindow.getAllWindows()[0];
  assert.ok(win, '工作台窗口未创建');
  win.setMinimumSize(360, 420);
  wc = win.webContents;
  await poll(() => js('document.readyState === "complete"'), '工作台加载', 30000);
  await js('document.fonts.ready.then(() => true)');

  // 一、先验证协作 API 本身。
  const initial = await list();
  assert.equal(initial.project?.id, 'p1');
  assert.equal(initial.project?.name, '测试');
  assert.equal(initial.project?.tasks?.[0]?.id, 't1');
  assert.equal(initial.self, 'operator');
  assert.ok(Array.isArray(initial.sessions));
  assert.ok(Array.isArray(initial.jobs));
  assert.ok(Array.isArray(initial.messages));
  await assert.rejects(
    team({ op: 'unknown', requestId: uuid() }),
    /操作|无效/,
  );
  await assert.rejects(
    team({ op: 'send', requestId: uuid(), to: '00000000-0000-4000-8000-000000000000', text: 'x' }),
    /会话|运行|绑定/,
  );

  // 二、面板入口与项目上下文。
  assert.equal(await js('!!document.getElementById("team-toggle")'), true);
  assert.equal(await js('!!document.getElementById("team-panel")'), true);
  await openPanel();
  await poll(async () => {
    const text = await js('document.querySelector("#team-panel .team-head")?.innerText || ""');
    return /测试|p1/.test(text);
  }, '面板显示项目上下文', 8000);
  assert.ok(await js('document.querySelectorAll("#team-panel .team-tabs button").length >= 4'));
  await closePanel();

  // 三、真实 CLI 会话（只启动，不输入模型请求）。
  dialog.showOpenDialog = async () => ({ filePaths: [repo] });
  await click('#pick-repo');
  const detected = await js('window.neralAgents.detect()');
  const cli = detected.find(item => item.available)?.id;
  assert.ok(cli, '没有可用的本地 CLI');
  const launcherReady = await poll(
    () => js('!!document.getElementById("launcher") && !document.getElementById("launcher").hidden'),
    '启动面板', 15000,
  ).catch(() => false);
  if (launcherReady) {
    const chosen = await js(`(() => {
      const boxes = [...document.querySelectorAll('#choices input')];
      const box = boxes.find(item => item.value === ${JSON.stringify(cli)} && !item.disabled) ||
        boxes.find(item => !item.disabled);
      if (!box) return false;
      boxes.forEach(item => { item.checked = item === box; });
      document.getElementById('choices').dispatchEvent(new Event('change', { bubbles: true }));
      return box.value;
    })()`);
    assert.ok(chosen, '启动面板没有可用智能体');
    await click('#launch-group');
  } else {
    await js(`window.neralAgents.start({ repo: ${JSON.stringify(repo)}, cli: ${JSON.stringify(cli)}, cols: 100, rows: 30 })`);
  }
  const session = await poll(async () => {
    const data = await list();
    return data.sessions.find(item => item.state === 'running' && item.projectId === 'p1') || null;
  }, '真实 CLI 会话启动并自动绑定', 60000);
  assert.equal(session.cli, cli);
  assert.equal(session.projectId, 'p1', '新会话没有自动绑定到项目');
  assert.equal(session.state, 'running');

  // 四、会话协作 + 委派到验收。
  await openPanel();
  assert.equal(await clickTab('sessions', '会话|终端'), true);
  const sessionVisible = await poll(() => js(`(() => {
    if (document.querySelector('[data-session-id="${session.id}"]')) return true;
    return [...document.querySelectorAll('#team-panel .team-row')]
      .some(item => item.textContent.includes(${JSON.stringify(session.id)}) || item.textContent.includes(${JSON.stringify(cli)}));
  })()`), '会话出现在协作面板', 8000);
  assert.equal(sessionVisible, true);

  assert.equal(await clickTab('delegate', '委派|任务'), true);
  const taskVisible = await js(`[...document.querySelectorAll('#team-panel .team-card, #team-panel .team-row')]
    .some(item => item.textContent.includes('测试任务') && item.textContent.includes('t1') ||
      item.textContent.includes('测试任务'))`);
  assert.equal(taskVisible, true, '委派页未显示项目任务');

  const formReady = await js(`(() => {
    const panel = document.getElementById('team-panel');
    const button = panel.querySelector('[data-action="delegate"]') ||
      [...panel.querySelectorAll('button')].find(item => /委派/.test(item.textContent));
    if (!button) return false;
    const scope = button.closest('form') || button.closest('.team-section') ||
      button.closest('.team-body') || panel;
    return ['to', 'taskId', 'rev', 'text'].every(name =>
      !!scope.querySelector('[name="' + name + '"]') ||
      [...panel.querySelectorAll('[name="' + name + '"]')].some(item => item.offsetParent !== null));
  })()`);
  let delegateUsedUi = false;
  if (formReady) {
    const filled = await fillActionForm('delegate', '委派', {
      to: session.id,
      taskId: 't1',
      rev: '1',
      text: '请处理测试任务',
    });
    if (filled) delegateUsedUi = await clickAction('#team-panel', 'delegate', '委派');
  }
  if (!delegateUsedUi) {
    console.warn('委派表单钩子缺失，使用团队 API 驱动；UI 只做回显校验');
    await team({ op: 'delegate', requestId: uuid(), to: session.id, taskId: 't1', rev: 1, text: '请处理测试任务' });
  }
  const pending = await poll(async () => {
    const data = await list();
    return data.jobs.find(job => job.taskId === 't1' && job.status === 'pending') || null;
  }, '委派进入 pending', 10000);
  await poll(() => js(`!!document.querySelector('[data-job-id="${pending.id}"]')`), '委派卡出现', 8000)
    .catch(() => console.warn('委派卡缺少 data-job-id，仅校验数据'));

  await jobAction(pending.id, 'accept');
  await poll(async () => (await jobStatus(pending.id))?.status === 'accepted', '接单 accepted');
  await jobAction(pending.id, 'deliver', '交付摘要：测试通过');
  await poll(async () => (await jobStatus(pending.id))?.status === 'delivered', '交付 delivered');
  await jobAction(pending.id, 'approve');
  const approved = await poll(async () => {
    const job = await jobStatus(pending.id);
    return job?.status === 'approved' ? job : null;
  }, '验收 approved');
  assert.equal(approved.result, '交付摘要：测试通过');

  // 五、消息往来。消息页必须提示 CLI 用 NERAL_MAIL 收件。
  assert.equal(await clickTab('messages', '消息|信箱'), true);
  const messageHint = await js(`(() => {
    const section = document.querySelector('#team-panel [data-view="messages"]');
    if (!section) return '';
    return section.innerText + ' ' +
      [...section.querySelectorAll('textarea')].map(item => item.placeholder).join(' ');
  })()`);
  if (!/NERAL_MAIL/.test(messageHint)) {
    console.warn('ISSUE: 消息页缺少 NERAL_MAIL 收件提示');
    issues.push('消息页缺少 NERAL_MAIL 收件提示');
  }
  let messageUsedUi = false;
  const messageFilled = await fillActionForm('send', '发送', { to: session.id, text: '协作测试消息' });
  if (messageFilled) messageUsedUi = await clickAction('#team-panel', 'send', '发送');
  if (!messageUsedUi) {
    console.warn('消息表单钩子缺失，使用团队 API 发送；UI 只做回显校验');
    await team({ op: 'send', requestId: uuid(), to: session.id, text: '协作测试消息' });
  }
  const sent = await poll(async () => {
    const data = await list();
    return data.messages.find(item => item.text === '协作测试消息' && item.from === 'operator') || null;
  }, '消息写入', 10000);
  assert.equal(sent.to, session.id);
  await poll(() => js(`!!document.querySelector('[data-message-id="${sent.id}"]')`), '消息卡出现', 8000)
    .catch(() => console.warn('消息卡缺少 data-message-id，仅校验数据'));

  // 入站消息（真实 CLI 主动发来）才会出现“回复”按钮；没有入站时不伪造。
  const inbound = (await list()).messages.find(item => item.to === 'operator' && item.from !== 'operator');
  if (inbound) {
    const replyClicked = await js(`(() => {
      const card = document.querySelector('[data-message-id="${inbound.id}"]');
      const button = card?.querySelector('[data-action="reply"]') ||
        [...document.querySelectorAll('#team-panel .team-actions button')].find(item => /回复/.test(item.textContent));
      if (!button) return false;
      button.click();
      return true;
    })()`);
    assert.equal(replyClicked, true, '入站消息缺少回复按钮');
    assert.equal(await js('document.querySelector("#team-panel [name=\\"replyTo\\"]")?.value || ""'), inbound.id);
    const replyFilled = await fillActionForm('send', '发送', { text: '回复：已收到' });
    assert.equal(replyFilled && await clickAction('#team-panel', 'send', '发送'), true);
    await poll(async () => {
      const data = await list();
      return data.messages.find(item => item.text === '回复：已收到' && item.replyTo === inbound.id) || null;
    }, '定向回复', 10000);
  } else {
    console.log('REPLY_UI_SKIPPED: 无 CLI 入站消息（不输入模型请求）');
  }
  assert.equal(await js('!!document.getElementById("team-unread")'), true);

  // 六、版本变化：旧版本拒绝，旧委派只允许撤销。
  await assert.rejects(
    team({ op: 'delegate', requestId: uuid(), to: session.id, taskId: 't1', rev: 0, text: '旧版本' }),
    /更新|不可委派|版本/,
  );
  const second = await team({ op: 'delegate', requestId: uuid(), to: session.id, taskId: 't1', rev: 1, text: '第二单' });
  await team({ op: 'accept', requestId: uuid(), jobId: second.id });
  if (typeof bench.setContext === 'function') bench.setContext(STALE_CONTEXT);
  else bench.show(STALE_CONTEXT);
  await poll(async () => (await jobStatus(second.id))?.stale === true, '委派变为 stale', 8000);
  await assert.rejects(
    team({ op: 'deliver', requestId: uuid(), jobId: second.id, text: '迟到的交付' }),
    /失效|版本/,
  );
  await clickTab('delegate', '委派|任务');
  await poll(() => js(`(() => {
    const card = document.querySelector('[data-job-id="${second.id}"]');
    if (!card) return false;
    return card.getAttribute('data-stale') === 'true' ||
      /失效|旧版本|版本/.test(card.textContent);
  })()`), '界面显示旧版本委派', 8000).catch(() => console.warn('旧版本委派缺少 data-stale 标记'));
  const staleUi = await js(`(() => {
    const card = document.querySelector('[data-job-id="${second.id}"]') ||
      [...document.querySelectorAll('#team-panel .team-card')]
        .find(item => item.textContent.includes('第二单'));
    if (!card) return { found: false };
    const enabled = [...card.querySelectorAll('button')]
      .filter(item => !item.disabled)
      .map(item => item.dataset.action || item.textContent.trim());
    return { found: true, enabled };
  })()`);
  assert.equal(staleUi.found, true, '旧版本委派卡未在界面显示');
  assert.ok(staleUi.enabled.some(item => item === 'cancel' || /撤销|取消/.test(item)),
    '旧版本委派没有撤销入口');
  assert.ok(!staleUi.enabled.some(item => item === 'deliver' || item === 'approve' ||
    /交付|验收/.test(item)), '旧版本委派仍可交付/验收');
  await jobAction(second.id, 'cancel');
  await poll(async () => (await jobStatus(second.id))?.status === 'cancelled', '撤销 cancelled');

  // 七、Freefall：status 可用；test 只能显式点击。
  await clickTab('freefall', 'Freefall|自检|状态');
  await wait(500);
  const freefallWindowsBefore = BrowserWindow.getAllWindows()
    .filter(item => /Freefall/i.test(item.getTitle())).length;
  assert.equal(freefallWindowsBefore, 0, 'Freefall 在点击前已启动自检窗口');
  const ffStatus = await js('window.neralAgents.freefall("status")');
  assert.equal(typeof ffStatus.available, 'boolean');
  assert.equal(typeof ffStatus.running, 'boolean');
  assert.equal(typeof ffStatus.detail, 'string');
  const ffButton = await js(`(() => {
    const panel = document.getElementById('team-panel');
    const button = panel.querySelector('[data-action="freefall-test"]') ||
      [...panel.querySelectorAll('button')].find(item => /测试|自检/.test(item.textContent));
    return button ? { found: true, disabled: !!button.disabled } : { found: false };
  })()`);
  assert.equal(ffButton.found, true, 'Freefall 测试按钮缺失');
  if (!ffButton.disabled) {
    win.show();
    win.focus();
    win.moveTop();
    await wait(300);
    const ffClicked = await clickAction('#team-panel', 'freefall-test', '测试|自检');
    assert.equal(ffClicked, true, 'Freefall 测试按钮点击失败');
    await wait(2500);
    const ffUi = await js(`(() => {
      const panel = document.getElementById('team-panel');
      const box = panel.querySelector('[data-freefall]');
      return {
        text: box ? box.textContent.trim() : '',
        error: !!panel.querySelector('.team-error'),
      };
    })()`);
    assert.ok(ffUi.error || ffUi.text.length > 0, 'Freefall 点击测试后没有反馈');
  } else {
    console.log('FREEFALL_DISABLED', ffStatus.detail);
  }
  const ffStop = await js('window.neralAgents.freefall("stop")');
  assert.equal(typeof ffStop.available, 'boolean');

  // 九、小窗。
  await openPanel();
  win.setSize(480, 640);
  await wait(500);
  const metrics = await js(`(() => {
    const panel = document.getElementById('team-panel');
    const rect = panel.getBoundingClientRect();
    const body = panel.querySelector('.team-body');
    return {
      iw: innerWidth,
      ih: innerHeight,
      rect: [rect.left, rect.top, rect.right, rect.bottom],
      panelScroll: [panel.scrollWidth, panel.clientWidth],
      bodyScroll: body ? [body.scrollWidth, body.clientWidth] : null,
      rows: [...panel.querySelectorAll('.team-row')].map(item => getComputedStyle(item).flexDirection),
      wrap: [...panel.querySelectorAll('.team-actions')].map(item => getComputedStyle(item).flexWrap),
    };
  })()`);
  assert.ok(metrics.rect[0] >= 0 && metrics.rect[1] >= 0, '小窗面板越界');
  assert.ok(metrics.rect[2] <= metrics.iw + 1 && metrics.rect[3] <= metrics.ih + 1, '小窗面板超出视口');
  assert.ok(metrics.panelScroll[0] <= metrics.panelScroll[1] + 2, '小窗面板横向溢出');
  if (metrics.bodyScroll) assert.ok(metrics.bodyScroll[0] <= metrics.bodyScroll[1] + 2, '小窗面板正文横向溢出');
  if (metrics.iw <= 520) assert.ok(metrics.rows.every(value => value === 'column'), '小窗行未改为纵向');
  assert.ok(metrics.wrap.every(value => value === 'wrap'), '小窗操作区未换行');
  await closePanel();
  win.setSize(1440, 920);
  await wait(300);

  // 十、收尾：停止真实 CLI 会话。
  await js(`window.neralAgents.stop(${JSON.stringify(session.id)})`);
  await wait(800);
  assert.deepEqual(issues, [], '协作面板验收问题：' + issues.join('；'));
  console.log('PASS');
}

app.whenReady().then(run).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(async code => {
  await bench?.dispose().catch(() => {});
  await wait(600);
  app.exit(code);
});
