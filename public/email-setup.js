// Device email intake panel + five-step setup wizard.
//
// Imported by device-detail.js so the Google Voice virtual device's detail
// drawer carries an "邮件接入" tab. The wizard never fetches a Gmail
// confirmation link itself: it only displays the code/link the server found,
// for the user to complete manually. Unrelated mail never reaches this UI.
import { api, flashLabel, formatTime, isUnauthorized, mountSelect, openModal, toast } from "./common.js";
import { t } from "./i18n.js";

const WIZARD_STEPS = 5;

export function buildEmailPanel(device) {
  const panel = document.createElement("div");
  panel.className = "stack email-panel";
  const state = {
    deviceId: device.id,
    settings: null,
    addresses: [],
    diagnostics: [],
    sessions: [],
    wizardStep: 1,
    smsTest: null,
    negativeTest: null,
    confirmation: null,
  };
  const mount = document.createElement("div");
  mount.className = "stack";
  panel.append(mount);

  const reload = async () => {
    await loadPanel(state);
    render(mount, state, reload);
  };
  void reload();
  return panel;
}

async function loadPanel(state) {
  try {
    const settings = await api("/api/v1/email/settings");
    if (settings.response.ok) state.settings = settings.data;
  } catch (error) {
    if (isUnauthorized(error)) return;
  }
  try {
    const diagnostics = await api(`/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-diagnostics`);
    if (diagnostics.response.ok) {
      state.addresses = Array.isArray(diagnostics.data.addresses) ? diagnostics.data.addresses : [];
      state.diagnostics = Array.isArray(diagnostics.data.diagnostics) ? diagnostics.data.diagnostics : [];
      state.sessions = Array.isArray(diagnostics.data.sessions) ? diagnostics.data.sessions : [];
    }
  } catch (error) {
    if (isUnauthorized(error)) return;
  }
}

function render(mount, state, reload) {
  mount.replaceChildren();
  if (!state.settings || state.settings.enabled === false) {
    const note = document.createElement("p");
    note.className = "callout warn";
    note.textContent = t("email.notConfigured");
    mount.append(note);
  }
  mount.append(buildAddressSection(state, reload));
  mount.append(buildWizard(state, reload));
  mount.append(buildDiagnostics(state));
  const privacy = document.createElement("p");
  privacy.className = "subtle";
  privacy.textContent = t("email.privacyNote");
  mount.append(privacy);
}

function activeAddresses(state) {
  return state.addresses.filter((address) => !address.revoked);
}

function primaryAddress(state) {
  return activeAddresses(state).find((address) => address.is_primary) ?? activeAddresses(state)[0] ?? null;
}

function buildAddressSection(state, reload) {
  const section = document.createElement("section");
  section.className = "device-detail-card stack";
  const heading = document.createElement("h3");
  heading.textContent = t("email.addressLabel");
  section.append(heading);

  const active = activeAddresses(state);
  if (active.length === 0) {
    const empty = document.createElement("p");
    empty.className = "subtle";
    empty.textContent = t("email.none");
    section.append(empty);
  } else {
    const list = document.createElement("ul");
    list.className = "email-address-list";
    for (const address of active) {
      list.append(addressRow(state, address, reload));
    }
    section.append(list);
  }

  section.append(buildCreateForm(state, reload));
  return section;
}

