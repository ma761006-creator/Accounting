// 家庭單手記帳 PWA：把網頁存在手機上，沒網路也能開啟記帳。
// 只快取本站的網頁檔案；同步到試算表（POST 到 script.google.com）一律走網路，不會被快取。
// 更新網頁後把 VERSION 加一，手機下次開啟就會換成新版。
const VERSION = 'v11';
const CACHE = 'family-ledger-' + VERSION;
const SHELL = [
  './',
  './index.html',
  './classic.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('family-ledger-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // 只處理本站的 GET；試算表同步與其他網站照常連網
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // 網頁本身：先連網拿最新版，沒網路才用手機上的版本
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          // 轉盤版（index）和經典版（classic）各自快取
          const key = url.pathname.endsWith('classic.html') ? './classic.html' : './index.html';
          caches.open(CACHE).then((cache) => cache.put(key, copy));
          return res;
        })
        .catch(() => caches.match(url.pathname.endsWith('classic.html') ? './classic.html' : './index.html'))
    );
    return;
  }

  // 圖示、manifest：先用手機上的，沒有再連網
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
