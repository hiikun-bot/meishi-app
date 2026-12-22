/* eslint-env serviceworker */
// ご縁帳の Service Worker（アプリの部品をスマホの中に控えておく係）。
//   ・アプリ自身の HTML / JS / CSS … まずネットから取り、取れなければ控えを使う（常に新しい版が優先）
//   ・vendor/（OpenCV など、めったに変わらない大きな部品）… 控えがあればそれを使う
//   ・supabase.co への通信（ログイン・データ・画像）… いっさい手を出さない
// 版を上げるとき: CACHE_VERSION と config.js の APP_VERSION を一緒に上げる。

const CACHE_VERSION = 'v0.1.31';
const CACHE_NAME = 'meishi-' + CACHE_VERSION;

// 最初に控えておく部品（相対パス。https://…/meishi-app/ のような下の階層でも動く）
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'config.js',
  'css/app.css',
  'js/app.js',
  'js/util.js',
  'js/db.js',
  'js/queue.js',
  'js/pair.js',
  'js/dup.js',
  'js/crop.js',
  'js/enhance.js',
  'js/scan.js',
  'js/scan-worker.js',
  'js/camera.js',
  'js/ui-crop.js',
  'js/ui-scanfx.js',
  'js/voice.js',
  'js/ui-login.js',
  'js/ui-home.js',
  'js/ui-capture.js',
  'js/ui-person.js',
  'js/ui-list.js',
  'js/ui-settings.js',
  'vendor/supabase-2.120.0.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];
// vendor/opencv.js（約10MB）は最初には取らない。「撮る」画面を初めて開いたときに控える。

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // 1つ取れなくても全体を失敗にしない（電波が悪いときの初回でも動くように）
    await Promise.all(SHELL.map(async (path) => {
      try {
        const res = await fetch(path, { cache: 'no-cache' });
        if (res.ok) await cache.put(path, res);
      } catch (e) { /* 次に開いたときに控え直す */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('meishi-') && n !== CACHE_NAME).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

const scopePath = new URL(self.registration.scope).pathname;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // サーバー（Supabase）とのやり取りには手を出さない
  if (url.hostname === 'supabase.co' || url.hostname.endsWith('.supabase.co')) return;
  // よその場所・このアプリのフォルダの外も対象外
  if (url.origin !== self.location.origin || !url.pathname.startsWith(scopePath)) return;
  if (req.headers.has('range')) return;

  const rel = url.pathname.slice(scopePath.length);
  if (rel.startsWith('vendor/')) event.respondWith(cacheFirst(req));
  else event.respondWith(networkFirst(req));
});

/** 控えがあればそれを返す。無ければネットから取って控える */
async function cacheFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone()).catch(() => {});
  return res;
}

/** まずネットから取る（取れたら控えも新しくする）。取れなければ控えを返す */
async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    // ブラウザ自身の古い控えを使わず、毎回サーバーに「変わっていないか」を確かめる
    const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
    if (res.ok) cache.put(req.url.split('#')[0].split('?')[0], res.clone()).catch(() => {});
    return res;
  } catch (e) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const page = (await cache.match('index.html')) || (await cache.match('./'));
      if (page) return page;
    }
    throw e;
  }
}
