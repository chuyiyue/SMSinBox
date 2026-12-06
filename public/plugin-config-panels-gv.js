// Google Voice parameter panel (02 v4 §2), rendered in the settings page
// plugin section. Every control speaks to a real /api/plugins/google-voice
// route; evidence (route probes, Gmail verification mails, stored SMS) and
// user confirmations are displayed as distinct states.
import { toast, t, formatDateTime } from "./common.js";
import { openModal } from "./ui.js";
import { el, button, field, textField, selectField, copyValue, call, post, patch, del, badge, disabledHint, detailRows } from "./plugin-panels-shared.js";
import { openGvWizard } from "./plugin-config-panels-gv-wizard.js";

function checkBadge(check) {
  if (!check || check.status === "untested") return badge(t("gv.check.untested"), "is-muted");
  const map = {
    pending: ["gv.check.pending", ""],
    user_confirmed: ["gv.check.userConfirmed", "is-note"],
    passed: ["gv.check.passed", "is-ok"],
    failed: ["gv.check.failed", "is-danger"],
    observed: ["gv.check.observed", "is-note"],
  };
  const entry = map[check.status] ?? map.untested;
  return badge(t(entry[0]), entry[1]);
}

// ─── Google Voice panel (02 v4 §2) ─────────────────────────────────────────

const GV = "google-voice";

function gvApi(path, init) {
  return call(`/api/plugins/${GV}${path}`, init);
}

function renderGoogleVoicePanel(host, plugin) {
  host.append(gvHeader(host));
  const tabs = el("div", "tabs plugin-tabs");
  const views = [
    { key: "accounts", label: t("gv.tab.accounts"), render: renderGvAccounts },
    { key: "domains", label: t("gv.tab.domains"), render: renderGvDomains },
    { key: "diagnostics", label: t("gv.tab.diagnostics"), render: renderGvDiagnostics },
  ];
  const panels = new Map();
  let active = views[0].key;
  for (const view of views) {
    const tab = el("button", "tab", view.label);
    tab.type = "button";
    tab.setAttribute("role", "tab");
    if (view.key === active) tab.classList.add("is-active");
    tab.addEventListener("click", () => {
      active = view.key;
      for (const [key, panel] of panels) {
        panel.hidden = key !== view.key;
      }
      for (const node of tabs.children) node.classList.toggle("is-active", node === tab);
      void view.render(panelBody(view.key), plugin);
    });
    tabs.append(tab);
    const panel = el("div", "tab-panel plugin-tab-panel");
    panel.hidden = view.key !== active;
    panels.set(view.key, panel);
    host.append(panel);
  }
  function panelBody(key) {
    return panels.get(key);
  }
  host.prepend(tabs);
  void views[0].render(panels.get(active), plugin);
}

function gvHeader(host) {
  const strip = el("div", "plugin-summary");
  const items = [
    ["gv.summary.accounts", "—"],
    ["gv.summary.active", "—"],
    ["gv.summary.lastReceived", "—"],
    ["gv.summary.anomalies", "—"],
  ];
  const values = [];
  for (const [key] of items) {
    const item = el("div", "plugin-summary-item");
    item.append(el("span", "plugin-summary-label", t(key)));
    const value = el("span", "plugin-summary-value", "…");
    values.push((data) => {
      value.textContent = data;
    });
    item.append(value);
    strip.append(item);
  }
  void (async () => {
    const { ok, body } = await gvApi("/summary");
    if (!ok) {
      strip.replaceWith(disabledHint());
      return;
    }
    values[0](String(body.accounts ?? 0));
    values[1](String(body.active_accounts ?? 0));
    values[2](body.last_received_at ? formatDateTime(body.last_received_at) : t("gv.summary.never"));
    values[3](String(body.anomalies_24h ?? 0));
  })();
  return strip;
}

// ── GV tab: accounts ───────────────────────────────────────────────────────

