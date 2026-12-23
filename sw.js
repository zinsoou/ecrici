/* Offline cache. Bump VERSION whenever you upload a new index.html. */
const VERSION = "ecrici-v327";
const FILES = ["./", "index.html", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "config.js", "hosted.js", "privacy.html", "terms.html", "qr.js"];
self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(FILES.map(f => c.add(new Request(f,{cache:'reload'})).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.startsWith("/rest/") || url.pathname.startsWith("/auth/") || url.hostname.endsWith("supabase.co")) return;   // never cache account data
  if (url.pathname.endsWith("admin.html") || url.pathname.endsWith("shop.html") || url.pathname.startsWith("/s/") || url.pathname.endsWith("market.html")) return;
  if (url.origin !== location.origin) {           // fonts: try network, fall back to cache
    e.respondWith(fetch(req).then(r => { const cp = r.clone(); caches.open(VERSION).then(c => c.put(req, cp)); return r; }).catch(() => caches.match(req)));
    return;
  }
  e.respondWith(fetch(req,{cache:'no-cache'}).then(r => { const cp = r.clone(); caches.open(VERSION).then(c => c.put(req, cp)); return r; })
    .catch(() => caches.match(req).then(m => m || caches.match("index.html"))));
});

self.addEventListener("push", e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (_) {}
  e.waitUntil(self.registration.showNotification(d.title || "Ecrici", { body: d.body || "", icon: "icon-192.png", badge: "icon-192.png", tag: d.tag || "ecrici-order", renotify: true, vibrate: [250, 120, 250, 120, 400], requireInteraction: !d.tag, silent: false, data: { url: d.url || "/" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const goto = (e.notification.data && e.notification.data.url) || "/";
  if (/[?&]pay=1/.test(goto)) {   // renewal reminder: open the pay screen
    e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async cs => {
      for (const c of cs) { try { await c.focus(); if (c.navigate) { await c.navigate("/?pay=1"); return; } } catch (_) {} }
      return self.clients.openWindow("/?pay=1");
    }));
    return;
  }
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
    const isApp = c => { try { const p = new URL(c.url).pathname; return p === "/" || p === "/index.html"; } catch (_) { return false; } };
    const m = /[?&]led=([^&]+)/.exec(goto); const led = m ? decodeURIComponent(m[1]) : "";
    for (const c of cs) { if (isApp(c) && "focus" in c) { try { c.postMessage({ t: "order", led }); } catch (_) {} return c.focus(); } }
    return self.clients.openWindow("/?o=1" + (led ? "&led=" + encodeURIComponent(led) : ""));
  }));
});
