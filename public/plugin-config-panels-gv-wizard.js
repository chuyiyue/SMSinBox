// The six-step Google Voice access wizard (02 v4 §2–§8). The wizard itself
// stores nothing client-side: the draft IS the server-side account (state
// draft/setting_up), its addresses and its gv_setup_checks rows, so closing
// the tab and reopening resumes exactly where the evidence left off. A step
// that depends on an external action (Cloudflare, Google Voice, Gmail) only
// shows "verified" when the server recorded real evidence for it — a user
// confirmation is displayed as its own distinct state.
import { toast, t, formatDateTime } from "./common.js";
import { el, button, field, textField, selectField, copyValue, call, post, patch, badge } from "./plugin-panels-shared.js";

const GV = "google-voice";
const STEPS = [
  { key: "domain", label: t("gv.wizard.step1") },
  { key: "address", label: t("gv.wizard.step2") },
  { key: "routing", label: t("gv.wizard.step3") },
  { key: "notice", label: t("gv.wizard.step4") },
  { key: "forwarding", label: t("gv.wizard.step5") },
  { key: "acceptance", label: t("gv.wizard.step6") },
];
const STEP_INDEX = { domain: 1, address: 2, routing: 3, notice: 4, forwarding: 5, acceptance: 6 };

export function openGvWizard(account, startAt) {
  const state = {
    accountId: account.id,
    device_id: account.device_id,
    name: account.name,
    voice_number: account.voice_number || "",
    addresses: [],
    domains: [],
    checks: {},
    step: startAt || 1,
    polls: [],
  };

  const root = el("div", "plugin-wizard-root");
  const overlay = el("div", "modal-overlay");
  const dialog = el("div", "modal");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const card = el("div", "modal-card plugin-wizard-card");

  const title = el("h2", null, t("gv.wizard.title"));
  card.append(title);
  const stepsBar = el("ol", "wizard-steps");
  card.append(stepsBar);
  const body = el("div", "wizard-body");
  card.append(body);
  const footer = el("div", "modal-actions wizard-footer");
  card.append(footer);
  dialog.append(card);
  root.append(overlay, dialog);
  document.body.append(root);
  document.body.classList.add("modal-open");

  function close() {
    for (const timer of state.polls) clearInterval(timer);
    state.polls = [];
    root.remove();
    document.body.classList.remove("modal-open");
  }
  overlay.addEventListener("click", close);

  function go(step) {
    state.step = Math.min(Math.max(step, 1), 6);
    void render();
  }

  function paintSteps() {
    stepsBar.replaceChildren();
    STEPS.forEach((step, index) => {
      const item = el("li", "wizard-step");
      if (index + 1 === state.step) item.classList.add("is-active");
      item.append(el("span", "wizard-step-index", String(index + 1)));
      item.append(el("span", "wizard-step-label", step.label));
      stepsBar.append(item);
    });
  }

  function paintFooter() {
    footer.replaceChildren();
    const back = button("common.back", "secondary");
    back.addEventListener("click", () => go(state.step - 1));
    if (state.step > 1) footer.append(back);
    const draft = button("gv.wizard.saveDraft", "secondary");
    draft.addEventListener("click", () => {
      toast(t("gv.wizard.draftSaved"));
      close();
    });
    footer.append(draft);
    if (state.step < 6) {
      const next = button("gv.wizard.next", "primary");
      next.addEventListener("click", () => go(state.step + 1));
      footer.append(next);
    }
  }

  function primaryAddress() {
    return state.addresses.find((row) => row.is_primary === 1) || state.addresses[0] || null;
  }

  function pollEvery(seconds, fn) {
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void fn();
    }, seconds * 1000);
    state.polls.push(timer);
  }

  async function refresh() {
    const checks = await call(`/api/plugins/${GV}/accounts/${state.accountId}/checks`);
    if (checks.ok) {
      state.checks = checks.body.checks || {};
      state.name = (checks.body.account && checks.body.account.name) || state.name;
    }
    const addresses = await call(`/api/plugins/${GV}/devices/${state.device_id}/addresses`);
    if (addresses.ok) state.addresses = addresses.body.addresses || [];
    const domains = await call(`/api/plugins/${GV}/domains`);
    if (domains.ok) state.domains = (domains.body.domains || []).filter((domain) => domain.enabled !== 0);
  }

  async function render() {
    for (const timer of state.polls) clearInterval(timer);
    state.polls = [];
    await refresh();
    paintSteps();
    paintFooter();
    body.replaceChildren(el("p", "subtle", t("common.loading")));
    const stepKey = STEPS[state.step - 1].key;
    if (stepKey === "domain") renderStepDomain(body);
    else if (stepKey === "address") await renderStepAddress(body);
    else if (stepKey === "routing") renderStepRouting(body);
    else if (stepKey === "notice") renderStepNotice(body);
    else if (stepKey === "forwarding") await renderStepForwarding(body);
    else renderStepAcceptance(body);
  }

  // ── Step 1: receiving domain (v4 §3) ───────────────────────────────────
  function renderStepDomain(box) {
    box.replaceChildren();
    box.append(el("p", "subtle", t("gv.wizard.domainIntro")));
    if (state.domains.length === 0) {
      box.append(el("p", "callout note", t("gv.wizard.domainNone")));
    }
    const list = el("div", "plugin-domain-list");
    const radios = [];
    state.domains.forEach((domain, index) => {
      const line = el("label", "plugin-domain-option");
      const radio = el("input");
      radio.type = "radio";
      radio.name = "wizard-domain";
      radio.value = domain.id;
      radio.checked = index === 0;
      line.append(radio, el("span", "plugin-mono", domain.domain));
      if (domain.mode === "catch-all") line.append(badge(t("gv.domains.modeCatchAll"), "is-note"));
      radios.push(radio);
      list.append(line);
    });
    box.append(list);

    const addForm = el("form", "plugin-form");
    addForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const result = await post(`/api/plugins/${GV}/domains`, { domain: domainInput.value, mode: modeSelect.value });
      if (result.ok) {
        toast(t("gv.domains.added"));
        await refresh();
        renderStepDomain(box);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    const domainInput = textField("", { placeholder: "sms.example.com", maxlength: 253 });
    const modeSelect = selectField([
      { value: "per-address", label: t("gv.domains.modePerAddress") },
      { value: "catch-all", label: t("gv.domains.modeCatchAll") },
    ], "per-address");
    const addSubmit = button("gv.domains.add", "secondary");
    addSubmit.type = "submit";
    addForm.append(field(t("gv.wizard.addDomain"), domainInput), field(t("gv.domains.mode"), modeSelect), addSubmit);
    box.append(addForm);
    box.append(el("p", "subtle", t("gv.wizard.domainMxHint")));
    void markCheck("domain", "user_confirmed", list).catch(() => undefined);
  }

  async function markCheck(checkType, status) {
    await post(`/api/plugins/${GV}/accounts/${state.accountId}/checks`, { check_type: checkType, status });
  }

  // ── Step 2: generate the access mailbox (v4 §4) ────────────────────────
  async function renderStepAddress(box) {
    box.replaceChildren();
    box.append(el("p", "subtle", t("gv.wizard.addressIntro")));
    const nameInput = textField(state.name, { maxlength: 64 });
    const numberInput = textField(state.voice_number, { maxlength: 32, placeholder: "+1 555 010 0000" });
    const saveIdentity = button("common.save", "secondary");
    saveIdentity.addEventListener("click", async () => {
      const result = await patch(`/api/plugins/${GV}/accounts/${state.accountId}`, {
        name: nameInput.value,
        voice_number: numberInput.value,
      });
      if (result.ok) {
        state.name = nameInput.value;
        state.voice_number = numberInput.value;
        toast(t("plugin.saved"));
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    box.append(field(t("gv.accounts.name"), nameInput), field(t("gv.accounts.voiceNumber"), numberInput), saveIdentity);

    const domainSelect = selectField(
      state.domains.map((domain) => ({ value: domain.id, label: domain.domain })),
      (primaryAddress() && state.domains.find((domain) => domain.id === primaryAddress().domain_id)?.id) || (state.domains[0] && state.domains[0].id),
    );
    box.append(field(t("gv.wizard.domain"), domainSelect));

    const modeRadios = el("div", "plugin-mode-row");
    const auto = el("label", "plugin-domain-option");
    const autoRadio = el("input");
    autoRadio.type = "radio";
    autoRadio.name = "wizard-address-mode";
    autoRadio.value = "random";
    autoRadio.checked = true;
    auto.append(autoRadio, el("span", null, t("gv.wizard.autoAddress")));
    const custom = el("label", "plugin-domain-option");
    const customRadio = el("input");
    customRadio.type = "radio";
    customRadio.name = "wizard-address-mode";
    customRadio.value = "custom";
    custom.append(customRadio, el("span", null, t("gv.wizard.customAddress")));
    modeRadios.append(auto, custom);
    box.append(modeRadios);

    const localInput = textField("", { maxlength: 64, placeholder: "my-voice" });
    localInput.disabled = true;
    const preview = el("p", "subtle plugin-mono", "");
    const paintPreview = () => {
      const domain = state.domains.find((row) => row.id === domainSelect.value);
      preview.textContent = customRadio.checked && localInput.value
        ? `${localInput.value.trim().toLowerCase()}@${domain ? domain.domain : ""}`
        : t("gv.wizard.autoPreview");
    };
    customRadio.addEventListener("change", () => {
      localInput.disabled = !customRadio.checked;
      paintPreview();
    });
    autoRadio.addEventListener("change", paintPreview);
    localInput.addEventListener("input", paintPreview);
    domainSelect.addEventListener("change", paintPreview);
    box.append(field(t("gv.wizard.localPart"), localInput, t("gv.wizard.localPartHint")), preview);

    const generate = button("gv.wizard.generate", "primary");
    generate.addEventListener("click", async () => {
      const payload = { domain_id: domainSelect.value };
      if (customRadio.checked) {
        payload.mode = "custom";
        payload.local_part = localInput.value;
      }
      const result = await post(`/api/plugins/${GV}/devices/${state.device_id}/addresses`, payload);
      if (result.ok) {
        toast(t("gv.wizard.generated"));
        await refresh();
        renderStepAddress(box);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    box.append(generate);

    if (state.addresses.length > 0) {
      box.append(el("p", "subtle", t("gv.wizard.currentAddresses")));
      for (const address of state.addresses) {
        const line = el("div", "plugin-address-line");
        line.append(el("span", "plugin-mono", address.address));
        if (address.is_primary === 1) line.append(badge(t("gv.wizard.primary"), "is-note"));
        const copy = button("common.copy", "ghost plugin-mini");
        copy.addEventListener("click", () => void copyValue(address.address));
        line.append(copy);
        box.append(line);
      }
    }
    paintPreview();
  }

  // ── Step 3: Cloudflare routing + route probe (v4 §5/§5.2) ───────────────
  function renderStepRouting(box) {
    box.replaceChildren();
    const address = primaryAddress();
    if (!address) {
      box.append(el("p", "callout warn", t("gv.wizard.needAddress")));
      return;
    }
    const line = el("div", "plugin-address-line");
    line.append(el("span", "plugin-mono", address.address));
    const copy = button("common.copy", "ghost plugin-mini");
    copy.addEventListener("click", () => void copyValue(address.address));
    line.append(copy);
    box.append(el("p", "subtle", t("gv.wizard.routingIntro")), line);

    const list = el("ol", "plugin-instruction-list");
    for (let index = 1; index <= 5; index += 1) {
      list.append(el("li", null, t(`gv.wizard.routingStep${index}`)));
    }
    box.append(list);
    box.append(el("p", "subtle", t("gv.wizard.workerNote")));

    const probeBox = el("div", "plugin-probe-box");
    box.append(probeBox);
    const start = button("gv.wizard.startProbe", "primary");
    start.addEventListener("click", async () => {
      const result = await post(`/api/plugins/${GV}/devices/${state.device_id}/setup`, {
        purpose: "routing",
        address_id: address.id,
      });
      if (!result.ok) {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        return;
      }
      paintProbe(result.body.session.id, result.body.challenge, probeBox, address);
    });
    probeBox.append(start);
    if (state.checks.route && state.checks.route.status === "passed") {
      probeBox.append(badge(t("gv.check.passed"), "is-ok"));
      probeBox.append(el("p", "subtle", `${t("gv.wizard.routePassedAt")}: ${formatDateTime(state.checks.route.checked_at)}`));
    }
  }

  function paintProbe(sessionId, marker, probeBox, address) {
    probeBox.replaceChildren();
    const markerLine = el("div", "plugin-address-line");
    markerLine.append(el("span", "plugin-mono", marker));
    const copy = button("common.copy", "ghost plugin-mini");
    copy.addEventListener("click", () => void copyValue(marker));
    markerLine.append(copy);
    probeBox.append(el("p", null, t("gv.wizard.probeHint")), markerLine);
    const statusLine = el("p", "subtle", t("gv.wizard.probeWaiting"));
    probeBox.append(statusLine);
    const check = async () => {
      const result = await call(`/api/plugins/${GV}/devices/${state.device_id}/setup/${sessionId}`);
      if (result.ok && result.body.session.consumed_at) {
        statusLine.replaceWith(badge(t("gv.check.passed"), "is-ok"));
        for (const timer of state.polls) clearInterval(timer);
        state.polls = [];
        await refresh();
        paintSteps();
      } else if (result.ok && result.body.session.expires_at <= Date.now()) {
        statusLine.textContent = t("gv.wizard.probeExpired");
      }
    };
    pollEvery(5, check);
    void check();
  }

  // ── Step 4: Google Voice email notification (v4 §6) ──────────────────────
  function renderStepNotice(box) {
    box.replaceChildren();
    box.append(el("p", "subtle", t("gv.wizard.noticeIntro")));
    const list = el("ol", "plugin-instruction-list");
    list.append(el("li", null, t("gv.wizard.noticeStep1")));
    list.append(el("li", null, t("gv.wizard.noticeStep2")));
    box.append(list);

    const confirmBox = el("div", "plugin-probe-box");
    const confirmButton = button("gv.wizard.noticeConfirm", "primary");
    confirmButton.addEventListener("click", async () => {
      const result = await post(`/api/plugins/${GV}/accounts/${state.accountId}/checks`, {
        check_type: "gmail_forward",
        status: "user_confirmed",
      });
      if (result.ok) {
        state.checks = result.body.checks || state.checks;
        toast(t("gv.wizard.noticeRecorded"));
        renderStepNotice(box);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    confirmBox.append(confirmButton);
    const check = state.checks.gmail_forward;
    if (check && check.status === "user_confirmed") {
      confirmBox.append(badge(t("gv.check.userConfirmed"), "is-note"));
      confirmBox.append(el("p", "subtle", t("gv.wizard.confirmVsReceive")));
    } else if (check && check.status === "passed") {
      confirmBox.append(badge(t("gv.check.passed"), "is-ok"));
    }
    box.append(confirmBox);
  }

  // ── Step 5: Gmail forwarding + isolated verification inbox (v4 §7) ────
  async function renderStepForwarding(box) {
    box.replaceChildren();
    const address = primaryAddress();
    box.append(el("p", "subtle", t("gv.wizard.forwardIntro")));
    if (address) {
      const line = el("div", "plugin-address-line");
      line.append(el("span", "plugin-mono", address.address));
      const copy = button("common.copy", "ghost plugin-mini");
      copy.addEventListener("click", () => void copyValue(address.address));
      line.append(copy);
      box.append(line);
    }
    const list = el("ol", "plugin-instruction-list");
    for (let index = 1; index <= 4; index += 1) {
      list.append(el("li", null, t(`gv.wizard.forwardStep${index}`)));
    }
    box.append(list);
    box.append(el("p", "callout note", t("gv.wizard.filterGuide")));

    const inboxBox = el("div", "plugin-probe-box");
    box.append(inboxBox);
    const paintInbox = async () => {
      const result = await call(`/api/plugins/${GV}/verifications?account_id=${state.accountId}`);
      if (!result.ok) return;
      const entries = result.body.verifications || [];
      inboxBox.replaceChildren(el("p", "subtle", t("gv.wizard.verificationInbox")));
      if (entries.length === 0) {
        inboxBox.append(el("p", "subtle", t("gv.wizard.verificationEmpty")));
        return;
      }
      for (const entry of entries.slice(0, 3)) {
        const row = el("div", "plugin-address-line");
        row.append(badge(
          entry.consumed_at ? t("gv.wizard.verificationConsumed") : (entry.source_state === "trusted" ? t("gv.wizard.verificationTrusted") : t("gv.wizard.verificationUnverified")),
          entry.consumed_at ? "is-muted" : entry.source_state === "trusted" ? "is-ok" : "is-note",
        ));
        row.append(el("span", "subtle", formatDateTime(entry.created_at)));
        if (entry.code) {
          row.append(el("span", "plugin-mono", entry.code));
          const copy = button("common.copy", "ghost plugin-mini");
          copy.addEventListener("click", () => void copyValue(entry.code));
          row.append(copy);
        }
        if (entry.link) {
          row.append(el("span", "plugin-mono plugin-link-text", entry.link));
        }
        inboxBox.append(row);
      }
      const open = entries.find((entry) => !entry.consumed_at);
      if (open) {
        const consume = button("gv.wizard.verificationConsume", "primary");
        consume.addEventListener("click", async () => {
          const consumed = await post(`/api/plugins/${GV}/verifications/${open.id}/consume`, {});
          if (consumed.ok) {
            toast(t("gv.wizard.verificationDone"));
            await refresh();
            renderStepForwarding(box);
          } else {
            toast(consumed.body.error || t("plugin.saveFailed"), { tone: "danger" });
          }
        });
        inboxBox.append(consume);
      }
    };
    await paintInbox();
    pollEvery(5, paintInbox);
  }

  // ── Step 6: end-to-end acceptance (v4 §8) ───────────────────────────────
  function renderStepAcceptance(box) {
    box.replaceChildren();
    const address = primaryAddress();

    // Completion summary from the five recorded dimensions.
    const summary = el("div", "plugin-check-row");
    const defs = [
      ["route", "gv.check.route"],
      ["gmail_forward", "gv.check.gmailForward"],
      ["sms_positive", "gv.check.smsPositive"],
      ["negative_observation", "gv.check.negative"],
    ];
    for (const [key, label] of defs) {
      const chip = el("span", "plugin-check");
      chip.append(el("span", "plugin-check-label", t(label)));
      const check = state.checks[key];
      if (check && ["passed", "observed", "failed"].includes(check.status)) {
        const tone = check.status === "passed" ? "is-ok" : check.status === "failed" ? "is-danger" : "is-note";
        chip.append(badge(t(`gv.check.${check.status}`), tone));
      } else {
        chip.append(badge(t("gv.check.untested"), "is-muted"));
      }
      summary.append(chip);
    }
    box.append(summary);
    const done = state.checks.route?.status === "passed" &&
      (state.checks.gmail_forward?.status === "passed" || state.checks.sms_positive?.status === "passed") &&
      state.checks.sms_positive?.status === "passed";
    box.append(done ? badge(t("gv.wizard.acceptanceDone"), "is-ok") : badge(t("gv.wizard.acceptancePending"), "is-note"));

    // Positive test: a real SMS with a random marker from a number you control.
    const positiveBox = el("div", "plugin-probe-box");
    positiveBox.append(el("p", null, t("gv.wizard.positiveIntro")));
    const positiveStart = button("gv.wizard.positiveStart", "primary");
    positiveStart.addEventListener("click", async () => {
      if (!address) return;
      const result = await post(`/api/plugins/${GV}/devices/${state.device_id}/setup`, {
        purpose: "sms_test",
        address_id: address.id,
      });
      if (!result.ok) {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        return;
      }
      positiveBox.append(el("p", "subtle", t("gv.wizard.positiveHint")));
      const markerLine = el("div", "plugin-address-line");
      markerLine.append(el("span", "plugin-mono", result.body.challenge));
      const copy = button("common.copy", "ghost plugin-mini");
      copy.addEventListener("click", () => void copyValue(result.body.challenge));
      markerLine.append(copy);
      positiveBox.append(markerLine);
      const status = el("p", "subtle", t("gv.wizard.probeWaiting"));
      positiveBox.append(status);
      const watch = async () => {
        await refresh();
        if (state.checks.sms_positive?.status === "passed") {
          status.replaceWith(badge(t("gv.check.passed"), "is-ok"));
          for (const timer of state.polls) clearInterval(timer);
          state.polls = [];
          paintSteps();
        }
      };
      pollEvery(5, watch);
    });
    box.append(positiveBox, positiveStart);

    // Negative test: ordinary mail to the associated Gmail must not arrive.
    const negativeBox = el("div", "plugin-probe-box");
    negativeBox.append(el("p", null, t("gv.wizard.negativeIntro")));
    const negativeStart = button("gv.wizard.negativeStart", "secondary");
    negativeStart.addEventListener("click", async () => {
      if (!address) return;
      const result = await post(`/api/plugins/${GV}/devices/${state.device_id}/setup`, {
        purpose: "negative_test",
        address_id: address.id,
      });
      if (!result.ok) {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
        return;
      }
      negativeBox.append(el("p", "subtle", t("gv.wizard.negativeHint")));
      const markerLine = el("div", "plugin-address-line");
      markerLine.append(el("span", "plugin-mono", result.body.challenge));
      const copy = button("common.copy", "ghost plugin-mini");
      copy.addEventListener("click", () => void copyValue(result.body.challenge));
      markerLine.append(copy);
      negativeBox.append(markerLine);
      const status = el("p", "subtle", t("gv.wizard.probeWaiting"));
      negativeBox.append(status);
      const watch = async () => {
        await refresh();
        if (state.checks.negative_observation?.status === "failed") {
          status.replaceWith(badge(t("gv.check.failed"), "is-danger"));
          negativeBox.append(el("p", "callout danger", t("gv.wizard.negativeFailed")));
        }
      };
      pollEvery(5, watch);
    });
    const negativeClear = button("gv.wizard.negativeClear", "secondary");
    negativeClear.addEventListener("click", async () => {
      const result = await post(`/api/plugins/${GV}/accounts/${state.accountId}/checks`, {
        check_type: "negative_observation",
        status: "observed",
      });
      if (result.ok) {
        state.checks = result.body.checks || state.checks;
        toast(t("gv.wizard.negativeObserved"));
        renderStepAcceptance(box);
      } else {
        toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
    });
    negativeBox.append(negativeStart);
    box.append(negativeBox);

    // Direct-send test: ordinary mail straight to the address must be refused.
    const directBox = el("div", "plugin-probe-box");
    directBox.append(el("p", null, t("gv.wizard.directIntro")));
    if (address) {
      const line = el("div", "plugin-address-line");
      line.append(el("span", "plugin-mono", address.address));
      const copy = button("common.copy", "ghost plugin-mini");
      copy.addEventListener("click", () => void copyValue(address.address));
      line.append(copy);
      directBox.append(line);
    }
    directBox.append(el("p", "subtle", t("gv.wizard.directHint")));
    box.append(directBox);
  }

  // Draft resume: jump to the furthest step the evidence supports.
  function deriveStartStep() {
    const route = state.checks.route?.status === "passed";
    const gmail = state.checks.gmail_forward?.status;
    const sms = state.checks.sms_positive?.status === "passed";
    if (state.addresses.length === 0 && state.step === 1) return 1;
    if (state.step !== 1) return state.step;
    if (!state.addresses.length) return 2;
    if (!route) return 3;
    if (!gmail || gmail === "untested") return 4;
    if (gmail === "user_confirmed" && !sms) return 5;
    return 6;
  }

  void (async () => {
    await refresh();
    if (!startAt) state.step = deriveStartStep();
    await render();
  })();
}
