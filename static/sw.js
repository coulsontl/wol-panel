const CACHE_NAME = "wol-panel-v15";
const APP_SHELL = [
  "/",
  "/index.html",
  "/styles.css?v=5",
  "/app.js?v=9",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon-180.png?v=3",
  "/icons/favicon-64.png?v=3",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/")) {
    return;
  }

  if (request.mode === "navigate") {
    // 先返回缓存的页面外壳，网络请求在后台更新缓存，下一次启动即可用上新版本。
    const network = fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          return caches.open(CACHE_NAME)
            .then((cache) => cache.put("/index.html", copy))
            .then(() => response);
        }
        return response;
      })
      .catch(() => caches.match("/index.html"));
    event.waitUntil(network.catch(() => {}));
    event.respondWith(
      caches.match("/index.html")
        .then((cached) => cached || network)
        .then((response) => response || new Response("", { status: 503, statusText: "Offline" }))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            return caches.open(CACHE_NAME)
              .then((cache) => cache.put(request, copy))
              .then(() => response);
          }
          return response;
        })
        .catch(() => cached || new Response("", { status: 504, statusText: "Offline" }));
      return cached || network;
    })
  );
});
