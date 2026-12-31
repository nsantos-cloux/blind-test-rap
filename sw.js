// Garde la page en mémoire pour qu'elle s'ouvre même avec un mauvais réseau.
// Le réseau passe toujours en premier, donc les mises à jour arrivent tout de suite.
const CACHE = "dix-secondes-2";
const FICHIERS = ["./", "sons.js", "manifest.webmanifest", "icone-192.png", "icone-512.png"];
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(FICHIERS))); });
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(noms => Promise.all(noms.filter(n => n.startsWith("dix-secondes-") && n !== CACHE).map(n => caches.delete(n))))
    .then(() => self.clients.claim())
));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return; // Deezer passe en direct
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copie = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copie))); }
    return r;
  }).catch(async () => (await caches.match(e.request, {ignoreSearch: true})) || Response.error()));
});
