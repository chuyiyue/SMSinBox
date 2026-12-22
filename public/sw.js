// Shell cache. Bump the version when the precache list changes so activate
// drops the previous cache. Fetches are network-first (see below), so this
// cache is an offline fallback, never a source of stale code after a deploy.
const CACHE = "smsinbox-shell-v7";

const PRECACHE = [
  "/style.css",
  "/css/base.css",
  "/css/components.css",
  "/css/pages.css",
  "/css/shell.css",
  "/css/tokens.css",
  "/api-client.js",
  "/api-mcp.js",
  "/common.js",
  "/device-detail.js",
  "/device-panel.js",
  "/device-store.js",
  "/devices.js",
  "/i18n.js",
  "/inbox.js",
  "/inbox-avatars.js",
  "/inbox-core.js",
  "/inbox-detail.js",
  "/inbox-sources.js",
  "/link-host.js",
  "/login.js",
  "/notify.js",
  "/plugin-config-panels.js",
  "/plugin-config-panels-gv.js",
  "/plugin-config-panels-sms.js",
  "/plugin-nav.js",
  "/plugin-page.js",
  "/plugin-panels-shared.js",
  "/plugins.js",
  "/pwa.js",
  "/registry.js",
  "/shell.js",
  "/sidebar-boot.js",
  "/theme-boot.js",
  "/totp-settings.js",
  "/ui.js",
  "/users.js",
  "/vendor/qrcode.mjs",
  "/logo-light.svg",
  "/logo-dark.svg",
  "/logo-fill.png",
  "/favicon.ico",
  "/favicon.svg",
  "/favicon-32.png",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icons.svg",
  "/manifest.json",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // /api/ always goes to the network and is never written to the cache.
  if (url.pathname.startsWith("/api/")) return;

  // Don't pin the worker script itself; the browser updates it by byte check.
  if (url.pathname === "/sw.js") return;

  // Network-first for navigations and static assets alike: a deploy takes
  // effect on the next load instead of lagging behind a stale cache. The
  // cache only answers when the network fails (offline).
  event.respondWith(networkFirst(request));
});

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    await storeIfOk(request, response);
    return response;
  } catch (error) {
    const cached = await caches.match(request);
    if (cached) return cached;
    throw error;
  }
}

async function storeIfOk(request, response) {
  // Redirected responses cannot be stored; ignore the write rather than
  // failing the request that produced them.
  if (!response || !response.ok || response.type !== "basic" || response.redirected) return;
  try {
    const cache = await caches.open(CACHE);
    await cache.put(request, response.clone());
  } catch {
    // A failed cache write must not fail the page.
  }
}
