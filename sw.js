const CACHE = '__VERSION__';
const FILES = __FILES__;
// Frühere Adresse der App: verweist auf pdfvance.vercel.app, die alte Fassung bleibt nur für den Start ohne Internet
const MOVED = location.hostname === 'pdf-unterschrift-three.vercel.app';

self.addEventListener('install', e => MOVED || e.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES))));

self.addEventListener('activate', e => MOVED || e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))),
));

const cached = async request => await caches.match(request, { ignoreSearch: true }) ?? fetch(request);

self.addEventListener('fetch', e => e.respondWith(
  MOVED && e.request.mode === 'navigate' ? fetch(e.request).catch(() => cached(e.request)) : cached(e.request),
));
