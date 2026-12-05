// Plugin management page. Lists what this build compiled, shows each plugin's
// live status (compiled/enabled/visible/ready/draining) and its config health.
// An un-built plugin is read-only: "not included, redeploy", no install button.
import { api, initShell, loadNav, showNotice } from "./common.js";
import { applyI18n, t } from "./i18n.js";
import { registerView } from "./shell.js";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function start() {
  initShell();
  const user = await loadNav();
  if (!user) return;
  applyI18n(document);
  const list = document.querySelector("#plugin-list");
  const error = document.querySelector("#plugin-error");
  if (!list) return;
  list.replaceChildren(el("p", "empty", t("common.loading")));

  let data;
  try {
    ({ data } = await api("/api/plugins"));
  } catch {
    showNotice(error, t("plugin.loadFailed"));
    return;
  }
  list.replaceChildren();
  const plugins = data.plugins || [];
  if (plugins.length === 0) {
    list.append(el("p", "empty", t("plugin.empty")));
    return;
  }
  for (const plugin of plugins) {
    list.append(renderCard(plugin));
  }
}

function renderCard(plugin) {
  const card = el("article", "record plugin-card");
  card.dataset.pluginId = plugin.id;
  const header = el("div", "plugin-card-head");
  const title = el("h3", null, t(plugin.name_key));
  header.append(title);
  const status = plugin.status;
  const phase = status ? status.phase : "disabled";
  header.append(el("span", `badge plugin-phase phase-${phase}`, t(`plugin.phase.${phase}`)));
  card.append(header);
  card.append(el("p", "plugin-meta", t("plugin.versionLine", { version: plugin.version, sdk: plugin.sdk })));

  if (!plugin.compiled) {
    // Static, read-only: the code is not in this deployment.
    card.append(el("p", "plugin-note", t("plugin.notBuilt")));
    return card;
  }

  if (plugin.event_handlers.includes("email")) {
    card.append(el("p", "plugin-note", t("plugin.emailRouteHint")));
  }

  const actions = el("div", "plugin-actions");
  const manage = el("a", "secondary", t("plugin.open"));
  manage.href = plugin.menu ? plugin.menu.href : "/plugins.html";
  actions.append(manage);
  card.append(actions);
  return card;
}

function updateError(message) {
  const error = document.querySelector("#plugin-error");
  showNotice(error, message);
}

registerView("/plugins.html", start);
export { renderCard, updateError };
