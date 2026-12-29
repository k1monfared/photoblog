/* Service worker: keeps the app itself usable offline, and receives photos
 * shared from other apps (Android share sheet) once the app is installed. */
const SHELL = 'photoblog-shell-v2';
const MEDIA = 'photoblog-media-v1';
const SHELL_FILES = ['/', '/github.js', '/app.js', '/app.css', '/manifest.webmanifest', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((k) => k !== SHELL && k !== MEDIA).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function putShared(files) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('photoblog-app', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'seq', autoIncrement: true });
      if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
    };
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const t = r.result.transaction('kv', 'readwrite');
      t.objectStore('kv').put(files.map((f) => ({ blob: f, name: f.name, type: f.type })), 'shared');
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
    };
  });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  if (e.request.method === 'POST' && url.pathname === '/share-target') {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const files = form.getAll('photos').filter((f) => f && f.size);
      await putShared(files);
      return Response.redirect('/#/new?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/photoblog')) return; // always live

  if (url.pathname.startsWith('/media/')) {
    // photos: from the phone's cache first, they never change under the same name
    e.respondWith(caches.open(MEDIA).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  // the app itself: network first so updates show, cache when offline
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) caches.open(SHELL).then((c) => c.put(url.pathname === '/index.html' ? '/' : e.request, res.clone()));
    return res;
  }).catch(() => caches.match(e.request).then((hit) => hit || caches.match('/'))));
});
