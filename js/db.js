// サーバー（Supabase）とのやり取りを全部ここに集める。
// 画面のコードは Supabase を直接さわらず、この中の関数だけを呼ぶ。
// 「?mock=1」を付けて開くと、本物のサーバーには一切つながず、
// 手元の見本データ（js/mock.js）で同じ関数が動く（画面の確認・テスト用）。

import { SUPABASE_URL, SUPABASE_KEY, FUNCTIONS_BASE, CALENDAR_FN, COMPOSE_FN, BUCKET } from '../config.js';
import { AppError, jaError, isNetworkError, todayJST } from './util.js';
import { planPairs, blankBack, orgKey, contactKey } from './pair.js';
import { findDups } from './dup.js';

export const isMock = new URLSearchParams(location.search).get('mock') === '1';

let sb = null;

/** 接続の準備（最初に1回だけ呼ぶ） */
export async function initClient() {
  if (sb) return sb;
  if (isMock) {
    const { createMockClient } = await import('./mock.js');
    sb = createMockClient();
  } else {
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      throw new AppError('アプリの部品を読み込めませんでした。電波のよい所で開き直してください');
    }
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
  }
  return sb;
}

function fail(error) {
  if (error instanceof AppError) throw error;
  throw new AppError(jaError(error), {
    isNetwork: isNetworkError(error),
    cause: error,
    code: (error && (error.code || error.statusCode)) || null,
  });
}

/** Supabase の呼び出しを待って、失敗なら日本語つきのエラーを投げる */
async function run(query) {
  let res;
  try {
    res = await query;
  } catch (e) {
    fail(e);
  }
  if (res && res.error) fail(res.error);
  return res ? res.data : null;
}

const nowIso = () => new Date().toISOString();
const uniq = (arr) => [...new Set(arr.filter(Boolean))];

// ───────── ログイン ─────────

