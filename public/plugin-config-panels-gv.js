// Google Voice panel (v5 §2/§3/§4): two tabs only — inbox addresses and
// settings. No wizard, no challenge codes, no route tests, no primary
// address. Saving an address makes it ready to receive; external routing is
// a collapsible one-time guide, never a gate.
// Layout (settings simplification, 0.2.23 + 0.2.44): one plugin, one flat
// card. The settings tab groups by task — intake & display switches and the
// keyword allowlist stay visible; every rare surface (expansions, rule
// preview, filtered view, diagnostics) sits inside one default-collapsed
// advanced fold, the same pattern as the notify page's webhook/bark
// advanced blocks. Pending forward confirmations stay pinned to the top of
// the addresses tab. Long explanations fold behind the circle-alert hint icon
// instead of running as permanent hint lines; redundant hints were deleted
// outright, and raw ingest codes are never shown — they map to labels.
import { toast, t, formatDateTime } from "./common.js";
import { openModal } from "./ui.js";
import { isGmailVerifyForwardUrl } from "./link-host.js";
import { el, button, field, actionRow, infoBubble, recordStatus, onAction, onSubmit, textField, selectField, copyValue, call, post, patch, put, del, badge, disabledHint, detailRows } from "./plugin-panels-shared.js";

const GV = "google-voice";

/** Global plugin toggle, read once per panel render (v5 §2). */
let pluginEnabled = true;

function gvApi(path, init) {
  return call(`/api/plugins/${GV}${path}`, init);
}

// ─── Presentation helpers ───────────────────────────────────────────────────

/** A default-collapsed fold: the notify page's advanced-block pattern. */
function fold(titleKey, extraClass) {
  const card = el("details", `fold plugin-fold${extraClass ? ` ${extraClass}` : ""}`);
  card.append(el("summary", null, t(titleKey)));
  return card;
}

/** Circle-alert hint icon: the few necessary long explanations live behind it. */
function hintTip(textKey) {
  const icon = el("button", "ghost plugin-status");
  icon.setAttribute("aria-label", t("gv.settings.hint"));
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", "/icons.svg#icon-circle-alert");
  svg.append(use);
  icon.append(svg);
  return infoBubble(icon, t(textKey));
}

/** A section heading, with an optional hint icon instead of a hint line. */
function heading(labelKey, hintKey) {
  const head = el("h3", "plugin-record-head");
  head.append(el("span", null, t(labelKey)));
  if (hintKey) head.append(hintTip(hintKey));
  return head;
}

/** A labeled subsection inside the advanced fold — a flat heading row, not
 *  a nested card. */
function advSection(titleKey) {
  const sec = el("div", "gv-advanced-section");
  const head = el("h4", "plugin-record-head", t(titleKey));
  sec.append(head);
  return sec;
}

// Ingest event codes never reach the user as raw identifiers: states and
// reasons map to labels (unknown future codes still fall back to the raw
// value so nothing is silently dropped).
const DIAG_STATE_KEYS = {
  stored: "gv.diagnostics.stateStored",
  duplicate: "gv.diagnostics.stateDuplicate",
  rejected: "gv.diagnostics.stateRejected",
  quarantined: "gv.diagnostics.stateQuarantined",
};
const DIAG_REASON_KEYS = {
  valid_sms: "gv.diagnostics.reasonValid",
  duplicate: "gv.diagnostics.reasonDuplicate",
  keyword_filtered: "gv.filtered.reasonKeyword",
  source_filtered: "gv.filtered.reasonSource",
  gmail_confirmation: "gv.guide.confirmations",
  irrelevant: "gv.diagnostics.reasonIrrelevant",
  auth_failed: "gv.diagnostics.reasonAuthFailed",
  unverified_stored: "gv.filtered.reasonSource",
  unparsed: "gv.diagnostics.reasonUnparsed",
  rate_limited: "gv.diagnostics.reasonRateLimited",
  unsupported: "gv.diagnostics.reasonUnsupported",
  too_large: "gv.diagnostics.reasonTooLarge",
};
const QUARANTINE_CLASS_KEYS = {
  irrelevant: "gv.diagnostics.reasonIrrelevant",
  unsupported: "gv.diagnostics.reasonUnsupported",
  unparsed: "gv.diagnostics.reasonUnparsed",
  no_body: "gv.diagnostics.reasonNoBody",
  malformed: "gv.diagnostics.reasonMalformed",
};
function diagLabel(map, code) {
  const key = map[code];
  return key ? t(key) : code;
}

// ─── Panel shell ────────────────────────────────────────────────────────────

