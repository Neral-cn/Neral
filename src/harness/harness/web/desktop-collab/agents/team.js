// 智能体协作面板：只通过 neralAgents.team / neralAgents.freefall 读写，
// 不向任何终端写入内容。轮询只重绘列表，保留草稿与焦点，不打断正在输入的正文。
// 稳定钩子：#team-toggle[aria-expanded]、#team-panel、[data-tab]、[data-action]、name=to/taskId/rev/text/replyTo。

const ACTIVE = new Set(['pending', 'accepted', 'delivered']);
const CLOSED_TASKS = new Set(['accepted', 'cancelled']);
const STATUS = { pending: '待接单', accepted: '已接单', delivered: '已交付', approved: '已验收', cancelled: '已撤销' };
const STATE = { running: '运行中', interrupted: '已中断', exited: '已退出' };
const POLL_OPEN_MS = 4000;
const POLL_CLOSED_MS = 12000;
const BOOLEAN_PROPS = new Set(['disabled', 'hidden', 'selected', 'checked']);

function uuid() {
  const source = window.crypto;
  if (typeof source?.randomUUID === 'function') return source.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof source?.getRandomValues === 'function') source.getRandomValues(bytes);
  else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function reason(error) {
  const message = error?.message || String(error || '未知错误');
  return message.replace(/^Error invoking remote method .*?: Error: /, '');
}

function clock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function node(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === '' || value === false) continue;
    if (key === 'class') element.className = value;
    else if (key === 'text') element.textContent = value;
    else if (key === 'value') element.value = value;
    else if (key === 'dataset') Object.assign(element.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
    else if (BOOLEAN_PROPS.has(key)) element[key] = Boolean(value);
    else element.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    element.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return element;
}

