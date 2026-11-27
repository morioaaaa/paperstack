"use strict";

const CACHE_PREFIX = "paperstack:" + self.registration.scope + ":";
const CACHE = CACHE_PREFIX + "local-v1";
const OFFLINE_FILES = [
  "./index.html", "./style.css", "./app.js", "./pdf.js", "./manifest.webmanifest",
  "./vendor/heic-to.js", "./vendor/jakarta-latin.woff2",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/maskable-512.png",
  "./icons/apple-touch-icon.png"
].map(path => new URL(path, self.registration.scope).href);
const ASSETS = new Set(OFFLINE_FILES);

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(OFFLINE_FILES.map(url => new Request(url, { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin) return;
  if (request.mode === "navigate" &&
    (url.pathname === scope.pathname || url.pathname === new URL("./index.html", scope).pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match(OFFLINE_FILES[0])) ?? fetch(request);
    })());
  } else if (ASSETS.has(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match(request)) ?? fetch(request);
    })());
  }
});