function renderGoogleVoicePanel(host, plugin) {
  pluginEnabled = Boolean(plugin.status && plugin.status.enabled);
  const tabs = el("div", "tabs plugin-tabs");
  tabs.setAttribute("role", "tablist");
  const views = [
    { key: "addresses", label: t("gv.tab.addresses"), render: renderGvAddresses },
    { key: "settings", label: t("gv.tab.settings"), render: renderGvSettings },
  ];
  const panels = new Map();
  let active = views[0].key;
  for (const view of views) {
    const tab = el("button", "tab", view.label);
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(view.key === active));
    tab.addEventListener("click", () => {
      active = view.key;
      for (const [key, panel] of panels) panel.hidden = key !== view.key;
      for (const node of tabs.children) node.setAttribute("aria-selected", String(node === tab));
      void view.render(panels.get(view.key));
    });
    tabs.append(tab);
    const panel = el("div", "tab-panel plugin-tab-panel");
    panel.hidden = view.key !== active;
    panel.setAttribute("role", "tabpanel");
    panels.set(view.key, panel);
    host.append(panel);
  }
  host.prepend(tabs);
  void views[0].render(panels.get(active));
}

// ─── Tab: inbox addresses ───────────────────────────────────────────────────

async function loadAddresses() {
  const { ok, status, body } = await gvApi("/addresses");
  if (!ok) return { ok: false, status, addresses: [] };
  return { ok: true, status: 0, addresses: Array.isArray(body.addresses) ? body.addresses : [] };
}

async function loadDomains() {
  const { ok, body } = await gvApi("/domains");
  return { ok, domains: ok && Array.isArray(body.domains) ? body.domains : [] };
}

