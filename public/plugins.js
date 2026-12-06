// Plugin management page (/plugins.html). Lists what this build compiled,
// shows each plugin's live status (compiled/enabled/visible/ready/draining),
// and gives every compiled plugin its enable switch, its schema-driven config
// form, and its parameter panel (GV 02 v4 / HeroSMS 03 v3 via
// plugin-config-panels.js). An un-built plugin is read-only: "not included,
// redeploy", no install button.
//
// All management traffic is GET /api/plugins plus the per-plugin
// /api/plugins/:id routes; the endpoints enforce the admin/sensitive session
// server-side. Disabling keeps history (PLUGIN_DISABLED 409 on the plugin's
// own routes) and never deletes data.
import { api, initShell, isUnauthorized, loadNav, showNotice, toast } from "./common.js";
import { applyI18n, t } from "./i18n.js";
import { registerView } from "./shell.js";
import { attachPluginPanel } from "./plugin-config-panels.js";

let pluginList;
let pluginError;
let plugins = [];
// Per-plugin config_version for the optimistic-concurrency save of the
// generic schema form.
const configVersions = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function loadPlugins() {
  try {
    const { response, data } = await api("/api/plugins");
    if (!response.ok) {
      showNotice(pluginError, data.error || t("plugin.loadFailed"));
      return;
    }
    showNotice(pluginError, "");
    plugins = Array.isArray(data.plugins) ? data.plugins : [];
    renderPlugins();
  } catch (error) {
    if (isUnauthorized(error)) return;
    showNotice(pluginError, t("plugin.loadFailed"));
  }
}

function renderPlugins() {
  if (!pluginList) return;
  pluginList.replaceChildren();
  if (plugins.length === 0) {
    const empty = el("p", "empty", t("plugin.empty"));
    empty.setAttribute("data-i18n", "plugin.empty");
    pluginList.append(empty);
    return;
  }
  for (const plugin of plugins) pluginList.append(renderPluginCard(plugin));
}

function renderPluginCard(plugin) {
  const card = el("article", "record plugin-card");
  card.dataset.pluginId = plugin.id;

  const head = el("div", "plugin-card-head");
  const title = el("h3");
  title.setAttribute("data-i18n", plugin.name_key);
  title.textContent = t(plugin.name_key);
  const status = plugin.status;
  const phase = !plugin.compiled ? "unbuilt" : status && status.phase ? status.phase : "disabled";
  const badge = el("span", `badge plugin-phase phase-${phase}`);
  badge.setAttribute("data-i18n", `plugin.phase.${phase}`);
  badge.textContent = t(`plugin.phase.${phase}`);
  head.append(title, badge);
  card.append(head);

  const meta = el("p", "plugin-meta");
  meta.textContent = t("plugin.versionLine", { version: plugin.version, sdk: plugin.sdk });
  card.append(meta);

  if (!plugin.compiled) return card;

  const actions = el("div", "plugin-actions");
  const enableLabel = el("label", "filter-field");
  const enableText = el("span", "filter-label");
  enableText.setAttribute("data-i18n", "plugin.enabledLabel");
  enableText.textContent = t("plugin.enabledLabel");
  const enable = el("input");
  enable.type = "checkbox";
  enable.dataset.pluginEnable = "";
  enable.checked = Boolean(status && status.enabled);
  enableLabel.append(enableText, enable);
  actions.append(enableLabel);
  if (plugin.menu && plugin.menu.href) {
    const open = el("a", "secondary");
    open.href = plugin.menu.href;
    open.setAttribute("data-i18n", "plugin.open");
    open.textContent = t("plugin.open");
    actions.append(open);
  }
  card.append(actions);

  // Generic, schema-driven config form (maxRawBytes / setupTtlMinutes /
  // pollSeconds). Secret fields are never rendered.
  card.append(renderConfigSection(plugin));

  // Parameter panels (02 v4 §2 / 03 v3 §8): the full configuration surface
  // lives on this page, under the plugin's own card.
  attachPluginPanel(plugin, card);
  return card;
}

// ─── Generic schema config form ──────────────────────────────────────────────

function renderConfigSection(plugin) {
  const section = el("section", "plugin-config stack");
  const heading = el("h3");
  heading.setAttribute("data-i18n", "plugin.configTitle");
  heading.textContent = t("plugin.configTitle");
  const form = el("form", "stack");
  form.dataset.pluginConfig = "";
  form.dataset.pluginConfigId = plugin.id;
  section.append(heading, form);
  void loadConfigForm(plugin, form);
  return section;
}

async function loadConfigForm(plugin, form) {
  let data;
  try {
    const { response, data: body } = await api(`/api/plugins/${encodeURIComponent(plugin.id)}/config`);
    if (!response.ok) return;
    data = body;
  } catch {
    return;
  }
  configVersions.set(plugin.id, data.config_version);
  renderConfig(form, data.schema, data.values || {});
}

function renderConfig(form, schema, values) {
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
  const save = el("button", "primary");
  save.type = "submit";
  save.setAttribute("data-i18n", "common.save");
  save.textContent = t("common.save");
  form.append(save);
}

async function saveConfig(pluginId, form) {
  const version = configVersions.get(pluginId) ?? 0;
  const values = {};
  for (const input of form.querySelectorAll("input, select")) {
    const key = input.name;
    if (!key) continue;
    if (input.dataset.type === "boolean") values[key] = input.checked;
    else if (input.dataset.type === "integer") values[key] = Number(input.value);
    else values[key] = input.value;
  }
  try {
    const { response, data } = await api(`/api/plugins/${encodeURIComponent(pluginId)}/config`, {
      method: "POST",
      body: JSON.stringify({ config_version: version, values }),
    });
    if (!response.ok) {
      toast(data.error || t("plugin.saveFailed"), { tone: "danger" });
      return;
    }
    const refreshed = await api(`/api/plugins/${encodeURIComponent(pluginId)}/config`);
    if (refreshed.response.ok) configVersions.set(pluginId, refreshed.data.config_version);
    toast(t("plugin.saved"));
  } catch {
    toast(t("plugin.saveFailed"), { tone: "danger" });
  }
}

// ─── Enable / disable ────────────────────────────────────────────────────────

async function togglePluginEnable(id, input) {
  if (!id) return;
  input.disabled = true;
  try {
    const { response, data } = await api(`/api/plugins/${encodeURIComponent(id)}/enable`, {
      method: "POST",
      body: JSON.stringify({ enabled: input.checked }),
    });
    if (!response.ok) {
      input.checked = !input.checked;
      toast(data.error || t("plugin.toggleFailed"), { tone: "danger" });
      return;
    }
    // Repaint from the server so the phase badge follows the new status.
    await loadPlugins();
  } catch (error) {
    if (isUnauthorized(error)) return;
    input.checked = !input.checked;
    toast(t("plugin.toggleFailed"), { tone: "danger" });
  } finally {
    input.disabled = false;
  }
}

// ─── View ────────────────────────────────────────────────────────────────────

async function start() {
  initShell();
  const user = await loadNav();
  if (!user) return;
  applyI18n(document);
  pluginList = document.querySelector("#plugin-list");
  pluginError = document.querySelector("#plugin-error");
  pluginList?.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches("[data-plugin-enable]")) return;
    const id = input.closest("[data-plugin-id]")?.getAttribute("data-plugin-id") || "";
    void togglePluginEnable(id, input);
  });
  pluginList?.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-plugin-config]")) return;
    event.preventDefault();
    const id = form.getAttribute("data-plugin-config-id") || "";
    void saveConfig(id, form);
  });
  await loadPlugins();
}

registerView("/plugins.html", start);
