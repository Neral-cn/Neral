import { address, button, link, node } from "./components/elements.js";
import { accountPage, agentPage, createPage, frame, joinPage, projectsPage } from "./pages/forms.js";
import { homePage, navigation } from "./pages/home.js";
import { progressContent, workspacePage } from "./pages/workspace.js";
import { client, subscribeToProject } from "./services/client.js";

const header = document.querySelector("#header");
const main = document.querySelector("#main");
const notice = document.querySelector("#notice");

let language = localStorage.getItem("neral-language") === "zh" ? "zh" : "en";
let generation = 0;
let disposeFeed;
let noticeTimer;
let arrivedInvite = "";

const connectionMessages = {
  online: "正在接收项目更新", reconnecting: "连接中断，正在重连", unauthorized: "当前设备授权已失效",
  connecting: "正在读取实时状态",
};

function announce(message, error = false) {
  notice.hidden = false;
  notice.textContent = message;
  notice.classList.toggle("error", error);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 8500 : 3500);
}

function action(callback, message) {
  return async (event) => {
    const target = event.currentTarget;
    target.disabled = true;
    try {
      await callback();
      if (message) announce(message);
    } catch (error) {
      announce(error.message, true);
    } finally {
      target.disabled = false;
    }
  };
}

function readRoute() {
  const hash = location.hash.slice(1);
  const split = hash.indexOf("?");
  return split < 0 ? [hash, new URLSearchParams()] : [hash.slice(0, split), new URLSearchParams(hash.slice(split + 1))];
}

function navigate(name, params, { replace = false } = {}) {
  const level = address(name, params);
  if (replace || location.hash === level) {
    history.replaceState({}, "", level || location.pathname);
    void showRoute(true);
  } else location.hash = level;
}

function setLanguage() {
  const body = document.querySelector("#home-description");
  const draft = body?.value;
  language = language === "en" ? "zh" : "en";
  localStorage.setItem("neral-language", language);
  void showRoute(false, draft);
}

function errorPage(error, retry) {
  return frame("无法打开页面",
    node("p", { role: "alert", class: "error" }, error.message),
    node("div", { class: "row" }, button("重新加载", action(retry)), link("项目列表", "projects"), link("使用邀请", "join")));
}

async function loadWorkspace(params, revision) {
  const projectId = params.get("project");
  const taskId = params.get("view") === "task" ? params.get("task") : null;
  const query = (operation, input = {}) => client.query(operation, { ...input, project_id: projectId });
  let status = "connecting";
  let latest = null;
  let loading = false;
  let pending = 0;
  let reconnectTimer;
  let stopStream;
  let closed = false;
  let keepInvite;
  let currentConnection;
  let activeFeed = 0;

  const active = () => generation === revision && !closed;

  function setStatus(value) {
    if (!active()) return;
    status = value;
    const label = document.querySelector("#sync-status");
    if (label) label.textContent = connectionMessages[value];
  }

  function scheduleCheck() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(async () => {
      if (!active() || status !== "reconnecting") return;
      try {
        await refresh();
      } catch (error) {
        if (error.status === 401 || error.status === 404) unauthorized();
        else scheduleCheck();
      }
    }, 2400);
  }

  function unauthorized() {
    if (!active()) return;
    setStatus("unauthorized");
    stopStream?.();
    clearTimeout(reconnectTimer);
    main.replaceChildren(frame("项目授权已失效",
      node("p", { class: "error", role: "alert" }, "连接已关闭。请向负责人获取有效的设备邀请。"),
      node("div", { class: "row" }, link("使用邀请", "join"), link("项目列表", "projects"))));
  }

  function startStream(cursor) {
    stopStream?.();
    setStatus("connecting");
    const streamId = ++activeFeed;
    stopStream = subscribeToProject(projectId, cursor, {
      invalidate: (serverCursor) => {
        if (!active() || activeFeed !== streamId) return;
        if (serverCursor === null) {
          refresh(true, { reset: true }).then(() => { if (active()) startStream(latest.cursor); })
            .catch((error) => error.status === 401 || error.status === 404 ? unauthorized() : scheduleCheck());
        } else if (serverCursor > latest.cursor) {
          pending = Math.max(pending, serverCursor);
          if (!loading) void catchUp();
        }
      },
      status: (value) => {
        if (activeFeed !== streamId) return;
        setStatus(value);
        if (value === "reconnecting") scheduleCheck();
        else clearTimeout(reconnectTimer);
      },
      expired: unauthorized,
    });
  }

  async function refresh(force = false, options = {}) {
    const task = taskId ? query("get_task", { task_id: taskId }) : null;
    const [snapshot, detail, connected] = await Promise.all([
      query("get_project_context"), task,
      force || !currentConnection ? client.get("/api/connection").catch(() => ({ local: "unavailable" })) : currentConnection,
    ]);
    if (!active()) return;
    if (!options.reset && latest && snapshot.cursor < latest.cursor) return;
    latest = snapshot;
    currentConnection = connected;
    if (options.keepInvite) keepInvite = options.keepInvite;
    const formInUse = main.querySelector('form[data-dirty="true"]');
    if (formInUse && !force) {
      document.querySelector("#progress-content")?.replaceChildren(...progressContent(snapshot.progress));
      return;
    }
    const command = async (operation, data) => {
      try {
        return await client.command(operation, { ...data, project_id: projectId });
      } catch (error) {
        if (error.code === "REVISION_CONFLICT") {
          announce("操作基线已经过期。请核对最新数据后重新提交。", true);
          setTimeout(() => refresh(true).catch(() => {}), 300);
        }
        throw error;
      }
    };
    main.replaceChildren(workspacePage(snapshot, {
      query, command, action, refresh, connection: currentConnection, keepInvite,
      fileAccess: (operation, versionId) => client.post("/api/files/access", { project_id: projectId, version_id: versionId, operation }),
      syncStatus: connectionMessages[status],
    }, params, detail));
  }

  async function catchUp() {
    loading = true;
    try {
      while (active() && latest.cursor < pending) {
        const cursor = latest.cursor;
        await refresh();
        if (latest.cursor <= cursor) break;
      }
    } catch (error) {
      if (error.status === 401 || error.status === 404) unauthorized();
      else { setStatus("reconnecting"); scheduleCheck(); }
    } finally {
      loading = false;
    }
  }

  const offline = () => {
    if (!active()) return;
    stopStream?.();
    activeFeed++;
    clearTimeout(reconnectTimer);
    setStatus("reconnecting");
  };
  const online = () => {
    if (!active() || !latest) return;
    startStream(latest.cursor);
    refresh().catch((error) => {
      if (error.status === 401 || error.status === 404) unauthorized();
    });
  };
  window.addEventListener("offline", offline);
  window.addEventListener("online", online);
  disposeFeed = () => {
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", online);
    closed = true;
    clearTimeout(reconnectTimer);
    stopStream?.();
  };

  await refresh(true);
  if (active() && navigator.onLine) startStream(latest.cursor);
  else offline();
}