function addressRow(state, address, reload) {
  const row = document.createElement("li");
  row.className = "email-address-item stack";
  const head = document.createElement("div");
  head.className = "email-address-head";
  const code = document.createElement("code");
  code.className = "code-block";
  code.textContent = address.address;
  const badges = document.createElement("span");
  badges.className = "email-address-badges";
  if (address.is_primary) {
    const primary = document.createElement("span");
    primary.className = "badge";
    primary.textContent = t("email.primary");
    badges.append(primary);
  } else {
    const alias = document.createElement("span");
    alias.className = "subtle";
    alias.textContent = t("email.alias");
    badges.append(alias);
  }
  if (!address.enabled) {
    const off = document.createElement("span");
    off.className = "subtle";
    off.textContent = t("email.statusDisabled");
    badges.append(off);
  }
  head.append(code, badges);

  const meta = document.createElement("p");
  meta.className = "subtle";
  meta.textContent = address.last_received_at
    ? t("email.lastReceived", { when: formatTime(Number(address.last_received_at)) })
    : t("email.neverReceived");

  const actions = document.createElement("div");
  actions.className = "actions";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "secondary";
  copy.textContent = t("email.copyAddress");
  copy.addEventListener("click", (event) => {
    void flashLabel(event.currentTarget, address.address, t("email.copyAddress"));
  });
  actions.append(copy);

  if (!address.is_primary) {
    const promote = document.createElement("button");
    promote.type = "button";
    promote.className = "ghost";
    promote.textContent = t("email.setPrimary");
    promote.addEventListener("click", () => void mutate(reload, () => api(
      `/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-addresses/${encodeURIComponent(address.id)}`,
      { method: "PATCH", body: JSON.stringify({ is_primary: true }) },
    )));
    actions.append(promote);
  }

  const revoke = document.createElement("button");
  revoke.type = "button";
  revoke.className = "ghost danger";
  revoke.textContent = t("email.revoke");
  revoke.addEventListener("click", async () => {
    const confirmed = await openModal({
      title: t("email.revoke"),
      text: t("email.revokeConfirm"),
      confirmLabel: t("common.confirm"),
      danger: true,
    });
    if (!confirmed) return;
    await mutate(reload, () => api(
      `/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-addresses/${encodeURIComponent(address.id)}`,
      { method: "DELETE" },
    ));
  });
  actions.append(revoke);

  row.append(head, meta, actions);
  return row;
}

function buildCreateForm(state, reload) {
  const wrap = document.createElement("details");
  wrap.className = "fold";
  const summary = document.createElement("summary");
  summary.textContent = t("email.addAddress");
  wrap.append(summary);

  const form = document.createElement("form");
  form.className = "stack";
  form.noValidate = true;

  const modeField = mountSelect({
    name: "email-mode",
    value: "random",
    ariaLabel: t("email.createMode"),
    options: [
      { value: "random", label: t("email.modeRandom") },
      { value: "custom", label: t("email.modeCustom") },
    ],
  });
  const domains = Array.isArray(state.settings?.domains) ? state.settings.domains.filter((d) => d.enabled) : [];
  const domainField = mountSelect({
    name: "email-domain",
    value: domains[0]?.id ?? "",
    ariaLabel: t("email.domain"),
    options: domains.map((d) => ({ value: d.id, label: d.domain })),
  });
  const localInput = document.createElement("input");
  localInput.type = "text";
  localInput.maxLength = 64;
  localInput.autocomplete = "off";
  localInput.placeholder = t("email.customPlaceholder");
  localInput.hidden = true;
  modeField.root.addEventListener("click", () => {
    queueMicrotask(() => {
      localInput.hidden = modeField.value !== "custom";
    });
  });

  const submit = document.createElement("button");
  submit.type = "submit";
  submit.textContent = t("email.create");
  form.append(modeField.root, domainField.root, localInput, submit);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const domainId = domainField.value;
    if (!domainId) return;
    const body = { mode: modeField.value, domain_id: domainId };
    if (modeField.value === "custom") body.local_part = localInput.value.trim();
    void mutate(reload, () => api(`/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-addresses`, {
      method: "POST",
      body: JSON.stringify(body),
    }), t("email.created"));
  });

  wrap.append(form);
  return wrap;
}

function buildWizard(state, reload) {
  const section = document.createElement("section");
  section.className = "device-detail-card stack email-wizard";
  const inner = document.createElement("div");
  inner.className = "stack";
  section.append(inner);

  const paintWizard = () => {
    inner.replaceChildren();
    const heading = document.createElement("h3");
    heading.textContent = t("email.wizard");
    const progress = document.createElement("p");
    progress.className = "subtle";
    progress.textContent = t("email.wizardProgress", { step: state.wizardStep });
    inner.append(heading, progress);

    const steps = [stepCreate, stepVoice, stepGmailForward, stepFilter, stepSmsTest];
    inner.append(steps[state.wizardStep - 1](state, reload));

    const nav = document.createElement("div");
    nav.className = "actions email-wizard-nav";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "ghost";
    back.textContent = t("email.back");
    back.disabled = state.wizardStep <= 1;
    back.addEventListener("click", () => {
      state.wizardStep = Math.max(1, state.wizardStep - 1);
      paintWizard();
    });
    const next = document.createElement("button");
    next.type = "button";
    next.className = "primary";
    next.textContent = state.wizardStep >= WIZARD_STEPS ? t("email.finish") : t("email.next");
    next.addEventListener("click", () => {
      state.wizardStep = state.wizardStep >= WIZARD_STEPS ? 1 : state.wizardStep + 1;
      paintWizard();
    });
    nav.append(back, next);
    inner.append(nav);
  };
  paintWizard();
  return section;
}

