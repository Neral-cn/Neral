import { button, link, node } from "../components/elements.js";

const copy = {
  en: {
    project: "Project", agent: "Connect Agent", join: "Join project", signin: "Sign in",
    title: "Make collaboration simple.", placeholder: "Describe a task…", commands: "Commands",
    history: "History", complete: "Autocomplete", submit: "Open project draft", new: "Draft a project",
    noHistory: "Your descriptions will appear here after you open a draft.",
    suggestions: "Suggestions", instructions: "Draft a project, join a project, or connect an Agent.",
  },
  zh: {
    project: "项目", agent: "连接 Agent", join: "加入项目", signin: "身份入口",
    title: "让协作更简单。", placeholder: "描述一项任务…", commands: "命令",
    history: "历史记录", complete: "自动补全", submit: "打开项目草稿", new: "起草项目",
    noHistory: "打开草稿后，输入过的描述会显示在这里。",
    suggestions: "建议命令", instructions: "起草项目、加入项目或连接 Agent。",
  },
};

export function navigation(language, changeLanguage, home = false) {
  const text = copy[language];
  return node("nav", { class: home ? "home-nav" : "app-nav", "aria-label": language === "zh" ? "主导航" : "Main navigation" },
    link(home ? text.project : "Neral", home ? "projects" : ""),
    node("div", { class: "nav-actions" },
      link(text.agent, "agent"), link(text.join, "join"),
      button(language === "en" ? "中文" : "EN", changeLanguage, { class: "language", "aria-label": language === "en" ? "切换到中文" : "Switch to English" }),
      link(text.signin, "account", {}, { class: "primary nav-signin" })));
}

function historyEntries() {
  try {
    return JSON.parse(sessionStorage.getItem("neral-descriptions") ?? "[]");
  } catch {
    return [];
  }
}

export function homePage(language, draft) {
  const text = copy[language];
  const input = node("textarea", {
    id: "home-description", name: "description", rows: 2, placeholder: text.placeholder,
    "aria-label": text.placeholder, maxlength: 12000, spellcheck: false,
  });
  input.value = draft ?? "";
  const history = historyEntries();
  let historyPosition = -1;
  let mode;
  const popup = node("div", { class: "shortcut-panel", hidden: true, "aria-label": text.suggestions });
  const commands = [
    ["/new", text.new, (intent) => openDraft(intent)],
    ["/join", text.join, () => { location.hash = "#join"; }],
    ["/agent", text.agent, () => { location.hash = "#agent"; }],
  ];

  function openDraft(intent) {
    const description = intent.trim();
    if (description && !description.startsWith("/")) {
      sessionStorage.setItem("neral-descriptions", JSON.stringify([description, ...history.filter((item) => item !== description)].slice(0, 8)));
      sessionStorage.setItem("neral-project-draft", description);
    }
    location.hash = "#create";
  }

  function commandChoice() {
    const current = input.value.trimStart().toLowerCase();
    return current.startsWith("/") ? commands.find(([code]) => code.startsWith(current)) : undefined;
  }

  function panel(next) {
    if (mode === next && !popup.hidden) {
      popup.hidden = true;
      return;
    }
    mode = next;
    popup.hidden = false;
    if (next === "history") {
      popup.replaceChildren(history.length ? history.map((item) => button(item, () => {
        input.value = item;
        popup.hidden = true;
        input.focus();
      })) : node("p", {}, text.noHistory));
    } else {
      popup.replaceChildren(commands.map(([code, label, action]) => button(code + " · " + label, () => {
        popup.hidden = true;
        action(input.value.replace(/^\/new\s*/, ""));
      })));
    }
  }

  function submit() {
    const description = input.value.trim();
    const direct = commands.find(([code]) => description === code || description.startsWith(code + " "));
    if (direct) direct[2](description.slice(direct[0].length));
    else if (description.startsWith("/")) panel("command");
    else openDraft(description);
  }

  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape") {
      popup.hidden = true;
    } else if (event.key === "Tab" && !event.shiftKey && commandChoice()) {
      event.preventDefault();
      input.value = commandChoice()[0] + " ";
      popup.hidden = true;
    } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") &&
      (input.value === "" || history.includes(input.value)) && history.length) {
      event.preventDefault();
      historyPosition = Math.max(-1, Math.min(history.length - 1, historyPosition + (event.key === "ArrowUp" ? 1 : -1)));
      input.value = history[historyPosition] ?? "";
    }
  });
  input.addEventListener("input", () => {
    if (input.value === "/" && popup.hidden) panel("command");
  });

  const title = node("h1", { class: "home-title " + language }, text.title, node("span", { class: "caret", "aria-hidden": "true" }));
  const form = node("form", { class: "home-prompt", onSubmit: (event) => { event.preventDefault(); submit(); } },
    node("label", { for: input.id, class: "prompt-mark", "aria-hidden": "true" }, "›"), input,
    node("button", { class: "enter", title: text.submit, "aria-label": text.submit }, "↵"));
  const shortcuts = node("div", { class: "shortcuts", "aria-label": text.instructions },
    button([node("kbd", {}, "/"), text.commands], () => panel("command")),
    button([node("kbd", {}, "↑↓"), text.history], () => panel("history")),
    button([node("kbd", {}, "Tab"), text.complete], () => {
      const choice = commandChoice();
      if (choice) {
        input.value = choice[0] + " ";
        input.focus();
      } else panel("command");
    }));
  return node("div", { class: "home-stage" }, title, form, shortcuts, popup);
}
