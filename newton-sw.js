/* newton-sw.js — the board's offline start (Department settlement,
   fault 5, 30 Dec 2026).
   The live board could not open or reload without a connection.
   This worker caches the app shell on the first online visit:
   - the shell itself (index.html, version.json) is NETWORK-FIRST,
     so a publish lands the moment Steed is online, and the cached
     copy answers when the tether is down — the board opens
     offline, and the feed's own NO CONNECTION state says the rest;
   - other same-origin files (car data, styles, packs' shell
     files) are CACHE-FIRST with a network fill;
   - the Byways pack's own tiles are NOT handled here: the pack
     worker owns them through IndexedDB, and two caches for one
     road would only argue. Cross-origin traffic (tiles, weather,
     feed) is never intercepted. */
var CACHE = 'newton-shell-v77';
self.addEventListener('install', function (e) { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  var u;
  try { u = new URL(e.request.url); } catch (err) { return; }
  if (u.origin !== self.location.origin) return;
  if (u.pathname.indexOf('/byways/') >= 0) return;
  var shell = /\/$/.test(u.pathname) ||
    u.pathname.endsWith('/index.html') ||
    u.pathname.endsWith('/version.json');
  if (shell) {
    e.respondWith(
      fetch(e.request).then(function (r) {
        var c = r.clone();
        caches.open(CACHE).then(function (x) { x.put(e.request, c); });
        return r;
      }).catch(function () {
        return caches.match(e.request, { ignoreSearch: true });
      })
    );
  } else {
    e.respondWith(
      caches.match(e.request, { ignoreSearch: true }).then(function (m) {
        return m || fetch(e.request).then(function (r) {
          var c = r.clone();
          caches.open(CACHE).then(function (x) { x.put(e.request, c); });
          return r;
        });
      })
    );
  }
});