export function createTeamPanel({ api = window.neralAgents, sessionLabel, notify } = {}) {
  const toggle = document.getElementById('team-toggle');
  const panel = document.getElementById('team-panel');
  if (!toggle || !panel) return null;

  const pick = (id) => panel.querySelector('#' + id);
  const el = {
    summary: pick('team-summary'),
    unread: pick('team-unread'),
    error: pick('team-error'),
    tabs: [...panel.querySelectorAll('.team-tabs [data-tab]')],
    views: Object.fromEntries([...panel.querySelectorAll('[data-view]')].map((view) => [view.dataset.view, view])),
    sessions: pick('team-sessions'),
    tasks: pick('team-tasks'),
    jobs: pick('team-jobs'),
    messages: pick('team-messages'),
    task: pick('team-task'),
    rev: pick('team-rev'),
    delegateTo: pick('team-delegate-to'),
    delegateText: pick('team-delegate-text'),
    delegate: panel.querySelector('[data-action=delegate]'),
    sendTo: pick('team-send-to'),
    sendText: pick('team-send-text'),
    replyTo: pick('team-reply-to'),
    replyNote: pick('team-reply-note'),
    replyCancel: pick('team-reply-cancel'),
    send: panel.querySelector('[data-action=send]'),
    refresh: pick('team-refresh'),
    close: panel.querySelector('[data-team-close]'),
    ffBox: panel.querySelector('[data-freefall]'),
    ffState: pick('team-ff-state'),
    ffDetail: pick('team-ff-detail'),
    ffButtons: [...panel.querySelectorAll('[data-action^=freefall-]')],
  };

  const label = typeof sessionLabel === 'function'
    ? sessionLabel
    : (session) => [session?.cli, session?.branch].filter(Boolean).join(' · ') || String(session?.id || '会话');
  const say = typeof notify === 'function' ? notify : () => {};
  const team = typeof api?.team === 'function' ? api.team.bind(api) : null;
  const freefall = typeof api?.freefall === 'function' ? api.freefall.bind(api) : null;

  const state = {
    view: 'sessions',
    data: null,
    fingerprint: '',
    busy: false,
    loading: false,
    read: new Set(),
    messageCount: 0,
    timer: 0,
    ff: null,
    ffBusy: false,
    ffLoaded: false,
    ffSeq: 0,
  };

  const project = () => state.data?.project ?? null;
  const sessions = () => state.data?.sessions ?? [];
  const jobs = () => state.data?.jobs ?? [];
  const messages = () => state.data?.messages ?? [];
  const sessionById = (id) => sessions().find((session) => session.id === id) || null;
  const member = (session) => {
    const current = project();
    if (!session || session.state !== 'running') return false;
    return current ? session.projectId === current.id : !session.projectId;
  };
  const who = (id) => {
    if (id === 'operator') return '我';
    const session = sessionById(id);
    return session ? label(session) : String(id || '').slice(0, 8);
  };
  const incoming = () => messages().filter((message) => message.to === 'operator' && message.from !== 'operator');
  const openTasks = () => {
    const taken = new Set(jobs().filter((job) => ACTIVE.has(job.status)).map((job) => job.taskId));
    return (project()?.tasks ?? []).filter((task) => !CLOSED_TASKS.has(task.state) && !taken.has(task.id));
  };

  function showError(message) {
    el.error.textContent = message;
    el.error.hidden = !message;
  }

  function captureFocus() {
    const active = document.activeElement;
    if (!active || !panel.contains(active) || !active.dataset?.key) return null;
    return { key: active.dataset.key, start: active.selectionStart, end: active.selectionEnd };
  }

  function restoreFocus(snapshot) {
    if (!snapshot) return;
    const target = panel.querySelector('[data-key="' + CSS.escape(snapshot.key) + '"]');
    if (!target) return;
    target.focus({ preventScroll: true });
    if (typeof snapshot.start === 'number' && typeof target.setSelectionRange === 'function') {
      try { target.setSelectionRange(snapshot.start, snapshot.end); } catch { /* 非文本控件忽略。 */ }
    }
  }

  function syncSelect(select, options, placeholder) {
    const signature = JSON.stringify(options.map((option) => [option.value, option.text]));
    if (select.dataset.signature === signature) return;
    // 用户正在展开下拉时不重排选项，等失焦后再同步。
    if (document.activeElement === select) return;
    const previous = select.value;
    const nodes = options.map((option) => node('option', { value: option.value, text: option.text }));
    if (!options.length && placeholder) nodes.push(node('option', { value: '', text: placeholder, disabled: true, selected: true }));
    select.replaceChildren(...nodes);
    select.dataset.signature = signature;
    if (options.some((option) => option.value === previous)) select.value = previous;
    else if (options.length) select.value = options[0].value;
  }

  function syncUnread() {
    const count = incoming().filter((message) => !state.read.has(message.id)).length;
    el.unread.textContent = count ? count + ' 条未读' : '';
    el.unread.hidden = !count;
  }

  function syncControls() {
    const current = project();
    const tasks = openTasks();
    syncSelect(el.task, tasks.map((task) => ({ value: task.id, text: task.title + '（rev ' + task.rev + '）' })),
      current ? '没有可委派的任务' : '请从项目左侧打开工作台');
    const selected = tasks.find((task) => task.id === el.task.value);
    if (el.rev.value !== String(selected?.rev ?? '')) el.rev.value = String(selected?.rev ?? '');
    const targets = sessions().filter(member).map((session) => ({ value: session.id, text: label(session) }));
    const placeholder = current ? '没有已绑定的运行中会话' : '没有可收信的运行中会话';
    syncSelect(el.delegateTo, targets, placeholder);
    syncSelect(el.sendTo, targets, placeholder);
    const blocked = state.busy || !team;
    if (el.delegate) el.delegate.disabled = blocked || !el.task.value || !el.delegateTo.value;
    if (el.send) el.send.disabled = blocked || !el.sendTo.value || !el.sendText.value.trim();
    if (el.refresh) el.refresh.disabled = state.loading || !team;
    const replying = Boolean(el.replyTo.value);
    if (el.replyCancel) el.replyCancel.hidden = !replying;
    el.replyNote.hidden = !replying;
  }

  function syncFreefall() {
    const result = state.ff;
    el.ffState.textContent = !freefall
      ? '本地窗口未提供 Freefall 接口'
      : result
        ? (result.available ? '控制通道可用' : '控制通道不可用') + (result.running ? ' · 自检进行中' : '')
        : '未探测';
    el.ffDetail.textContent = result?.detail || '';
    for (const button of el.ffButtons) {
      const action = button.dataset.action;
      // 自检期间仍要能点停止，只禁用探测与再次自检。
      button.disabled = !freefall ||
        (action !== 'freefall-stop' && (state.ffBusy || (action === 'freefall-test' && Boolean(result?.running))));
    }
  }

  function renderSummary() {
    const data = state.data;
    if (!team) { el.summary.textContent = '接口不可用'; return; }
    if (!data) { el.summary.textContent = '正在读取…'; return; }
    if (!data.project) { el.summary.textContent = '未打开项目 · 仅可收发消息'; return; }
    const running = data.sessions.filter((session) => session.state === 'running').length;
    const active = data.jobs.filter((job) => ACTIVE.has(job.status)).length;
    el.summary.textContent = (data.project.name || data.project.id) + ' · ' + running + ' 个运行中 · ' +
      active + ' 个进行中委派 · ' + data.messages.length + ' 条消息';
  }

  function renderSessions() {
    const list = sessions();
    if (!list.length) {
      el.sessions.replaceChildren(node('p', { class: 'team-empty', text: '暂无会话。启动智能体后会出现在这里。' }));
      return;
    }
    const current = project();
    const rows = list.map((session) => {
      const bound = current ? session.projectId === current.id : !session.projectId;
      const running = session.state === 'running';
      const note = [STATE[session.state] || session.state || '未知', bound ? '已绑定' : '未绑定'].join(' · ');
      const actions = node('div', { class: 'team-actions' });
      if (!bound) {
        actions.append(node('button', {
          type: 'button',
          text: '绑定',
          'data-action': 'bind',
          disabled: state.busy || !team || !running || !current,
          title: !current ? '请从项目左侧打开工作台' : running ? '绑定到当前项目' : '会话未运行',
          onclick: () => void write('bind', { to: session.id }),
        }));
      }
      return node('div', {
        class: 'team-row',
        dataset: { sessionId: session.id, state: session.state || '' },
      },
      node('span', { class: 'ag-dot', 'aria-hidden': 'true' }),
      node('strong', { text: label(session) }),
      node('span', { class: 'team-muted', text: note }),
      actions);
    });
    el.sessions.replaceChildren(...rows);
  }

  function renderTasks() {
    const tasks = openTasks();
    if (!tasks.length) {
      el.tasks.replaceChildren(node('p', { class: 'team-empty', text: project() ? '没有可委派的任务。' : '请从项目左侧打开工作台。' }));
      return;
    }
    const cards = tasks.map((task) => node('article', {
      class: 'team-card',
      dataset: { taskId: task.id, rev: String(task.rev) },
    },
    node('h4', { text: task.title || task.id }),
    node('p', { class: 'team-muted', text: ['rev ' + task.rev, task.state, task.acceptance ? '验收标准：' + task.acceptance : ''].filter(Boolean).join(' · ') }),
    node('div', { class: 'team-actions' }, node('button', {
      type: 'button',
      text: '选为委派任务',
      'data-action': 'pick-task',
      disabled: state.busy || !team,
      onclick: () => {
        if (![...el.task.options].some((option) => option.value === task.id)) return;
        el.task.value = task.id;
        syncControls();
        el.delegateText.focus();
      },
    }))));
    el.tasks.replaceChildren(...cards);
  }

  function jobButton(text, action, job, card, extra = {}) {
    return node('button', {
      type: 'button',
      text,
      'data-action': action,
      disabled: state.busy || !team || Boolean(extra.disabled),
      title: extra.title || '',
      onclick: () => {
        const args = { jobId: job.id };
        if (action === 'deliver') args.text = card.querySelector('textarea[name=text]')?.value || '';
        void write(action, args);
      },
    });
  }

  function renderJobs() {
    const list = jobs();
    if (!list.length) {
      el.jobs.replaceChildren(node('p', { class: 'team-empty', text: '暂无委派。' }));
      return;
    }
    const cards = list.map((job) => {
      const active = ACTIVE.has(job.status);
      const canWork = member(sessionById(job.to));
      const staleNote = job.stale ? '任务版本已失效，请撤销后重新委派' : '';
      const head = [who(job.to), STATUS[job.status] || job.status, job.stale ? '旧版本' : '', clock(job.at)]
        .filter(Boolean).join(' · ');
      const card = node('article', {
        class: 'team-card',
        dataset: { jobId: job.id, state: job.status || '', stale: String(Boolean(job.stale)) },
      },
      node('h4', { text: job.title || job.taskId }),
      node('p', { class: 'team-muted', text: head }),
      job.text ? node('p', { class: 'team-text', text: job.text }) : null,
      job.acceptance ? node('p', { class: 'team-muted', text: '验收标准：' + job.acceptance }) : null,
      job.result ? node('p', { class: 'team-text', text: '交付：' + job.result }) : null,
      job.status === 'accepted' && !job.stale
        ? node('textarea', {
          name: 'text',
          rows: 2,
          maxlength: 4000,
          placeholder: '交付摘要',
          'data-key': 'deliver:' + job.id,
        })
        : null);
      const actions = node('div', { class: 'team-actions' });
      if (active) {
        // 旧版本只允许撤销，避免把失效任务继续推进。
        if (!job.stale) {
          if (job.status === 'pending') {
            actions.append(jobButton('代接单', 'accept', job, card, {
              disabled: !canWork,
              title: canWork ? '' : '会话未运行或未绑定当前项目',
            }));
          }
          if (job.status === 'accepted') {
            actions.append(jobButton('代交付', 'deliver', job, card, {
              disabled: !canWork,
              title: canWork ? '' : '会话未运行或未绑定当前项目',
            }));
          }
          if (job.status === 'delivered') actions.append(jobButton('验收', 'approve', job, card));
        }
        actions.append(jobButton('撤销', 'cancel', job, card, { title: staleNote }));
      }
      card.append(actions);
      return card;
    });
    el.jobs.replaceChildren(...cards);
  }

  function renderMessages() {
    const list = messages();
    if (!list.length) {
      el.messages.replaceChildren(node('p', { class: 'team-empty', text: '暂无消息。' }));
      return;
    }
    const cards = list.map((message) => {
      const head = [who(message.from) + ' → ' + who(message.to), message.replyTo ? '回复' : '', clock(message.at)]
        .filter(Boolean).join(' · ');
      const actions = node('div', { class: 'team-actions' });
      if (message.to === 'operator' && message.from !== 'operator') {
        actions.append(node('button', {
          type: 'button',
          text: '回复',
          'data-action': 'reply',
          onclick: () => {
            el.replyTo.value = message.id;
            el.replyNote.textContent = '回复 ' + who(message.from) + '：' + String(message.text || '').slice(0, 40);
            if ([...el.sendTo.options].some((option) => option.value === message.from)) el.sendTo.value = message.from;
            syncControls();
            el.sendText.focus();
          },
        }));
      }
      return node('article', {
        class: 'team-card',
        dataset: { messageId: message.id, from: message.from || '', to: message.to || '' },
      },
      node('p', { class: 'team-muted', text: head }),
      node('p', { class: 'team-text', text: message.text }),
      actions);
    });
    el.messages.replaceChildren(...cards);
  }

  function render() {
    const focus = captureFocus();
    const top = panel.scrollTop;
    const stick = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 24;
    const grown = messages().length > state.messageCount;
    state.messageCount = messages().length;
    renderSummary();
    renderSessions();
    renderTasks();
    renderJobs();
    renderMessages();
    if (state.view === 'messages') for (const message of incoming()) state.read.add(message.id);
    syncUnread();
    syncControls();
    syncFreefall();
    panel.scrollTop = top;
    if (stick && grown) panel.scrollTop = panel.scrollHeight;
    restoreFocus(focus);
  }

  function clearDrafts() {
    // 项目切换（含切出到无项目）时丢弃草稿，避免把上一个项目的内容发给别的会话。
    el.delegateText.value = '';
    el.sendText.value = '';
    el.replyTo.value = '';
    el.replyNote.textContent = '';
  }

  async function load(force = false, quiet = false) {
    if (!team || state.loading) return;
    state.loading = true;
    try {
      const data = await team({ op: 'list' });
      const next = {
        project: data?.project ?? null,
        sessions: Array.isArray(data?.sessions) ? data.sessions : [],
        jobs: Array.isArray(data?.jobs) ? data.jobs : [],
        messages: Array.isArray(data?.messages) ? data.messages : [],
      };
      const fingerprint = JSON.stringify(next);
      if ((state.data?.project?.id ?? null) !== (next.project?.id ?? null)) clearDrafts();
      state.data = next;
      if (quiet) {
        // 面板关闭时只更新未读角标，不重绘任何输入控件。
        syncUnread();
        return;
      }
      if (force || fingerprint !== state.fingerprint) {
        state.fingerprint = fingerprint;
        render();
      }
    } catch (error) {
      showError(reason(error));
    } finally {
      state.loading = false;
      syncControls();
    }
  }

  async function write(op, args = {}, done = null) {
    if (!team || state.busy) return;
    state.busy = true;
    showError('');
    render();
    try {
      await team({ op, requestId: uuid(), ...args });
      done?.();
      say('已提交');
      await load(true);
    } catch (error) {
      showError(reason(error));
    } finally {
      state.busy = false;
      render();
    }
  }

  async function runFreefall(action) {
    if (!freefall) return;
    // 停止随时可以打断进行中的自检，其余操作在忙碌时不再叠加。
    if (state.ffBusy && action !== 'stop') return;
    const seq = ++state.ffSeq;
    state.ffBusy = true;
    syncFreefall();
    try {
      const result = await freefall(action);
      if (seq !== state.ffSeq) return; // 已被更新的调用取代，旧结果直接丢弃。
      state.ff = result;
    } catch (error) {
      if (seq !== state.ffSeq) return;
      state.ff = { available: false, running: false, detail: reason(error) };
    } finally {
      if (seq === state.ffSeq) {
        state.ffBusy = false;
        syncFreefall();
      }
    }
  }

  function show(view) {
    state.view = view;
    for (const tab of el.tabs) {
      const active = tab.dataset.tab === view;
      tab.setAttribute('aria-selected', String(active));
      tab.classList.toggle('is-active', active);
    }
    for (const [name, section] of Object.entries(el.views)) section.hidden = name !== view;
    if (view === 'messages') {
      for (const message of incoming()) state.read.add(message.id);
      syncUnread();
    }
    // 打开这一页只探测端口；真正的自检必须由用户点击触发。
    if (view === 'freefall' && !state.ffLoaded) {
      state.ffLoaded = true;
      void runFreefall('status');
    }
  }

  function stopPolling() {
    window.clearInterval(state.timer);
    state.timer = 0;
  }

  function startPolling(interval, quiet) {
    stopPolling();
    state.timer = window.setInterval(() => {
      if (document.hidden || state.busy || state.loading) return;
      void load(false, quiet);
    }, interval);
  }

  function open() {
    if (!panel.open) {
      if (typeof panel.showModal === 'function') panel.showModal();
      else panel.setAttribute('open', '');
    }
    toggle.setAttribute('aria-expanded', 'true');
    if (!team) {
      showError('本地窗口未提供协作接口（neralAgents.team）。');
      renderSummary();
      return;
    }
    void load(true);
    startPolling(POLL_OPEN_MS, false);
  }

  function close() {
    if (panel.open) panel.close();
  }

  toggle.setAttribute('aria-haspopup', 'dialog');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'team-panel');
  toggle.addEventListener('click', () => (panel.open ? close() : open()));
  panel.addEventListener('close', () => {
    toggle.setAttribute('aria-expanded', 'false');
    startPolling(POLL_CLOSED_MS, true);
  });
  panel.addEventListener('focusout', () => window.setTimeout(syncControls, 0));
  el.close?.addEventListener('click', close);
  el.refresh?.addEventListener('click', () => void load(true));
  for (const tab of el.tabs) {
    tab.addEventListener('click', () => show(tab.dataset.tab));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const index = el.tabs.indexOf(tab);
      const next = el.tabs[(index + (event.key === 'ArrowLeft' ? -1 : 1) + el.tabs.length) % el.tabs.length];
      next.focus();
      show(next.dataset.tab);
    });
  }
  for (const field of [el.task, el.delegateTo, el.sendTo, el.sendText, el.delegateText]) {
    field?.addEventListener('input', syncControls);
    field?.addEventListener('change', syncControls);
  }
  el.delegate?.addEventListener('click', () => {
    const task = openTasks().find((item) => item.id === el.task.value);
    const rev = task ? task.rev : Number(el.rev.value);
    if (!el.task.value || !Number.isInteger(rev)) return;
    void write('delegate', { to: el.delegateTo.value, taskId: el.task.value, rev, text: el.delegateText.value },
      () => { el.delegateText.value = ''; });
  });
  el.send?.addEventListener('click', () => {
    const args = { to: el.sendTo.value, text: el.sendText.value };
    if (el.replyTo.value) args.replyTo = el.replyTo.value;
    void write('send', args, () => { el.sendText.value = ''; el.replyTo.value = ''; el.replyNote.textContent = ''; });
  });
  el.replyCancel?.addEventListener('click', () => {
    el.replyTo.value = '';
    el.replyNote.textContent = '';
    syncControls();
  });
  for (const button of el.ffButtons) {
    button.addEventListener('click', () => void runFreefall(button.dataset.action.replace('freefall-', '')));
  }

  show(state.view);
  syncControls();
  syncFreefall();
  if (team) startPolling(POLL_CLOSED_MS, true);
  return { open, close, refresh: () => load(true) };
}
