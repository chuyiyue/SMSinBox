// Plugin management page (/plugins.html). Lists what this build compiled and
// shows each plugin as a summary card: name, phase badge (compiled/enabled),
// and one or two key status lines. Clicking a card (or its edit entry) opens
// the shared drawer (common.js ui-drawer) holding the full configuration —
// enable switch, schema-driven config form, and the parameter panel
// (GV / HeroSMS via plugin-config-panels.js). An un-built plugin opens
// read-only. Closing the drawer repaints the cards so the summaries follow.
//
// All management traffic is GET /api/plugins plus the per-plugin
// /api/plugins/:id routes; the endpoints enforce the admin/sensitive session
// server-side. Disabling keeps history (PLUGIN_DISABLED 409 on the plugin's
// own routes) and never deletes data.
import { api, initShell, isUnauthorized, loadNav, openDrawer, showNotice, toast } from "./common.js";
import { applyI18n, t } from "./i18n.js";
import { registerView } from "./shell.js";
import { attachPluginPanel } from "./plugin-config-panels.js";
import { call, el } from "./plugin-panels-shared.js";

let pluginList;
let pluginError;
let plugins = [];
// Per-plugin config_version for the optimistic-concurrency save of the
// generic schema form.
const configVersions = new Map();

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
  const card = el("article", "plugin-card");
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

  // Key status summary only — the full configuration lives in the drawer.
  const summary = el("div", "plugin-card-summary");
  card.append(summary);
  void loadPluginSummary(plugin, summary);

  const foot = el("div", "plugin-card-foot");
  const edit = el("button", "secondary");
  edit.type = "button";
  const editKey = plugin.compiled ? "plugin.edit" : "common.view";
  edit.setAttribute("data-i18n", editKey);
  edit.textContent = t(editKey);
  edit.addEventListener("click", (event) => {
    event.stopPropagation();
    openPluginDrawer(plugin);
  });
  foot.append(edit);
  if (plugin.menu && plugin.menu.href) {
    // Same secondary button look as 编辑 (device cards use buttons only) —
    // navigation happens on click, not via a bare underlined link.
    const open = el("button", "secondary");
    open.type = "button";
    open.setAttribute("data-i18n", "plugin.open");
    open.textContent = t("plugin.open");
    open.addEventListener("click", (event) => {
      event.stopPropagation();
      window.location.href = plugin.menu.href;
    });
    foot.append(open);
  }
  card.append(foot);

  card.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea, summary, label")) return;
    openPluginDrawer(plugin);
  });
  return card;
}

// ─── Card status summary ─────────────────────────────────────────────────────

const SUMMARY_LOADERS = {
  "google-voice": loadGvSummary,
  "sms-activation": loadSaSummary,
};

async function loadPluginSummary(plugin, container) {
  if (!plugin.compiled) return;
  const loader = SUMMARY_LOADERS[plugin.id];
  if (!loader) return;
  container.replaceChildren(...(await loader()));
}

async function loadGvSummary() {
  const [addresses, confirmations] = await Promise.all([
    call("/api/plugins/google-voice/addresses"),
    call("/api/plugins/google-voice/forward-confirmations"),
  ]);
  // A disabled plugin answers 409 on its own routes; the phase badge on the
  // card already says 停用, so there is no summary line to add.
  if (!addresses.ok) return [];
  const list = Array.isArray(addresses.body.addresses) ? addresses.body.addresses : [];
  const enabled = list.filter((address) => address.enabled).length;
  const received = list.filter((address) => address.enabled && address.last_received_at).length;
  const lines = [el("p", "subtle", t("plugin.summary.gvAddresses", { total: list.length, enabled, received }))];
  if (confirmations.ok) {
    const pending = Array.isArray(confirmations.body.confirmations) ? confirmations.body.confirmations.length : 0;
    if (pending > 0) lines.push(el("p", "subtle", t("plugin.summary.gvPending", { count: pending })));
  }
  return lines;
}

async function loadSaSummary() {
  const result = await call("/api/plugins/sms-activation/accounts");
  if (!result.ok) return [];
  const accounts = Array.isArray(result.body.accounts) ? result.body.accounts : [];
  const enabled = accounts.filter((account) => account.enabled).length;
  return [el("p", "subtle", t("plugin.summary.saAccounts", { total: accounts.length, enabled }))];
}

// ─── Plugin detail drawer ────────────────────────────────────────────────────

function openPluginDrawer(plugin) {
  const body = el("div", "stack");
  const root = openDrawer({
    title: t(plugin.name_key),
    bodyHTML: body,
    // Closing the drawer repaints the cards so their summaries follow
    // whatever was changed inside.
    onClose: () => void loadPlugins(),
  });
  root.classList.add("plugin-drawer");
  root.dataset.pluginId = plugin.id;

  root.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches("[data-plugin-enable]")) return;
    const id = input.closest("[data-plugin-id]")?.getAttribute("data-plugin-id") || "";
    void togglePluginEnable(id, input);
  });
  root.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-plugin-config]")) return;
    event.preventDefault();
    const id = form.getAttribute("data-plugin-config-id") || "";
    void saveConfig(id, form);
  });

  if (!plugin.compiled) {
    // Read-only: not part of this build, there is nothing to configure.
    body.append(el("p", "callout warn", t("plugin.unbuiltReadOnly")));
    return root;
  }

  const actions = el("div", "plugin-actions");
  const enableLabel = el("label", "filter-field");
  const enableText = el("span", "filter-label");
  enableText.setAttribute("data-i18n", "plugin.enabledLabel");
  enableText.textContent = t("plugin.enabledLabel");
  const enable = el("input");
  enable.type = "checkbox";
  enable.dataset.pluginEnable = "";
  enable.checked = Boolean(plugin.status && plugin.status.enabled);
  enableLabel.append(enableText, enable);
  actions.append(enableLabel);
  body.append(actions);

  // Generic, schema-driven config form (pollSeconds). Secret fields are never
  // rendered.
  body.append(renderConfigSection(plugin));

  // Parameter panels (GV / HeroSMS): the full configuration surface, now
  // inside the drawer instead of under the card.
  attachPluginPanel(plugin, body);
  return root;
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
  await loadPlugins();
}

registerView("/plugins.html", start);
