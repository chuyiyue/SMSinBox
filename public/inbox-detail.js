// Inbox message detail drawer and code chip, split out of inbox.js (0.2.51).
// The delete flow calls back into inbox.js through initInboxDetail, so this
// module never imports the view.
import {
  closeDrawer,
  CodeChip,
  flashLabel,
  formatDateTime,
  openModal,
  receivedStamp,
  renderContent,
  toast,
} from "./common.js";
import { t } from "./i18n.js";
import { avatarNode } from "./inbox-avatars.js";
import { hasTranslation, shownContent, state, translatedTag, unreadable } from "./inbox-core.js";
import { messageSourceLabel } from "./inbox-sources.js";

let requestDeleteMessages = async () => ({ ok: false, error: t("inbox.deleteFailed") });
let reloadCurrentPage = async () => {};
let paintManageButton = () => {};

export function initInboxDetail(options) {
  requestDeleteMessages = options.requestDeleteMessages;
  reloadCurrentPage = options.reloadCurrentPage;
  paintManageButton = options.paintManageButton;
}

export function codeChip(code) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "message-codechip";
  chip.title = t("inbox.copyCode");
  chip.setAttribute("aria-label", t("inbox.copyCodeValue", { code }));
  const value = document.createElement("span");
  value.className = "ui-codechip-code";
  value.textContent = code;
  chip.append(value);
  chip.addEventListener("click", async (event) => {
    event.stopPropagation();
    const copied = await flashLabel(value, code, code);
    if (copied) toast(t("common.copiedCode", { code }));
    else toast(t("common.copyFailed"), { tone: "danger" });
  });
  return chip;
}

export function buildDetail(message) {
  const wrap = document.createElement("div");
  wrap.className = "message-detail-inner";

  const meta = document.createElement("div");
  meta.className = "ui-drawer-meta message-detail-meta";
  meta.append(
    detailRow(t("inbox.fromLabel"), message.from_number || t("inbox.unknownSender"), avatarNode(message, state.devices || [])),
    detailRow(t("inbox.device"), message.device_name || message.device_id || t("inbox.unknownDevice")),
    detailRow(t("inbox.source"), messageSourceLabel(message.source_type || "device")),
  );
  // Temp-number messages link to their order via source_ref (04 §2/§4); the
  // console reader is the admin, so the reference is shown as-is.
  if (message.source_type === "sms-activation" && message.source_ref) {
    meta.append(detailRow(t("inbox.linkedOrder"), `#${message.source_ref}`));
  }
  const stamp = receivedStamp(message.received_at);
  if (stamp) meta.append(detailRow(t("inbox.receivedLabel"), formatDateTime(message.received_at) || stamp));
  wrap.append(meta);

  if (unreadable(message)) {
    const warn = document.createElement("div");
    warn.className = "callout warn";
    warn.textContent = t("inbox.unreadableDetail");
    wrap.append(warn);
  } else {
    if (message.code) {
      const codeBlock = document.createElement("section");
      codeBlock.className = "message-card";
      codeBlock.append(
        cardHead(t("inbox.codeHeading"), cardCopyButton(t("inbox.copyCode"), message.code, t("common.copiedCode", { code: message.code }))),
        CodeChip(message.code),
      );
      wrap.append(codeBlock);
    }
    if (hasTranslation(message)) {
      const translatedCard = document.createElement("section");
      translatedCard.className = "message-card";
      const translatedBody = document.createElement("p");
      translatedBody.className = "content";
      translatedBody.dir = "auto";
      translatedBody.textContent = message.translated_content;
      const translatedNote = document.createElement("p");
      translatedNote.className = "message-card-note";
      translatedNote.textContent = translatedTag(message);
      translatedCard.append(
        cardHead(t("inbox.translationHeading"), cardCopyButton(t("inbox.copyTranslation"), message.translated_content, t("inbox.translationCopied"))),
        translatedBody,
        translatedNote,
      );
      wrap.append(translatedCard);
    }
    const contentCard = document.createElement("section");
    contentCard.className = "message-card";
    const content = document.createElement("p");
    content.className = "content";
    content.dir = "auto";
    renderContent(content, shownContent(message.content), message.code);
    contentCard.append(
      cardHead(t("inbox.bodyHeading"), cardCopyButton(t("inbox.copyOriginal"), message.content, t("inbox.originalCopied"))),
      content,
    );
    wrap.append(contentCard);
  }

  const del = document.createElement("button");
  del.type = "button";
  del.className = "danger message-detail-delete";
  del.textContent = t("inbox.deleteMessage");
  del.addEventListener("click", async (event) => {
    event.stopPropagation();
    const confirmed = await openModal({
      title: t("inbox.deleteTitle"),
      body: t("inbox.deleteOneConfirm"),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!confirmed) return;
    const outcome = await requestDeleteMessages([message.id]);
    if (!outcome.ok) {
      toast(outcome.error, { tone: "danger" });
      return;
    }
    state.checked.delete(message.id);
    paintManageButton();
    closeDrawer();
    await reloadCurrentPage();
    toast(t("inbox.deletedCount", { count: outcome.deleted }));
  });
  wrap.append(del);

  wrap.append(rawJsonFold(message));
  return wrap;
}

function cardHead(title, copyButton) {
  const head = document.createElement("div");
  head.className = "message-card-head";
  const label = document.createElement("h3");
  label.className = "message-card-title";
  label.textContent = title;
  head.append(label);
  if (copyButton) head.append(copyButton);
  return head;
}

function cardCopyButton(label, value, doneText) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ghost message-card-copy";
  button.textContent = label;
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const copied = await flashLabel(button, value || "", label);
    if (copied) toast(doneText);
    else toast(t("common.copyFailed"), { tone: "danger" });
  });
  return button;
}

function detailRow(label, value, leading) {
  const row = document.createElement("div");
  row.className = "ui-drawer-meta-row";
  const dt = document.createElement("span");
  dt.className = "ui-drawer-meta-label";
  dt.textContent = label;
  const dd = document.createElement("span");
  dd.className = "ui-drawer-meta-value";
  if (leading) {
    dd.classList.add("has-avatar");
    const text = document.createElement("span");
    text.textContent = value;
    dd.append(leading, text);
  } else {
    dd.textContent = value;
  }
  row.append(dt, dd);
  return row;
}

function rawJsonFold(message) {
  const details = document.createElement("details");
  details.className = "fold message-raw";
  const summary = document.createElement("summary");
  summary.textContent = t("inbox.rawJson");
  const pre = document.createElement("pre");
  pre.className = "code-block";
  pre.textContent = JSON.stringify(message, null, 2);
  details.append(summary, pre);
  return details;
}
