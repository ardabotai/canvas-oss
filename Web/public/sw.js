const CACHE = "nova-offline-v3";
const OFFLINE = "/offline.html";
// Public runtime only. Workspaces stay in local storage; APIs/auth/drafts are never cached.
const ASSETS = [
  OFFLINE,
  "/brand/canvas/fonts/FragmentMono.woff2",
  "/brand/canvas/mark.svg",
  "/offline.js",
  "/renderer/frame.js",
  "/renderer/frame.css",
  "/renderer/tokens.css",
  "/renderer/esbuild.wasm",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then(async (keys) => {
      await Promise.all(
        keys
          .filter((key) => key.startsWith("nova-offline-") && key !== CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    }),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.method === "GET" &&
    url.origin === self.location.origin &&
    ASSETS.includes(url.pathname) &&
    !url.search
  ) {
    event.respondWith(
      caches.match(request).then((hit) => hit || fetch(request)),
    );
    return;
  }
  if (
    request.method !== "GET" ||
    request.mode !== "navigate" ||
    url.origin !== self.location.origin ||
    !["/", "/appliance"].includes(url.pathname)
  )
    return;
  event.respondWith(
    fetch(request)
      .then(async (response) =>
        response.status >= 500
          ? (await caches.match(OFFLINE)) || response
          : response,
      )
      .catch(async () => (await caches.match(OFFLINE)) || Response.error()),
  );
});