async function renderGvAddresses(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const [addresses, domains] = await Promise.all([loadAddresses(), loadDomains()]);
  panel.replaceChildren();
  if (!addresses.ok) {
    if (addresses.status === 409 || addresses.status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", t("plugin.loadFailed")));
    return;
  }

  panel.append(gvConfirmationsBlock());
  const inbox = el("section", "plugin-group");
  const toolbar = el("div", "plugin-group-head");
  const add = button("plugin.add");
  onAction(add, () => openGvAddressDialog(panel, domains.domains));
  toolbar.append(el("h3", "plugin-group-title", t("gv.tab.addresses")), add);
  inbox.append(toolbar);
  if (addresses.addresses.length === 0) {
    inbox.append(el("p", "empty", t("gv.address.empty")));
  }
  for (const address of addresses.addresses) inbox.append(gvAddressRecord(address, panel));

  const setup = el("section", "plugin-group plugin-setup");
  setup.append(el("h3", "plugin-group-title", t("gv.guide.group")), gvDomainsBlock(domains.domains, panel), gvGuideCard());
  panel.append(inbox, setup);
}

// ─── Address records ────────────────────────────────────────────────────────

function addressStatus(address) {
  if (!pluginEnabled) return recordStatus(t("gv.address.pluginDisabled"), "idle");
  if (!address.enabled) return recordStatus(t("gv.address.statusDisabled"), "idle");
  if (address.last_received_at) return recordStatus(t("gv.address.statusEnabled"), "ok");
  return recordStatus(t("gv.address.statusNoMail"), "warn");
}

function gvAddressRecord(address, panel) {
  const record = el("article", "plugin-record plugin-account");
  const head = el("div", "plugin-record-head");
  head.append(addressStatus(address), el("strong", null, address.name || address.address));
  record.append(head);

  const line = el("div", "plugin-inline plugin-account-address");
  line.append(el("span", "plugin-mono", address.address));
  const copy = button("common.copy", "secondary");
  onAction(copy, () => copyValue(address.address));
  line.append(copy);
  record.append(line);

  const rows = [[t("gv.address.lastReceived"), address.last_received_at ? formatDateTime(address.last_received_at) : t("gv.address.noMail")]];
  record.append(detailRows(rows));

  const actions = actionRow();
  const edit = button("gv.address.edit", "secondary");
  onAction(edit, () => openGvEditDialog(address, panel));
  actions.append(edit);
  const view = button("gv.address.viewSms", "secondary");
  onAction(view, () => {
    window.location.href = `/?device=${encodeURIComponent(address.device_id)}`;
  });
  actions.append(view);
  const remove = button("gv.address.delete", "danger");
  onAction(remove, async () => {
    const confirmed = await openModal({
      title: t("gv.address.delete"),
      text: t("gv.address.deleteConfirm"),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!confirmed) return;
    const result = await del(`/api/plugins/${GV}/addresses/${address.id}`);
    if (result.ok) {
      toast(t("gv.address.deleted"));
      void renderGvAddresses(panel);
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  actions.append(remove);
  record.append(actions);
  return record;
}

// ─── Domains (advanced fold, v5 §2.1) ───────────────────────────────────────

function gvDomainsBlock(domains, panel) {
  const block = fold("gv.domains.title", "gv-domains");
  const body = el("div", "stack");

  const form = el("form", "plugin-form");
  const domainInput = textField("", { placeholder: "sms.example.com", maxlength: 253 });
  const submit = button("gv.domains.add", "secondary");
  submit.type = "submit";
  form.append(field(t("gv.address.domain"), domainInput), submit);
  onSubmit(form, submit, async () => {
    const result = await post(`/api/plugins/${GV}/domains`, { domain: domainInput.value });
    if (result.ok) {
      toast(t("gv.domains.added"));
      void renderGvAddresses(panel);
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  body.append(form);

  if (domains.length === 0) {
    body.append(el("p", "empty", t("gv.domains.empty")));
  }
  for (const domain of domains) {
    const row = el("div", "plugin-record");
    const head = el("div", "plugin-record-head");
    head.append(
      recordStatus(t(domain.enabled ? "gv.domains.enabled" : "gv.domains.disabled"), domain.enabled ? "ok" : "idle"),
      el("strong", "plugin-mono", domain.domain),
    );
    row.append(head);
    row.append(el("span", "subtle", `${t("gv.domains.bound")}: ${domain.bound_addresses ?? 0}`));
    const toggle = button(domain.enabled ? "gv.domains.disable" : "gv.domains.enable", domain.enabled ? "btn-disable" : "btn-enable");
    onAction(toggle, async () => {
      const result = await patch(`/api/plugins/${GV}/domains/${domain.id}`, { enabled: !domain.enabled });
      if (result.ok) {
        toast(t("plugin.saved"));
        void renderGvAddresses(panel);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    const remove = button("gv.domains.delete", "danger");
    onAction(remove, async () => {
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
        void renderGvAddresses(panel);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    row.append(actionRow(toggle, remove));
    body.append(row);
  }
  block.append(body);
  return block;
}

// ─── Collapsible how-to-connect fold (v5 §3) ───────────────────────────────

function gvGuideCard() {
  const card = fold("gv.guide.title", "gv-guide");
  card.setAttribute("data-gv-guide", "");
  const body = el("div", "stack");
  const steps = ["gv.guide.step1", "gv.guide.step2", "gv.guide.step3", "gv.guide.noToken"];
  for (const key of steps) body.append(el("p", "subtle", t(key)));
  card.append(body);
  return card;
}

// The stored confirmation mail itself (0.2.29), admin-only. A08 (audit
// 2026-12-12): every URL in the raw mail — plain-text body and URLs extracted
// from the HTML part — stays PLAIN TEXT, never a clickable link. The HTML part
// is shown as SOURCE text only and never rendered (no script, no remote image
// can ever load). The single exception is a URL that passes the strict unified
// validator for Gmail's own verify-forwarding route
// (https://mail-settings.google.com/mail/vf-... or
// https://mail.google.com/mail/vf-...; the /mail/uf-... cancel form and any
// port/userinfo/path-boundary trick are refused): only those become a
// confirm button. The main confirm button on the card above is unchanged —
// it uses the server-side validated link.
const MAIL_URL_RE = /https?:\/\/[^\s"'<>]+/g;

function gvMailAnchor(href) {
  const anchor = el("a", null, href);
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer nofollow";
  return anchor;
}

function gvMailPlainText(text) {
  const pre = el("pre", "plugin-mono gv-confirm-mail");
  pre.textContent = text;
  return pre;
}

function gvConfirmMailFold(item) {
  const mail = fold("gv.guide.confirmationMail", "gv-confirm-mail-fold");
  const body = el("div", "stack");
  if (item.text) {
    body.append(el("p", "subtle", t("gv.guide.confirmationMailPlain")));
    body.append(gvMailPlainText(item.text));
  }
  if (item.html) {
    body.append(el("p", "subtle", t("gv.guide.confirmationMailHtml")));
    const source = el("pre", "plugin-mono gv-confirm-mail");
    source.textContent = item.html;
    body.append(source);
    const links = [...new Set(
      [...item.html.matchAll(MAIL_URL_RE)].map((match) => match[0].replace(/&amp;/gi, "&")),
    )];
    if (links.length > 0) {
      body.append(el("p", "subtle", t("gv.guide.confirmationMailLinks")));
      for (const href of links) {
        if (isGmailVerifyForwardUrl(href)) {
          const anchor = gvMailAnchor(href);
          anchor.className = "plugin-mono gv-confirm-mail-link";
          body.append(anchor);
        } else {
          // Any other URL from the mail stays non-clickable plain text.
          body.append(el("div", "plugin-mono gv-confirm-mail-plain", href));
        }
      }
    }
  }
  mail.append(body);
  return mail;
}

/**
 * The forward-confirmation entry (v5 §3): pinned to the top of the addresses
 * tab, never folded away — the code and the clickable confirmation link must
 * be visible at a glance, and the full stored mail sits one fold below. The
 * admin acts in Gmail. Stays hidden while there is no pending confirmation.
 */
function gvConfirmationsBlock() {
  const block = el("div", "stack gv-confirmations");
  block.hidden = true;
  void (async () => {
    const { ok, body } = await gvApi("/forward-confirmations");
    if (!ok) return;
    const confirmations = Array.isArray(body.confirmations) ? body.confirmations : [];
    if (confirmations.length === 0) return;
    block.hidden = false;
    const list = el("div", "stack");
    block.append(list);
    for (const item of confirmations) {
      const card = el("div", "gv-confirm-card");
      const head = el("div", "plugin-record-head");
      head.append(heading("gv.guide.confirmations", "gv.guide.confirmationHint"));
      head.append(el("span", "subtle", formatDateTime(item.created_at)));
      if (item.source_state !== "trusted") head.append(badge(t("gv.guide.confirmationUnverified"), "is-note"));
      const remove = button("gv.guide.deleteConfirmation", "danger");
      onAction(remove, async () => {
        const result = await del(`/api/plugins/${GV}/forward-confirmations/${item.id}`);
        if (result.ok) {
          toast(t("plugin.saved"));
          card.remove();
          if (list.children.length === 0) block.hidden = true;
        } else {
          toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        }
      });
      card.append(head);
      if (item.code) {
        const codeLine = el("div", "gv-confirm-code-line");
        codeLine.append(el("span", "subtle", `${t("gv.guide.confirmationCode")}: `));
        codeLine.append(el("span", "plugin-mono gv-confirm-code", item.code));
        card.append(codeLine);
      }
      if (item.link) {
        const linkRow = actionRow();
        const open = el("a", "button gv-confirm-open", t("gv.guide.openConfirmationLink"));
        open.href = item.link;
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        const copy = button("common.copy", "secondary");
        onAction(copy, () => copyValue(item.link));
        linkRow.append(open, copy);
        card.append(linkRow);
        card.append(el("div", "plugin-mono gv-confirm-raw", item.link));
      }
      if (item.text || item.html) card.append(gvConfirmMailFold(item));
      card.append(actionRow(remove));
      list.append(card);
    }
  })();
  return block;
}

// ─── Add / edit dialogs (v5 §2.1/§2.2) ─────────────────────────────────────

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Client-side preview generator, mirroring the server's deployed format. */
function randomAutoLocalPart() {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  let output = "";
  let bits = 0;
  let acc = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `gv${output.slice(0, 8)}`;
}

/**
 * Shared dialog body for add/edit: name, domain, prefix with auto/custom
 * modes. Auto shows a preview immediately and a regenerate button; custom is
 * edited directly. There is NO generate button — save is the single submit.
 */
function gvAddressFormBody(domains, initial) {
  const body = el("div", "stack plugin-dialog");
  const name = textField(initial.name || "", { maxlength: 64, placeholder: t("gv.address.namePlaceholder") });
  body.append(field(t("gv.address.name"), name));

  const domainSelect = selectField(
    domains.map((domain) => ({ value: domain.id, label: domain.domain })),
    initial.domainId || (domains[0] ? domains[0].id : ""),
  );
  const domainField = field(t("gv.address.domain"), domainSelect.root);
  body.append(domainField);
  if (domains.length === 0) {
    const hint = el("p", "callout warn", t("gv.address.needDomain"));
    body.append(hint);
  }

  let mode = initial.mode || "auto";
  const modeRow = el("div", "plugin-toggles");
  const autoLabel = el("label", "plugin-choice");
  const autoRadio = el("input");
  autoRadio.type = "radio";
  autoRadio.name = "gv-mode";
  autoRadio.checked = mode === "auto";
  autoLabel.append(el("span", "filter-label", t("gv.address.modeAuto")), autoRadio);
  const customLabel = el("label", "plugin-choice");
  const customRadio = el("input");
  customRadio.type = "radio";
  customRadio.name = "gv-mode";
  customRadio.checked = mode === "custom";
  customLabel.append(el("span", "filter-label", t("gv.address.modeCustom")), customRadio);
  modeRow.append(autoLabel, customLabel);
  body.append(modeRow);

  const prefixRow = el("div", "plugin-inline");
  const prefix = textField(mode === "auto" ? randomAutoLocalPart() : initial.localPart || "", {
    maxlength: 64,
    placeholder: "my-phone_1",
  });
  prefix.addEventListener("input", () => updatePreview());
  const random = button("gv.address.random", "ghost plugin-mini");
  random.addEventListener("click", () => {
    if (mode !== "auto") return;
    prefix.value = randomAutoLocalPart();
    updatePreview();
  });
  prefixRow.append(field(t("gv.address.prefix"), prefix), random);
  body.append(prefixRow);

  const preview = el("p", "subtle plugin-mono");
  preview.style.wordBreak = "break-all";
  body.append(preview);

  function currentDomain() {
    return domains.find((domain) => domain.id === domainSelect.value) || domains[0] || null;
  }
  function fullAddress() {
    const domain = currentDomain();
    return domain ? `${prefix.value.trim().toLowerCase()}@${domain.domain}` : "";
  }
  function updatePreview() {
    preview.textContent = `${t("gv.address.preview")}: ${fullAddress()}`;
  }
  function applyMode() {
    if (mode === "auto") {
      prefix.readOnly = true;
      prefix.value = randomAutoLocalPart();
      random.disabled = false;
    } else {
      prefix.readOnly = false;
      random.disabled = true;
    }
    updatePreview();
  }
  autoRadio.addEventListener("change", () => {
    if (autoRadio.checked) {
      mode = "auto";
      applyMode();
    }
  });
  customRadio.addEventListener("change", () => {
    if (customRadio.checked) {
      mode = "custom";
      applyMode();
    }
  });
  domainSelect.input.addEventListener("change", () => updatePreview());
  applyMode();

  return {
    body,
    values: () => ({
      name: name.value,
      domain_id: domainSelect.value,
      mode,
      local_part: prefix.value,
    }),
    fullAddress,
    hasDomains: domains.length > 0,
  };
}

async function openGvAddressDialog(panel, domains) {
  if (!domains.length) {
    toast(t("gv.address.needDomain"), { tone: "warn" });
    return;
  }
  const form = gvAddressFormBody(domains, { mode: "auto" });
  const confirmed = await openModal({
    title: t("gv.address.add"),
    body: form.body,
    confirmLabel: t("gv.address.save"),
  });
  if (!confirmed) return;
  const values = form.values();
  const result = await post(`/api/plugins/${GV}/addresses`, values);
  if (result.ok) {
    toast(`${t("gv.address.saved")}: ${result.body.address?.address ?? ""}`);
    void renderGvAddresses(panel);
    const guide = panel.querySelector("[data-gv-guide]");
    if (guide) guide.setAttribute("open", "");
  } else {
    toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
  }
}

async function openGvEditDialog(address, panel) {
  const { domains } = await loadDomains();
  const localPart = String(address.address || "").split("@")[0] || "";
  const form = gvAddressFormBody(domains, {
    mode: "custom",
    name: address.name || "",
    domainId: address.domain_id,
    localPart,
  });
  // Editing starts with the current values; the auto toggle is hidden so a
  // custom edit can never be silently overwritten by random generation.
  form.body.querySelector(".plugin-toggles")?.remove();
  form.body.append(hintTip("gv.address.editPrefixHint"));
  const confirmed = await openModal({
    title: t("gv.address.editTitle"),
    body: form.body,
    confirmLabel: t("common.save"),
  });
  if (!confirmed) return;
  const values = form.values();
  const result = await patch(`/api/plugins/${GV}/addresses/${address.id}`, {
    revision: address.revision,
    name: values.name,
    domain_id: values.domain_id,
    local_part: values.local_part,
  });
  if (result.ok) {
    toast(t("plugin.saved"));
    void renderGvAddresses(panel);
  } else {
    toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
  }
}

// ─── Tab: settings (v5 §4) ──────────────────────────────────────────────────

async function renderGvSettings(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const { ok, status, body } = await gvApi("/settings");
  panel.replaceChildren();
  if (!ok) {
    if (status === 409 || status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", t("plugin.loadFailed")));
    return;
  }
  const settings = body.settings || {};
  let revision = Number(settings.revision ?? 1);
  const keywords = Array.isArray(body.keywords) ? body.keywords : [];

  // Visible group 1 — intake & display (the controls an admin actually
  // touches): mode, master switch, strict source, smart expansion.
  // Receive-first: a mode only decides display; unmatched mail is stored
  // and shows up in the advanced filtered view below.
  const filterCard = el("section", "plugin-record plugin-account stack");
  filterCard.append(heading("gv.settings.mode", "gv.settings.modeHint"));
  const allLabel = el("label", "plugin-choice");
  const allRadio = el("input");
  allRadio.type = "radio";
  allRadio.name = "gv-filter-mode";
  allRadio.checked = settings.mode !== "allowlist";
  allLabel.append(el("span", "filter-label", t("gv.settings.modeAll")), allRadio);
  const allowLabel = el("label", "plugin-choice");
  const allowRadio = el("input");
  allowRadio.type = "radio";
  allowRadio.name = "gv-filter-mode";
  allowRadio.checked = settings.mode === "allowlist";
  allowLabel.append(el("span", "filter-label", t("gv.settings.modeAllowlist")), allowRadio);
  const choices = el("div", "plugin-choices");
  choices.append(allLabel, allowLabel);
  filterCard.append(choices);
  // Display-filter toggles (receive-first, default all OFF): nothing is
  // filtered unless the admin turns these on; intake never drops mail.
  const master = el("input");
  master.type = "checkbox";
  master.checked = settings.filter_enabled === true;
  const masterRow = el("div", "plugin-setting-row");
  masterRow.append(field(t("gv.settings.filterMaster"), master), hintTip("gv.settings.filterMasterHint"));
  filterCard.append(masterRow);
  const strict = el("input");
  strict.type = "checkbox";
  strict.checked = settings.strict_source === true;
  filterCard.append(field(t("gv.settings.strictSource"), strict));
  const smart = el("input");
  smart.type = "checkbox";
  smart.checked = settings.smart_enabled !== false;
  filterCard.append(field(t("gv.settings.smart"), smart));
  panel.append(filterCard);

  // Visible group 2 — keyword allowlist: chips plus one batch input, saved
  // together with group 1 in a single settings PUT.
  const keywordsCard = el("section", "plugin-record plugin-account stack");
  keywordsCard.append(heading("gv.settings.keywords"));
  const chips = el("div", "plugin-keyword-chips");
  const list = new Set(keywords.map((keyword) => keyword.text));
  const input = textField("", { placeholder: t("gv.settings.keywordPlaceholder"), maxlength: 128 });
  input.setAttribute("aria-label", t("gv.settings.keywords"));
  const saveKeywords = button("gv.settings.saveKeywords", "primary");

  function paintChips() {
    chips.replaceChildren();
    for (const keyword of list) {
      const chip = el("span", "badge plugin-badge is-note");
      chip.append(el("span", null, keyword));
      const remove = el("button", "ghost plugin-mini");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", t("common.delete"));
      remove.addEventListener("click", () => {
        list.delete(keyword);
        paintChips();
      });
      chip.append(remove);
      chips.append(chip);
    }
  }
  function addFromInput() {
    const raw = input.value;
    for (const piece of raw.split(/[,，\n]/)) {
      const keyword = piece.trim();
      if (keyword) list.add(keyword);
    }
    input.value = "";
    paintChips();
  }
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      addFromInput();
    }
  });
  input.addEventListener("blur", () => addFromInput());
  paintChips();
  keywordsCard.append(chips, input, actionRow(saveKeywords));
  panel.append(keywordsCard);

  // Advanced (default-collapsed): every rare surface lives in one fold —
  // expansions, rule preview, filtered/quarantined view, diagnostics.
  const advanced = fold("gv.settings.advanced", "gv-advanced");
  const advBody = el("div", "stack");
  advanced.append(advBody);
  panel.append(advanced);

  // Expansions viewer (v5 §5.2): inspect, remove a wrong term, regenerate.
  const expansionsSec = advSection("gv.settings.expansions");
  const expansionsList = el("div", "stack");
  expansionsSec.append(expansionsList);
  advBody.append(expansionsSec);

  function paintExpansions(rows) {
    expansionsList.replaceChildren();
    if (!rows.length) {
      expansionsList.append(el("p", "empty", t("gv.settings.expansionsEmpty")));
      return;
    }
    for (const keyword of rows) {
      const row = el("div", "plugin-address-line");
      row.append(el("strong", null, keyword.text));
      for (const expansion of keyword.expansions || []) {
        if (!expansion.enabled) continue;
        const chip = el("span", "badge plugin-badge", `${expansion.term}`);
        if (expansion.origin === "ai") chip.classList.add("is-note");
        const remove = el("button", "ghost plugin-mini");
        remove.type = "button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", t("common.delete"));
        onAction(remove, async () => {
          const result = await del(`/api/plugins/${GV}/keywords/${keyword.id}/expansions?term=${encodeURIComponent(expansion.term)}`);
          if (result.ok) {
            toast(t("plugin.saved"));
            chip.remove();
          } else {
            toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
          }
        });
        chip.append(remove);
        row.append(chip);
      }
      const regen = button("gv.settings.expandRegenerate", "ghost plugin-mini");
      onAction(regen, async () => {
        const result = await post(`/api/plugins/${GV}/keywords/${keyword.id}/expand`, {});
        if (result.ok) toast(t("plugin.saved"));
        else toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      });
      row.append(regen);
      expansionsList.append(row);
    }
  }
  paintExpansions(keywords);

  async function saveAll() {
    const payload = {
      revision,
      mode: allowRadio.checked ? "allowlist" : "all",
      smart_enabled: smart.checked,
      filter_enabled: master.checked,
      strict_source: strict.checked,
      keywords: [...list],
    };
    const result = await put(`/api/plugins/${GV}/settings`, payload);
    if (result.ok) {
      revision = Number(result.body.settings?.revision ?? revision);
      toast(t("gv.settings.keywordsSaved"));
      const refreshed = await gvApi("/settings");
      if (refreshed.ok) paintExpansions(refreshed.body.keywords || []);
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  }
  onAction(saveKeywords, saveAll);

  // Rule preview (v5 §4): local computation via the backend, no mail is sent.
  const previewSec = advSection("gv.settings.previewTitle");
  const previewText = el("textarea", "plugin-keyword-preview");
  previewText.rows = 3;
  previewText.placeholder = t("gv.settings.previewPlaceholder");
  const previewRun = button("gv.settings.previewRun", "secondary");
  const previewResult = el("p", "subtle");
  previewResult.setAttribute("role", "status");
  previewText.setAttribute("aria-label", t("gv.settings.previewTitle"));
  onAction(previewRun, async () => {
    const text = previewText.value.trim();
    if (!text) {
      toast(t("gv.settings.previewPlaceholder"), { tone: "warn" });
      return;
    }
    const result = await post(`/api/plugins/${GV}/filter/preview`, { text });
    if (!result.ok) {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      return;
    }
    if (result.body.mode !== "allowlist") {
      previewResult.textContent = t("gv.settings.previewModeAll");
      return;
    }
    previewResult.textContent = result.body.matched
      ? `${t("gv.settings.previewMatched")} (${result.body.matched_keyword || ""}${result.body.matched_term ? ` · ${result.body.matched_term}` : ""})`
      : t("gv.settings.previewNotMatched");
  });
  previewSec.append(previewText, actionRow(previewRun), previewResult);
  advBody.append(previewSec);

  // Filtered / quarantined view (receive-first): everything the display
  // rules hid, in full, with release and delete per item.
  const filteredSec = advSection("gv.settings.filteredTitle");
  filteredSec.append(gvFilteredList());
  advBody.append(filteredSec);

  // Passive diagnostics (v5 §6): labeled states and counts only.
  const diagSec = advSection("gv.diagnostics.title");
  const diagRows = el("div", "stack");
  diagSec.append(diagRows);
  advBody.append(diagSec);
  void (async () => {
    const result = await gvApi("/diagnostics");
    if (!result.ok) return;
    const rows = [
      [t("gv.diagnostics.filtered24h"), String(result.body.counts_24h?.keyword_filtered ?? 0)],
      [t("gv.diagnostics.anomalies24h"), String(
        (result.body.counts_24h?.auth_failed ?? 0) +
        (result.body.counts_24h?.unparsed ?? 0) +
        (result.body.counts_24h?.unsupported ?? 0) +
        (result.body.counts_24h?.rate_limited ?? 0) +
        (result.body.counts_24h?.too_large ?? 0),
      )],
    ];
    diagRows.append(detailRows(rows));
    const events = Array.isArray(result.body.events) ? result.body.events.slice(0, 5) : [];
    if (events.length > 0) {
      const list2 = el("ul", "plugin-event-list");
      for (const event of events) {
        const state = diagLabel(DIAG_STATE_KEYS, event.state);
        const reason = event.reason ? diagLabel(DIAG_REASON_KEYS, event.reason) : "";
        list2.append(el("li", null, `${formatDateTime(event.created_at)} · ${state}${reason ? ` · ${reason}` : ""}`));
      }
      diagRows.append(list2);
    } else {
      diagRows.append(el("p", "empty", t("gv.diagnostics.noEvents")));
    }
  })();
}

// Filtered / quarantined list (receive-first): hidden Voice SMS and
// quarantined non-SMS mail in full, with per-item release and delete. Rendered
// as a subsection of the settings tab's advanced fold.
function gvFilteredList() {
  const list = el("div", "stack");
  void (async () => {
    const { ok, body } = await gvApi("/filtered");
    if (!ok) return;
    const hidden = Array.isArray(body.hidden) ? body.hidden : [];
    const quarantined = Array.isArray(body.quarantined) ? body.quarantined : [];
    if (hidden.length === 0 && quarantined.length === 0) {
      list.append(el("p", "empty", t("gv.settings.filteredEmpty")));
      return;
    }
    const reasonLabel = { keyword_not_matched: t("gv.filtered.reasonKeyword"), unverified_source: t("gv.filtered.reasonSource") };
    const sourceLabel = { trusted: t("gv.filtered.sourceTrusted"), unverified: t("gv.filtered.sourceUnverified"), uncertain: t("gv.filtered.sourceUncertain") };
    for (const item of hidden) {
      const row = el("div", "plugin-record stack");
      const head = [formatDateTime(item.received_at), item.from || "", sourceLabel[item.source_state] || item.source_state || ""];
      if (item.filter_reason) head.push(reasonLabel[item.filter_reason] || item.filter_reason);
      row.append(el("span", "subtle", head.join(" · ")));
      const content = el("span", "plugin-mono");
      content.textContent = item.content || "";
      content.style.wordBreak = "break-all";
      row.append(content);
      const release = button("gv.filtered.release", "secondary");
      onAction(release, async () => {
        const result = await post(`/api/plugins/${GV}/filtered/messages/${item.id}/release`, {});
        if (result.ok) {
          toast(t("plugin.saved"));
          row.remove();
        } else {
          toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        }
      });
      const remove = button("common.delete", "danger");
      onAction(remove, async () => {
        const confirmed = await openModal({
          title: t("common.delete"),
          text: t("gv.filtered.deleteConfirm"),
          confirmLabel: t("common.delete"),
          danger: true,
        });
        if (!confirmed) return;
        const result = await del(`/api/plugins/${GV}/filtered/messages/${item.id}`);
        if (result.ok) {
          toast(t("plugin.saved"));
          row.remove();
        } else {
          toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        }
      });
      row.append(actionRow(release, remove));
      list.append(row);
    }
    for (const item of quarantined) {
      const row = el("div", "plugin-record stack");
      const head = [
        formatDateTime(item.created_at),
        item.sender || "",
        item.subject || "",
        diagLabel(QUARANTINE_CLASS_KEYS, item.classification),
        sourceLabel[item.source_state] || item.source_state || "",
      ];
      row.append(el("span", "subtle", head.join(" · ")));
      const content = el("span", "plugin-mono");
      content.textContent = item.content || "";
      content.style.wordBreak = "break-all";
      row.append(content);
      if (item.released) row.append(badge(t("gv.filtered.released"), "is-ok"));
      const release = button("gv.filtered.release", "secondary");
      onAction(release, async () => {
        const result = await post(`/api/plugins/${GV}/filtered/quarantine/${item.id}/release`, {});
        if (result.ok) {
          toast(t("plugin.saved"));
          row.replaceWith(gvQuarantineReleasedRow(item, sourceLabel));
        } else {
          toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        }
      });
      const remove = button("common.delete", "danger");
      onAction(remove, async () => {
        const result = await del(`/api/plugins/${GV}/filtered/quarantine/${item.id}`);
        if (result.ok) {
          toast(t("plugin.saved"));
          row.remove();
        } else {
          toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        }
      });
      row.append(actionRow(release, remove));
      list.append(row);
    }
  })();
  return list;
}

function gvQuarantineReleasedRow(item, sourceLabel) {
  const row = el("div", "plugin-record stack");
  const head = [
    formatDateTime(item.created_at),
    item.sender || "",
    item.subject || "",
    diagLabel(QUARANTINE_CLASS_KEYS, item.classification),
    sourceLabel[item.source_state] || item.source_state || "",
  ];
  row.append(el("span", "subtle", head.join(" · ")));
  const content = el("span", "plugin-mono");
  content.textContent = item.content || "";
  content.style.wordBreak = "break-all";
  row.append(content);
  row.append(badge(t("gv.filtered.released"), "is-ok"));
  const remove = button("common.delete", "danger");
  onAction(remove, async () => {
    const result = await del(`/api/plugins/${GV}/filtered/quarantine/${item.id}`);
    if (result.ok) {
      toast(t("plugin.saved"));
      row.remove();
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  row.append(actionRow(remove));
  return row;
}

export { renderGoogleVoicePanel };
