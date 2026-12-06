// HeroSMS (sms-activation, 03 v3) parameter panel, rendered in the settings
// page plugin section. The provider is fixed to HeroSMS by the backend; this
// panel only drives real /api/plugins/sms-activation routes. The API key is
// written through its own dedicated endpoint and never rendered, echoed or
// logged; numbers stay masked to the last four digits and verification codes
// are never returned by these routes.
import { toast, t, formatDateTime } from "./common.js";
import { openModal } from "./ui.js";
import { el, button, field, textField, selectField, call, post, patch, put, del, badge, disabledHint, detailRows, moneyReference, newUuid } from "./plugin-panels-shared.js";

const SA = "sms-activation";

function saApi(path, init) {
  return call(`/api/plugins/${SA}${path}`, init);
}

export function renderSmsActivationPanel(host) {
  const tabs = el("div", "tabs plugin-tabs");
  const views = [
    { key: "accounts", label: t("sa.tab.accounts"), render: renderSaAccounts },
    { key: "catalog", label: t("sa.tab.catalog"), render: renderSaCatalog },
    { key: "orders", label: t("sa.tab.orders"), render: renderSaOrders },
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
      for (const [key, panel] of panels) panel.hidden = key !== view.key;
      for (const node of tabs.children) node.classList.toggle("is-active", node === tab);
      void view.render(panels.get(view.key));
    });
    tabs.append(tab);
    const panel = el("div", "tab-panel plugin-tab-panel");
    panel.hidden = view.key !== active;
    panels.set(view.key, panel);
    host.append(panel);
  }
  host.prepend(tabs);
  void views[0].render(panels.get(active));
}

async function loadAccounts() {
  const { ok, status, body } = await saApi("/accounts");
  if (!ok) return { ok: false, status, body };
  return { ok: true, accounts: body.accounts || [] };
}

// ── Accounts tab: credentials, budget, balance ──────────────────────────────

