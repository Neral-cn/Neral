// 桌宠界面层：双形态光环、演示徽章、六芒星菜单、控制条与热键。
// 所有“操作”只驱动动画或弹演示提示，不执行任何真实任务。

const STATE_KEYS = Object.freeze({
  1: 'listen',
  2: 'think',
  3: 'speak',
  4: 'wait',
  5: 'blocked',
  6: 'done',
});

const SECTOR_LABELS = Object.freeze({
  new: '新建会话',
  bind: '绑定任务',
  check: '跑检查',
  progress: '看进度',
  pause: '暂停全部',
  mode: '日常/工作',
});

// 控制条「入口」行：桌面操控 / 语音 / 停止。只把意图名字交给主程序（window.neralCompanion），
// 这里不执行任何真实操作，也不申请任何权限。
const COMPANION_ENTRIES = Object.freeze({
  desktop: '桌面操控',
  voice: '语音',
  stop: '停止',
});

const BADGE_TITLES = Object.freeze({
  running: '运行中',
  interrupted: '已中断',
  exited: '已退出',
});

const EMOTE_LABELS = Object.freeze({
  wave: '挥手',
  look: '张望',
  doze: '打盹',
  sigh: '叹气',
  notice: '点击反应',
  hold: '举牌',
});

const SEASON_LABELS = Object.freeze({
  plane: '放飞便签',
  rest: '下班了',
});