async function showRoute(focus = false, homeDraft) {
  const version = ++generation;
  disposeFeed?.();
  disposeFeed = undefined;
  const [page, params] = readRoute();
  const home = page === "" || page === "main";
  document.documentElement.lang = language;
  document.title = "Neral";
  header.replaceChildren(navigation(language, setLanguage, home));

  function put(view) {
    if (generation !== version) return;
    main.replaceChildren(view);
    if (focus) main.focus({ preventScroll: true });
  }

  try {
    if (home) put(homePage(language, homeDraft));
    else if (page === "join") {
      if (params.has("invite")) {
        arrivedInvite = params.get("invite");
        history.replaceState({}, "", "#join");
      }
      put(joinPage(client, navigate, arrivedInvite));
      arrivedInvite = "";
    } else if (page === "account" || page === "projects" || page === "create") {
      put(frame("项目", node("p", { role: "status" }, "正在读取项目…")));
      const account = await client.get("/api/projects");
      put(page === "account" ? accountPage(account, client, navigate) : page === "create" ? createPage(account) : projectsPage(account));
    } else if (page === "agent") {
      put(frame("连接 Agent", node("p", { role: "status" }, "正在读取连接状态…")));
      const state = await client.get("/api/connection");
      put(agentPage(state, client, () => showRoute(), action));
    } else if (page === "project") {
      put(frame("打开项目", node("p", { role: "status" }, "正在读取项目…")));
      await loadWorkspace(params, version);
    } else {
      put(frame("页面不存在", link("返回首页", "")));
    }
  } catch (error) {
    put(errorPage(error, () => showRoute()));
  }
}

async function enter(focus = false) {
  if (!location.hash.startsWith("#setup=")) return showRoute(focus);
  const setup = new URLSearchParams(location.hash.slice(1)).get("setup");
  history.replaceState({}, "", location.pathname);
  try {
    await client.post("/api/session/bootstrap", { setup });
    navigate("projects", {}, { replace: true });
  } catch (error) {
    announce(error.message, true);
    await showRoute(focus);
  }
}

window.addEventListener("hashchange", () => void enter(true));
document.querySelector(".skip-link").addEventListener("click", (event) => {
  event.preventDefault();
  main.focus();
});
await enter();