async function renderSaAccounts(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const result = await loadAccounts();
  panel.replaceChildren();
  if (!result.ok) {
    if (result.status === 409 || result.status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", (result.body && result.body.error) || t("plugin.loadFailed")));
    return;
  }
  panel.append(el("p", "subtle", t("sa.accounts.intro")));

  for (const account of result.accounts) panel.append(saAccountRecord(account, panel));

  const form = el("form", "plugin-form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
      label: labelInput.value,
      key: keyInput.value,
      currency: currencySelect.value,
    };
    if (budgetInput.value !== "") payload.budget_limit_minor = Number(budgetInput.value);
    const created = await post(`/api/plugins/${SA}/accounts`, payload);
    if (created.ok) {
      toast(t("sa.accounts.created"));
      void renderSaAccounts(panel);
    } else {
      toast(created.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  const labelInput = textField("", { maxlength: 60, placeholder: t("sa.accounts.labelPlaceholder") });
  const keyInput = textField("", { type: "password", maxlength: 200, autocomplete: "new-password", placeholder: t("sa.accounts.keyPlaceholder") });
  const currencySelect = selectField([
    { value: "USD", label: "USD" },
    { value: "CNY", label: "CNY" },
    { value: "EUR", label: "EUR" },
  ], "USD");
  const budgetInput = textField("", { type: "number" });
  budgetInput.min = "0";
  budgetInput.step = "1";
  const submit = button("sa.accounts.add", "primary");
  submit.type = "submit";
  form.append(
    field(t("sa.accounts.label"), labelInput),
    field(t("sa.accounts.apiKey"), keyInput, t("sa.accounts.keyHint")),
    field(t("sa.accounts.currency"), currencySelect),
    field(t("sa.accounts.budget"), budgetInput, t("sa.accounts.budgetHint")),
    submit,
  );
  panel.append(form);
}

function saAccountRecord(account, panel) {
  const record = el("div", "record plugin-record");
  const head = el("div", "plugin-record-head");
  head.append(el("strong", null, account.label));
  head.append(badge(t("sa.accounts.providerFixed"), "is-note"));
  head.append(badge(account.enabled ? t("gv.domains.enabled") : t("gv.domains.disabled"), account.enabled ? "is-ok" : "is-muted"));
  record.append(head);

  record.append(detailRows([
    [t("sa.accounts.provider"), "HeroSMS"],
    [t("sa.accounts.budget"), account.budget_limit_minor === null || account.budget_limit_minor === undefined
      ? t("sa.accounts.noBudget")
      : `${moneyReference(account.budget_limit_minor, account.currency)} · ${t("sa.accounts.spent")}: ${moneyReference(account.budget_spent_minor, account.currency)}`],
    [t("sa.accounts.keyState"), account.has_key ? t("sa.accounts.keyStored") : t("sa.accounts.keyMissing")],
  ]));

  const actions = el("div", "plugin-actions");
  const toggle = button(account.enabled ? "sa.accounts.disable" : "sa.accounts.enable", "secondary");
  toggle.addEventListener("click", async () => {
    const result = await patch(`/api/plugins/${SA}/accounts/${account.id}`, { enabled: !account.enabled });
    if (result.ok) {
      toast(t("plugin.saved"));
      void renderSaAccounts(panel);
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  actions.append(toggle);

  const balance = button("sa.accounts.balance", "secondary");
  balance.addEventListener("click", async () => {
    balance.disabled = true;
    const result = await call(`/api/plugins/${SA}/accounts/${account.id}/balance`);
    balance.disabled = false;
    if (result.ok) {
      toast(`${t("sa.accounts.balance")}: ${moneyReference(result.body.balance_minor, result.body.currency)}`);
      const line = record.querySelector("[data-balance-line]");
      if (line) line.textContent = `${moneyReference(result.body.balance_minor, result.body.currency)} · ${formatDateTime(result.body.fetched_at)}`;
    } else {
      toast(result.body.error || t("plugin.loadFailed"), { tone: "danger" });
    }
  });
  actions.append(balance);
  const balanceLine = el("p", "subtle", t("sa.accounts.balanceUnknown"));
  balanceLine.setAttribute("data-balance-line", "");
  record.append(balanceLine);
  record.append(actions);

  // Budget edit (integer minor units; no budget = purchases stay blocked).
  const budgetForm = el("form", "plugin-form plugin-inline-form");
  budgetForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = budgetEdit.value.trim();
    const result = await patch(`/api/plugins/${SA}/accounts/${account.id}`, {
      budget_limit_minor: value === "" ? null : Number(value),
    });
    if (result.ok) {
      toast(t("plugin.saved"));
      void renderSaAccounts(panel);
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  const budgetEdit = textField(account.budget_limit_minor ?? "", { type: "number" });
  budgetEdit.min = "0";
  budgetEdit.step = "1";
  const budgetSave = button("common.save", "secondary");
  budgetSave.type = "submit";
  budgetForm.append(field(t("sa.accounts.budgetEdit"), budgetEdit, t("sa.accounts.budgetHint")), budgetSave);
  record.append(budgetForm);

  // Dedicated key re-save: the value goes straight to PUT, never anywhere else.
  const keyForm = el("form", "plugin-form plugin-inline-form");
  keyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!keyEdit.value) {
      toast(t("sa.accounts.keyRequired"), { tone: "warn" });
      return;
    }
    const result = await put(`/api/plugins/${SA}/accounts/${account.id}/key`, { key: keyEdit.value });
    if (result.ok) {
      keyEdit.value = "";
      toast(t("sa.accounts.keySaved"));
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  const keyEdit = textField("", { type: "password", maxlength: 200, autocomplete: "new-password", placeholder: t("sa.accounts.keyNew") });
  const keySave = button("sa.accounts.keySave", "secondary");
  keySave.type = "submit";
  keyForm.append(field(t("sa.accounts.apiKey"), keyEdit, t("sa.accounts.keyHint")), keySave);
  record.append(keyForm);

  const remove = button("sa.accounts.delete", "ghost plugin-mini");
  remove.addEventListener("click", async () => {
    const confirmed = await openModal({
      title: t("sa.accounts.delete"),
      text: t("sa.accounts.deleteConfirm"),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!confirmed) return;
    const result = await del(`/api/plugins/${SA}/accounts/${account.id}`);
    if (result.ok) {
      toast(t("plugin.saved"));
      void renderSaAccounts(panel);
    } else {
      toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    }
  });
  const removeRow = el("div", "plugin-actions");
  removeRow.append(remove);
  record.append(removeRow);
  return record;
}

// ── Catalog tab: provider directory browsing ───────────────────────────────

async function renderSaCatalog(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const accounts = await loadAccounts();
  panel.replaceChildren();
  if (!accounts.ok) {
    if (accounts.status === 409 || accounts.status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", (accounts.body && accounts.body.error) || t("plugin.loadFailed")));
    return;
  }
  const usable = accounts.accounts.filter((account) => account.enabled);
  if (usable.length === 0) {
    panel.append(el("p", "empty", t("sa.catalog.needAccount")));
    return;
  }

  const form = el("form", "plugin-form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    output.replaceChildren(el("p", "subtle", t("common.loading")));
    const params = new URLSearchParams({
      account_id: accountSelect.value,
      kind: kindSelect.value,
    });
    if (serviceInput.value.trim()) params.set("service", serviceInput.value.trim().toLowerCase());
    if (countryInput.value.trim() && /^\d+$/.test(countryInput.value.trim())) params.set("country", countryInput.value.trim());
    const result = await call(`/api/plugins/${SA}/catalog?${params.toString()}`);
    output.replaceChildren();
    if (!result.ok) {
      output.append(el("p", "callout danger", result.body.error || t("plugin.loadFailed")));
      return;
    }
    output.append(el("p", "subtle", `${t("sa.catalog.fetchedAt")} ${formatDateTime(result.body.fetched_at)}`));
    const pre = el("pre", "plugin-raw plugin-mono", result.body.raw || "");
    output.append(pre);
  });
  const accountSelect = selectField(usable.map((account) => ({ value: account.id, label: account.label })), usable[0].id);
  const kindSelect = selectField([
    { value: "prices", label: t("sa.catalog.prices") },
    { value: "countries", label: t("sa.catalog.countries") },
    { value: "services", label: t("sa.catalog.services") },
  ], "prices");
  const serviceInput = textField("", { placeholder: "tg", maxlength: 32 });
  const countryInput = textField("", { placeholder: "6", maxlength: 8 });
  const search = button("sa.catalog.search", "primary");
  search.type = "submit";
  form.append(
    field(t("sa.catalog.account"), accountSelect),
    field(t("sa.catalog.kind"), kindSelect),
    field(t("sa.catalog.service"), serviceInput),
    field(t("sa.catalog.country"), countryInput),
    search,
  );
  panel.append(form);
  const output = el("div", "plugin-catalog-output");
  panel.append(output);
  panel.append(el("p", "subtle", t("sa.catalog.cacheHint")));
}

// ── Orders tab: quote, purchase confirmation, order list ───────────────────

async function renderSaOrders(panel) {
  panel.replaceChildren(el("p", "subtle", t("common.loading")));
  const accounts = await loadAccounts();
  panel.replaceChildren();
  if (!accounts.ok) {
    if (accounts.status === 409 || accounts.status === 404) {
      panel.append(disabledHint());
      return;
    }
    panel.append(el("p", "callout danger", (accounts.body && accounts.body.error) || t("plugin.loadFailed")));
    return;
  }
  const usable = accounts.accounts.filter((account) => account.enabled);
  if (usable.length === 0) {
    panel.append(el("p", "empty", t("sa.catalog.needAccount")));
    return;
  }

  // Quote form (03 §4): a 30-second price snapshot the purchase must pin.
  const quoteBox = el("div", "plugin-probe-box");
  const quoteForm = el("form", "plugin-form");
  const accountSelect = selectField(usable.map((account) => ({ value: account.id, label: account.label })), usable[0].id);
  const serviceInput = textField("", { placeholder: "tg", maxlength: 32 });
  const countryInput = textField("", { placeholder: "6", maxlength: 8 });
  const operatorInput = textField("", { maxlength: 32 });
  const quoteButton = button("sa.orders.getQuote", "primary");
  quoteButton.type = "submit";
  quoteForm.append(
    field(t("sa.catalog.account"), accountSelect),
    field(t("sa.catalog.service"), serviceInput),
    field(t("sa.catalog.country"), countryInput),
    field(t("sa.orders.operator"), operatorInput, t("sa.orders.operatorHint")),
    quoteButton,
  );
  quoteBox.append(quoteForm);
  const quoteState = el("p", "subtle", t("sa.orders.noQuote"));
  quoteBox.append(quoteState);
  let quote = null;
  let quoteTimer = null;

  quoteForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
      account_id: accountSelect.value,
      service: serviceInput.value.trim().toLowerCase(),
      country: Number(countryInput.value.trim()),
    };
    if (operatorInput.value.trim()) payload.operator = operatorInput.value.trim();
    const result = await post(`/api/plugins/${SA}/quotes`, payload);
    if (!result.ok) {
      toast(result.body.error || t("plugin.loadFailed"), { tone: "danger" });
      return;
    }
    quote = result.body.quote;
    paintQuote();
  });

  function paintQuote() {
    if (!quote) return;
    quoteState.textContent = `${t("sa.orders.quotePrice")}: ${moneyReference(quote.price_minor, quote.currency)} · ${t("sa.orders.quoteExpiresIn")} ${Math.max(0, Math.ceil((quote.expires_at - Date.now()) / 1000))}s`;
    if (quoteTimer) clearInterval(quoteTimer);
    quoteTimer = setInterval(() => {
      const left = Math.ceil((quote.expires_at - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(quoteTimer);
        quoteTimer = null;
        quote = null;
        quoteState.textContent = t("sa.orders.quoteExpired");
        return;
      }
      quoteState.textContent = `${t("sa.orders.quotePrice")}: ${moneyReference(quote.price_minor, quote.currency)} · ${t("sa.orders.quoteExpiresIn")} ${left}s`;
    }, 1000);
  }

  // Purchase (03 §4): explicit confirmation + single authorization. The two
  // server steps (create pending, confirm with token) happen on ONE click;
  // a failure in between leaves the order visible with its real state.
  const purchase = button("sa.orders.purchase", "danger");
  purchase.addEventListener("click", async () => {
    if (!quote || quote.expires_at <= Date.now()) {
      toast(t("sa.orders.needFreshQuote"), { tone: "warn" });
      return;
    }
    const account = usable.find((row) => row.id === quote.account_id);
    const confirmed = await openModal({
      title: t("sa.orders.purchaseConfirmTitle"),
      body: (() => {
        const rows = detailRows([
          [t("sa.accounts.label"), account ? account.label : quote.account_id],
          [t("sa.catalog.service"), quote.service],
          [t("sa.catalog.country"), String(quote.country)],
          [t("sa.orders.operator"), quote.operator || "—"],
          [t("sa.orders.quotePrice"), moneyReference(quote.price_minor, quote.currency)],
          [t("sa.accounts.budget"), account && typeof account.budget_limit_minor === "number"
            ? moneyReference(account.budget_limit_minor, account.currency)
            : t("sa.accounts.noBudget")],
        ]);
        const note = el("p", "subtle", t("sa.orders.purchaseNote"));
        const box = el("div");
        box.append(rows, note);
        return box;
      })(),
      confirmLabel: t("sa.orders.purchase"),
      danger: true,
    });
    if (!confirmed) return;
    const requestKey = newUuid();
    const created = await post(`/api/plugins/${SA}/orders`, {
      account_id: quote.account_id,
      service: quote.service,
      country: quote.country,
      operator: quote.operator,
      quote_id: quote.id,
      request_key: requestKey,
    });
    if (!created.ok) {
      if (created.body.code === "QUOTE_STALE") {
        toast(t("sa.orders.quoteStale"), { tone: "warn" });
        quote = null;
        quoteState.textContent = t("sa.orders.quoteExpired");
      } else {
        toast(created.body.error || t("plugin.saveFailed"), { tone: "danger" });
      }
      return;
    }
    const confirmedOrder = await post(`/api/plugins/${SA}/orders/${created.body.order.id}/confirm`, {
      token: created.body.confirm_token,
    });
    if (confirmedOrder.ok) {
      toast(t("sa.orders.purchased"));
    } else {
      toast(confirmedOrder.body.error || t("sa.orders.purchaseUnknown"), { tone: "danger" });
    }
    quote = null;
    if (quoteTimer) clearInterval(quoteTimer);
    quoteState.textContent = t("sa.orders.noQuote");
    void renderSaOrders(panel);
  });

  panel.append(quoteBox, purchase);
  panel.append(el("p", "subtle", t("sa.orders.purchaseGuard")));

  const ordersBox = el("div");
  panel.append(ordersBox);
  const paintOrders = async () => {
    const result = await call(`/api/plugins/${SA}/orders?limit=50`);
    if (!result.ok) return;
    const orders = result.body.orders || [];
    ordersBox.replaceChildren(el("p", "subtle", `${t("sa.orders.openCount")}: ${result.body.open_count ?? 0}`));
    if (orders.length === 0) {
      ordersBox.append(el("p", "empty", t("sa.orders.empty")));
      return;
    }
    for (const order of orders) ordersBox.append(saOrderRecord(order));
  };
  void paintOrders();
  // Order page polling (03 §6): visible tabs refresh every 5 seconds, hidden
  // ones pause; the server decides whether a provider call is due.
  setInterval(() => {
    if (document.visibilityState === "hidden" || panel.hidden || !panel.isConnected) return;
    void paintOrders();
  }, 5000);
}

const SA_STATE_MAP = {
  pending: ["sa.state.pending", "is-note"],
  purchased: ["sa.state.waiting", "is-note"],
  waiting: ["sa.state.waiting", "is-note"],
  sms_received: ["sa.state.received", "is-ok"],
  unknown: ["sa.state.unknown", "is-danger"],
  completed: ["sa.state.completed", "is-ok"],
  canceled: ["sa.state.canceled", "is-muted"],
  refunded: ["sa.state.refunded", "is-muted"],
  expired: ["sa.state.expired", "is-muted"],
};

function saOrderRecord(order) {
  const record = el("div", "record plugin-record");
  const head = el("div", "plugin-record-head");
  head.append(el("strong", null, `${order.service || "—"} · ${order.country ?? "—"}`));
  const state = SA_STATE_MAP[order.state] ?? SA_STATE_MAP.pending;
  head.append(badge(t(state[0]), state[1]));
  head.append(badge(moneyReference(order.cost_minor, order.currency), ""));
  record.append(head);
  record.append(detailRows([
    [t("sa.orders.createdAt"), formatDateTime(order.created_at)],
    [t("sa.orders.lastSynced"), order.last_synced_at ? formatDateTime(order.last_synced_at) : "—"],
    [t("sa.orders.phone"), order.has_phone ? t("sa.orders.phoneMasked") : "—"],
    [t("sa.orders.code"), order.has_code ? t("sa.orders.codeArrived") : t("sa.orders.codePending")],
  ]));

  const actions = el("div", "plugin-actions");
  const detail = button("common.view", "ghost plugin-mini");
  detail.addEventListener("click", async () => {
    const result = await call(`/api/plugins/${SA}/orders/${order.id}`);
    if (!result.ok) {
      toast(result.body.error || t("plugin.loadFailed"), { tone: "danger" });
      return;
    }
    const fresh = result.body.order;
    const box = el("div");
    box.append(detailRows([
      [t("sa.orders.phone"), fresh.phone_number || "—"],
      [t("sa.orders.providerId"), fresh.provider_activation_id || "—"],
      [t("sa.orders.code"), fresh.has_code ? t("sa.orders.codeInInbox") : t("sa.orders.codePending")],
    ]));
    await openModal({ title: t("sa.orders.detailTitle"), body: box, confirmLabel: t("common.close") });
  });
  actions.append(detail);
  const refresh = button("sa.orders.refresh", "ghost plugin-mini");
  refresh.addEventListener("click", async () => {
    const result = await post(`/api/plugins/${SA}/orders/${order.id}/refresh`, {});
    if (result.ok) toast(t("sa.orders.refreshed"));
    else toast(result.body.error || t("sa.orders.syncFailed"), { tone: "danger" });
  });
  actions.append(refresh);
  if (order.state === "pending" || order.state === "purchased" || order.state === "waiting") {
    const cancel = button("sa.orders.cancel", "secondary");
    cancel.addEventListener("click", async () => {
      const confirmed = await openModal({
        title: t("sa.orders.cancel"),
        text: t("sa.orders.cancelConfirm"),
        confirmLabel: t("common.confirm"),
        danger: true,
      });
      if (!confirmed) return;
      const result = await post(`/api/plugins/${SA}/orders/${order.id}/cancel`, {});
      if (result.ok) toast(t("sa.orders.canceled"));
      else toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    });
    actions.append(cancel);
    const complete = button("sa.orders.complete", "secondary");
    complete.addEventListener("click", async () => {
      const confirmed = await openModal({
        title: t("sa.orders.complete"),
        text: t("sa.orders.completeConfirm"),
        confirmLabel: t("common.confirm"),
      });
      if (!confirmed) return;
      const result = await post(`/api/plugins/${SA}/orders/${order.id}/complete`, {});
      if (result.ok) toast(t("sa.orders.completed"));
      else toast(result.body.error || t("plugin.saveFailed"), { tone: "danger" });
    });
    actions.append(complete);
  }
  if (order.state === "unknown") {
    const reconcile = button("sa.orders.reconcile", "danger");
    reconcile.addEventListener("click", async () => {
      const result = await post(`/api/plugins/${SA}/orders/${order.id}/reconcile`, {});
      if (result.ok) toast(t("sa.orders.reconciled"));
      else toast(result.body.error || t("sa.orders.reconcileFailed"), { tone: "danger" });
    });
    actions.append(reconcile);
  }
  record.append(actions);
  return record;
}
