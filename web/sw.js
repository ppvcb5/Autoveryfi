/* Service Worker for fast Mini App reloads & offline shell caching */
const CACHE_NAME = 'av-suite-v1';
const STATIC_EXT_RE = /\.(css|js|png|jpg|jpeg|webp|svg|ico|woff2?)$/i;

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(['/manifest.json']).catch(() => {}))
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    // Never cache API, admin, or live stream responses
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin') || url.pathname.includes('live/stream')) {
        return;
    }

    // Network-first for HTML documents so UI updates show immediately
    if (req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html')) {
        event.respondWith(
            fetch(req)
                .then((res) => {
                    if (res && res.status === 200) {
                        const copy = res.clone();
                        caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
                    }
                    return res;
                })
                .catch(() => caches.match(req))
        );
        return;
    }

    // Stale-while-revalidate for static assets (JS/CSS/images/fonts)
    if (STATIC_EXT_RE.test(url.pathname)) {
        event.respondWith(
            caches.match(req).then((cached) => {
                const netFetch = fetch(req).then((res) => {
                    if (res && res.status === 200) {
                        const copy = res.clone();
                        caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
                    }
                    return res;
                }).catch(() => cached);
                return cached || netFetch;
            })
        );
    }
});
