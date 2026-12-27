/* 자동 업데이트 + 오프라인: 인터넷이 되면 늘 새 파일을 받고(받은 것은 캐시에), 안 되면 캐시로 켠다. VERSION 은 빌드 때 커밋 해시로 바뀐다 */
var VERSION = 'smol-395c1d6';
var FILES = ['./', 'index.html', 'smol.js', 'smol.wasm', 'near.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', function (e) { e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); })); })); self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); })); }));
  self.clients.claim();
});
self.addEventListener('fetch', function (e) {
  var u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;     /* 날씨·중계 등 바깥 주소는 그대로 */
  if (u.pathname.endsWith('/version.txt')) return;                            /* 버전 확인은 늘 네트워크 */
  e.respondWith(new Promise(function (ok) {
    var done = false, cached = caches.match(e.request, { ignoreSearch: true });
    var t = setTimeout(function () { cached.then(function (r) { if (!done && r) { done = true; ok(r); } }); }, 3000);   /* 느린 망: 3초 뒤 캐시로 */
    fetch(e.request, { cache: 'no-cache' }).then(function (r) {
      if (r.ok) { var c = r.clone(); caches.open(VERSION).then(function (cc) { cc.put(e.request, c); }); }
      if (!done) { done = true; clearTimeout(t); ok(r); }
    }).catch(function () {
      cached.then(function (r) { if (!done) { done = true; clearTimeout(t); ok(r || Response.error()); } });
    });
  }));
});
