// Shared renderer for a single built-in plugin page. The per-plugin HTML file
// carries its id on the body; this script loads its status and config schema.
import { api, initShell, isUnauthorized, loadNav, showNotice, toast } from "./common.js";
import { applyI18n, t } from "./i18n.js";
import { registerView } from "./shell.js";
import { attachPluginPanel } from "./plugin-config-panels.js";
import { actionRow, collectConfigValues, configField, el, onAction, paintEnable, withBusy } from "./plugin-panels-shared.js";

const PLUGIN_ID = document.body.dataset.pluginId || "";

function pageRoot() {
  return document.querySelector("[data-plugin-panel]");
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
    return;
  }
  for (const [key, field] of Object.entries(schema)) {
    if (field.secret) continue;
    form.append(configField(key, field, values));
  }
  const save = el("button", "primary", t("common.save"));
  save.type = "button";
  save.dataset.pluginSave = "";
  form.append(actionRow(save));
  form.closest("details").hidden = false;
}

async function saveConfig(root, version) {
  const form = root.querySelector("[data-plugin-config]");
  const values = form ? collectConfigValues(form) : {};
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
  if (enable) {
    paintEnable(enable, Boolean(entry.status?.enabled));
    enable.disabled = !entry.compiled;
  }
  const visible = root.querySelector("[data-plugin-visible]");
  if (visible) visible.checked = Boolean(entry.status && entry.status.visible);
  if (!entry.compiled) {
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
  // The plugin's parameter panel (GV: 收件邮箱 / 设置) is the page itself; the
  // generic schema form below stays as the fallback config surface.
  const panelHost = root.querySelector("[data-plugin-panel-host]");
  if (panelHost) attachPluginPanel(entry, panelHost, { host: "page" });
  applyI18n(document);
  let version = 0;
  const { response, data } = await api(`/api/plugins/${encodeURIComponent(PLUGIN_ID)}/config`);
  if (response.ok) {
    version = data.config_version;
    renderConfig(root, data.schema, data.values || {});
  }

  root.addEventListener("click", (event) => {
    const save = event.target instanceof Element && event.target.closest("[data-plugin-save]");
    if (!save) return;
    void withBusy(save, async () => {
      try {
        await saveConfig(root, version);
        const refreshed = await api(`/api/plugins/${encodeURIComponent(PLUGIN_ID)}/config`);
        if (refreshed.response.ok) version = refreshed.data.config_version;
      } catch (error) {
        if (!isUnauthorized(error)) toast(t("plugin.saveFailed"), { tone: "danger" });
      }
    });
  });
  const enable = root.querySelector("[data-plugin-enable]");
  if (enable) onAction(enable, async () => {
    const enabled = enable.dataset.enabled !== "true";
    try {
      if (!(await toggle("enable", enabled))) return;
      paintEnable(enable, enabled);
      toast(t("plugin.saved"));
      const updated = await loadState();
      if (updated) paintStatus(root, updated);
    } catch (error) {
      if (!isUnauthorized(error)) toast(t("plugin.toggleFailed"), { tone: "danger" });
    }
  });

  root.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches("[data-plugin-visible]")) return;
    void withBusy(input, async () => {
      try {
        if (!(await toggle("visible", input.checked))) {
          input.checked = !input.checked;
          return;
        }
      } catch (error) {
        input.checked = !input.checked;
        if (!isUnauthorized(error)) toast(t("plugin.toggleFailed"), { tone: "danger" });
        return;
      }
      toast(t("plugin.saved"));
    });
  });
}

const href = document.body.dataset.pluginHref;
if (href) registerView(href, start);