function stepCreate(state, reload) {
  const box = stepBox("email.step1Title", "email.step1Body");
  const primary = primaryAddress(state);
  if (primary) {
    const code = document.createElement("div");
    code.className = "email-wizard-address";
    const value = document.createElement("code");
    value.className = "code-block";
    value.textContent = primary.address;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "secondary";
    copy.textContent = t("email.copyAddress");
    copy.addEventListener("click", (event) => {
      void flashLabel(event.currentTarget, primary.address, t("email.copyAddress"));
    });
    code.append(value, copy);
    box.append(code);
  } else {
    box.append(buildCreateForm(state, reload));
  }
  return box;
}

function stepVoice() {
  const box = stepBox("email.step2Title", "email.step2Body");
  box.append(externalLink("https://voice.google.com/settings", t("email.step2Link")));
  return box;
}

function stepGmailForward(state, reload) {
  const box = stepBox("email.step3Title", "email.step3Body");
  box.append(externalLink("https://mail.google.com/mail/u/0/#settings/fwdandpop", t("email.step3Link")));

  const status = document.createElement("p");
  status.className = "subtle";
  const confirmation = state.sessions.find((s) => s.purpose === "forwarding_confirmation");
  status.textContent = confirmation?.status === "matched" ? t("email.step3Found") : t("email.step3Pending");
  box.append(status);

  if (confirmation?.status === "matched") {
    void loadConfirmation(state, reload, box, confirmation.id);
  }

  const scan = document.createElement("div");
  scan.className = "actions";
  const start = document.createElement("button");
  start.type = "button";
  start.className = "secondary";
  start.textContent = t("email.step3Scan");
  start.addEventListener("click", async () => {
    const primary = primaryAddress(state);
    if (!primary) return;
    await mutate(reload, () => api(`/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-setup`, {
      method: "POST",
      body: JSON.stringify({ purpose: "forwarding_confirmation", address_id: primary.id }),
    }));
  });
  scan.append(start);
  box.append(scan);
  return box;
}

async function loadConfirmation(state, reload, box, sessionId) {
  try {
    const result = await api(`/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-setup/${encodeURIComponent(sessionId)}`);
    if (!result.response.ok) return;
    const payload = result.data.session?.payload;
    if (!payload) return;
    if (payload.code) {
      const codeLine = document.createElement("p");
      const label = document.createElement("strong");
      label.textContent = `${t("email.step3Code")}: `;
      const code = document.createElement("code");
      code.className = "code-block";
      code.textContent = payload.code;
      codeLine.append(label, code);
      box.append(codeLine);
    }
    if (payload.link) {
      const linkLine = document.createElement("p");
      const label = document.createElement("strong");
      label.textContent = `${t("email.step3LinkLabel")}: `;
      const link = document.createElement("a");
      link.href = payload.link;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = payload.link;
      linkLine.append(label, link);
      box.append(linkLine);
    }
    const done = document.createElement("button");
    done.type = "button";
    done.className = "secondary";
    done.textContent = t("email.step3ConfirmDone");
    done.addEventListener("click", () => void mutate(reload, () => api(
      `/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-setup/${encodeURIComponent(sessionId)}/confirm`,
      { method: "POST", body: "{}" },
    )));
    box.append(done);
  } catch (error) {
    if (isUnauthorized(error)) return;
  }
}

function stepFilter() {
  const box = stepBox("email.step4Title", "email.step4Body");
  box.append(externalLink("https://mail.google.com/mail/u/0/#settings/filters", t("email.step4Link")));
  return box;
}

