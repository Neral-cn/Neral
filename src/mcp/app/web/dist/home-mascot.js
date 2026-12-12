// Neral 首页像素角色动画（首页工作循环、偶发掉落、进入项目吸入、切换项目出场）
(() => {
  "use strict";

  const SPRITES = {
    laptop: "/mascot/work-laptop.png",
    board: "/mascot/work-board.png",
    slip: "/mascot/fall-slip.png",
    air: "/mascot/fall-air.png",
    land: "/mascot/fall-land.png",
    portalIn: "/mascot/portal-in.png",
    portalOut: "/mascot/portal-out.png",
  };

  // 预加载像素素材，确保切换关键帧零闪烁
  Object.values(SPRITES).forEach((src) => {
    const img = new Image();
    img.src = src;
  });

  const ICON_SVG = `<svg viewBox="0 0 220 220" aria-hidden="true">
    <g transform="translate(110 110)">
      <g class="nm-rays" fill="none" stroke="#1F1F1D" stroke-width="18" stroke-linecap="round">
        <line x1="0" y1="-33" x2="0" y2="-84" transform="rotate(0)"/>
        <line x1="0" y1="-33" x2="0" y2="-84" transform="rotate(60)"/>
        <line x1="0" y1="-33" x2="0" y2="-84" transform="rotate(120)"/>
        <line x1="0" y1="-33" x2="0" y2="-84" transform="rotate(180)"/>
        <line x1="0" y1="-33" x2="0" y2="-84" transform="rotate(240)"/>
        <line x1="0" y1="-33" x2="0" y2="-84" transform="rotate(300)"/>
      </g>
      <circle cx="0" cy="0" r="14" fill="#1F1F1D"/>
    </g>
  </svg>`;

  const reduceMotion = () => document.documentElement.dataset.neralMotion !== "full";
  const parseRoute = () => {
    const hash = (location.hash || "").replace(/^#/, "");
    const m = hash.match(/^\/p\/([^/?#]+)/);
    if (m) return { kind: "project", projectId: decodeURIComponent(m[1]) };
    if (!hash || hash === "/" || hash === "/projects") return { kind: "home", projectId: null };
    return { kind: "other", projectId: null };
  };

  let stageEl = null;
  let idleImg = null;
  let actorImg = null;
  let idlePose = "laptop";
  let workLoopTimer = 0;
  let dropScheduleTimer = 0;
  let dropTimers = [];
  let isDropping = false;
  let isTransitioning = false;
  let lastRoute = parseRoute();
  let lastProjectId = lastRoute.projectId;

  function clearDrop() {
    dropTimers.forEach((id) => clearTimeout(id));
    dropTimers = [];
    isDropping = false;
    if (stageEl) {
      stageEl.dataset.phase = "idle";
      stageEl.dataset.state = "idle";
    }
    if (actorImg) {
      actorImg.getAnimations().forEach((a) => a.cancel());
      actorImg.classList.remove("is-visible");
      actorImg.style.transform = "";
    }
  }

  function scheduleNextDrop() {
    clearTimeout(dropScheduleTimer);
    if (reduceMotion()) return;
    const waitMs = 15000 + Math.round(Math.random() * 9000);
    dropScheduleTimer = setTimeout(() => {
      if (stageEl && stageEl.isConnected && !isDropping && !isTransitioning && parseRoute().kind === "home") {
        playDropSequence();
      }
      scheduleNextDrop();
    }, waitMs);
  }

  function startWorkLoop() {
    clearInterval(workLoopTimer);
    workLoopTimer = setInterval(() => {
      if (!idleImg || !idleImg.isConnected || isDropping || isTransitioning) return;
      idlePose = idlePose === "laptop" ? "board" : "laptop";
      idleImg.src = SPRITES[idlePose];
    }, 5200);
  }

  // 首页偶发掉落：严格遵循 0-120ms 图标先横转90° → 120-380ms 失衡+下坠 → 380-530ms 落到栏上沿回弹 → 回正坐姿
  function playDropSequence() {
    if (!stageEl || !actorImg || isDropping || isTransitioning || reduceMotion()) return;
    isDropping = true;
    stageEl.dataset.phase = "falling";
    stageEl.dataset.state = "drop-rot";

    // 0-120ms: 图标先顺时针急转 90°，角色准备失衡
    actorImg.src = SPRITES.slip;
    actorImg.classList.add("is-visible");
    actorImg.style.transform = "translate(0px, 0px) rotate(0deg) scale(1)";

    // 120-250ms: 翻转后失去支撑，向右下加速脱离
    dropTimers.push(setTimeout(() => {
      if (!isDropping) return;
      stageEl.dataset.state = "drop-slip";
      actorImg.animate(
        [
          { transform: "translate(0px, 0px) rotate(-4deg)" },
          { transform: "translate(32px, 16px) rotate(6deg)" },
        ],
        { duration: 130, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" },
      );
    }, 120));

    // 250-380ms: 空中下坠
    dropTimers.push(setTimeout(() => {
      if (!isDropping) return;
      stageEl.dataset.state = "drop-air";
      actorImg.src = SPRITES.air;
      actorImg.animate(
        [
          { transform: "translate(32px, 16px) rotate(6deg)" },
          { transform: "translate(52px, 44px) rotate(2deg)" },
        ],
        { duration: 130, easing: "cubic-bezier(.55, .05, .95, .4)", fill: "forwards" },
      );
    }, 250));

    // 380-530ms: 落到对话框/栏上沿，轻压后短促回弹
    dropTimers.push(setTimeout(() => {
      if (!isDropping) return;
      stageEl.dataset.state = "drop-land";
      actorImg.src = SPRITES.land;
      actorImg.animate(
        [
          { transform: "translate(54px, 47px) scale(1.06, 0.90)" },
          { transform: "translate(54px, 42px) scale(0.97, 1.04)" },
          { transform: "translate(54px, 44px) scale(1, 1)" },
        ],
        { duration: 160, easing: "cubic-bezier(.22, 1.2, .36, 1)", fill: "forwards" },
      );
    }, 380));

    // 530ms 以后短暂落地停留，图标先回正，再短过渡回到坐姿循环
    dropTimers.push(setTimeout(() => {
      if (!isDropping) return;
      stageEl.dataset.state = "idle";
    }, 1750));

    dropTimers.push(setTimeout(() => {
      if (!isDropping) return;
      actorImg.animate(
        [
          { transform: "translate(54px, 44px) scale(1)", opacity: 1 },
          { transform: "translate(8px, -2px) scale(0.95)", opacity: 0 },
        ],
        { duration: 220, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "forwards" },
      ).finished.then(() => {
        clearDrop();
      }).catch(() => clearDrop());
    }, 1900));
  }

  // 转场动画：kind = "in"（首页进入项目被吸入，360ms） | "out"（切换/进入新项目从中心出来，380ms）
  function playPortalTransition(kind, anchorRect) {
    if (reduceMotion() || isTransitioning) return;
    clearDrop();
    isTransitioning = true;

    const overlay = document.createElement("div");
    overlay.className = "neral-portal-overlay";
    const cx = anchorRect ? Math.round(anchorRect.left + anchorRect.width / 2) : Math.round(window.innerWidth / 2);
    const cy = anchorRect ? Math.round(anchorRect.top + anchorRect.height / 2) : Math.round(window.innerHeight * 0.36);

    overlay.innerHTML = `<div class="neral-portal-core" style="left:${cx}px;top:${cy}px">
      <div class="neral-portal-empty-icon">${ICON_SVG}</div>
      <img class="neral-portal-sprite" src="${kind === "in" ? SPRITES.portalIn : SPRITES.portalOut}" alt="" />
    </div>`;
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add("is-active"));

    const sprite = overlay.querySelector(".neral-portal-sprite");
    const emptyIcon = overlay.querySelector(".neral-portal-empty-icon");
    const rays = emptyIcon.querySelector(".nm-rays");

    if (kind === "in") {
      // 吸入段 360ms：角色向中心缩入，末帧留出只有图标的交接帧
      rays.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 420, easing: "cubic-bezier(.4, 0, .2, 1)" });
      sprite.animate(
        [
          { transform: "translate(12px, -10px) scale(1.06) rotate(-8deg)", opacity: 1 },
          { transform: "translate(0px, 0px) scale(0.92) rotate(22deg)", opacity: 1, offset: 0.55 },
          { transform: "translate(-4px, 4px) scale(0.28) rotate(85deg)", opacity: 0 },
        ],
        { duration: 340, easing: "cubic-bezier(.55, .05, .85, .25)", fill: "forwards" },
      );
      emptyIcon.animate(
        [{ opacity: 0, transform: "scale(0.9)" }, { opacity: 1, transform: "scale(1)" }],
        { duration: 140, delay: 220, fill: "forwards" },
      );
      setTimeout(() => {
        overlay.classList.remove("is-active");
        setTimeout(() => { overlay.remove(); isTransitioning = false; }, 140);
      }, 390);
    } else {
      // 出场段 380ms：先空图标快速旋转，再由中心向右上展开恢复常态
      emptyIcon.style.opacity = "1";
      rays.animate([{ transform: "rotate(-180deg)" }, { transform: "rotate(0deg)" }], { duration: 340, easing: "cubic-bezier(.22, 1, .36, 1)" });
      emptyIcon.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: 140, delay: 110, fill: "forwards" },
      );
      sprite.animate(
        [
          { transform: "translate(-8px, 8px) scale(0.25) rotate(-60deg)", opacity: 0 },
          { transform: "translate(2px, -2px) scale(1.04) rotate(6deg)", opacity: 1, offset: 0.65 },
          { transform: "translate(0px, 0px) scale(1) rotate(0deg)", opacity: 1 },
        ],
        { duration: 360, delay: 40, easing: "cubic-bezier(.22, 1.08, .36, 1)", fill: "forwards" },
      );
      setTimeout(() => {
        overlay.classList.remove("is-active");
        setTimeout(() => { overlay.remove(); isTransitioning = false; }, 150);
      }, 430);
    }
  }

  function mountOnHome() {
    if (parseRoute().kind !== "home") {
      clearInterval(workLoopTimer);
      clearTimeout(dropScheduleTimer);
      clearDrop();
      idleImg = actorImg = null;
      if (stageEl && stageEl.isConnected) {
        stageEl.closest(".neral-home-mascot")?.remove();
      }
      stageEl = null;
      return;
    }
    if (stageEl && stageEl.isConnected) return;
    const work = document.querySelector(".work");
    const heading = work?.querySelector(".heading");
    if (!work || !heading) return;

    const wrap = document.createElement("div");
    wrap.className = "neral-home-mascot";
    wrap.innerHTML = `
      <div class="neral-mascot-stage" data-phase="idle" data-state="idle" role="button" tabindex="0" title="点击触发掉落动画" aria-label="Neral 首页角色动画，点击可预览掉落">
        <div class="neral-mascot-icon">${ICON_SVG}</div>
        <img class="neral-mascot-idle" src="${SPRITES[idlePose]}" alt="" />
        <img class="neral-mascot-actor" src="${SPRITES.slip}" alt="" />
      </div>
      <p class="neral-mascot-hint">点击角色可预览掉落 · 进入项目自动播放转场</p>
    `;
    work.insertBefore(wrap, heading);
    stageEl = wrap.querySelector(".neral-mascot-stage");
    idleImg = wrap.querySelector(".neral-mascot-idle");
    actorImg = wrap.querySelector(".neral-mascot-actor");

    stageEl.addEventListener("click", () => playDropSequence());
    stageEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playDropSequence(); }
    });
    applyPreferences();
  }

  function applyPreferences() {
    const reduced = reduceMotion();
    const en = document.documentElement.lang.startsWith("en");
    if (reduced) {
      clearDrop();
      clearInterval(workLoopTimer);
      clearTimeout(dropScheduleTimer);
      document.querySelectorAll(".neral-portal-overlay").forEach(overlay => {
        overlay.getAnimations({ subtree: true }).forEach(animation => animation.cancel());
        overlay.remove();
      });
      isTransitioning = false;
    }
    if (!stageEl?.isConnected) return;
    stageEl.inert = reduced;
    stageEl.title = reduced ? "" : en ? "Play falling animation" : "点击触发掉落动画";
    stageEl.setAttribute("aria-label", stageEl.title);
    const hint = stageEl.parentNode.querySelector(".neral-mascot-hint");
    hint.hidden = reduced;
    hint.textContent = en ? "Click the character to preview the fall" : "点击角色可预览掉落";
    if (!reduced) {
      startWorkLoop();
      scheduleNextDrop();
    }
  }

  function handleRouteChange() {
    const next = parseRoute();
    const prev = lastRoute;
    lastRoute = next;

    if (next.kind === "project") {
      if (prev.kind === "home") {
        // 首页进入项目：如果先前刚退出过旧项目，进入新项目时播放出场；首次从首页进入播放吸入
        const anchor = stageEl?.querySelector(".neral-mascot-icon")?.getBoundingClientRect() || null;
        if (lastProjectId && lastProjectId !== next.projectId) {
          playPortalTransition("out", null);
        } else {
          playPortalTransition("in", anchor);
        }
      } else if (prev.kind === "project" && prev.projectId !== next.projectId) {
        // 项目切换：直接从新项目图标出场
        playPortalTransition("out", null);
      }
      lastProjectId = next.projectId;
    }

    setTimeout(mountOnHome, 30);
  }

  new MutationObserver(applyPreferences).observe(document.documentElement, {
    attributeFilter: ["data-neral-motion", "lang"],
  });
  window.addEventListener("hashchange", handleRouteChange);

  // 监听 React DOM 挂载（首次加载或切回首页）
  const observer = new MutationObserver(() => {
    if (parseRoute().kind === "home" && (!stageEl || !stageEl.isConnected)) {
      mountOnHome();
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountOnHome);
  } else {
    mountOnHome();
  }
})();
