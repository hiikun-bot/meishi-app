/* eslint-env serviceworker */
// ご縁帳の Service Worker（アプリの部品をスマホの中に控えておく係）。
//
// 版 0.1.34 から「控えが先」にした（それまでは「ネットが先」で、開くたびに部品を27回サーバーへ確かめに行っていた。
// 電波の弱い会場では、そのぶん開くのが遅かった）。
//   ・アプリ自身の HTML / JS / CSS … この版の控えから、すぐ返す（ネットを待たない）。
//       新しい版は、裏でぜんぶ取りそろえてから、まとめて切り替える（古い部品と新しい部品を混ぜない）。
//       切り替える合図は、画面（js/app.js）から届く。届かなければ、アプリを閉じて次に開いたときに切り替わる。
//   ・vendor/（OpenCV など、めったに変わらない大きな部品）と icons/ … 版をまたいで控えを持ち続ける。
//       （それまでは、版を上げるたびに控えを消していたので、OpenCV 約10MB を毎回取り直していた）
//   ・supabase.co への通信（ログイン・データ・画像）… いっさい手を出さない
//   ・手元の確認用（http://127.0.0.1:…）… 今までどおり「ネットが先」。直したものが、読み込み直すだけで出るように。
//       「控えが先」の動きを手元で確かめるときは、http://localhost:… で開く（tests/sw-test.mjs）。
// 版を上げるとき: CACHE_VERSION と config.js の APP_VERSION を一緒に上げる。新しい JS は SHELL にも足す。

const CACHE_VERSION = 'v0.1.50';
const CACHE_NAME = 'meishi-' + CACHE_VERSION;
// 版をまたいで持ち続ける控え。中のファイルを入れ替えるときは、ファイル名を変えるか、この数字を上げる。
const KEEP_CACHE = 'meishi-keep-1';

// この版の部品（相対パス。https://…/meishi-app/ のような下の階層でも動く）。1つでも取れなければ、この版には切り替えない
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
  'js/finger.js',
  'js/focus.js',
  'js/scan.js',
  'js/scan-worker.js',
  'js/camera.js',
  'js/ui-crop.js',
  'js/ui-scanfx.js',
  'js/voice.js',
  'js/voice-cmd.js',
  'js/ui-login.js',
  'js/ui-home.js',
  'js/ui-capture.js',
  'js/ui-person.js',
  'js/ui-list.js',
  'js/ui-settings.js',
  'js/ui-map.js',
];
// 持ち続ける控えのうち、アプリを始めるのに要るもの（無ければ、最初に取っておく）
const KEEP_FIRST = ['vendor/supabase-2.120.0.js'];
// vendor/opencv.js（約10MB）は最初には取らない。「撮る」画面を初めて開いたときに控える。

const DEV = self.location.hostname === '127.0.0.1'; // 手元の確認用。今までどおり「ネットが先」
const scopePath = new URL(self.registration.scope).pathname;
const isKeep = (rel) => rel.startsWith('vendor/') || rel.startsWith('icons/');
const plain = (url) => url.split('#')[0].split('?')[0];

/** 前の版の控えにある vendor/・icons/ を、持ち続ける控えへ移す（OpenCV を取り直さなくて済むように） */
async function carryOver() {
  const keep = await caches.open(KEEP_CACHE);
  for (const name of await caches.keys()) {
    if (!name.startsWith('meishi-v')) continue;
    const old = await caches.open(name);
    for (const req of await old.keys()) {
      const url = new URL(req.url);
      if (url.origin !== self.location.origin || !url.pathname.startsWith(scopePath)) continue;
      if (!isKeep(url.pathname.slice(scopePath.length))) continue;
      if (await keep.match(plain(req.url))) continue;
      const res = await old.match(req);
      if (res && res.ok) await keep.put(plain(req.url), res);
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (DEV) {
      // 手元の確認用: 1つ取れなくても続けて、すぐ切り替える（今までどおり）
      await Promise.all([...SHELL, ...KEEP_FIRST].map(async (path) => {
        try {
          const res = await fetch(path, { cache: 'no-cache' });
          if (res.ok) await (isKeep(path) ? await caches.open(KEEP_CACHE) : cache).put(path, res);
        } catch (e) { /* 次に開いたときに控え直す */ }
      }));
      await self.skipWaiting();
      return;
    }
    try { await carryOver(); } catch (e) { /* 移せなくても、要るときに取り直すだけ */ }
    // この版の部品を、ぜんぶ取りそろえる。住所に版を付けて、途中の置き場（CDN）の古い写しをつかまないようにする
    await Promise.all(SHELL.map(async (path) => {
      const res = await fetch(path + '?v=' + encodeURIComponent(CACHE_VERSION), { cache: 'no-cache' });
      if (!res.ok) throw new Error(`${path} を取れませんでした（${res.status}）`);
      await cache.put(path, res);
    }));
    // 取りそろえた部品が、本当にこの版のものかを確かめる（ちがえば、この版には切り替えない。次に開いたときにやり直す）
    const conf = await cache.match('config.js');
    const text = conf ? await conf.text() : '';
    if (!text.includes(`'${CACHE_VERSION.slice(1)}`)) throw new Error('config.js の版が sw.js と合いません');
    const keep = await caches.open(KEEP_CACHE);
    await Promise.all(KEEP_FIRST.map(async (path) => {
      if (await keep.match(path)) return;
      const res = await fetch(path, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`${path} を取れませんでした（${res.status}）`);
      await keep.put(path, res);
    }));
    // ここでは切り替えない。前の版が動いているあいだは待って、画面からの合図（skip-waiting）か、アプリを閉じたあとに切り替わる。
    // 初めて入れるときは、待つ相手がいないので、そのまま動きはじめる。
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((n) => n.startsWith('meishi-') && n !== CACHE_NAME && n !== KEEP_CACHE)
      .map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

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
  if (rel === 'sw.js') return; // 自分自身は、いつもネットから（新しい版に気づくため）
  if (isKeep(rel)) event.respondWith(keepFirst(req));
  else if (DEV) event.respondWith(networkFirst(req));
  else event.respondWith(shellFirst(req));
});

/** 持ち続ける控えがあればそれを返す。無ければネットから取って控える */
async function keepFirst(req) {
  const cache = await caches.open(KEEP_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(plain(req.url), res.clone()).catch(() => {});
  return res;
}

/** この版の控えから返す（ネットを待たない）。控えに無いものだけ、ネットから取る */
async function shellFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  // SHELL に無いもの（確認用の見本データ js/mock.js など）や、スマホが控えを消してしまったとき。ネットから取る（控えない）
  return fetch(req);
}

/** 手元の確認用: まずネットから取る（取れたら控えも新しくする）。取れなければ控えを返す */
async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    // ブラウザ自身の古い控えを使わず、毎回サーバーに「変わっていないか」を確かめる
    const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
    if (res.ok) cache.put(plain(req.url), res.clone()).catch(() => {});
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