function stepSmsTest(state, reload) {
  const box = stepBox("email.step5Title", "email.step5Body");
  const smsSession = state.sessions.find((s) => s.purpose === "sms_test");
  if (smsSession?.status === "matched") {
    const passed = document.createElement("p");
    passed.className = "callout ok";
    passed.textContent = t("email.step5Passed");
    box.append(passed);
  } else if (smsSession) {
    const pending = document.createElement("p");
    pending.className = "subtle";
    pending.textContent = t("email.step5Pending");
    box.append(pending);
  }

  const actions = document.createElement("div");
  actions.className = "actions";
  const start = document.createElement("button");
  start.type = "button";
  start.className = "secondary";
  start.textContent = t("email.step5Start");
  start.addEventListener("click", async () => {
    const primary = primaryAddress(state);
    if (!primary) return;
    const result = await api(`/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-setup`, {
      method: "POST",
      body: JSON.stringify({ purpose: "sms_test", address_id: primary.id }),
    });
    if (!result.response.ok) {
      toast(result.data.error || t("email.stepFailed"), { tone: "danger" });
      return;
    }
    state.smsTest = result.data.session;
    const text = document.createElement("p");
    const label = document.createElement("strong");
    label.textContent = `${t("email.step5Text")}: `;
    const value = document.createElement("code");
    value.className = "code-block";
    value.textContent = result.data.session?.challenge || "";
    text.append(label, value);
    box.append(text);
    toast(t("email.step5Start"));
  });
  actions.append(start);

  const negative = document.createElement("button");
  negative.type = "button";
  negative.className = "ghost";
  negative.textContent = t("email.negativeStart");
  negative.addEventListener("click", async () => {
    const primary = primaryAddress(state);
    if (!primary) return;
    await mutate(reload, () => api(`/api/v1/devices/${encodeURIComponent(state.deviceId)}/email-setup`, {
      method: "POST",
      body: JSON.stringify({ purpose: "negative_test", address_id: primary.id }),
    }));
  });
  actions.append(negative);
  box.append(actions);

  const negativeNote = document.createElement("p");
  negativeNote.className = "subtle";
  negativeNote.textContent = t("email.negativeBody");
  box.append(negativeNote);
  return box;
}

function buildDiagnostics(state) {
  const section = document.createElement("section");
  section.className = "device-detail-card stack";
  const heading = document.createElement("h3");
  heading.textContent = t("email.diagnostics");
  section.append(heading);
  if (state.diagnostics.length === 0) {
    const empty = document.createElement("p");
    empty.className = "subtle";
    empty.textContent = t("email.diagEmpty");
    section.append(empty);
    return section;
  }
  const dl = document.createElement("dl");
  dl.className = "device-facts";
  const labels = {
    stored: "email.diagStored",
    duplicate: "email.diagDuplicate",
    unrelated: "email.diagUnrelated",
    auth_failed: "email.diagAuthFailed",
    auth_unverified: "email.diagAuthFailed",
    parse_failed: "email.diagParseFailed",
    rate_limited: "email.diagRateLimited",
  };
  for (const item of state.diagnostics) {
    const key = labels[item.reason];
    if (!key) continue;
    const wrap = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = t(key);
    const dd = document.createElement("dd");
    dd.textContent = String(item.count);
    wrap.append(dt, dd);
    dl.append(wrap);
  }
  section.append(dl);
  const note = document.createElement("p");
  note.className = "subtle";
  note.textContent = t("email.authNote");
  section.append(note);
  return section;
}

function stepBox(titleKey, bodyKey) {
  const box = document.createElement("div");
  box.className = "stack email-wizard-step";
  const title = document.createElement("h4");
  title.textContent = t(titleKey);
  const body = document.createElement("p");
  body.textContent = t(bodyKey);
  box.append(title, body);
  return box;
}

function externalLink(href, label) {
  const link = document.createElement("a");
  link.className = "button secondary";
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  return link;
}

async function mutate(reload, request, successMessage = "") {
  try {
    const result = await request();
    if (!result.response.ok) {
      toast(result.data.error || t("email.stepFailed"), { tone: "danger" });
      return;
    }
    if (successMessage) toast(successMessage);
    await reload();
  } catch (error) {
    if (isUnauthorized(error)) return;
    toast(t("email.stepFailed"), { tone: "danger" });
  }
}