export function createUi({ pet, close, onIntent } = {}) {
  if (!pet) throw new Error('pet required');

  const stage = document.getElementById('stage');
  const hit = document.getElementById('pet-hit');
  const bar = document.getElementById('pet-bar');
  const menu = document.getElementById('pet-menu');
  const badges = document.getElementById('pet-badges');
  const toast = document.getElementById('pet-toast');
  const menuToggle = document.getElementById('pet-menu-toggle');
  const exitButton = document.getElementById('pet-exit');
  const stateButtons = [...document.querySelectorAll('.pet-state')];
  const modeButtons = [...document.querySelectorAll('.pet-mode [data-mode]')];
  const actionButtons = [...document.querySelectorAll('[data-emote]')];
  const seasonButtons = [...document.querySelectorAll('button[data-season]')];
  const sectors = [...menu.querySelectorAll('.pet-sector')];

  // 「入口」行动态补进 #pet-bar：index.html 与美术图集都不用改。
  function buildCompanionRow() {
    if (!bar || document.getElementById('pet-companion-row')) return [];
    const row = document.createElement('div');
    row.className = 'pet-bar-row';
    row.id = 'pet-companion-row';
    const label = document.createElement('span');
    label.className = 'pet-bar-label';
    label.textContent = '入口';
    row.append(label);
    const buttons = Object.entries(COMPANION_ENTRIES).map(([name, title]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pet-bar-btn';
      button.dataset.companion = name;
      button.textContent = title;
      button.addEventListener('click', () => requestCompanion(name));
      row.append(button);
      return button;
    });
    bar.append(row);
    return buttons;
  }

  function requestCompanion(name) {
    let sent = false;
    try {
      sent = Boolean(window.neralCompanion?.intent?.(name));
    } catch {
      // 主程序未接入或桥抛错时按未发送处理。
      sent = false;
    }
    showToast(sent ? `已请求：${COMPANION_ENTRIES[name]}` : '主程序未接入，入口不可用');
  }

  buildCompanionRow();

  let barVisible = false;
  let barBeforeMenu = false;
  let menuState = 'closed';
  let ignored = null;
  let lastPoint = null;
  let toastTimer = 0;
  let barTimer = 0;
  let badgeTimer = 0;
  let badgeKey = '';
  let badgeCount = 3;
  let destroyed = false;

  function setBarVisible(next) {
    const value = Boolean(next);
    if (barVisible === value) return;
    barVisible = value;
    bar.dataset.visible = String(value);
    bar.inert = !value;
    syncIgnore();
  }

  function toggleBar() {
    setBarVisible(!barVisible);
  }

  function showToast(text) {
    if (!text) return;
    toast.textContent = String(text);
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, 1800);
  }

  function playEmote(name) {
    if (!name) return;
    if (typeof pet.setEmote === 'function') {
      try {
        pet.setEmote(name);
        render(pet.snapshot());
      } catch {
        // 状态机 emote 名单尚未同步时给出提示，不让按钮报错。
        showToast(`动作待接入：${EMOTE_LABELS[name] || name}`);
      }
      return;
    }
    showToast(`演示：${EMOTE_LABELS[name] || name}`);
  }

  function playSeason(name) {
    if (!name) return;
    if (typeof pet.setSeason === 'function') {
      try {
        pet.setSeason(name);
        render(pet.snapshot());
      } catch {
        showToast(`动作待接入：${SEASON_LABELS[name] || name}`);
      }
      return;
    }
    showToast(`演示：${SEASON_LABELS[name] || name}`);
  }

  function setIgnore(next) {
    if (ignored === next) return;
    ignored = next;
    try {
      const result = window.petDemo?.setIgnoreMouse?.(next);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // 浏览器调试时没有 preload，跳过即可。
    }
  }

  function interactiveAt(x, y) {
    const targets = [];
    if (barVisible) targets.push(bar);
    if (menu.dataset.open === 'true') targets.push(...sectors);
    if (targets.some((element) => {
      const rect = element.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    })) return true;
    if (menuState === 'open') return hit.contains(document.elementFromPoint(x, y));
    const canvas = document.getElementById('pet');
    const rect = canvas.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return false;
    const px = Math.floor((x - rect.left) * canvas.width / rect.width);
    const py = Math.floor((y - rect.top) * canvas.height / rect.height);
    const alpha = canvas.getContext('2d').getImageData(px - 2, py - 2, 5, 5).data;
    for (let i = 3; i < alpha.length; i += 4) if (alpha[i]) return true;
    return false;
  }

  function syncIgnore() {
    // 拖动期间窗口必须保持可交互，否则 pointermove 会被穿透丢弃。
    if (drag) { setIgnore(false); return; }
    if (!lastPoint) return;
    setIgnore(!interactiveAt(lastPoint.x, lastPoint.y));
  }

  function renderBadges(mode) {
    const key = `${mode}:${badgeCount}`;
    if (key === badgeKey) return;
    badgeKey = key;
    badges.replaceChildren();
    if (mode !== 'work') return;
    const order = ['running', 'interrupted', 'exited'];
    const visible = Math.min(badgeCount, 3);
    for (let index = 0; index < visible; index += 1) {
      const badge = document.createElement('span');
      badge.className = 'pet-badge';
      badge.dataset.state = order[index];
      badge.title = BADGE_TITLES[order[index]];
      badges.append(badge);
    }
    if (badgeCount > 3) {
      const more = document.createElement('span');
      more.className = 'pet-badge pet-badge-more';
      more.textContent = `+${badgeCount - 3}`;
      badges.append(more);
    }
  }

  function render(snapshot) {
    if (destroyed || !snapshot) return;
    // 六芒星展开时先收起控制条，避免顶部扇区被控制条盖住；收起菜单后恢复。
    if (snapshot.menu === 'open' && menuState !== 'open') {
      barBeforeMenu = barVisible;
      setBarVisible(false);
    } else if (snapshot.menu !== 'open' && menuState === 'open' && barBeforeMenu) {
      barBeforeMenu = false;
      setBarVisible(true);
    }
    menuState = snapshot.menu;
    stage.dataset.mode = snapshot.mode;
    stage.dataset.state = snapshot.state;
    stage.dataset.menu = snapshot.menu;
    const activeSeason = typeof pet.season === 'string'
      ? pet.season
      : (Object.hasOwn(SEASON_LABELS, snapshot.animation) ? snapshot.animation : null);
    stage.dataset.seasonActive = activeSeason || '';
    menu.dataset.open = snapshot.menu === 'open' ? 'true' : 'false';
    menu.inert = snapshot.menu !== 'open';
    menuToggle.setAttribute('aria-pressed', String(snapshot.menu === 'open'));
    for (const button of stateButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.state === snapshot.state));
    }
    for (const button of modeButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === snapshot.mode));
    }
    for (const button of actionButtons) {
      button.setAttribute('aria-pressed', String(snapshot.emote === button.dataset.emote));
    }
    for (const button of seasonButtons) {
      button.setAttribute('aria-pressed', String(activeSeason === button.dataset.season));
    }
    renderBadges(snapshot.mode);
    syncIgnore();
  }

  function handleKeydown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key;

    if (key === 'Escape') {
      const snapshot = pet.snapshot();
      if (snapshot.menu === 'open') {
        event.preventDefault();
        pet.handleKey?.('Escape');
        render(pet.snapshot());
      } else if (barVisible) {
        event.preventDefault();
        setBarVisible(false);
      }
      return;
    }

    if (key === '?') {
      event.preventDefault();
      if (pet.snapshot().menu !== 'open') toggleBar();
      return;
    }

    const state = STATE_KEYS[key];
    const modeKey = key === 'd' || key === 'D' ? 'd' : key === 'w' || key === 'W' ? 'w' : null;
    const emoteKey = key === '7' || key === '8' || key === '9' || key === '0';
    if (!state && !modeKey && !emoteKey && key !== 'm' && key !== 'M') return;

    event.preventDefault();
    // 设计稿的 1-6 对应 在听/思考/说话/等待/阻塞/完成；7-0 对应四个动作。
    if (state) {
      pet.setState(state);
      render(pet.snapshot());
      return;
    }
    if (emoteKey) {
      pet.handleKey?.(key);
      render(pet.snapshot());
      return;
    }
    const result = pet.handleKey?.(key) ?? null;
    if (result === 'bar') setBarVisible(!barVisible);
    render(pet.snapshot());
  }

  function onPointerMove(event) {
    lastPoint = { x: event.clientX, y: event.clientY };
    if (drag) { setIgnore(false); return; }
    // 只有指针真的落在角色上时，悬停 400ms 才弹出控制条；
    // 从透明区域路过不再误弹。
    const onPet = !barVisible && interactiveAt(event.clientX, event.clientY);
    if (!barVisible && pet.snapshot().menu !== 'open' && onPet) {
      if (!barTimer) {
        barTimer = window.setTimeout(() => {
          barTimer = 0;
          if (!destroyed && !drag && !barVisible && lastPoint && menuState !== 'open' && interactiveAt(lastPoint.x, lastPoint.y)) setBarVisible(true);
        }, 400);
      }
    } else if (barTimer) {
      window.clearTimeout(barTimer);
      barTimer = 0;
    }
    if (!barVisible) setIgnore(!onPet);
    else syncIgnore();
  }

  function onPointerLeave() {
    if (drag) return;
    window.clearTimeout(barTimer);
    barTimer = 0;
    lastPoint = null;
    setIgnore(true);
  }

  for (const button of stateButtons) {
    button.addEventListener('click', () => {
      pet.setState(button.dataset.state);
      render(pet.snapshot());
    });
  }

  for (const button of modeButtons) {
    button.addEventListener('click', () => {
      pet.setMode(button.dataset.mode);
      render(pet.snapshot());
    });
  }

  for (const button of actionButtons) {
    button.addEventListener('click', () => playEmote(button.dataset.emote));
  }

  for (const button of seasonButtons) {
    button.addEventListener('click', () => playSeason(button.dataset.season));
  }

  menuToggle.addEventListener('click', () => {
    pet.toggleMenu();
    render(pet.snapshot());
  });

  exitButton.addEventListener('click', () => {
    if (typeof close === 'function') close();
    else window.petDemo?.close?.();
  });

  for (const sector of sectors) {
    sector.addEventListener('click', () => {
      const label = SECTOR_LABELS[sector.dataset.sector] || sector.getAttribute('aria-label') || '快捷任务';
      // 主程序预留接口：菜单点选先上报意图（Pi 在 core.js 传入 onIntent），
      // 演示提示保留。
      onIntent?.(sector.dataset.sector);
      showToast(`演示：${label}`);
    });
  }

  let drag = null;

  hit.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    try { window.focus(); } catch { /* 浏览器调试时忽略。 */ }
    drag = { id: event.pointerId, startX: event.screenX, startY: event.screenY, moved: false };
    event.preventDefault();
    setIgnore(false);
    try { hit.setPointerCapture(event.pointerId); } catch { /* 捕获失败仍可点击。 */ }
  });
  hit.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.screenX - drag.startX;
    const dy = event.screenY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      window.petDemo?.beginDrag?.();
    }
    // 不传渲染层坐标：主进程以系统光标 DIP 为唯一坐标源 + 固定锚点移动窗口。
    // 若传 event 坐标，窗口移动产生的新 pointermove 会在分数缩放下形成
    // setPosition 追赶回馈（表现：按住不动窗口自己下滑）。
    window.petDemo?.dragTo?.();
  });
  function finishDrag(event, allowClick) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const moved = drag.moved;
    const pointerId = drag.id;
    drag = null;
    try { hit.releasePointerCapture(pointerId); } catch { /* 已释放。 */ }
    if (moved) window.petDemo?.endDrag?.();
    // 只有真正松开、且没有移动过，才算一次单击；取消不算点击。
    else if (allowClick) {
      if (menuState === 'open') pet.toggleMenu();
      else playEmote('notice');
    }
    lastPoint = event ? { x: event.clientX, y: event.clientY } : null;
    syncIgnore();
  }
  hit.addEventListener('pointerup', (event) => finishDrag(event, true));
  hit.addEventListener('pointercancel', (event) => finishDrag(event, false));
  // 指针捕获被系统打断/丢失时也要可靠结束拖拽，否则主进程拖拽状态悬挂。
  hit.addEventListener('lostpointercapture', (event) => {
    if (drag && event.pointerId === drag.id) finishDrag(null, false);
  });

  function blur() {
    if (drag) finishDrag(null, false);
    ignored = null;
    onPointerLeave();
  }
  window.addEventListener('blur', blur);
  window.addEventListener('keydown', handleKeydown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerleave', onPointerLeave);
  document.documentElement.addEventListener('mouseleave', onPointerLeave);

  badgeTimer = window.setInterval(() => {
    badgeCount = (badgeCount % 5) + 1;
    if (stage.dataset.mode === 'work') renderBadges('work');
  }, 3800);

  return {
    render,
    showToast,
    setBarVisible,
    toggleBar,
    get barVisible() { return barVisible; },
    destroy() {
      destroyed = true;
      window.clearInterval(badgeTimer);
      window.clearTimeout(toastTimer);
      window.clearTimeout(barTimer);
      window.removeEventListener('blur', blur);
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerleave', onPointerLeave);
      document.documentElement.removeEventListener('mouseleave', onPointerLeave);
      setIgnore(true);
    },
  };
}
