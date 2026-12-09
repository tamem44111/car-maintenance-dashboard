const CACHE = 'autocare-v51';
const ASSETS = ['./', './index.html', './i18n.js', './photos.js', './storage.js', './recommendations.js', './features.js',
    './next/next.css', './next/next.js', './next/forms.js', './manifest.json', './icon-192.png', './icon-512.png',
    // two addresses the app once lived at; each only sends the phone back to ./
    './classic.html', './next/'];

self.addEventListener('install', e => {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
    self.skipWaiting();
});

self.addEventListener('activate', e => {
    e.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

// The typefaces come from Google Fonts, which is cross-origin, so the same-origin
// test below skipped them and they were never cached. Offline — a highway with no
// signal, which is this car's normal condition — the app silently lost its
// typeface and fell back to system fonts. They are cacheable: Google serves them
// with CORS.
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

// How long a weak signal gets before the app opens from its own copy. Plain
// network-first waited for the request to fail, and on a highway with one bar of
// signal that can take the better part of a minute of blank screen.
const NETWORK_TIMEOUT_MS = 2500;

// Network-first: deploys show up immediately when online; cache keeps the app working
// offline and on a connection too slow to wait for.
//
// An error page is not an answer. GitHub Pages can return 503 while a deploy is in
// progress, and that page used to be handed to the app as its stylesheet: the phone
// drew everything as plain text with huge icons, and an installed app stays in memory
// looking like that. So a failed response is treated like no signal: the saved copy
// is used. And only opening the app itself may fall back to the app's page, never a
// stylesheet or a script, which cannot be made of HTML.
const saved = req => caches.match(req, { ignoreVary: true })
    // a retry carries ?r=… so it gets past every cache; offline, the copy it retries is the answer
    .then(r => r || (new URL(req.url).origin === location.origin ? caches.match(req, { ignoreVary: true, ignoreSearch: true }) : undefined));

self.addEventListener('fetch', e => {
    if (e.request.method !== 'GET') return;
    const u = new URL(e.request.url);
    const own = u.origin === location.origin;
    const network = fetch(e.request).then(res => {
        // A copy is kept of the app's own files and the fonts, under their plain address
        if (res.ok && ((own && !u.search) || FONT_HOSTS.includes(u.hostname))) {
            const copy = res.clone();
            caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        if (!res.ok && own) throw Object.assign(new Error('HTTP ' + res.status), { res });
        return res;
    });
    // Let a slow response finish and refresh the cache even after the timeout won
    e.waitUntil(network.catch(() => {}));
    e.respondWith(new Promise(resolve => {
        const timer = setTimeout(() => {
            saved(e.request).then(r => { if (r) resolve(r); });  // nothing cached: keep waiting
        }, NETWORK_TIMEOUT_MS);
        network
            .then(res => { clearTimeout(timer); resolve(res); })
            .catch(err => {
                clearTimeout(timer);
                saved(e.request)
                    .then(r => r || (e.request.mode === 'navigate' ? caches.match('./index.html', { ignoreVary: true }) : undefined))
                    .then(r => resolve(r || (err && err.res) || Response.error()));
            });
    }));
});

// Push notifications
self.addEventListener('push', e => {
    const data = e.data ? e.data.json() : { title: 'AutoCare', body: 'You have a maintenance reminder!' };
    e.waitUntil(self.registration.showNotification(data.title, { body: data.body, icon: './icon-192.png', badge: './icon-192.png' }));
});
