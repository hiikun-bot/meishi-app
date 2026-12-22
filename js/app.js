// アプリの入口。ログイン状態を見て、出す画面を決める。
//   ログイン前            → ログイン
//   役割が owner でない   → 「利用の承認待ちです」だけ（データの読み書きは一切しない）
//   owner                 → ホーム／撮る／一覧／設定／人（下のタブで行き来）

import * as db from './db.js';
import * as queue from './queue.js';
import { closeCamera } from './camera.js';
import { $, $$, html, setHtml, toast, jaError } from './util.js';
import { mountLogin, mountPending, mountProfileError, mountNewPassword, recoveryPending, markRecovery } from './ui-login.js';
import { mountHome } from './ui-home.js';
import { mountCapture } from './ui-capture.js';
import { mountPerson } from './ui-person.js';
import { mountList } from './ui-list.js';
import { mountSettings } from './ui-settings.js';

const state = {
  user: null,          // ログイン中の人（{ id, email }）
  role: null,          // 'owner' | 'member' | null
  profileError: null,  // 役割を確かめられなかったときの文
  ready: false,
  notice: null,        // ログイン画面に1回だけ出すお知らせ（確認メールのリンクが期限切れ、など）
};

let unmount = null;
let chain = Promise.resolve(); // ログイン状態の切り替えを1つずつ順番に処理する

const app = () => document.getElementById('app');
const tabbar = () => document.getElementById('tabbar');

const ctx = {
  get user() { return state.user; },
  navigate(hash) {
    if (location.hash === hash) render();
    else location.hash = hash;
  },
  async logout() {
    closeCamera(); // 休ませているカメラがあれば、ここで本当に止める
    await db.signOut();
    // signOut の知らせが届かない場合に備えて、こちらでも切り替える
    chain = chain.then(() => applySession(null));
  },
  recheck() {
    chain = chain.then(() => loadRole());
  },
  /** 新しいパスワードを決め終わった（ふつうの画面へ進む） */
  recoveryDone() {
    markRecovery(false);
    render();
  },
  /** ログイン画面に出すお知らせを受け取る（1回きり） */
  takeNotice() {
    const n = state.notice;
    state.notice = null;
    return n;
  },
};

/** パスワードを決め直すメールのリンクから戻ってきたか（住所の # に、決め直し用のログイン情報が付いている） */
function cameFromRecoveryLink() {
  try {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    return params.get('type') === 'recovery' && !!params.get('access_token');
  } catch (e) {
    return false;
  }
}

