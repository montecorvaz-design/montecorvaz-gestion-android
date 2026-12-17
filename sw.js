const cache = "montecorvaz-movil-15";
const shell = ["./", "./mobile.js", "./mobile.css", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png"];
self.addEventListener("install", event => event.waitUntil(caches.open(cache).then(store => store.addAll(shell))));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith("montecorvaz-movil-") && name !== cache) await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || !shell.some(path => new URL(path, self.registration.scope).href === request.url)) return;
  event.respondWith(caches.open(cache).then(async store => (await store.match(request)) || fetch(request)));
});
