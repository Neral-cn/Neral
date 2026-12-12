export function node(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value == null || value === false) continue;
    if (name.startsWith("on") && typeof value === "function") {
      element.addEventListener(name.slice(2).toLowerCase(), value);
    } else if (value === true) {
      element.setAttribute(name, "");
    } else {
      element.setAttribute(name, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) element.append(child instanceof Node ? child : String(child));
  }
  return element;
}

export function address(page, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value != null));
  return "#" + page + (query.size ? "?" + query : "");
}

export function link(text, page, params, attributes = {}) {
  return node("a", { ...attributes, href: address(page, params) }, text);
}

export function button(text, action, options = {}) {
  return node("button", { type: "button", ...options, onClick: action }, text);
}

export function field(label, name, options = {}) {
  const { multiline = false, value, ...attributes } = options;
  const input = multiline ? node("textarea", { name, rows: 3, ...attributes }, value ?? "")
    : node("input", { name, type: "text", ...attributes, value });
  return node("label", { class: "field" }, node("span", {}, label), input);
}

export function selectField(label, name, values, selected, options = {}) {
  const items = values.map(([value, text]) => node("option", { value, selected: value === selected }, text));
  return node("label", { class: "field" }, node("span", {}, label), node("select", { name, ...options }, items));
}

export function values(form) {
  return Object.fromEntries(new FormData(form));
}

export function section(title, ...contents) {
  return node("section", { class: "section" }, node("h2", {}, title), contents);
}

export function table(headings, rows) {
  const head = node("thead", {}, node("tr", {}, headings.map((text) => node("th", { scope: "col" }, text))));
  const body = node("tbody", {}, rows.map((columns) => node("tr", {}, columns.map((cell) => node("td", {}, cell)))));
  return node("div", { class: "table-region", tabindex: 0, role: "region", "aria-label": headings.join(" / ") },
    node("table", {}, head, body));
}

export function formatDate(value) {
  return value ? new Date(value).toLocaleString(document.documentElement.lang, { dateStyle: "short", timeStyle: "short" }) : "—";
}

export function clipboard(text) {
  return navigator.clipboard.writeText(text);
}

export function formPanel(title, fields, label, submit) {
  const status = node("p", { class: "form-status", role: "status" });
  const control = node("button", { type: "submit", class: "primary" }, label);
  return node("form", {
    class: "form-panel", onInput: (event) => { event.currentTarget.dataset.dirty = "true"; },
    onSubmit: async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      if (control.disabled) return;
      control.disabled = true;
      status.textContent = "处理中…";
      status.classList.remove("error");
      try {
        await submit(values(form), status, form);
        status.textContent = status.textContent === "处理中…" ? "已保存。" : status.textContent;
        form.removeAttribute("data-dirty");
      } catch (error) {
        status.classList.add("error");
        status.textContent = error.message;
      } finally {
        control.disabled = false;
      }
    },
  }, title ? node("h2", {}, title) : null, fields, node("div", { class: "form-actions" }, control, status));
}
