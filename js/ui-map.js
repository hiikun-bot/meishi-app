// マップ（BNI アプリの関係性マップ）。マップそのものは Mac の中で動いていて、ここでは、その画面を枠の中に映すだけ。
// マップの中身（BNI の人・親和性など）は、このアプリのデータベースにも、公開している場所にも置かない。
// 住所は本人の settings.data の map_url にだけ入れる（このファイルは公開されるので、住所を書かない）。

import * as db from './db.js';
import { html, setHtml, $, store } from './util.js';

/** この端末の控え（開いてすぐ、下のメニューに「マップ」を出せるように） */
const MAP_URL_KEY = 'meishi.mapUrl';
const PROBE_MS = 8000; // 返事を待つ長さ

/** 使ってよい住所だけを返す（https だけ。手元のテスト用に 127.0.0.1 と localhost は http も可）。だめなら '' */
export function cleanMapUrl(v) {
  try {
    const u = new URL(String(v || '').trim());
    const local = ['127.0.0.1', 'localhost'].includes(u.hostname);
    return u.protocol === 'https:' || (local && u.protocol === 'http:') ? u.href : '';
  } catch (e) {
    return '';
  }
}

export const mapUrl = () => cleanMapUrl(store.get(MAP_URL_KEY, ''));
export const forgetMapUrl = () => store.del(MAP_URL_KEY);

/** サーバーの設定から、マップの住所を読み直す。変わっていたら true */
export async function syncMapUrl() {
  const before = mapUrl();
  const now = cleanMapUrl((await db.getSettings()).map_url);
  if (now) store.set(MAP_URL_KEY, now);
  else forgetMapUrl();
  return before !== now;
}

/**
 * パソコンの Chrome は、Mac の中の画面を開く前に「許可しますか」と聞く（iPhone の Safari には無い）。
 * 返り値: 'prompt'＝これから聞かれる／'denied'＝断ってある／''＝聞かれない
 */
async function askState() {
  try {
    const s = await navigator.permissions.query({ name: 'local-network-access' });
    return s.state === 'granted' ? '' : s.state;
  } catch (e) {
    return '';
  }
}

/** Mac まで届くか（中身は読めないが、返事があるかどうかだけ分かる） */
async function reachable(url, ms) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  try {
    await fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: stop.signal });
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function mountMap(root) {
  let alive = true;
  const url = mapUrl();
  setHtml(root, html`<div class="map-page"></div>`);
  const box = $('.map-page', root);

  async function open() {
    setHtml(box, html`<p class="map-wait" role="status">マップを開いています…</p>`);
    const ask = await askState();
    if (!alive) return;
    if (ask === 'prompt') setHtml(box, html`<p class="map-wait" role="status">ブラウザに「許可」を聞かれたら、許可してください…</p>`);
    const ok = await reachable(url, ask === 'prompt' ? 60000 : PROBE_MS); // 聞かれているあいだは、長めに待つ
    if (!alive) return;
    if (ok) {
      setHtml(box, html`<iframe class="map-frame" src="${url}" title="関係性マップ" referrerpolicy="no-referrer" allow="local-network-access; local-network; loopback-network"></iframe>`);
      return;
    }
    setHtml(box, html`
      <div class="page">
        <section class="panel">
          <h1 class="page-title">マップにつながりませんでした</h1>
          <p>マップは Mac の中で動いています。次のことを確かめてください。</p>
          <ol class="map-check">
            <li>Mac の電源が入っていて、スリープしていない</li>
            <li>このスマホの Tailscale が「接続中」になっている</li>
            ${ask ? html`<li>パソコンの Chrome では、住所の左のマークを押して「ローカル ネットワークへのアクセス」を許可する</li>` : ''}
          </ol>
          <button type="button" class="btn btn-big btn-primary" data-act="map-retry">もう一度開く</button>
          <a class="btn btn-big" href="${url}" target="_blank" rel="noopener noreferrer">ブラウザで開く</a>
        </section>
      </div>`);
  }

  box.addEventListener('click', (e) => { if (e.target.closest('[data-act="map-retry"]')) open(); });
  open();
  return () => { alive = false; };
}
