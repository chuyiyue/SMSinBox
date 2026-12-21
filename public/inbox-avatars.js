// Inbox row avatars, split out of inbox.js (0.2.51): brand logos first,
// then the inSMS system logo, then the country flag, then the device
// platform icon.
import { sidebarDeviceIcon } from "./device-panel.js";

// Calling-code prefix → ISO country for the row avatar flag. Matching is
// longest-prefix first, so +852 resolves to hk before any shorter rule
// and +1 stays us. Only these countries ship a flag file in /flags.
const DIAL_CODE_COUNTRIES = [
  ["852", "hk"], ["886", "tw"], ["358", "fi"], ["353", "ie"], ["351", "pt"],
  ["971", "ae"], ["972", "il"],
  ["86", "cn"], ["44", "gb"], ["81", "jp"], ["82", "kr"], ["65", "sg"],
  ["61", "au"], ["49", "de"], ["33", "fr"], ["39", "it"], ["34", "es"],
  ["91", "in"], ["66", "th"], ["84", "vn"], ["62", "id"], ["60", "my"],
  ["63", "ph"], ["31", "nl"], ["41", "ch"], ["46", "se"], ["47", "no"],
  ["45", "dk"], ["48", "pl"], ["90", "tr"], ["55", "br"], ["52", "mx"],
  ["27", "za"], ["64", "nz"], ["30", "gr"], ["43", "at"], ["32", "be"],
  ["7", "ru"], ["1", "us"],
];
const DIAL_CODE_MAP = new Map(DIAL_CODE_COUNTRIES);

export function flagCountryForNumber(from) {
  const text = String(from ?? "").trim();
  if (!text.startsWith("+")) return null;
  const digits = text.slice(1).replace(/\D/g, "");
  for (const length of [3, 2, 1]) {
    const hit = DIAL_CODE_MAP.get(digits.slice(0, length));
    if (hit) return hit;
  }
  return null;
}

// Sender-id → brand logo. The sender is normalized (lowercased, stripped
// of everything but letters and digits) and must equal an alias exactly,
// so ordinary phone numbers never match. Only brands with a file in
// /logos are listed; aliases are written already normalized.
const SENDER_LOGOS = [
  ["whatsapp", ["whatsapp"]],
  ["telegram", ["telegram"]],
  ["signal", ["signal"]],
  ["facebook", ["facebook", "meta"]],
  ["instagram", ["instagram"]],
  ["x", ["x", "twitter"]],
  ["google", ["google"]],
  ["apple", ["apple"]],
  ["github", ["github"]],
  ["discord", ["discord"]],
  ["steam", ["steam"]],
  ["tiktok", ["tiktok"]],
  ["netflix", ["netflix"]],
  ["spotify", ["spotify"]],
  ["ebay", ["ebay"]],
  ["uber", ["uber", "ubereats"]],
  ["paypal", ["paypal"]],
  ["visa", ["visa"]],
  ["mastercard", ["mastercard"]],
  ["americanexpress", ["americanexpress", "amex"]],
  ["hsbc", ["hsbc", "hsbcuk"]],
  ["barclays", ["barclays", "barclaysuk"]],
  ["chase", ["chase"]],
  ["bankofamerica", ["bankofamerica", "bofa"]],
  ["revolut", ["revolut"]],
  ["wise", ["wise", "transferwise"]],
  ["binance", ["binance"]],
  ["coinbase", ["coinbase"]],
  ["alipay", ["alipay"]],
  ["wechat", ["wechat", "weixin"]],
  ["vodafone", ["vodafone", "vodafoneuk"]],
  ["orange", ["orange"]],
  ["dhl", ["dhl"]],
  ["fedex", ["fedex"]],
  // These five were removed from newer simple-icons releases; the SVGs
  // are vendored from simple-icons 9.21.0 instead.
  ["microsoft", ["microsoft"]],
  ["amazon", ["amazon"]],
  ["tmobile", ["tmobile"]],
  ["linkedin", ["linkedin"]],
  ["openai", ["openai", "chatgpt"]],
  ["chinaunicom", ["10010", "chinaunicom", "unicom"]],
  ["skrill", ["skrill"]],
  ["experian", ["experian"]],
  ["ifast", ["ifast", "ifastgb", "ifastglobalbank"]],
  ["roaminginfo", ["roaminginfo"]],
  ["globe", ["globe", "globetelecom"]],
  ["bunq", ["bunq"]],
  ["yonder", ["yonder"]],
  ["worldremit", ["worldremit"]],
  ["voxi", ["voxi"]],
  ["nala", ["nala"]],
  ["gotyme", ["gotyme", "gotymebank"]],
  ["creditkarma", ["creditkarma"]],
  ["clearscore", ["clearscore", "cscore"]],
];
const SENDER_LOGO_MAP = new Map();
for (const [slug, aliases] of SENDER_LOGOS) {
  for (const alias of aliases) SENDER_LOGO_MAP.set(alias, slug);
}