/** メール（登録の確認・パスワードの決め直し）のリンクから戻ってきたとき、失敗の理由が付いていれば読み取る */
function readLinkError() {
  try {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    const query = new URLSearchParams(location.search);
    const code = params.get('error_code') || query.get('error_code') || '';
    const desc = params.get('error_description') || query.get('error_description') || '';
    if (!code && !desc) return null;
    if (/expired|invalid/i.test(code + ' ' + desc)) {
      return 'メールのリンクは、期限が切れているか、すでに使われています。パスワードを決め直す途中なら、もう一度「パスワードを忘れたとき」からメールを送ってください。登録の途中なら、「新規登録」からやり直してください';
    }
    return 'メールのリンクを確かめられませんでした：' + desc.replace(/\+/g, ' ');
  } catch (e) {
    return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 今の場所（#/home など）を読む */
export function parseHash(hash = location.hash) {
  const parts = String(hash || '').replace(/^#\/?/, '').split('/').filter(Boolean);
  const name = parts[0] || 'home';
  if (name === 'person' && parts[1]) return { name: 'person', id: decodeURIComponent(parts[1]) };
  if (name === 'capture') {
    // #/capture/<名刺の番号> … 送信ずみの名刺に、あとから写真を足す
    const cardId = parts[1] ? decodeURIComponent(parts[1]) : '';
    return UUID_RE.test(cardId) ? { name: 'capture', cardId } : { name: 'capture' };
  }
  if (['home', 'list', 'settings'].includes(name)) return { name };
  return { name: 'home' };
}

function render() {
  if (unmount) {
    try { unmount(); } catch (e) { console.error(e); }
    unmount = null;
  }
  const root = app();
  root.innerHTML = '';
  root.className = '';
  window.scrollTo(0, 0);
  const bar = tabbar();

  if (!state.ready) {
    bar.hidden = true;
    setHtml(root, html`<div class="boot">読み込み中…</div>`);
    return;
  }
  if (!state.user) {
    bar.hidden = true;
    unmount = mountLogin(root, ctx);
    return;
  }
  // メールの数字かリンクで本人を確かめた直後は、新しいパスワードを決め終わるまで、その画面だけを出す
  if (recoveryPending()) {
    bar.hidden = true;
    unmount = mountNewPassword(root, ctx);
    return;
  }
  if (state.profileError) {
    bar.hidden = true;
    unmount = mountProfileError(root, ctx, state.profileError);
    return;
  }
  if (state.role !== 'owner') {
    bar.hidden = true;
    unmount = mountPending(root, ctx);
    return;
  }

  const route = parseHash();
  bar.hidden = false;
  for (const a of $$('a[data-tab]', bar)) {
    const on = a.dataset.tab === route.name;
    a.classList.toggle('on', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  root.className = 'screen-' + route.name;
  if (route.name === 'capture') unmount = mountCapture(root, ctx, { addTo: route.cardId || null });
  else if (route.name === 'person') unmount = mountPerson(root, ctx, route.id);
  else if (route.name === 'list') unmount = mountList(root, ctx);
  else if (route.name === 'settings') unmount = mountSettings(root, ctx);
  else unmount = mountHome(root, ctx);
}

/** 自分の役割を確かめる（自分の profiles の行だけを読む） */
async function loadRole({ silent = false } = {}) {
  if (!state.user) return;
  const before = state.role;
  const hadError = state.profileError;
  try {
    state.role = await db.ensureProfile(state.user);
    state.profileError = null;
  } catch (e) {
    state.role = null;
    state.profileError = e.message;
  }
  if (state.role === 'owner') {
    // 送信の係は、利用者（owner）と確かめられてから動かす。承認待ちの人では何も読み書きしない
    queue.setQueueUser(state.user);
    queue.startQueueTriggers();
    queue.processQueue();
  } else {
    queue.setQueueUser(null);
  }
  if (!silent && (before !== state.role || hadError !== state.profileError)) render();
}

async function applySession(session) {
  const user = session && session.user ? session.user : null;
  const sameUser = (user ? user.id : null) === (state.user ? state.user.id : null);
  if (sameUser && state.ready) {
    if (user) state.user = user; // 期限の更新だけ。画面はそのまま
    return;
  }
  state.user = user;
  state.role = null;
  state.profileError = null;
  queue.setQueueUser(null);
  if (user) {
    // 役割が分かるまでは「読み込み中」のまま待つ（その間に承認待ちの画面がちらつかないように）
    state.ready = false;
    render();
    await loadRole({ silent: true });
    state.ready = true;
    render();
  } else {
    state.ready = true;
    markRecovery(false); // ログインしていないのに「決め直しの途中」が残らないようにする（リンクが期限切れだった など）
    // ログアウトしたら、次に入ったときホームから始まるようにしておく
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* 無視 */ }
    render();
  }
}

function showFatal(message) {
  tabbar().hidden = true;
  setHtml(app(), html`
    <div class="login">
      <div class="panel pending">
        <h1>アプリを始められませんでした</h1>
        <p class="msg msg-error">${message}</p>
        <button type="button" class="btn btn-big btn-primary" id="fatal-reload">読み込み直す</button>
      </div>
    </div>`);
  $('#fatal-reload').addEventListener('click', () => location.reload());
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    // 相対パスで登録する（https://…/meishi-app/ のような下の階層に置いても動くように）
    navigator.serviceWorker.register('sw.js').catch(() => { /* 使えなくてもアプリは動く */ });
  });
}

async function boot() {
  registerServiceWorker();

  // どこかで拾い損ねた失敗も、だまって消えないようにお知らせに出す
  window.addEventListener('unhandledrejection', (e) => {
    console.error(e.reason);
    toast(jaError(e.reason), 'error');
  });

  // 読み取りの依頼を断られたとき（どの画面にいても知らせる）
  queue.queueEvents.addEventListener('notice', (e) => {
    const d = e.detail || {};
    if (d.message) toast(d.error ? '読み取りを頼めませんでした：' + d.message : d.message, d.error ? 'error' : 'info');
  });

  state.notice = readLinkError();
  // 接続の準備が # を読んで消してしまうので、その前に見ておく
  if (cameFromRecoveryLink()) markRecovery(true);

  try {
    await db.initClient();
  } catch (e) {
    showFatal(e.message);
    return;
  }

  window.addEventListener('hashchange', () => { if (state.ready) render(); });

  // 承認待ちの人が画面に戻ってきたら、承認されたかをそっと確かめ直す（自分の行を読むだけ）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.ready && state.user && state.role !== 'owner') ctx.recheck();
  });

  db.onAuthChange((event, session) => {
    // メールの数字かリンクで本人を確かめた（パスワードの決め直しに入った）
    const recovery = event === 'PASSWORD_RECOVERY';
    if (recovery) markRecovery(true);
    // この知らせの中で続けてサーバーを呼ぶと固まることがあるので、いったん外に出してから処理する
    setTimeout(() => {
      chain = chain.then(async () => {
        const before = state.user ? state.user.id : null;
        const wasReady = state.ready;
        await applySession(session);
        // 同じ人のまま決め直しに入ったときは、画面が切り替わらないので、ここで出し直す
        if (recovery && wasReady && before && state.user && before === state.user.id) render();
      }).catch((e) => console.error(e));
    }, 0);
  });

  let session = null;
  try {
    session = await db.getSession();
  } catch (e) {
    session = null;
  }
  chain = chain.then(() => applySession(session)).catch((e) => console.error(e));
}

boot();
