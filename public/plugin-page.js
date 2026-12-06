// Shared renderer for a single built-in plugin page. The per-plugin HTML file
// carries its id in the topbar; this script loads the config schema, renders
// generic config fields, and — for the two known plugins — the specific panels.
import { api, initShell, loadNav, showNotice, toast } from "./common.js";
import { applyI18n, t } from "./i18n.js";
import { registerView } from "./shell.js";

const PLUGIN_ID = document.body.dataset.pluginId || "";

function pageRoot() {
  return document.querySelector("[data-plugin-panel]");
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showError(root, message) {
  const box = root.querySelector("[data-plugin-error]");
  if (box) showNotice(box, message);
}

async function loadState() {
  const { response, data } = await api("/api/plugins");
  if (!response.ok) {
    showError(pageRoot(), data.error || t("plugin.loadFailed"));
    return null;
  }
  const entry = (data.plugins || []).find((plugin) => plugin.id === PLUGIN_ID);
  if (!entry) return null;
  return entry;
}

// Generic, schema-driven config form. Secret fields are never rendered here.
function renderConfig(root, schema, values) {
  const form = root.querySelector("[data-plugin-config]");
  if (!form) return;
  form.replaceChildren();
  if (!schema || Object.keys(schema).length === 0) {
    form.append(el("p", "empty", t("plugin.noConfig")));
    return;
  }
  for (const [key, field] of Object.entries(schema)) {
    if (field.secret) continue;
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
    form.append(label);
  }
  const save = el("button", "primary", t("common.save"));
  save.type = "button";
  save.dataset.pluginSave = "";
  form.append(save);
}

async function saveConfig(root, version) {
  const values = {};
  for (const input of root.querySelectorAll("[data-plugin-config] input, [data-plugin-config] select")) {
    const key = input.name;
    if (!key) continue;
    if (input.dataset.type === "boolean") values[key] = input.checked;
    else if (input.dataset.type === "integer") values[key] = Number(input.value);
    else values[key] = input.value;
  }
  const { response, data } = await api(`/api/plugins/${encodeURIComponent(PLUGIN_ID)}/config`, {
    method: "POST",
    body: JSON.stringify({ config_version: version, values }),
  });
  if (!response.ok) {
    toast(data.error || t("plugin.saveFailed"), { tone: "danger" });
    return;
  }
  toast(t("plugin.saved"));
}

async function toggle(kind, enabled) {
  const { response, data } = await api(`/api/plugins/${encodeURIComponent(PLUGIN_ID)}/${kind}`, {
    method: "POST",
    body: JSON.stringify({ [kind === "enable" ? "enabled" : "visible"]: enabled }),
  });
  if (!response.ok) {
    toast(data.error || t("plugin.toggleFailed"), { tone: "danger" });
    return false;
  }
  return true;
}

function paintStatus(root, entry) {
  const statusBlock = root.querySelector("[data-plugin-status]");
  if (statusBlock) {
    statusBlock.textContent = t(`plugin.phase.${entry.status ? entry.status.phase : "disabled"}`);
  }
  const enable = root.querySelector("[data-plugin-enable]");
  if (enable) enable.checked = Boolean(entry.status && entry.status.enabled);
  const visible = root.querySelector("[data-plugin-visible]");
  if (visible) visible.checked = Boolean(entry.status && entry.status.visible);
  if (!entry.compiled) {
    enable.disabled = true;
    visible.disabled = true;
    showError(root, t("plugin.phase.unbuilt"));
  }
}

async function start() {
  initShell();
  const user = await loadNav();
  if (!user) return;
  const root = pageRoot();
  if (!root) return;
  applyI18n(document);
  const entry = await loadState();
  if (!entry) {
    showError(root, t("plugin.notFound"));
    return;
  }
  paintStatus(root, entry);
  let version = 0;
  const { response, data } = await api(`/api/plugins/${encodeURIComponent(PLUGIN_ID)}/config`);
  if (response.ok) {
    version = data.config_version;
    renderConfig(root, data.schema, data.values || {});
  }

  root.addEventListener("click", async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("[data-plugin-save]")) {
      await saveConfig(root, version);
      const refreshed = await api(`/api/plugins/${encodeURIComponent(PLUGIN_ID)}/config`);
      if (refreshed.response.ok) version = refreshed.data.config_version;
    }
  });
  root.addEventListener("change", async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.matches("[data-plugin-enable]")) {
      if (await toggle("enable", target.checked)) paintStatus(root, (await loadState()) ?? entry);
      else target.checked = !target.checked;
    } else if (target.matches("[data-plugin-visible]")) {
      if (!(await toggle("visible", target.checked))) target.checked = !target.checked;
    }
  });
}

const href = document.body.dataset.pluginHref;
if (href) registerView(href, start);