// Brands whose official asset is a PNG icon rather than an SVG.
const SENDER_LOGO_PNG = new Set(["gotyme", "ifast", "nala", "skrill", "voxi", "yonder"]);

export function senderLogoSlug(from) {
  const normalized = String(from ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!normalized) return null;
  return SENDER_LOGO_MAP.get(normalized) ?? null;
}

// Numeric shortcodes, gateways and urn senders with no brand match get the
// generic SMS icon instead of a guessed logo or the device platform icon.
export function isNumericSenderId(from) {
  const text = String(from ?? "").trim();
  if (!text) return false;
  if (/^urn:/i.test(text)) return true;
  return /^[+\d][\d\s().-]*$/.test(text);
}

export function senderInitials(from) {
  const text = String(from ?? "").trim();
  if (!text) return "";
  const words = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  const compact = text.replace(/[^A-Za-z0-9]/g, "");
  return compact.slice(0, 2).toUpperCase();
}

export function senderTone(from) {
  const text = String(from ?? "");
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return (hash % 6) + 1;
}

function logoImg(src) {
  const img = document.createElement("img");
  img.className = "avatar-logo";
  img.src = src;
  img.alt = "";
  img.width = 22;
  img.height = 22;
  img.loading = "lazy";
  img.decoding = "async";
  return img;
}

function logoFile(slug) {
  return `/logos/${slug}.${SENDER_LOGO_PNG.has(slug) ? "png" : "svg"}`;
}

export function avatarNode(message, devices) {
  const node = document.createElement("div");
  node.className = "avatar";
  node.setAttribute("aria-hidden", "true");
  const from = message?.from_number;
  // A known brand sender id wins over every other avatar treatment.
  const slug = senderLogoSlug(from);
  if (slug) {
    node.classList.add("has-logo");
    node.append(logoImg(logoFile(slug)));
    return node;
  }
  // Internal test messages come from the system itself: use its logo.
  // The full-bleed variant fills the avatar circle exactly like a flag
  // does; the plain app icon is a squircle with transparent corners and
  // would show the disc behind it at the diagonals.
  const normalizedFrom = String(from ?? "").trim().toLowerCase();
  if (normalizedFrom === "insms" || normalizedFrom === "smsinbox") {
    node.classList.add("has-logo-fill");
    const img = logoImg("/logo-fill.png");
    img.className = "avatar-logo-fill";
    node.append(img);
    return node;
  }
  const iso = flagCountryForNumber(from);
  if (iso) {
    const img = document.createElement("img");
    img.className = "avatar-flag";
    img.src = `/flags/${iso}.svg`;
    img.alt = "";
    node.append(img);
    return node;
  }
  // Unrecognized numeric/shortcode/gateway senders share one neutral SMS
  // glyph rather than guessing a brand.
  if (isNumericSenderId(from)) {
    node.innerHTML = `<svg class="avatar-sender-icon" viewBox="0 0 24 24"><use href="/icons.svg#icon-sender-generic"/></svg>`;
    return node;
  }
  // Unknown alphanumeric senders get a tinted initials disc.
  const initials = senderInitials(from);
  if (initials) {
    node.classList.add("avatar-initials");
    node.dataset.tone = String(senderTone(from));
    node.textContent = initials;
    return node;
  }
  // No sender id to work with: fall back to the platform icon of the device
  // that received it.
  const device = devices.find((item) => item.id === message?.device_id);
  const icon = sidebarDeviceIcon(device);
  node.innerHTML = `<svg class="avatar-type-icon" viewBox="0 0 24 24"><use href="/icons.svg#${icon}"/></svg>`;
  return node;
}
