// Shared helpers for the plugin parameter panels (settings page plugin
// section). Panel modules import these; nothing here renders on its own.
import { api, toast, t } from "./common.js";
import { mountSelect, positionAnchoredPanel } from "./ui.js";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(labelKey, className = "secondary", title) {
  const node = el("button", className, t(labelKey));
  node.type = "button";
  if (title) node.title = title;
  return node;
}

function paintEnable(control, enabled) {
  control.classList.toggle("btn-enable", !enabled);
  control.classList.toggle("btn-disable", enabled);
  control.dataset.enabled = String(enabled);
  control.textContent = t(enabled ? "notify.disable" : "notify.enable");
}

function field(labelText, input) {
  const caption = el("span", "filter-label", labelText);
  if (input.classList.contains("select-field")) {
    const id = newUuid();
    caption.id = `plugin-field-${id}`;
    const value = input.querySelector(".select-label");
    value.id = `plugin-value-${id}`;
    input.querySelector("button").setAttribute("aria-labelledby", `${caption.id} ${value.id}`);
    const group = el("div", "filter-field");
    group.append(caption, input);
    return group;
  }
  const label = el("label", "filter-field");
  label.append(caption, input);
  return label;
}

function actionRow(...buttons) {
  const row = el("div", "plugin-actions");
  row.append(...buttons);
  return row;
}

function infoBubble(anchor, message) {
  const root = el("span", "plugin-info");
  anchor.type = "button";
  const bubble = el("span", "menu plugin-info-bubble", message);
  bubble.popover = "auto";
  anchor.popoverTargetElement = bubble;
  bubble.addEventListener("beforetoggle", (event) => {
    if (event.newState === "open") positionAnchoredPanel(anchor, bubble);
  });
  root.append(anchor, bubble);
  return root;
}

function recordStatus(label, status) {
  const dot = el("span", "ui-status-dot");
  dot.dataset.status = status;
  const anchor = el("button", "ghost plugin-status");
  anchor.setAttribute("aria-label", label);
  anchor.append(dot);
  return infoBubble(anchor, label);
}

async function withBusy(control, run) {
  if (control.disabled) return;
  control.disabled = true;
  control.setAttribute("aria-busy", "true");
  try {
    await run();
  } finally {
    control.removeAttribute("aria-busy");
    control.disabled = false;
  }
}

function onAction(control, run) {
  control.addEventListener("click", () => void withBusy(control, run));
}

function onSubmit(form, control, run) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void withBusy(control, run);
  });
}

function textField(value = "", options = {}) {
  const input = el("input");
  input.type = options.type || "text";
  input.value = value;
  if (options.maxlength) input.maxLength = options.maxlength;
  if (options.placeholder) input.placeholder = options.placeholder;
  if (options.autocomplete) input.autocomplete = options.autocomplete;
  return input;
}

function selectField(options, selected) {
  const choices = options.map((option) => ({ ...option, value: String(option.value) }));
  const value = String(selected);
  return mountSelect({
    options: choices,
    value: choices.some((option) => option.value === value) ? value : choices[0]?.value ?? "",
    checkAtEnd: true,
  });
}

async function copyValue(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast(t("common.copied"));
  } catch {
    toast(t("common.copyManual"), { tone: "warn" });
  }
}

/** One plugin API call; resolves to { ok, status, body } and never throws. */
async function call(path, init = {}) {
  try {
    const { response, data } = await api(path, init);
    return { ok: response.ok, status: response.status, body: data || {} };
  } catch {
    return { ok: false, status: 0, body: { ok: false, error: t("plugin.panel.networkError") } };
  }
}

const post = (path, body) => call(path, { method: "POST", body: JSON.stringify(body ?? {}) });
const patch = (path, body) => call(path, { method: "PATCH", body: JSON.stringify(body ?? {}) });
const put = (path, body) => call(path, { method: "PUT", body: JSON.stringify(body ?? {}) });
const del = (path) => call(path, { method: "DELETE" });

function badge(text, tone = "") {
  const node = el("span", `badge plugin-badge${tone ? ` ${tone}` : ""}`, text);
  return node;
}

function disabledHint() {
  const hint = el("p", "subtle plugin-disabled-hint");
  hint.setAttribute("data-i18n", "plugin.panel.disabledHint");
  hint.textContent = t("plugin.panel.disabledHint");
  return hint;
}

/** A detail list of (label, value) rows; values are text only. */
function detailRows(rows) {
  const list = el("dl", "plugin-kv");
  for (const [key, value] of rows) {
    list.append(el("dt", null, key));
    list.append(el("dd", null, value));
  }
  return list;
}

function moneyReference(minor, currency) {
  if (typeof minor !== "number" || !Number.isFinite(minor)) return "—";
  return `${(minor / 100).toFixed(2)} ${currency || ""}`.trim();
}

function newUuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ─── Generic schema config form (shared by plugins.js and plugin-page.js) ────

/** One labeled config input for a schema field; secret fields are skipped by
 *  the caller. The input carries name + data-type so collectConfigValues can
 *  read it back. */
function configField(key, field, values) {
  const label = el("label", "filter-field");
  label.append(el("span", "filter-label", key));
  let input;
  if (field.type === "boolean") {
    input = el("input");
    input.type = "checkbox";
    input.checked = Boolean(values[key] ?? field.default);
  } else if (field.type === "integer") {
    input = el("input");
    input.type = "number";
    input.min = field.min ?? "";
    input.max = field.max ?? "";
    input.value = values[key] ?? field.default ?? "";
  } else if (field.type === "enum") {
    input = el("select");
    for (const value of field.values ?? []) {
      const option = el("option", null, value);
      option.value = value;
      if ((values[key] ?? field.default) === value) option.selected = true;
      input.append(option);
    }
  } else {
    input = el("input");
    input.type = "text";
    input.maxLength = field.maxLength ?? 200;
    input.value = values[key] ?? field.default ?? "";
  }
  input.name = key;
  input.dataset.type = field.type;
  label.append(input);
  return label;
}

/** Read the rendered config form back into a values object. */
function collectConfigValues(form) {
  const values = {};
  for (const input of form.querySelectorAll("input, select")) {
    const key = input.name;
    if (!key) continue;
    if (input.dataset.type === "boolean") values[key] = input.checked;
    else if (input.dataset.type === "integer") values[key] = Number(input.value);
    else values[key] = input.value;
  }
  return values;
}

export { el, button, paintEnable, field, actionRow, infoBubble, recordStatus, withBusy, onAction, onSubmit, textField, selectField, copyValue, call, post, patch, put, del, badge, disabledHint, detailRows, moneyReference, newUuid, configField, collectConfigValues };
