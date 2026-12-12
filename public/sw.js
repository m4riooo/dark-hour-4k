// __BUILD_HASH__ and __BUILD_ASSETS__ are replaced at build time by
// scripts/inject-sw.mjs. The defaults keep this file valid during `vite dev`.
const CACHE_NAME = 'dark-hour-4k-dev';
const BUILD_ASSETS = [];
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
  './fonts/fonts.css',
  './fonts/anton-400.woff2',
  './fonts/chakra-petch-500.woff2',
  './fonts/chakra-petch-700.woff2',
  './fonts/chakra-petch-700-italic.woff2',
  './fonts/inter-400.woff2',
];

self.addEventListener('install', (event) => {
  // Cache each asset independently so a single failure cannot block the rest.
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          [...CORE_ASSETS, ...BUILD_ASSETS].map((url) => cache.add(url).catch(() => {}))
        )
      )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  const isAppShell =
    event.request.mode === 'navigate' ||
    reqUrl.pathname.endsWith('/') ||
    reqUrl.pathname.endsWith('/index.html') ||
    reqUrl.pathname.endsWith('/manifest.webmanifest');

  event.respondWith(
    fetch(isAppShell ? new Request(event.request, { cache: 'no-store' }) : event.request)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        // Vite emits crossorigin links/scripts, so the browser sends Origin and
        // the server replies with `Vary: Origin`. Precache requests have no
        // Origin, which would make a plain match miss. Everything here is
        // same-origin, so ignoring Vary is safe.
        const cached = await caches.match(event.request, { ignoreVary: true });
        if (cached) return cached;
        if (isAppShell) {
          const shell = await caches.match('./index.html', { ignoreVary: true });
          if (shell) return shell;
        }
        return new Response('', { status: 504, statusText: 'Offline' });
      })
  );
});
