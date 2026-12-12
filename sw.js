/* Offline launch for the home-screen icon.
   The page is network-first, so a push to main shows up on the next
   open; the cached copy is only used when there's no connection.
   Google Fonts are cache-first. Supabase is never touched: data comes
   from the page's own localStorage mirror. */
const CACHE = "pl-shell-v1";
const SHELL = ["./", "./index.html", "./manifest.json", "./apple-touch-icon.png", "./icon-192.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if(req.method !== "GET") return;
  const url = new URL(req.url);

  if(url.origin === self.location.origin){
    e.respondWith(fetch(req).then(res => {
      if(res.ok){ const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match("./"))));
    return;
  }

  if(url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com"){
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if(res.ok || res.type === "opaque"){ const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    })));
  }
});

self.addEventListener("push", e => {
  let d = {};
  try{ d = e.data ? e.data.json() : {}; }catch{}
  e.waitUntil(self.registration.showNotification(d.title || "Predictions",
    { body: d.body || "", tag: d.tag || "pl", renotify: true, icon: "icon-192.png" }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const scope = new URL(self.registration.scope);
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
    const c = cs.find(w => new URL(w.url).pathname.startsWith(scope.pathname));
    if(c){ c.postMessage({ plPredict: true }); return c.focus(); }
    return self.clients.openWindow(scope.href);
  }));
});
