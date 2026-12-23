'use strict';

// The site as a phone app (PWA, phase 1a): it opens from the home screen and
// still shows the last results it saw when there is no signal at the finish.
//
// Network first, always: with a connection everything comes from the server
// exactly as before (live results never stall on an old copy, a deploy is
// picked up on the next load). The copies kept here are used only when the
// network fails, and an API answer served from them says when it was saved
// (X-VGS-Saved-At), so the page can show "no connection, saved at 09:14".
//
// Registered from app.js with a relative URL, so its scope is the site's own
// prefix (/veloscorer/ or /veloscorer-staging/): the two never share a cache.

const VERSION = 'v1';
const SHELL = `vgs-shell-${VERSION}`;
const DATA = `vgs-data-${VERSION}`;
const MAX_DATA = 80;        // saved API answers; the oldest go first
const NET_TIMEOUT_MS = 6000; // a stalled connection at a start line counts as none

// The app shell: enough to open any page with no signal.
const SHELL_FILES = [
  './', 'index.html', 'app.js', 'i18n.js', 'video.js', 'mybib.js', 'styles.css',
  'vendor/qrcode.js', 'manifest.webmanifest', 'icon.svg', 'icon-512.png', 'velogrip-logo.png',
  'fonts/rubik-hebrew-400.woff2', 'fonts/rubik-hebrew-500.woff2', 'fonts/rubik-hebrew-600.woff2', 'fonts/rubik-hebrew-700.woff2',
  'fonts/rubik-latin-400.woff2', 'fonts/rubik-latin-500.woff2', 'fonts/rubik-latin-600.woff2', 'fonts/rubik-latin-700.woff2',
];

self.addEventListener('install', (event) => {
  // One by one, so one missing file cannot fail the whole install.
  event.waitUntil(caches.open(SHELL).then((c) => Promise.all(
    SHELL_FILES.map((f) => c.add(new Request(f, { cache: 'reload' })).catch(() => null))
  )).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('vgs-') && k !== SHELL && k !== DATA).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// The page asks for the saved data to go (signing out).
self.addEventListener('message', (event) => {
  if (event.data === 'vgs-clear-data') event.waitUntil(caches.delete(DATA));
});

function fromNetwork(request) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), NET_TIMEOUT_MS);
    fetch(request).then((res) => { clearTimeout(timer); resolve(res); }, (err) => { clearTimeout(timer); reject(err); });
  });
}

// API answers worth keeping: plain reads of pages. Not live streams, not
// downloads (PDF / CSV / Excel), not sign-in, nothing but GET.
function keepable(url) {
  if (!url.pathname.includes('/api/')) return false;
  if (/\/stream$|\/auth\/|\/health$/.test(url.pathname)) return false;
  if (/\.(xlsx|csv|pdf)$/.test(url.pathname)) return false;
  const fmt = url.searchParams.get('format');
  return !fmt || fmt === 'json';
}

async function saveData(request, response) {
  const cache = await caches.open(DATA);
  const headers = new Headers(response.headers);
  headers.set('X-VGS-Saved-At', new Date().toISOString());
  const body = await response.blob();
  await cache.put(request, new Response(body, { status: response.status, statusText: response.statusText, headers }));
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_DATA))) await cache.delete(k);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;
  if (req.headers.get('accept') === 'text/event-stream') return;

  if (url.pathname.includes('/api/')) {
    if (!keepable(url)) return; // straight to the network, as before
    // Keyed without the token: a saved answer belongs to this device's viewer.
    const key = new Request(url.href);
    event.respondWith(fromNetwork(req).then((res) => {
      if (res.ok) event.waitUntil(saveData(key, res.clone()));
      return res;
    }).catch(async () => {
      const saved = await caches.match(key, { cacheName: DATA });
      if (saved) return saved;
      return new Response(JSON.stringify({ error: 'offline', offline: true }), {
        status: 503, headers: { 'Content-Type': 'application/json', 'X-VGS-Offline': '1' },
      });
    }));
    return;
  }

  // The page itself and its files: fresh from the server, the saved copy
  // (kept up to date by every successful load) when there is no network.
  const navigation = req.mode === 'navigate';
  event.respondWith(fromNetwork(req).then((res) => {
    if (res.ok && (navigation || SHELL_FILES.some((f) => url.pathname.endsWith('/' + f)))) {
      const copy = res.clone();
      event.waitUntil(caches.open(SHELL).then((c) => c.put(navigation ? './' : req, copy)));
    }
    return res;
  }).catch(async () => {
    const shell = await caches.open(SHELL);
    return (await shell.match(navigation ? './' : req, { ignoreSearch: true }))
      || (navigation ? shell.match('index.html') : undefined)
      || Response.error();
  }));
});

// ---- results notifications ("My number", phase 1b) ----
// The server sends {title, body, url, tag}: one per followed number when a
// league race's results go up. Tapping it opens that race's report.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'VeloGrip', {
    body: data.body || '',
    tag: data.tag || undefined,
    icon: 'icon-512.png',
    data: { url: data.url || './' },
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || './', self.registration.scope).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if (c.url.startsWith(self.registration.scope) && 'focus' in c) {
        await c.focus();
        if ('navigate' in c) return c.navigate(url);
        return undefined;
      }
    }
    return self.clients.openWindow(url);
  })());
});
