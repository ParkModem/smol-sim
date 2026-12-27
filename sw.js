/* 오프라인 캐시: 한 번 열면 인터넷 없이도 켜진다. VERSION 은 빌드 때 바뀐다 */
var VERSION = 'smol-9ea4859-1798339561';
var FILES = ['./', 'index.html', 'smol.js', 'smol.wasm', 'near.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', function (e) { e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(FILES); })); self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); })); }));
  self.clients.claim();
});
self.addEventListener('fetch', function (e) {
  if (new URL(e.request.url).origin !== location.origin) return;      /* 날씨 등 바깥 주소는 그대로 */
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(function (r) { return r || fetch(e.request); }));
});
