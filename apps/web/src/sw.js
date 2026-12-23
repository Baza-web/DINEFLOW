// Keeps a copy of the app's own files, so the till opens without internet. The build fills in the
// list (vite.config.ts). It never touches requests to the API or the public website pages.
const CACHE = 'dineflow-' + 'VERSION';
const FILES = [/* FILES */];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(['/', ...FILES].map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(all => Promise.all(all.filter(k => k.startsWith('dineflow-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // The page itself comes from the network whenever there is one, so an update is never missed.
  if (url.pathname === '/') e.respondWith(fetch(e.request, { signal: AbortSignal.timeout(5000) }).then(r => (r.ok ? r : Promise.reject(r))).catch(() => caches.match('/').then(r => r ?? Response.error())));
  else if (FILES.includes(url.pathname)) e.respondWith(caches.match(url.pathname).then(r => r ?? fetch(e.request)));
});
