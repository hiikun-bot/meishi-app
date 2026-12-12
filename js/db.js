// サーバー（Supabase）とのやり取りを全部ここに集める。
// 画面のコードは Supabase を直接さわらず、この中の関数だけを呼ぶ。
// 「?mock=1」を付けて開くと、本物のサーバーには一切つながず、
// 手元の見本データ（js/mock.js）で同じ関数が動く（画面の確認・テスト用）。

import { SUPABASE_URL, SUPABASE_KEY, FUNCTIONS_BASE, BUCKET } from '../config.js';
import { AppError, jaError, isNetworkError } from './util.js';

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
  await run(sb.from('profiles').upsert({ id: user.id }, { onConflict: 'id', ignoreDuplicates: true }));
  const row = await run(sb.from('profiles').select('role, display_name').eq('id', user.id).maybeSingle());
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

// ───────── 名刺 ─────────

const CARD_COLS = 'id, person_id, event_id, kind, company, title, status, read_error, captured_at, created_at, updated_at';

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

const peopleCache = new Map(); // id → { id, name, kana }

/** 人の名前をまとめて取る。Map(id → 行)。fresh=true で取り直す */
export async function peopleByIds(ids, { fresh = false } = {}) {
  const want = uniq(ids);
  const need = fresh ? want : want.filter((id) => !peopleCache.has(id));
  if (need.length) {
    const rows = await run(sb.from('people').select('id, name, kana').in('id', need));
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

export async function uploadCardImage(path, blob) {
  let res;
  try {
    res = await sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: true });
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
    run(sb.from('cards').select(CARD_COLS).eq('person_id', id).order('captured_at', { ascending: false })),
    run(sb.from('contacts').select('id, card_id, kind, value, label, created_at').eq('person_id', id).order('created_at')),
    run(sb.from('encounters').select('id, event_id, card_id, met_on, note, created_at').eq('person_id', id).order('met_on', { ascending: false })),
    run(sb.from('mails').select('id, card_id, status, to_email, subject, body, business_line, sent_at, created_at, updated_at')
      .eq('person_id', id).order('created_at', { ascending: false })),
  ]);
  if (!person) return null;
  const images = await imagesForCards(cards || []);
  const eventIds = uniq([...(encounters || []).map((e) => e.event_id), ...(cards || []).map((c) => c.event_id)]);
  const events = eventIds.length ? await run(sb.from('events').select(EVENT_COLS).in('id', eventIds)) : [];
  const evMap = new Map((events || []).map((e) => [e.id, e]));
  return {
    person,
    cards: (cards || []).map((c) => ({ ...c, images: images.get(c.id) || [], event: evMap.get(c.event_id) || null })),
    contacts: contacts || [],
    encounters: (encounters || []).map((e) => ({ ...e, event: evMap.get(e.event_id) || null })),
    mails: mails || [],
  };
}

export async function updatePerson(id, { name, kana, roman, memo }) {
  await run(sb.from('people').update({ name, kana, roman, memo, updated_at: nowIso() }).eq('id', id));
  peopleCache.delete(id);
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