async function renderGvAccounts(panel, plugin) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const { ok, status, body } = await gvApi("/accounts");
  panel.replaceChildren();
  if (!ok) {
    if (status === 409 || status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", body.error || t("plugin.loadFailed")));
    return;
  }
  const accounts = Array.isArray(body.accounts) ? body.accounts : [];

  const toolbar = el("div", "plugin-toolbar");
  const add = button("gv.accounts.add", "primary");
  add.addEventListener("click", () => void openGvAccountDialog(panel));
  toolbar.append(add);
  panel.append(toolbar);

  if (accounts.length === 0) {
    const empty = el("p", "empty", t("gv.accounts.empty"));
    panel.append(empty);
    return;
  }
  for (const account of accounts) panel.append(gvAccountRecord(account, panel));
}

function gvAccountRecord(account, panel) {
  const record = el("div", "record plugin-record");
  const head = el("div", "plugin-record-head");
  head.append(el("strong", null, account.name));
  if (account.voice_number) head.append(el("span", "subtle", account.voice_number));
  const stateMap = {
    draft: ["gv.state.draft", "is-muted"],
    setting_up: ["gv.state.setting_up", "is-note"],
    active: ["gv.state.active", "is-ok"],
    paused: ["gv.state.paused", "is-note"],
    archived: ["gv.state.archived", "is-danger"],
  };
  const state = stateMap[account.state] ?? stateMap.draft;
  head.append(badge(t(state[0]), state[1]));
  record.append(head);

  const primary = (account.addresses || []).find((row) => row.is_primary === 1) || (account.addresses || [])[0];
  if (primary) {
    const line = el("div", "plugin-address-line");
    line.append(el("span", "plugin-mono", primary.address));
    const copy = button("common.copy", "ghost plugin-mini");
    copy.addEventListener("click", () => void copyValue(primary.address));
    line.append(copy);
    record.append(line);
  } else {
    record.append(el("p", "subtle", t("gv.accounts.noAddress")));
  }

  const checks = el("div", "plugin-check-row");
  const checkDefs = [
    ["domain", "gv.check.domain"],
    ["route", "gv.check.route"],
    ["gmail_forward", "gv.check.gmailForward"],
    ["sms_positive", "gv.check.smsPositive"],
    ["negative_observation", "gv.check.negative"],
  ];
  for (const [key, label] of checkDefs) {
    const chip = el("span", "plugin-check");
    chip.append(el("span", "plugin-check-label", t(label)));
    chip.append(checkBadge(account.checks?.[key]));
    checks.append(chip);
  }
  record.append(checks);

  if (account.last_received_at) {
    record.append(el("p", "subtle", `${t("gv.accounts.lastSms")}: ${formatDateTime(account.last_received_at)}`));
  }

  const actions = el("div", "plugin-actions");
  const wizard = button(account.state === "draft" || account.state === "setting_up" ? "gv.accounts.continueSetup" : "gv.accounts.reviewSetup", "secondary");
  wizard.addEventListener("click", () => openGvWizard(account));
  actions.append(wizard);
  if (primary) {
    const test = button("gv.accounts.testRoute", "secondary");
    test.addEventListener("click", () => openGvWizard(account, 3));
    actions.append(test);
    const rotate = button("gv.accounts.rotate", "secondary");
    rotate.addEventListener("click", () => void rotateGvAddress(account, panel));
    actions.append(rotate);
  }
  if (account.state === "active") {
    const pause = button("gv.accounts.pause", "secondary");
    pause.addEventListener("click", () => void setGvAccountState(account, "paused", panel));
    actions.append(pause);
  } else if (account.state === "paused") {
    const resume = button("gv.accounts.resume", "secondary");
    resume.addEventListener("click", () => void setGvAccountState(account, "active", panel));
    actions.append(resume);
  }
  if (account.state !== "archived") {
    const edit = button("gv.accounts.edit", "ghost plugin-mini");
    edit.addEventListener("click", () => void editGvAccount(account, panel));
    actions.append(edit);
    const archive = button("gv.accounts.archive", "ghost plugin-mini");
    archive.addEventListener("click", async () => {
      const confirmed = await openModal({
        title: t("gv.accounts.archive"),
        text: t("gv.accounts.archiveConfirm"),
        confirmLabel: t("common.confirm"),
        danger: true,
      });
      if (!confirmed) return;
      const result = await post(`/api/plugins/${GV}/accounts/${account.id}/archive`, {});
      if (result.ok) {
        toast(t("gv.accounts.archived"));
        void renderGvAccounts(panel, plugin);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    actions.append(archive);
  }
  const device = button("gv.accounts.device", "ghost plugin-mini");
  device.addEventListener("click", () => {
    window.location.href = `/devices.html?device=${encodeURIComponent(account.device_id)}`;
  });
  actions.append(device);
  record.append(actions);

  const aliases = (account.addresses || []).filter((row) => row.is_primary !== 1);
  if (aliases.length > 0) {
    const aliasBlock = el("div", "plugin-aliases");
    aliasBlock.append(el("p", "subtle", t("gv.accounts.aliases")));
    for (const alias of aliases) {
      const line = el("div", "plugin-address-line");
      line.append(el("span", "plugin-mono", alias.address));
      const copy = button("common.copy", "ghost plugin-mini");
      copy.addEventListener("click", () => void copyValue(alias.address));
      const revoke = button("gv.accounts.revokeOld", "ghost plugin-mini");
      revoke.addEventListener("click", async () => {
        const confirmed = await openModal({
          title: t("gv.accounts.revokeOld"),
          text: t("gv.accounts.revokeOldConfirm"),
          confirmLabel: t("common.confirm"),
          danger: true,
        });
        if (!confirmed) return;
        const result = await del(`/api/plugins/${GV}/devices/${account.device_id}/addresses/${alias.id}`);
        if (result.ok) {
          toast(t("gv.accounts.revoked"));
          void renderGvAccounts(panel, plugin);
        } else {
          toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        }
      });
      line.append(copy, revoke);
      aliasBlock.append(line);
    }
    record.append(aliasBlock);
  }
  return record;
}

async function setGvAccountState(account, state, panel) {
  const result = await patch(`/api/plugins/${GV}/accounts/${account.id}`, { state });
  if (result.ok) {
    toast(state === "paused" ? t("gv.accounts.paused") : t("gv.accounts.resumed"));
    void renderGvAccounts(panel, { id: GV });
  } else {
    toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
  }
}

async function rotateGvAddress(account, panel) {
  const domains = await gvApi("/domains");
  if (!domains.ok || !(domains.body.domains || []).length) {
    toast(t("gv.rotate.needDomain"), { tone: "danger" });
    return;
  }
  const enabledDomains = domains.body.domains.filter((domain) => domain.enabled !== 0);
  if (!enabledDomains.length) {
    toast(t("gv.rotate.needDomain"), { tone: "danger" });
    return;
  }
  const body = el("div");
  body.append(el("p", "subtle", t("gv.rotate.hint")));
  const domainSelect = selectField(enabledDomains.map((domain) => ({ value: domain.id, label: domain.domain })), enabledDomains[0].id);
  body.append(field(t("gv.rotate.domain"), domainSelect));
  const confirmed = await openModal({ title: t("gv.accounts.rotate"), body, confirmLabel: t("common.confirm") });
  if (!confirmed) return;
  const result = await post(`/api/plugins/${GV}/accounts/${account.id}/rotate`, { domain_id: domainSelect.value });
  if (result.ok) {
    toast(t("gv.rotate.done"));
    void renderGvAccounts(panel, { id: GV });
  } else {
    toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
  }
}

async function editGvAccount(account, panel) {
  const body = el("div");
  const name = textField(account.name, { maxlength: 64 });
  const number = textField(account.voice_number || "", { maxlength: 32, placeholder: "+1 555 010 0000" });
  body.append(field(t("gv.accounts.name"), name), field(t("gv.accounts.voiceNumber"), number));
  const confirmed = await openModal({ title: t("gv.accounts.edit"), body, confirmLabel: t("common.save") });
  if (!confirmed) return;
  const result = await patch(`/api/plugins/${GV}/accounts/${account.id}`, {
    name: name.value,
    voice_number: number.value,
  });
  if (result.ok) {
    toast(t("plugin.saved"));
    void renderGvAccounts(panel, { id: GV });
  } else {
    toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
  }
}

async function openGvAccountDialog(panel) {
  const body = el("div");
  const name = textField("", { maxlength: 64, placeholder: t("gv.accounts.namePlaceholder") });
  const number = textField("", { maxlength: 32, placeholder: "+1 555 010 0000" });
  body.append(
    el("p", "subtle", t("gv.accounts.createHint")),
    field(t("gv.accounts.name"), name),
    field(t("gv.accounts.voiceNumber"), number, t("gv.accounts.voiceNumberHint")),
  );
  const confirmed = await openModal({ title: t("gv.accounts.add"), body, confirmLabel: t("gv.accounts.create") });
  if (!confirmed) return;
  const result = await post(`/api/plugins/${GV}/accounts`, { name: name.value, voice_number: number.value });
  if (result.ok) {
    toast(t("gv.accounts.created"));
    const account = result.body.account;
    openGvWizard(account);
    void renderGvAccounts(panel, { id: GV });
  } else {
    toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
  }
}

// ── GV tab: domains ─────────────────────────────────────────────────────────

async function renderGvDomains(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const { ok, status, body } = await gvApi("/domains");
  panel.replaceChildren();
  if (!ok) {
    if (status === 409 || status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", body.error || t("plugin.loadFailed")));
    return;
  }
  const domains = Array.isArray(body.domains) ? body.domains : [];

  const form = el("form", "plugin-form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const result = await post(`/api/plugins/${GV}/domains`, {
      domain: domainInput.value,
      mode: modeSelect.value,
      zone_id: zoneInput.value,
      is_default: defaultCheck.checked,
    });
    if (result.ok) {
      toast(t("gv.domains.added"));
      void renderGvDomains(panel, { id: GV });
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  const domainInput = textField("", { placeholder: "sms.example.com", maxlength: 253 });
  const modeSelect = selectField([
    { value: "per-address", label: t("gv.domains.modePerAddress") },
    { value: "catch-all", label: t("gv.domains.modeCatchAll") },
  ], "per-address");
  const zoneInput = textField("", { placeholder: t("gv.domains.zonePlaceholder"), maxlength: 128 });
  const defaultCheck = el("input");
  defaultCheck.type = "checkbox";
  form.append(
    field(t("gv.domains.domain"), domainInput, t("gv.domains.domainHint")),
    field(t("gv.domains.mode"), modeSelect, t("gv.domains.modeHint")),
    field(t("gv.domains.zoneId"), zoneInput),
    field(t("gv.domains.isDefault"), defaultCheck),
  );
  const submit = button("gv.domains.add", "primary");
  submit.type = "submit";
  form.append(submit);
  panel.append(form);

  const note = el("p", "subtle");
  note.setAttribute("data-i18n", "gv.domains.modeNote");
  note.textContent = t("gv.domains.modeNote");
  panel.append(note);

  if (domains.length === 0) {
    panel.append(el("p", "empty", t("gv.domains.empty")));
    return;
  }
  for (const domain of domains) panel.append(gvDomainRecord(domain, panel));
}

function gvDomainRecord(domain, panel) {
  const record = el("div", "record plugin-record");
  const head = el("div", "plugin-record-head");
  head.append(el("strong", "plugin-mono", domain.domain));
  if (domain.is_default === 1) head.append(badge(t("gv.domains.default"), "is-note"));
  head.append(badge(domain.mode === "catch-all" ? t("gv.domains.modeCatchAll") : t("gv.domains.modePerAddress")));
  head.append(badge(domain.enabled !== 0 ? t("gv.domains.enabled") : t("gv.domains.disabled"), domain.enabled !== 0 ? "is-ok" : "is-muted"));
  head.append(badge(domain.status || "", ""));
  record.append(head);

  record.append(detailRows([
    [t("gv.domains.zoneId"), domain.zone_id || "—"],
    [t("gv.domains.bound"), String(domain.bound_addresses ?? 0)],
    [t("gv.domains.lastProbe"), domain.last_probe_at ? formatDateTime(domain.last_probe_at) : "—"],
    [t("gv.domains.dnsCheckedAt"), domain.dns_checked_at ? formatDateTime(domain.dns_checked_at) : "—"],
  ]));

  const actions = el("div", "plugin-actions");
  const toggle = button(domain.enabled !== 0 ? "gv.domains.disable" : "gv.domains.enable", "secondary");
  toggle.addEventListener("click", async () => {
    const result = await patch(`/api/plugins/${GV}/domains/${domain.id}`, { enabled: domain.enabled === 0 });
    if (result.ok) {
      toast(t("plugin.saved"));
      void renderGvDomains(panel, { id: GV });
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  actions.append(toggle);
  if (domain.is_default !== 1) {
    const makeDefault = button("gv.domains.makeDefault", "secondary");
    makeDefault.addEventListener("click", async () => {
      const result = await patch(`/api/plugins/${GV}/domains/${domain.id}`, { is_default: true });
      if (result.ok) {
        toast(t("plugin.saved"));
        void renderGvDomains(panel, { id: GV });
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    actions.append(makeDefault);
  }
  const remove = button("gv.domains.delete", "ghost plugin-mini");
  remove.addEventListener("click", async () => {
    const confirmed = await openModal({
      title: t("gv.domains.delete"),
      text: t("gv.domains.deleteConfirm"),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!confirmed) return;
    const result = await del(`/api/plugins/${GV}/domains/${domain.id}`);
    if (result.ok) {
      toast(t("plugin.saved"));
      void renderGvDomains(panel, { id: GV });
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  actions.append(remove);
  record.append(actions);
  return record;
}

// ── GV tab: diagnostics ────────────────────────────────────────────────────

async function renderGvDiagnostics(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const accounts = await gvApi("/accounts");
  panel.replaceChildren();
  if (!accounts.ok) {
    if (accounts.status === 409 || accounts.status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", accounts.body.error || t("plugin.loadFailed")));
    return;
  }
  const list = Array.isArray(accounts.body.accounts) ? accounts.body.accounts : [];
  panel.append(el("p", "subtle", t("gv.diagnostics.hint")));
  if (list.length === 0) {
    panel.append(el("p", "empty", t("gv.accounts.empty")));
    return;
  }
  for (const account of list) {
    panel.append(await gvDiagnosticsRecord(account));
  }
}

async function gvDiagnosticsRecord(account) {
  const record = el("div", "record plugin-record");
  const head = el("div", "plugin-record-head");
  head.append(el("strong", null, account.name));
  record.append(head);

  const checks = el("div", "plugin-check-row");
  const defs = [
    ["domain", "gv.check.domain"],
    ["route", "gv.check.route"],
    ["gmail_forward", "gv.check.gmailForward"],
    ["sms_positive", "gv.check.smsPositive"],
    ["negative_observation", "gv.check.negative"],
  ];
  for (const [key, label] of defs) {
    const chip = el("span", "plugin-check");
    chip.append(el("span", "plugin-check-label", t(label)));
    chip.append(checkBadge(account.checks?.[key]));
    checks.append(chip);
  }
  record.append(checks);

  const detail = await gvApi(`/devices/${account.device_id}/diagnostics`);
  if (detail.ok) {
    const addresses = Array.isArray(detail.body.addresses) ? detail.body.addresses : [];
    if (addresses.length) {
      const rows = [];
      for (const address of addresses) rows.push([address.address, ""]);
      const diag = Array.isArray(detail.body.diagnostics) ? detail.body.diagnostics : [];
      for (let index = 0; index < addresses.length; index += 1) {
        const perAddress = diag[index];
        const parts = Object.entries(perAddress || {})
          .filter(([, value]) => Number(value) > 0)
          .map(([reason, value]) => `${reason}: ${value}`);
        rows[index][1] = parts.join(" · ") || t("gv.diagnostics.noEvents");
      }
      record.append(detailRows(rows.map(([address, note]) => [address, note])));
    }
    const events = Array.isArray(detail.body.ingest_events) ? detail.body.ingest_events : [];
    if (events.length) {
      const eventList = el("ul", "plugin-event-list");
      for (const event of events.slice(0, 10)) {
        eventList.append(el("li", null, `${formatDateTime(event.created_at)} · ${event.state} · ${event.reason || event.error_code || ""}`));
      }
      record.append(el("p", "subtle", t("gv.diagnostics.recentEvents")));
      record.append(eventList);
    } else {
      record.append(el("p", "subtle", t("gv.diagnostics.noQuarantine")));
    }
  }
  return record;
}

export { renderGoogleVoicePanel };