export async function getSession() {
  let res;
  try {
    res = await sb.auth.getSession();
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  return res.data.session || null;
}

/** ログイン状態が変わったら知らせてもらう */
export function onAuthChange(cb) {
  return sb.auth.onAuthStateChange((event, session) => cb(event, session));
}

export async function signIn(email, password) {
  let res;
  try {
    res = await sb.auth.signInWithPassword({ email, password });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  return res.data.session;
}

/** 新規登録。確認メールが必要なら { needsConfirm:true } */
export async function signUp(email, password) {
  // 確認メールのリンクを開いたあとの戻り先（このアプリの場所）
  const back = location.origin + location.pathname;
  let res;
  try {
    res = await sb.auth.signUp({ email, password, options: { emailRedirectTo: back } });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  const user = res.data && res.data.user;
  // 確認メールありの設定では、登録ずみのアドレスだとエラーにならず identities が空で返ってくる
  if (user && Array.isArray(user.identities) && user.identities.length === 0) {
    throw new AppError('このメールアドレスはすでに登録されています。「ログイン」からお入りください');
  }
  return { needsConfirm: !(res.data && res.data.session) };
}

/** 登録のときにメールへ届いた確認コード（数字）で、登録を完了してそのままログインする */
export async function verifySignupCode(email, token) {
  let res;
  try {
    res = await sb.auth.verifyOtp({ email, token, type: 'email' });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  return res.data ? res.data.session : null;
}

/** 確認コードのメールを、もう一度送ってもらう */
export async function resendSignupCode(email) {
  const back = location.origin + location.pathname;
  let res;
  try {
    res = await sb.auth.resend({ type: 'signup', email, options: { emailRedirectTo: back } });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
}

// ───────── パスワードを忘れたとき ─────────
// 流れ: メールを送ってもらう → メールの数字（またはリンク）で本人を確かめる → 新しいパスワードを決める。
// 本人を確かめられると、Supabase から「決め直しに入った」の合図（PASSWORD_RECOVERY）が届く（app.js が受け取る）。

/**
 * パスワードを決め直すためのメールを送ってもらう。
 * 登録の無いアドレスでも、同じ返事になる（登録の有無を、外から確かめられないようにするため）。
 */
export async function sendPasswordReset(email) {
  // メールのリンクを開いたあとの戻り先（このアプリの場所）
  const back = location.origin + location.pathname;
  let res;
  try {
    res = await sb.auth.resetPasswordForEmail(email, { redirectTo: back });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
}

/** メールに届いた数字で本人を確かめる。成功すると「新しいパスワードを決める」ためのログイン状態になる */
export async function verifyResetCode(email, token) {
  let res;
  try {
    res = await sb.auth.verifyOtp({ email, token, type: 'recovery' });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  return res.data ? res.data.session : null;
}

/** 新しいパスワードを決める（今ログインしている人のパスワードを変える） */
export async function setNewPassword(password) {
  let res;
  try {
    res = await sb.auth.updateUser({ password });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  reauthAt = Date.now(); // いまパスワードを決めた本人なので、すぐあとのパスキー登録では聞き直さない
}

export async function signOut() {
  try {
    await sb.auth.signOut({ scope: 'local' }); // この端末だけログアウト（ほかの端末はそのまま）
  } catch (e) {
    /* 電波がなくても手元のログイン情報は消えるので続ける */
  }
}

// ───────── パスキー（顔・指紋でのログイン） ─────────
// Supabase のパスキー機能をそのまま使う（鍵の確かめはサーバー側。このアプリは自前で暗号を扱わない）。

const PASSKEY_ERRORS = {
  passkey_disabled: 'パスキーは、まだ使えるようになっていません',
  webauthn_credential_not_found: 'このパスキーは、このアプリに登録されていません。メールアドレスとパスワードでログインしてください',
  webauthn_challenge_expired: '時間が切れました。もう一度お試しください',
  webauthn_challenge_not_found: '時間が切れました。もう一度お試しください',
  webauthn_verification_failed: 'パスキーを確かめられませんでした。もう一度お試しください',
  too_many_passkeys: 'パスキーの数が上限に達しています。使っていないものを消してから、もう一度お試しください',
  webauthn_credential_exists: 'この端末のパスキーは、すでに登録されています',
  ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED: 'この端末のパスキーは、すでに登録されています',
  ERROR_INVALID_RP_ID: 'この場所ではパスキーを使えません（アプリの設定を確かめてください）',
  ERROR_INVALID_DOMAIN: 'この場所ではパスキーを使えません（アプリの設定を確かめてください）',
};

/** パスキーの失敗を、日本語つきのエラーにして投げる。本人が取りやめたときは code が 'passkey_cancelled' */
function failPasskey(error) {
  if (error instanceof AppError) throw error;
  const code = (error && error.code) || null;
  const causeName = (error && error.cause && error.cause.name) || (error && error.name) || '';
  if (causeName === 'NotAllowedError' || causeName === 'AbortError' || code === 'ERROR_CEREMONY_ABORTED') {
    throw new AppError('パスキーの確認を取りやめました', { code: 'passkey_cancelled', cause: error });
  }
  if (code && PASSKEY_ERRORS[code]) throw new AppError(PASSKEY_ERRORS[code], { code, cause: error });
  if (/does not support webauthn/i.test((error && error.message) || '')) {
    throw new AppError('このブラウザは、パスキーに対応していません', { code: 'passkey_unsupported', cause: error });
  }
  fail(error);
}

/** この端末・ブラウザと、読み込んだ部品が、パスキーに対応しているか */
export function passkeySupported() {
  if (isMock) return true;
  return typeof window.PublicKeyCredential === 'function'
    && !!(navigator.credentials && navigator.credentials.create && navigator.credentials.get)
    && !!(sb && sb.auth && typeof sb.auth.signInWithPasskey === 'function' && sb.auth.passkey);
}

let passkeyOn = null; // サーバー側でパスキーが有効か（分かったら覚えておく）
/** パスキーを使えるか（端末が対応していて、サーバー側でも有効になっているか） */
export async function passkeyEnabled() {
  if (!passkeySupported()) return false;
  if (isMock) return true;
  if (passkeyOn !== null) return passkeyOn;
  try {
    const res = await fetch(SUPABASE_URL + '/auth/v1/settings', { headers: { apikey: SUPABASE_KEY } });
    if (!res.ok) return false;
    const j = await res.json();
    passkeyOn = !!(j && j.passkeys_enabled === true);
    return passkeyOn;
  } catch (e) {
    return false; // 確かめられなかったときは覚えない（次に聞かれたとき、もう一度確かめる）
  }
}

/** パスキーでログインする（顔・指紋の確認が出る）。成功するとログイン状態が変わる */
export async function signInWithPasskey() {
  let res;
  try {
    res = await sb.auth.signInWithPasskey();
  } catch (e) {
    failPasskey(e);
  }
  if (res.error) {
    // 消したパスキー・登録していないパスキーを出すと、サーバーは「確かめられない」と返す。やり直しても通らないので、別の入り方を案内する
    if (res.error.code === 'webauthn_verification_failed') {
      throw new AppError('このパスキーでは入れませんでした。このアプリに登録していないか、消したパスキーかもしれません。メールアドレスとパスワードでログインしてください', { code: res.error.code, cause: res.error });
    }
    failPasskey(res.error);
  }
  return res.data ? res.data.session : null;
}

/** ログイン中の人に、この端末のパスキーを登録する */
export async function registerPasskey() {
  let res;
  try {
    res = await sb.auth.registerPasskey();
  } catch (e) {
    failPasskey(e);
  }
  if (res.error) failPasskey(res.error);
  return res.data;
}

/** 登録ずみのパスキーの一覧（[{ id, friendly_name, created_at, last_used_at }]） */
export async function listPasskeys() {
  let res;
  try {
    res = await sb.auth.passkey.list();
  } catch (e) {
    failPasskey(e);
  }
  if (res.error) failPasskey(res.error);
  return Array.isArray(res.data) ? res.data : [];
}

export async function deletePasskey(id) {
  let res;
  try {
    res = await sb.auth.passkey.delete({ passkeyId: id });
  } catch (e) {
    failPasskey(e);
  }
  if (res.error) failPasskey(res.error);
}

// パスキーを登録する前の本人確認。
// アプリを開いたままのスマホを他人が手にしても、その人の顔・指紋を鍵として足せないようにする。
const REAUTH_MS = 10 * 60 * 1000;
let reauthAt = 0; // 最後にパスワードを確かめた時刻

function jwtPayload(token) {
  try {
    const b = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
    return JSON.parse(decodeURIComponent(Array.from(bin, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('')));
  } catch (e) {
    return null;
  }
}

/** 直近10分以内に、ログインの操作（パスワード・確認コード・パスキー）かパスワードの確かめ直しをしたか */
export async function recentlyVerified() {
  if (Date.now() - reauthAt < REAUTH_MS) return true;
  if (isMock) return false;
  const session = await getSession();
  const payload = session ? jwtPayload(session.access_token) : null;
  const times = ((payload && payload.amr) || [])
    .filter((a) => a && a.method !== 'token_refresh' && a.method !== 'anonymous')
    .map((a) => Number(a.timestamp))
    .filter((t) => Number.isFinite(t) && t > 0);
  if (!times.length) return false;
  return Date.now() - Math.max(...times) * 1000 < REAUTH_MS;
}

/** 今ログインしている人のパスワードが合っているかだけを確かめる（ログイン状態は変えない） */
export async function verifyPassword(password) {
  const session = await getSession();
  const email = session && session.user && session.user.email;
  if (!email) throw new AppError('ログインの期限が切れました。もう一度ログインしてください');
  if (!password) throw new AppError('パスワードを入れてください');
  if (isMock) {
    await new Promise((r) => setTimeout(r, 200));
    if (password === 'wrong') throw new AppError('パスワードが違います');
    reauthAt = Date.now();
    return;
  }
  // 確かめるためだけの、覚えさせない接続を別に作る（今のログイン状態には触れない）
  const tmp = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'meishi-reauth' },
  });
  let res;
  try {
    res = await tmp.auth.signInWithPassword({ email, password });
  } catch (e) {
    fail(e);
  }
  if (res.error) {
    if (/invalid login credentials/i.test(res.error.message || '')) throw new AppError('パスワードが違います');
    fail(res.error);
  }
  try {
    await tmp.auth.signOut({ scope: 'local' }); // 確かめ用のログインはすぐ捨てる
  } catch (e) { /* 捨てられなくても、確かめ自体は済んでいる */ }
  reauthAt = Date.now();
}

/** 自分の行を profiles に用意して（無ければ作る）、役割（owner / member）を返す */
export async function ensureProfile(user) {
  // たいていは、もう行がある。先に読んで、無いときだけ作る（開くたびの通信を1回減らす）
  const read = () => run(sb.from('profiles').select('role, display_name').eq('id', user.id).maybeSingle());
  let row = await read();
  if (!row) {
    await run(sb.from('profiles').upsert({ id: user.id }, { onConflict: 'id', ignoreDuplicates: true }));
    row = await read();
  }
  return row ? row.role : null;
}

// ───────── 会（イベント） ─────────

const EVENT_COLS = 'id, name, held_on, place';

export async function listEvents() {
  return run(
    sb.from('events').select(EVENT_COLS)
      .order('held_on', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(200),
  );
}

export async function createEvent({ name, held_on, place }) {
  return run(
    sb.from('events').insert({ name, held_on, place: place || null }).select(EVENT_COLS).single(),
  );
}

// ───────── Google カレンダー（その日の予定から、会の名前と場所を選ぶ） ─────────

/** この端末で「カレンダーをつないである」と分かっているかの印（'1'＝つないである）。窓を開いた瞬間の出し方を決めるのに使う */
export const CAL_ON_KEY = 'meishi.calOn';

/**
 * Google カレンダー用の受け渡し口を呼ぶ。
 *   calendar('status')                         → { connected, max, calendars: [{ id, name, added_at, problem }] }
 *   calendar('add', { url })                   → 同じ形（つないだあとの一覧）
 *   calendar('remove', { id })                 → 同じ形
 *   calendar('events', { date: '2026-12-13' }) → { connected, events: [{ title, place, all_day, start, end, calendar }], problem }
 * 貼ったアドレスは、サーバーに暗号でしまう。画面には返ってこない。
 */
export async function calendar(action, payload = {}) {
  if (sb.__mock) return sb.__mock.calendar(action, payload);
  const session = await getSession();
  if (!session) throw new AppError('ログインの期限が切れました。もう一度ログインしてください');
  // 返事が来ないまま待たせない（大きなカレンダーでも、ふつうは数秒で返る）
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30000);
  let res;
  try {
    res = await fetch(CALENDAR_FN, {
      method: 'POST',
      signal: stop.signal,
      headers: {
        Authorization: 'Bearer ' + session.access_token,
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ...payload, action }),
    });
  } catch (e) {
    throw new AppError(stop.signal.aborted ? '時間がかかりすぎたので、やめました。もう一度お試しください' : jaError(e), { isNetwork: true, cause: e });
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* 中身が JSON でなくても、下で状態の番号を見て判断する */
  }
  if (!res.ok) {
    const text = (json && (json.error || json.message)) || `Google カレンダーの係が答えませんでした（${res.status}）`;
    throw new AppError(typeof text === 'string' ? text : JSON.stringify(text), { isNetwork: false, code: res.status });
  }
  return json || {};
}

// ───────── 名刺 ─────────

const CARD_COLS = 'id, person_id, event_id, kind, company, title, status, read_error, memo, dup_state, captured_at, created_at, updated_at';

/** 新しい順に名刺を取る（ホームの一覧用） */
export async function listRecentCards(limit = 30) {
  return run(sb.from('cards').select(CARD_COLS).order('created_at', { ascending: false }).limit(limit));
}

const imageCache = new Map(); // card_id → 画像の行（送信が終わった名刺の画像は変わらないので覚えておく）

/** 名刺ごとの画像の一覧。Map(card_id → [{seq, storage_path, width, height}]) */
export async function imagesForCards(cards) {
  const need = cards.filter((c) => c.status !== 'uploading' && !imageCache.has(c.id)).map((c) => c.id);
  if (need.length) {
    const rows = await run(
      sb.from('card_images').select('card_id, seq, storage_path, width, height').in('card_id', need).order('seq'),
    );
    const grouped = new Map();
    for (const r of rows || []) {
      if (!grouped.has(r.card_id)) grouped.set(r.card_id, []);
      grouped.get(r.card_id).push(r);
    }
    for (const [id, list] of grouped) imageCache.set(id, list.sort((a, b) => a.seq - b.seq));
  }
  const out = new Map();
  for (const c of cards) if (imageCache.has(c.id)) out.set(c.id, imageCache.get(c.id));
  return out;
}

const peopleCache = new Map(); // id → { id, name, kana, memo }

/** 人の名前をまとめて取る。Map(id → 行)。fresh=true で取り直す */
export async function peopleByIds(ids, { fresh = false } = {}) {
  const want = uniq(ids);
  const need = fresh ? want : want.filter((id) => !peopleCache.has(id));
  if (need.length) {
    const rows = await run(sb.from('people').select('id, name, kana, memo').in('id', need));
    for (const r of rows || []) peopleCache.set(r.id, r);
  }
  const out = new Map();
  for (const id of want) if (peopleCache.has(id)) out.set(id, peopleCache.get(id));
  return out;
}

/** 名刺の今の状態だけを見る（無ければ null） */
export async function getCardStatus(id) {
  const row = await run(sb.from('cards').select('id, status').eq('id', id).maybeSingle());
  return row ? row.status : null;
}

// ── 送信の手順（js/queue.js から順に呼ぶ。どれも「もう一度やっても同じ結果」になるようにしてある） ──

/** 名刺の行を作る。すでにあれば何もしない（サーバーが先へ進めた状態を巻き戻さないため） */
export async function insertCardIfMissing(row) {
  await run(sb.from('cards').upsert(row, { onConflict: 'id', ignoreDuplicates: true }));
}

/**
 * 名刺の写真を1枚送る。body は、メモリに読み出したバイトの並び（ArrayBuffer）で渡す。
 * Blob で渡すと「フォームの形」で送られ、iPhone では、スマホの中のファイルを指す Blob を通信に渡すことになる（queue.js の説明を参照）。
 */
export async function uploadCardImage(path, body) {
  let res;
  try {
    res = await sb.storage.from(BUCKET).upload(path, body, { contentType: 'image/jpeg', upsert: true });
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
}

export async function upsertCardImages(rows) {
  await run(sb.from('card_images').upsert(rows, { onConflict: 'card_id,seq' }));
}

/**
 * 送信ずみの名刺に、あとから撮った画像の行を足す。番号は、今ある最後の次。
 * もう足してある画像（置き場所が同じ行）は飛ばすので、途中で切れてやり直しても増えない。
 * items: [{ storage_path, width, height }]
 */
export async function appendCardImages(cardId, items) {
  for (let attempt = 0; ; attempt++) {
    const rows = (await run(sb.from('card_images').select('seq, storage_path').eq('card_id', cardId))) || [];
    const have = new Set(rows.map((r) => r.storage_path));
    const todo = items.filter((it) => !have.has(it.storage_path));
    if (!todo.length) break;
    let seq = rows.reduce((m, r) => Math.max(m, r.seq || 0), 0);
    const add = todo.map((it) => ({ card_id: cardId, seq: ++seq, storage_path: it.storage_path, width: it.width, height: it.height }));
    try {
      await run(sb.from('card_images').insert(add));
      break;
    } catch (e) {
      // 同じ番号が先に使われていた（ほかの端末が同時に足した）ときだけ、番号を取り直してやり直す
      if (attempt >= 2 || !(e && e.code === '23505')) throw e;
    }
  }
  imageCache.delete(cardId); // 覚えていた画像の一覧は古くなったので捨てる
}

/** 画像を送り終えた印。すでに読み取りへ進んだ名刺は変えない */
export async function markCardUploaded(id) {
  await run(sb.from('cards').update({ status: 'uploaded' }).eq('id', id).in('status', ['uploading', 'uploaded']));
}

/**
 * AI の読み取りを頼む。成功すると { ok, job_id, fired, message? }。
 * 回線の失敗は isNetwork=true、サーバーに断られたときは isNetwork=false のエラーになる。
 */
export async function readRequest(cardId) {
  if (sb.__mock) return sb.__mock.readRequest(cardId);
  const session = await getSession();
  if (!session) throw new AppError('ログインの期限が切れました。もう一度ログインしてください');
  let res;
  try {
    res = await fetch(FUNCTIONS_BASE + '/read-request', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + session.access_token,
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ card_id: cardId }),
    });
  } catch (e) {
    throw new AppError(jaError(e), { isNetwork: true, cause: e });
  }
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* 中身が JSON でなくても、下で状態の番号を見て判断する */
  }
  if (!res.ok) {
    const text = (json && (json.error || json.message)) || `読み取りを頼めませんでした（${res.status}）`;
    throw new AppError(typeof text === 'string' ? text : JSON.stringify(text), { isNetwork: false, code: res.status });
  }
  return json || { ok: true };
}

/** 読み取り前で止まった名刺・読み取れなかった名刺を消す（画像も消す） */
export async function deleteCard(cardId) {
  const imgs = await run(sb.from('card_images').select('storage_path').eq('card_id', cardId));
  await removeStorage((imgs || []).map((r) => r.storage_path));
  await run(sb.from('card_images').delete().eq('card_id', cardId));
  await run(sb.from('cards').delete().eq('id', cardId));
  imageCache.delete(cardId);
}

// ───────── 画像の表示 ─────────

const urlCache = new Map(); // storage_path → { url, exp }
const URL_TTL_SEC = 3600;

function cachedUrl(path) {
  const hit = urlCache.get(path);
  return hit && hit.exp > Date.now() ? hit.url : null;
}

function rememberUrl(path, url) {
  // 期限（1時間）の少し手前で作り直す
  urlCache.set(path, { url, exp: Date.now() + (URL_TTL_SEC - 300) * 1000 });
}

/** 画像を表示するための、1時間だけ使える URL */
export async function signedUrl(path) {
  const hit = cachedUrl(path);
  if (hit) return hit;
  let res;
  try {
    res = await sb.storage.from(BUCKET).createSignedUrl(path, URL_TTL_SEC);
  } catch (e) {
    fail(e);
  }
  if (res.error) fail(res.error);
  rememberUrl(path, res.data.signedUrl);
  return res.data.signedUrl;
}

async function removeStorage(paths) {
  const list = uniq(paths);
  if (!list.length) return;
  try {
    await sb.storage.from(BUCKET).remove(list);
  } catch (e) {
    /* 画像が消せなくても、行の削除は続ける */
  }
  for (const p of list) urlCache.delete(p);
}

// ───────── 人 ─────────

/** 人の画面に出すもの一式。居なければ null */
export async function getPersonBundle(id) {
  const [person, cards, contacts, encounters, mails] = await Promise.all([
    run(sb.from('people').select('id, name, kana, roman, memo, created_at, updated_at').eq('id', id).maybeSingle()),
    run(sb.from('cards').select(CARD_COLS + ', raw').eq('person_id', id).order('captured_at', { ascending: false })),
    run(sb.from('contacts').select('id, card_id, kind, value, label, created_at').eq('person_id', id).order('created_at')),
    run(sb.from('encounters').select('id, event_id, card_id, met_on, note, created_at').eq('person_id', id).order('met_on', { ascending: false })),
    run(sb.from('mails').select('id, card_id, status, to_email, subject, body, business_line, sent_at, created_at, updated_at')
      .eq('person_id', id).order('created_at', { ascending: false })),
  ]);
  if (!person) return null;
  // 名刺に残っているメモ（読み取る前に残したもの）も、この人のメモとして合わせて見せる。保存すると、人のメモにまとまる
  person.memo = joinMemo(person.memo, ...(cards || []).slice().reverse().map((c) => c.memo));
  const images = await imagesForCards(cards || []);
  const eventIds = uniq([...(encounters || []).map((e) => e.event_id), ...(cards || []).map((c) => c.event_id)]);
  const events = eventIds.length ? await run(sb.from('events').select(EVENT_COLS).in('id', eventIds)) : [];
  const evMap = new Map((events || []).map((e) => [e.id, e]));
  return {
    person,
    // raw（読み取った中身）は画面へ渡さない。「あとからまとめた裏面」の記録だけを取り出す
    cards: (cards || []).map(({ raw, ...c }) => ({
      ...c,
      images: images.get(c.id) || [],
      event: evMap.get(c.event_id) || null,
      merged: mergedOf({ raw }).map((e) => ({ card_id: e.card_id, captured_at: e.captured_at, by: e.by || 'auto', seqs: (e.images || []).map((im) => im.to) })),
    })),
    contacts: contacts || [],
    encounters: (encounters || []).map((e) => ({ ...e, event: evMap.get(e.event_id) || null })),
    mails: mails || [],
  };
}

export async function updatePerson(id, { name, kana, roman, memo }) {
  await run(sb.from('people').update({ name, kana, roman, memo, updated_at: nowIso() }).eq('id', id));
  peopleCache.delete(id);
  // 人の画面のメモの欄には、名刺に残っていたメモも合わせて出している。保存したら、名刺の側は空に戻す
  await run(sb.from('cards').update({ memo: null }).eq('person_id', id).neq('memo', ''));
}

// ───────── メモ（取り込んだ直後に残す） ─────────
// 読み取りが終わる前は、人がまだ居ないので、名刺の行（cards.memo）に置く。
// 読み取りが終わって、名前のある人に結びついたら、その人のメモ（people.memo）へ移す（settleCardMemos）。
// 名前が読めなかった人の分は、名刺に置いたままにする（続けて撮った表と裏をまとめるとき、メモごと表の人へ連れていくため）。

/** メモを足す。同じ文がもう入っていれば足さない */
export function joinMemo(...parts) {
  const out = [];
  for (const p of parts) {
    const t = String(p || '').trim();
    if (t && !out.some((o) => o.includes(t))) out.push(t);
  }
  return out.join('\n');
}

/** メモの窓を開くときに読む、いまの中身。名刺がまだサーバーに無ければ null */
export async function getMemoState(cardId) {
  const card = await run(sb.from('cards').select('id, person_id, status, memo').eq('id', cardId).maybeSingle());
  if (!card) return null;
  const person = card.person_id
    ? await run(sb.from('people').select('id, name, memo').eq('id', card.person_id).maybeSingle())
    : null;
  if (person) peopleCache.delete(person.id);
  return { card, person };
}

/** 名刺にメモを書く。名刺の行がまだ無ければ false（あとでもう一度ためす） */
export async function saveCardMemo(cardId, text) {
  const memo = String(text || '').trim().slice(0, 4000) || null;
  const rows = await run(sb.from('cards').update({ memo }).eq('id', cardId).select('id'));
  return (rows || []).length > 0;
}

/** 人のメモを書きかえる（名前などは、さわらない）。その人の名刺に残っていたメモは、空に戻す */
export async function savePersonMemo(personId, text) {
  const memo = String(text || '').trim().slice(0, 4000);
  const rows = await run(sb.from('people').update({ memo, updated_at: nowIso() }).eq('id', personId).select('id'));
  peopleCache.delete(personId);
  if (!(rows || []).length) return false;
  await run(sb.from('cards').update({ memo: null }).eq('person_id', personId).neq('memo', ''));
  return true;
}

/**
 * 読み取りが終わった名刺のメモを、その人のメモへ移す。移した人数を返す。
 * 名前のある人だけ（名前が読めなかった紙は、表と裏をまとめたあとで移る）。
 */
export async function settleCardMemos() {
  // 「もう登録されている人かもしれません」と聞いている途中の名刺は、答えが決まるまで移さない（別の人のメモに混ざらないように）
  const rows = ((await run(sb.from('cards').select('id, person_id, status, memo, dup_state, captured_at').neq('memo', '').eq('status', 'done')
    .order('captured_at').limit(60))) || []).filter((c) => c.person_id && !isBlank(c.memo) && c.dup_state);
  if (!rows.length) return 0;
  const people = (await run(sb.from('people').select('id, name, memo').in('id', uniq(rows.map((c) => c.person_id))))) || [];
  let moved = 0;
  for (const p of people) {
    if (isBlank(p.name)) continue;
    const mine = rows.filter((c) => c.person_id === p.id);
    const memo = joinMemo(p.memo, ...mine.map((c) => c.memo)).slice(0, 4000);
    await run(sb.from('people').update({ memo, updated_at: nowIso() }).eq('id', p.id));
    await run(sb.from('cards').update({ memo: null }).in('id', mine.map((c) => c.id)));
    peopleCache.delete(p.id);
    moved++;
  }
  return moved;
}

export async function updateCard(id, { company, title }) {
  await run(sb.from('cards').update({ company, title, updated_at: nowIso() }).eq('id', id));
}

export async function addContact({ person_id, kind, value, label }) {
  return run(
    sb.from('contacts').insert({ person_id, kind, value, label: label || null })
      .select('id, card_id, kind, value, label, created_at').single(),
  );
}

export async function updateContact(id, { kind, value, label }) {
  await run(sb.from('contacts').update({ kind, value, label: label || null }).eq('id', id));
}

export async function deleteContact(id) {
  await run(sb.from('contacts').delete().eq('id', id));
}

const MAIL_COLS = 'id, card_id, status, to_email, subject, body, business_line, sent_at, created_at, updated_at';

export async function createMail({ person_id, to_email }) {
  return run(
    sb.from('mails').insert({ person_id, status: 'draft', to_email: to_email || null, subject: '', body: '' })
      .select(MAIL_COLS).single(),
  );
}

export async function saveMail(id, { to_email, subject, body }) {
  await run(sb.from('mails').update({ to_email: to_email || null, subject, body, updated_at: nowIso() }).eq('id', id));
}

/** 送信済みにする。記録した時刻を返す */
export async function markMailSent(id) {
  const sent_at = nowIso();
  await run(sb.from('mails').update({ status: 'sent', sent_at, updated_at: sent_at }).eq('id', id));
  return sent_at;
}

export async function markMailDraft(id) {
  await run(sb.from('mails').update({ status: 'draft', sent_at: null, updated_at: nowIso() }).eq('id', id));
}

// ───────── メモをもとに、お礼メールの下書きを作り直す ─────────

/**
 * 文面を作り直す係（受け渡し口 meishi-compose）を呼ぶ。
 *   compose('request', { person_id }) → { ok, job_id, fired, reused }（クラウドの AI に頼む。書き終わるまで30秒ほど）
 *   compose('status',  { person_id }) → { ok, job: { id, status, error, mail_id, before_subject, before_body, after_body } | null }
 * 相手へは何も送らない。書きかわるのは、下書き（mails の status='draft'）の本文だけ。
 * AI が読むのは、サーバーに保存してあるメモ。頼む前に、メモと下書きを保存しておくこと。
 */
export async function compose(action, payload = {}) {
  if (sb.__mock) return sb.__mock.compose(action, payload);
  const session = await getSession();
  if (!session) throw new AppError('ログインの期限が切れました。もう一度ログインしてください');
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30000);
  let res;
  try {
    res = await fetch(COMPOSE_FN + '/' + action, {
      method: 'POST',
      signal: stop.signal,
      headers: {
        Authorization: 'Bearer ' + session.access_token,
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new AppError(stop.signal.aborted ? '時間がかかりすぎたので、やめました。もう一度お試しください' : jaError(e), { isNetwork: true, cause: e });
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* 中身が JSON でなくても、下で状態の番号を見て判断する */
  }
  if (!res.ok) {
    const text = (json && (json.error || json.message)) || `文面を作り直す係が答えませんでした（${res.status}）`;
    throw new AppError(typeof text === 'string' ? text : JSON.stringify(text), { isNetwork: false, code: res.status });
  }
  return json || {};
}

/** 人をまるごと消す（名刺・画像・連絡先・出会い・メールの下書きも） */
export async function deletePerson(id) {
  const cards = (await run(sb.from('cards').select('id').eq('person_id', id))) || [];
  const cardIds = cards.map((c) => c.id);
  if (cardIds.length) {
    const imgs = await run(sb.from('card_images').select('storage_path').in('card_id', cardIds));
    await removeStorage((imgs || []).map((r) => r.storage_path));
  }
  // 子どもの行から順に消す（サーバー側が自動で消す設定でも、先に消して困ることはない）
  await run(sb.from('mails').delete().eq('person_id', id));
  await run(sb.from('encounters').delete().eq('person_id', id));
  await run(sb.from('contacts').delete().eq('person_id', id));
  if (cardIds.length) {
    await run(sb.from('card_images').delete().in('card_id', cardIds));
    await run(sb.from('cards').delete().eq('person_id', id));
  }
  await run(sb.from('people').delete().eq('id', id));
  peopleCache.delete(id);
  for (const cid of cardIds) imageCache.delete(cid);
}

// ───────── 表と裏を1組にまとめる ─────────
// 組の決め方は pair.js。ここは、決まった組を実際にまとめる・分ける。
// まとめると、裏面の写真は表の名刺の「2枚目」になり、裏面だけを読んでできた「名前なし」の人は消える。
// 何をまとめたかは、表の名刺の raw.merged に書き残す（途中で切れても続きから終われる・あとから分けられる）。

const PAIR_COLS = 'id, person_id, event_id, kind, company, title, status, read_error, raw, memo, captured_at';
const rawOf = (card) => (card && card.raw && typeof card.raw === 'object' ? card.raw : {});
const mergedOf = (card) => (Array.isArray(rawOf(card).merged) ? rawOf(card).merged.filter((e) => e && e.card_id) : []);
const contactSame = (c) => `${c.kind}|${String(c.value || '').toLowerCase()}`;
const isBlank = (v) => !String(v || '').trim();

/** まとめる組を決めるための材料（新しい順に limit 枚ぶん） */
async function pairSnapshot(limit = 30) {
  const cards = (await run(sb.from('cards').select(CARD_COLS + ', raw').order('created_at', { ascending: false }).limit(limit))) || [];
  const pids = uniq(cards.map((c) => c.person_id));
  const cids = cards.map((c) => c.id);
  const [people, mails, theirCards, imgs] = await Promise.all([
    pids.length ? run(sb.from('people').select('id, name, memo').in('id', pids)) : [],
    pids.length ? run(sb.from('mails').select('person_id, status, created_at, updated_at').in('person_id', pids)) : [],
    pids.length ? run(sb.from('cards').select('id, person_id').in('person_id', pids)) : [],
    cids.length ? run(sb.from('card_images').select('card_id').in('card_id', cids)) : [],
  ]);
  const count = (rows, col) => {
    const m = new Map();
    for (const r of rows || []) m.set(r[col], (m.get(r[col]) || 0) + 1);
    return m;
  };
  return {
    cards,
    people: new Map((people || []).map((p) => [p.id, p])),
    mails: mails || [],
    imageCount: count(imgs, 'card_id'),
    cardCount: count(theirCards, 'person_id'),
  };
}

/**
 * 名刺 backId を、名刺 frontId の裏面としてまとめる。
 *   ・裏面の写真の行を、表の名刺へ移す（番号は、表の最後の次）
 *   ・裏面から読み取った連絡先のうち、表の人にまだ無いものを移す
 *   ・裏面の名刺の行と、裏面だけを読んでできた人（名前もメモも無く、ほかに名刺を持たない人）を消す
 * 写真そのもの（Storage）は動かさない・消さない。写真の行を移し終えたことを確かめてから、裏面の名刺の行を消す。
 * もうまとまっていれば false。
 */
export async function mergeCards(frontId, backId, { by = 'auto', why = '' } = {}) {
  if (!frontId || !backId || frontId === backId) throw new AppError('まとめる名刺の指定が正しくありません');
  const [front, back] = await Promise.all([
    run(sb.from('cards').select(PAIR_COLS).eq('id', frontId).maybeSingle()),
    run(sb.from('cards').select(PAIR_COLS).eq('id', backId).maybeSingle()),
  ]);
  if (!front) throw new AppError('まとめる先の名刺が見つかりません');
  if (!back) return false;
  if (front.status !== 'done' || !(back.status === 'done' || blankBack(back)) || !front.person_id) throw new AppError('読み取りが終わっていない名刺は、まとめられません');

  const raw = rawOf(front);
  const journal = mergedOf(front);
  let entry = journal.find((e) => e.card_id === backId);
  const other = back.person_id && back.person_id !== front.person_id ? back.person_id : null;
  const [frontImgs, backImgs, mine, theirs, otherPerson, otherCards] = await Promise.all([
    run(sb.from('card_images').select('id, seq').eq('card_id', frontId).order('seq')),
    run(sb.from('card_images').select('id, seq').eq('card_id', backId).order('seq')),
    run(sb.from('contacts').select('id, kind, value').eq('person_id', front.person_id)),
    other ? run(sb.from('contacts').select('id, kind, value').eq('person_id', other).order('created_at')) : [],
    other ? run(sb.from('people').select('id, name, memo').eq('id', other).maybeSingle()) : null,
    other ? run(sb.from('cards').select('id').eq('person_id', other).neq('id', backId)) : [],
  ]);
  // 表の人にまだ無い連絡先だけ移す（同じものは、裏面の人と一緒に消える）。
  // 「同じ」は、空白やハイフンの書き方のちがいを見ない（表と裏で同じ住所・電話が、少しちがう書き方で載っていることがある）
  const loose = (c) => contactKey(c) || contactSame(c);
  const have = new Set((mine || []).map(loose));
  const toMove = [];
  for (const c of theirs || []) {
    if (have.has(loose(c))) continue;
    have.add(loose(c));
    toMove.push(c.id);
  }

  // 1. 先に「何をまとめたか」を、表の名刺に書き残す
  if (!entry) {
    let seq = (frontImgs || []).reduce((m, r) => Math.max(m, r.seq || 0), 0);
    const backRaw = { ...rawOf(back) };
    delete backRaw.merged;
    entry = {
      card_id: backId, event_id: back.event_id || null, kind: back.kind, company: back.company || null, title: back.title || null,
      captured_at: back.captured_at, raw: backRaw, memo: back.memo || null,
      images: (backImgs || []).map((im) => ({ id: im.id, seq: im.seq, to: ++seq })),
      contacts: toMove, by, why, at: nowIso(),
    };
    const patch = { raw: { ...raw, merged: [...journal, entry] } };
    if (!front.company && back.company) patch.company = back.company; // 会社名が裏にしか無い名刺
    if (!isBlank(back.memo)) patch.memo = joinMemo(front.memo, back.memo);    // 裏面の写真に残したメモは、表の名刺へ連れていく
    await run(sb.from('cards').update(patch).eq('id', frontId));
  }
  // 2. 連絡先を移す（あとから足した分として、表の人の連絡先のうしろに並べる）
  for (const id of toMove) {
    await run(sb.from('contacts').update({ person_id: front.person_id, card_id: frontId, created_at: nowIso() }).eq('id', id));
  }
  // 3. 写真の行を移す
  for (const im of entry.images || []) {
    await run(sb.from('card_images').update({ card_id: frontId, seq: im.to }).eq('id', im.id).eq('card_id', backId));
  }
  // 4. 移し終えたことを確かめる（残っているのに名刺の行を消すと、写真の行も一緒に消えてしまう）
  const left = await run(sb.from('card_images').select('id').eq('card_id', backId));
  if ((left || []).length) throw new AppError('写真を移しきれなかったので、まとめるのをやめました');
  // 5. 裏面の名刺の行を消す → 裏面だけを読んでできた人を消す
  await run(sb.from('cards').delete().eq('id', backId));
  if (other && otherPerson && !(otherCards || []).length && isBlank(otherPerson.name) && isBlank(otherPerson.memo)) {
    await run(sb.from('mails').delete().eq('person_id', other));
    await run(sb.from('encounters').delete().eq('person_id', other));
    await run(sb.from('contacts').delete().eq('person_id', other));
    await run(sb.from('people').delete().eq('id', other));
    peopleCache.delete(other);
  }
  imageCache.delete(frontId);
  imageCache.delete(backId);
  return true;
}

/**
 * まとめた裏面を、もとの別の名刺（別の人）に分ける。まとめたときの記録（raw.merged）から戻す。
 * 分けた名刺には「もう自動でまとめない」の印（raw.no_pair）を付ける。戻した人の id を返す。
 */
export async function splitMerged(frontId, backId) {
  const front = await run(sb.from('cards').select(PAIR_COLS).eq('id', frontId).maybeSingle());
  if (!front) throw new AppError('名刺が見つかりません');
  const raw = rawOf(front);
  const journal = mergedOf(front);
  const entry = journal.find((e) => e.card_id === backId);
  if (!entry) throw new AppError('まとめた記録が見つからないので、分けられません');
  const backRaw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};

  // 人と名刺の行を作り直す（途中で切れてやり直したときは、あるものを使う）
  const back = await run(sb.from('cards').select('id, person_id').eq('id', backId).maybeSingle());
  let personId = back ? back.person_id : null;
  if (!personId) {
    const p = backRaw.person && typeof backRaw.person === 'object' ? backRaw.person : {};
    const np = await run(sb.from('people').insert({ name: p.name || null, kana: p.kana || null, roman: p.roman || null }).select('id').single());
    personId = np.id;
  }
  if (!back) {
    await run(sb.from('cards').insert({
      id: backId, person_id: personId, event_id: entry.event_id || null, kind: entry.kind || 'other',
      company: entry.company || null, title: entry.title || null, status: 'done',
      raw: { ...backRaw, no_pair: true }, captured_at: entry.captured_at, memo: entry.memo || null,
      dup_state: 'other', // 本人が分けた名刺。「同じ人では？」と聞き直さない
    }));
  } else if (!back.person_id) {
    await run(sb.from('cards').update({ person_id: personId }).eq('id', backId));
  }
  // 写真の行を戻す
  for (const im of entry.images || []) {
    await run(sb.from('card_images').update({ card_id: backId, seq: im.seq }).eq('id', im.id).eq('card_id', frontId));
  }
  // 連絡先を戻す。まとめるときに「同じものがある」と移さなかった分は、読み取った中身から足す
  if ((entry.contacts || []).length) {
    await run(sb.from('contacts').update({ person_id: personId, card_id: backId }).in('id', entry.contacts).eq('person_id', front.person_id));
  }
  const have = new Set(((await run(sb.from('contacts').select('kind, value').eq('person_id', personId))) || []).map(contactSame));
  const add = [];
  for (const c of Array.isArray(backRaw.contacts) ? backRaw.contacts : []) {
    if (!c || !c.kind || !c.value || have.has(contactSame(c))) continue;
    have.add(contactSame(c));
    add.push({ person_id: personId, card_id: backId, kind: c.kind, value: c.value, label: c.label || null });
  }
  if (add.length) await run(sb.from('contacts').insert(add));
  // 出会いの記録（撮った日）
  const enc = await run(sb.from('encounters').select('id').eq('person_id', personId).limit(1));
  if (!(enc || []).length) {
    const at = new Date(entry.captured_at);
    await run(sb.from('encounters').insert({
      person_id: personId, event_id: entry.event_id || null, card_id: backId,
      met_on: todayJST(Number.isNaN(at.getTime()) ? new Date() : at),
    }));
  }
  // 表の名刺: 写真の番号を詰めて、まとめた記録から外す
  const rest = (await run(sb.from('card_images').select('id, seq').eq('card_id', frontId).order('seq'))) || [];
  const newSeq = new Map();
  for (let i = 0; i < rest.length; i++) {
    newSeq.set(rest[i].id, i + 1);
    if (rest[i].seq !== i + 1) await run(sb.from('card_images').update({ seq: i + 1 }).eq('id', rest[i].id));
  }
  const keep = journal.filter((e) => e !== entry)
    .map((e) => ({ ...e, images: (e.images || []).map((im) => ({ ...im, to: newSeq.get(im.id) || im.to })) }));
  const nextRaw = { ...raw };
  if (keep.length) nextRaw.merged = keep; else delete nextRaw.merged;
  await run(sb.from('cards').update({ raw: nextRaw }).eq('id', frontId));
  imageCache.delete(frontId);
  imageCache.delete(backId);
  return personId;
}

let pairBusy = false;

/**
 * 続けて撮った表と裏を、自動で1組にまとめる（ホームから、読み取りが終わるたびに呼ぶ）。
 * 戻り値: { merged: まとめた組の数 }
 */
export async function autoPair() {
  if (pairBusy) return { merged: 0 };
  pairBusy = true;
  try {
    let merged = 0;
    let snap = await pairSnapshot();
    // 途中で切れた「まとめ」があれば、先に終わらせる（分けたあとの名刺は、さわらない）
    const byId = new Map(snap.cards.map((c) => [c.id, c]));
    let resumed = false;
    for (const c of snap.cards) {
      for (const e of mergedOf(c)) {
        const b = byId.get(e.card_id);
        if (!b || rawOf(b).no_pair === true || c.status !== 'done' || !(b.status === 'done' || blankBack(b))) continue;
        if (await mergeCards(c.id, b.id, { by: e.by, why: e.why })) merged += 1;
        resumed = true;
      }
    }
    if (resumed) snap = await pairSnapshot();
    for (const p of planPairs(snap)) {
      if (await mergeCards(p.front, p.back, { by: 'auto', why: p.why })) merged += 1;
    }
    return { merged };
  } finally {
    pairBusy = false;
  }
}

// ───────── 取り込んだ人が、もう登録されていないかを確かめる ─────────
// 見つけ方は dup.js。ここは、材料を集める・答えのとおりに直す。
// 答えは、名刺の dup_state に残す（null＝まだ・clear＝重なりなし・same＝同じ人・other＝別の人・before＝この仕組みより前）。

const DUP_COLS = 'id, person_id, event_id, company, title, captured_at, created_at, dup_state';
let dupBusy = false;

/**
 * 読み取りが終わって、まだ確かめていない名刺を見る。重なりの無いものには印（clear）を付け、聞くものを返す。
 * 戻り値: { asks: [...], cleared: [card_id…] }。ほかで動いている最中なら null
 *   ask = { kind: 'attached' | 'separate', person_id,
 *           card: { id, ids: [id, 続けて撮った名刺…], name, company, title, captured_at, path, has_memo },
 *           candidates: [{ id, name, kana, company, title, created_at, path, mail: 'sent' | 'draft' | '', sent_at, reasons: [...] }] }
 */
export async function checkDups() {
  if (dupBusy) return null;
  dupBusy = true;
  try {
    const pending = ((await run(sb.from('cards').select(DUP_COLS + ', raw, memo').eq('status', 'done').is('dup_state', null)
      .order('captured_at').limit(40))) || []).filter((c) => c.person_id);
    if (!pending.length) return { asks: [], cleared: [] };
    const [people, cards, contacts] = await Promise.all([
      fetchAll(() => sb.from('people').select('id, name, kana, created_at').order('created_at', { ascending: false }), 5000),
      fetchAll(() => sb.from('cards').select(DUP_COLS).order('captured_at', { ascending: false }), 5000),
      fetchAll(() => sb.from('contacts').select('person_id, card_id, kind, value').in('kind', ['email', 'tel']).order('created_at'), 10000),
    ]);
    const verdicts = findDups({ pending, cards, people, contacts });
    const cleared = verdicts.filter((v) => v.verdict === 'clear').map((v) => v.card_id);
    if (cleared.length) await run(sb.from('cards').update({ dup_state: 'clear' }).in('id', cleared).is('dup_state', null));
    const found = verdicts.filter((v) => v.verdict === 'ask');
    if (!found.length) return { asks: [], cleared };

    // 画面に出す材料（名前・会社・写真・お礼メールの様子）
    const personById = new Map(people.map((p) => [p.id, p]));
    const cardById = new Map(cards.map((c) => [c.id, c]));
    const pendingById = new Map(pending.map((c) => [c.id, c]));
    const latestCard = (pid, skip) => cards.find((c) => c.person_id === pid && !skip.has(c.id)) || null; // cards は新しい順
    const candIds = uniq(found.flatMap((v) => v.candidates.map((k) => k.person_id)));
    const mails = (await run(sb.from('mails').select('person_id, status, sent_at').in('person_id', candIds))) || [];
    const shown = [];
    for (const v of found) {
      const skip = new Set([v.card_id, ...v.mates]);
      shown.push({ id: v.card_id, status: 'done' });
      for (const k of v.candidates) { const lc = latestCard(k.person_id, skip); if (lc) shown.push({ id: lc.id, status: 'done' }); }
    }
    const images = await imagesForCards(shown);
    const pathOf = (cardId) => { const list = cardId ? images.get(cardId) : null; return list && list.length ? list[0].storage_path : ''; };
    const asks = found.map((v) => {
      const c = pendingById.get(v.card_id);
      const me = personById.get(v.person_id) || {};
      const read = rawOf(c).person && typeof rawOf(c).person === 'object' ? rawOf(c).person : {};
      const skip = new Set([v.card_id, ...v.mates]);
      return {
        kind: v.kind,
        person_id: v.person_id,
        card: {
          id: c.id, ids: [c.id, ...v.mates], name: read.name || (v.kind === 'separate' ? me.name : '') || '',
          company: c.company || '', title: c.title || '', captured_at: c.captured_at, path: pathOf(c.id),
          has_memo: [c.id, ...v.mates].some((id) => !isBlank((pendingById.get(id) || {}).memo)),
        },
        candidates: v.candidates.map((k) => {
          const p = personById.get(k.person_id) || {};
          const lc = latestCard(k.person_id, skip);
          const mine = mails.filter((m) => m.person_id === k.person_id);
          const sent = mine.filter((m) => m.status === 'sent').map((m) => m.sent_at || '').sort().pop();
          return {
            id: k.person_id, name: p.name || '', kana: p.kana || '', company: (lc && lc.company) || '', title: (lc && lc.title) || '',
            created_at: p.created_at, path: pathOf(lc && lc.id), reasons: k.reasons,
            mail: sent !== undefined ? 'sent' : (mine.some((m) => m.status === 'draft') ? 'draft' : ''), sent_at: sent || null,
            cards: cards.filter((x) => x.person_id === k.person_id && !skip.has(x.id)).length,
          };
        }),
      };
    }).filter((a) => cardById.has(a.card.id));
    return { asks, cleared };
  } finally {
    dupBusy = false;
  }
}

/** 名刺に、確かめた結果の印を付ける */
export async function setDupState(cardIds, state) {
  const ids = uniq(cardIds);
  if (ids.length) await run(sb.from('cards').update({ dup_state: state }).in('id', ids));
}

/**
 * (ア)「別の人として登録する」: 前から居る人に足された名刺を、その人から外して、新しい人にする。
 * この名刺で足された連絡先・出会い・メールを、新しい人へ移す。新しい人の id を返す。
 */
export async function detachCards(cardIds) {
  const ids = uniq(cardIds);
  const cards = ((await run(sb.from('cards').select(PAIR_COLS).in('id', ids).order('captured_at'))) || []);
  if (!cards.length) throw new AppError('名刺が見つかりません');
  const from = cards[0].person_id;
  const person = { name: null, kana: null, roman: null };
  for (const c of cards) {
    const p = rawOf(c).person && typeof rawOf(c).person === 'object' ? rawOf(c).person : {};
    for (const k of ['name', 'kana', 'roman']) if (isBlank(person[k]) && !isBlank(p[k])) person[k] = String(p[k]).trim();
  }
  const np = await run(sb.from('people').insert(person).select('id').single());
  await run(sb.from('cards').update({ person_id: np.id, dup_state: 'other' }).in('id', ids));
  if (from) {
    await run(sb.from('contacts').update({ person_id: np.id }).in('card_id', ids).eq('person_id', from));
    await run(sb.from('encounters').update({ person_id: np.id }).in('card_id', ids).eq('person_id', from));
    await run(sb.from('mails').update({ person_id: np.id }).in('card_id', ids).eq('person_id', from));
  }
  // この名刺に書いてあったのに、もとの人が前から持っていたので足されなかった連絡先を、読み取った中身から足す
  const have = new Set(((await run(sb.from('contacts').select('kind, value').eq('person_id', np.id))) || []).map(contactSame));
  const add = [];
  for (const c of cards) {
    for (const k of Array.isArray(rawOf(c).contacts) ? rawOf(c).contacts : []) {
      if (!k || !k.kind || !k.value || have.has(contactSame(k))) continue;
      have.add(contactSame(k));
      add.push({ person_id: np.id, card_id: c.id, kind: k.kind, value: k.value, label: k.label || null });
    }
  }
  if (add.length) await run(sb.from('contacts').insert(add));
  const enc = await run(sb.from('encounters').select('id').eq('person_id', np.id).limit(1));
  if (!(enc || []).length) {
    const at = new Date(cards[0].captured_at);
    await run(sb.from('encounters').insert({
      person_id: np.id, event_id: cards[0].event_id || null, card_id: cards[0].id,
      met_on: todayJST(Number.isNaN(at.getTime()) ? new Date() : at),
    }));
  }
  if (from) peopleCache.delete(from);
  return np.id;
}

/** (ア)「この名刺は取り込まない」: この名刺で足された連絡先・出会い・下書きと、名刺そのものを消す。前から居る人は、そのまま */
export async function dropAttachedCards(cardIds, personId) {
  const ids = uniq(cardIds);
  if (!ids.length) return;
  await run(sb.from('contacts').delete().in('card_id', ids).eq('person_id', personId));
  await run(sb.from('encounters').delete().in('card_id', ids).eq('person_id', personId));
  await run(sb.from('mails').delete().in('card_id', ids).eq('person_id', personId).eq('status', 'draft'));
  for (const id of ids) await deleteCard(id);
  peopleCache.delete(personId);
}

/**
 * (イ)「同じ人にまとめる」: 人 dropId の名刺・連絡先・出会い・メール・メモを、人 keepId へ移して、dropId を消す。
 *   ・同じ連絡先・同じ日の同じ会の出会いは、二重にしない
 *   ・下書きは、まとめる先にもう下書きがあって、移す側のが手つかずなら、移さずに消す（下書きが2通にならないように）
 * 聞かれた名刺（cardId）は最後に移す。途中で切れても、もう一度「まとめる」を押せば、続きから終われる。
 */
export async function mergePeople(keepId, dropId, { cardId = null } = {}) {
  if (!keepId || !dropId || keepId === dropId) throw new AppError('まとめる人の指定が正しくありません');
  const [keep, drop] = await Promise.all([
    run(sb.from('people').select('id, name, kana, roman, memo').eq('id', keepId).maybeSingle()),
    run(sb.from('people').select('id, name, kana, roman, memo').eq('id', dropId).maybeSingle()),
  ]);
  if (!keep) throw new AppError('まとめる先の人が見つかりません');
  if (!drop) { if (cardId) await setDupState([cardId], 'same'); return false; }
  const [kc, dc, ke, de, km, dm, dcards] = await Promise.all([
    run(sb.from('contacts').select('id, kind, value').eq('person_id', keepId)),
    run(sb.from('contacts').select('id, kind, value').eq('person_id', dropId).order('created_at')),
    run(sb.from('encounters').select('id, event_id, met_on').eq('person_id', keepId)),
    run(sb.from('encounters').select('id, event_id, met_on').eq('person_id', dropId)),
    run(sb.from('mails').select('id, status, created_at, updated_at').eq('person_id', keepId)),
    run(sb.from('mails').select('id, status, created_at, updated_at').eq('person_id', dropId)),
    run(sb.from('cards').select('id').eq('person_id', dropId)),
  ]);
  // 連絡先
  const loose = (c) => contactKey(c) || contactSame(c);
  const have = new Set((kc || []).map(loose));
  for (const c of dc || []) {
    if (have.has(loose(c))) { await run(sb.from('contacts').delete().eq('id', c.id)); continue; }
    have.add(loose(c));
    await run(sb.from('contacts').update({ person_id: keepId }).eq('id', c.id));
  }
  // 出会い
  const encKey = (e) => `${e.met_on}|${e.event_id || ''}`;
  const met = new Set((ke || []).map(encKey));
  for (const e of de || []) {
    if (met.has(encKey(e))) { await run(sb.from('encounters').delete().eq('id', e.id)); continue; }
    met.add(encKey(e));
    await run(sb.from('encounters').update({ person_id: keepId }).eq('id', e.id));
  }
  // メール
  const hasDraft = (km || []).some((m) => m.status === 'draft');
  for (const m of dm || []) {
    const untouched = m.status === 'draft' && Math.abs(Date.parse(m.updated_at) - Date.parse(m.created_at)) < 2000;
    if (hasDraft && untouched) await run(sb.from('mails').delete().eq('id', m.id));
    else await run(sb.from('mails').update({ person_id: keepId }).eq('id', m.id));
  }
  // メモと、空いている名前
  const patch = {};
  const memo = joinMemo(keep.memo, drop.memo).slice(0, 4000);
  if (memo !== String(keep.memo || '').trim()) patch.memo = memo;
  for (const k of ['name', 'kana', 'roman']) if (isBlank(keep[k]) && !isBlank(drop[k])) patch[k] = drop[k];
  if (Object.keys(patch).length) await run(sb.from('people').update({ ...patch, updated_at: nowIso() }).eq('id', keepId));
  // 名刺（聞かれた名刺は最後）
  const rest = (dcards || []).map((c) => c.id).filter((id) => id !== cardId);
  if (rest.length) await run(sb.from('cards').update({ person_id: keepId }).in('id', rest));
  if (cardId) await run(sb.from('cards').update({ person_id: keepId, dup_state: 'same' }).eq('id', cardId));
  // 名刺が残っていないことを確かめてから、人を消す
  const left = await run(sb.from('cards').select('id').eq('person_id', dropId));
  if ((left || []).length) throw new AppError('名刺を移しきれなかったので、まとめるのをやめました');
  await run(sb.from('mails').delete().eq('person_id', dropId));
  await run(sb.from('encounters').delete().eq('person_id', dropId));
  await run(sb.from('contacts').delete().eq('person_id', dropId));
  await run(sb.from('people').delete().eq('id', dropId));
  peopleCache.delete(keepId);
  peopleCache.delete(dropId);
  return true;
}

/**
 * 人の画面から、あとで「同じ人」にまとめ直す。人 dropId を、人 keepId にまとめる。
 * まだ確かめていない名刺には「同じ人」の印を付ける（まとめたあとで、もう一度聞かないように）。
 */
export async function mergePeopleByHand(keepId, dropId) {
  const open = ((await run(sb.from('cards').select('id').eq('person_id', dropId).is('dup_state', null))) || []).map((c) => c.id);
  await mergePeople(keepId, dropId);
  await setDupState(open, 'same');
}

/**
 * 「もう登録されている人かもしれません」への答えを、そのとおりに行う。
 *   action: 'same'（同じ人にまとめる）・'other'（別の人として登録する）・'drop'（この名刺は取り込まない）
 *   candidateId: 'same' のときの、まとめる先の人
 */
export async function answerDup(ask, action, candidateId = null) {
  const ids = ask.card.ids;
  if (ask.kind === 'attached') {
    if (action === 'same') await setDupState(ids, 'same');
    else if (action === 'other') await detachCards(ids);
    else if (action === 'drop') await dropAttachedCards(ids, ask.person_id);
  } else if (action === 'same') await mergePeople(candidateId, ask.person_id, { cardId: ask.card.id });
  else if (action === 'other') await setDupState(ids, 'other');
  else if (action === 'drop') await deletePerson(ask.person_id);
}

// ───────── 一覧 ─────────

/** 1回で取れる行数に上限（1000）があるので、ページに分けて全部取る */
async function fetchAll(makeQuery, max) {
  const PAGE = 1000;
  const out = [];
  for (let from = 0; from < max; from += PAGE) {
    const rows = (await run(makeQuery().range(from, from + PAGE - 1))) || [];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/**
 * 一覧と検索のもとになるデータ。人ごとに「いちばん新しい会社・肩書」と連絡先をまとめる。
 * 戻り値: [{ id, name, kana, roman, created_at, company, title, contacts:[値…] }]
 */
export async function listPeopleIndex() {
  const [people, cards, contacts] = await Promise.all([
    fetchAll(() => sb.from('people').select('id, name, kana, roman, created_at, updated_at').order('created_at', { ascending: false }), 1000),
    fetchAll(() => sb.from('cards').select('person_id, company, title, captured_at').order('captured_at', { ascending: false }), 5000),
    fetchAll(() => sb.from('contacts').select('person_id, kind, value').order('created_at'), 10000),
  ]);
  const byPerson = new Map(people.map((p) => [p.id, { ...p, company: '', title: '', companies: [], contacts: [] }]));
  for (const c of cards) {
    const p = c.person_id && byPerson.get(c.person_id);
    if (!p) continue;
    if (c.company) {
      if (!p.company) { p.company = c.company; p.title = c.title || ''; } // 新しい順に並んでいるので最初の1つ＝最新
      p.companies.push(c.company);
    }
  }
  for (const c of contacts) {
    const p = byPerson.get(c.person_id);
    if (p && c.value) p.contacts.push(c.value);
  }
  return [...byPerson.values()];
}

/**
 * 同じ組織の人（名刺の会社名が、この人の名刺のどれかと同じ人）。本人は入れない。
 * 「同じ」は pair.js の orgKey（空白・全角半角・（株）の書き方のちがいだけを吸収）で決める。
 * 戻り値: [{ id, name, kana, company, title }]（ふりがな順）
 */
export async function listOrgMates(personId, companies) {
  const keys = new Set((companies || []).map(orgKey).filter(Boolean));
  if (!keys.size) return [];
  const cards = await fetchAll(() => sb.from('cards').select('person_id, company, title, captured_at').order('captured_at', { ascending: false }), 5000);
  const hit = new Map(); // person_id → いちばん新しい、同じ組織の名刺の会社・肩書
  for (const c of cards) {
    if (!c.person_id || c.person_id === personId || hit.has(c.person_id)) continue;
    if (keys.has(orgKey(c.company))) hit.set(c.person_id, { company: c.company, title: c.title || '' });
  }
  const ids = [...hit.keys()];
  const people = [];
  for (let i = 0; i < ids.length; i += 200) {
    people.push(...((await run(sb.from('people').select('id, name, kana').in('id', ids.slice(i, i + 200)))) || []));
  }
  const kana = (p) => p.kana || p.name || '';
  return people
    .map((p) => ({ ...p, ...hit.get(p.id) }))
    .sort((a, b) => kana(a).localeCompare(kana(b), 'ja'));
}

// ───────── 設定 ─────────

/** settings.data の中身（無ければ空） */
export async function getSettings() {
  const row = await run(sb.from('settings').select('data').limit(1).maybeSingle());
  return (row && row.data) || {};
}

/** 設定を書きかえる（ほかの項目は残す）。書きかえ後の全体を返す */
export async function saveSettings(patch) {
  const current = await getSettings();
  const data = { ...current, ...patch };
  await run(sb.from('settings').upsert({ data, updated_at: nowIso() }, { onConflict: 'owner_id' }));
  return data;
}
