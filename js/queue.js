// 撮った名刺を、いったんスマホの中（IndexedDB＝ブラウザ内の保管場所）に置いてから
// 1件ずつ順番にサーバーへ送る係。電波がなくても撮り続けられ、つながったら自動で送る。
//
// 保管場所:
//   queue  … まだ送り終えていない名刺 { id, uid, event_id, captured_at, images:[{seq, img, width, height}], tries, last_error }
//            送信ずみの名刺に足す写真も、ここに入る { id, append_to: 足す先の名刺, uid, captured_at, images:[{key, img, width, height}], … }
//            img は、写真のデータを置いた場所の名前（kv の 'q-img:<名刺>:<番号>'）
//   kv     … 撮りかけの束（'tray'＝並び順と印／'tray-img:<番号>'＝写真1枚ずつ）と、未送信の写真のデータ（'q-img:…'）
//   thumbs … ホームの一覧に出す小さな画像（この端末で撮った分だけ。通信なしですぐ出せる）
//
// 写真のデータは「バイトの並び」（ArrayBuffer）で置く。Blob のままは置かない（下の「写真のデータの持ち方」）。

import * as db from './db.js';
import { isNetworkError, store } from './util.js';

const DB_NAME = db.isMock ? 'meishi-mock' : 'meishi';
const DB_VERSION = 1;
const THUMB_KEEP = 200;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) { reject(new Error('このブラウザでは、撮った名刺を一時的に置いておく場所が使えません')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('thumbs')) d.createObjectStore('thumbs', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('保管場所を開けませんでした'));
    req.onblocked = () => reject(new Error('保管場所を開けませんでした（ほかのタブを閉じてください）'));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

/** IndexedDB の1回の操作を Promise にする */
async function tx(storeName, mode, fn) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const t = d.transaction(storeName, mode);
    let result;
    const req = fn(t.objectStore(storeName));
    if (req) req.onsuccess = () => { result = req.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error || new Error('保管に失敗しました'));
    t.onabort = () => reject(t.error || new Error('保管に失敗しました（空き容量が足りないかもしれません）'));
  });
}

/** 2つ以上の保管場所を、1回の操作でまとめて書く（途中で切れたら、全部なかったことになる） */
async function txMany(storeNames, fn) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const t = d.transaction(storeNames, 'readwrite');
    fn((name) => t.objectStore(name));
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error || new Error('保管に失敗しました'));
    t.onabort = () => reject(t.error || new Error('保管に失敗しました（空き容量が足りないかもしれません）'));
  });
}

// ───────── 写真のデータの持ち方 ─────────
//
// スマホの中（IndexedDB）には、写真を「バイトの並び」（ArrayBuffer）で置く。Blob のままは置かない。
// サーバーへ送るときも、メモリに読み出したバイトの並びを送る。
//
// 理由: iPhone は、IndexedDB に置いた Blob を「スマホの中の別のファイル」として持ち、取り出した Blob はそのファイルを指すだけになる。
//   2026-12-13、さとるさんの iPhone で未送信が8件たまったまま、写真を送る通信が1回もサーバーに届かなかった
//   （名刺の受付の行は作れているのに、写真を送るところだけが、通信に出る前に端末の中で失敗していた。サーバーの記録で確認）。
//   手元の WebKit（Mac）では再現できず、原因は特定できていない。
//   いちばん疑わしい「ファイルを指す Blob を通信に渡す」ところを通らない形にして、失敗の理由も画面に出るようにした。

const bytesCache = new WeakMap(); // Blob → ArrayBuffer（同じ写真を何度も読み出さない）
const isBlob = (v) => typeof Blob !== 'undefined' && v instanceof Blob;
const READ_TIMEOUT_MS = 10000;

/** Blob の中身をメモリに読み出す。読めないとき・10秒たっても返らないときは、エラーにする */
async function bytesOf(blob) {
  let buf = bytesCache.get(blob);
  if (buf) return buf;
  let timer;
  try {
    buf = await Promise.race([
      blob.arrayBuffer(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('写真の読み出しが10秒たっても終わりません')), READ_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  bytesCache.set(blob, buf);
  return buf;
}

/** バイトの並びから、メモリの上の Blob を作る（スマホの中のファイルを指さない） */
function memBlob(buf, type) {
  const blob = new Blob([buf], { type: type || 'image/jpeg' });
  bytesCache.set(blob, buf);
  return blob;
}

/** 画面に出す・記録に残すための、エラーの元の言葉（「TypeError: Load failed」など） */
function rawError(e) {
  const c = (e && e.cause) || e;
  const name = (c && c.name) || '';
  const msg = String((c && c.message) || c || '');
  return (name && name !== 'Error' && !msg.startsWith(name) ? `${name}: ` : '') + msg;
}

const Q_IMG = 'q-img:'; // 未送信の写真のデータ（kv）。'q-img:<名刺>:<番号>'
const TRAY_IMG = 'tray-img:'; // 撮りかけの写真のデータ（kv）
const keysFrom = (prefix) => IDBKeyRange.bound(prefix, `${prefix}\uffff`);

async function getBytes(key) {
  const rec = await tx('kv', 'readonly', (s) => s.get(key));
  return rec && rec.buf ? memBlob(rec.buf, rec.type) : null;
}

// ───────── お知らせ（件数が変わった・送信が進んだ） ─────────

export const queueEvents = new EventTarget();
const emit = (type = 'change', detail = null) => queueEvents.dispatchEvent(new CustomEvent(type, { detail }));

// ───────── 未送信の名刺 ─────────

/** 未送信の名刺を古い順に返す */
export async function listQueue() {
  const all = (await tx('queue', 'readonly', (s) => s.getAll())) || [];
  const broken = memoGet(BROKEN_KEY);
  for (const e of all) if (!e.last_error && broken[e.id]) e.last_error = broken[e.id];
  return all.sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at)));
}

export async function countQueue() {
  return (await tx('queue', 'readonly', (s) => s.count())) || 0;
}

/** 写真のデータを置く場所の名前を付ける（まだ付いていない写真だけ） */
function nameImages(entry) {
  (entry.images || []).forEach((im, i) => {
    if (!im.img) im.img = `${Q_IMG}${entry.id}:${im.seq != null ? im.seq : (im.key || i + 1)}`;
  });
}

/** 置く形: 写真のデータ（blob）は入れず、置いた場所の名前（img）だけを持つ */
const storedForm = (entry) => ({ ...entry, images: (entry.images || []).map(({ blob, ...rest }) => rest) });

/** 名刺の記録と、その写真のデータを、まとめて置く */
async function writeEntryWithBytes(entry) {
  nameImages(entry);
  const parts = [];
  for (const im of entry.images || []) parts.push([im.img, { buf: await bytesOf(im.blob), type: im.blob.type || 'image/jpeg' }]);
  await txMany(['queue', 'kv'], (store) => {
    for (const [key, rec] of parts) store('kv').put(rec, key);
    store('queue').put(storedForm(entry));
  });
}

/** 1人分の束を「未送信」に入れる。entry.images は [{ seq, blob, width, height }] */
export async function enqueueCard(entry) {
  await writeEntryWithBytes({ tries: 0, last_error: null, ...entry, images: (entry.images || []).map((im) => ({ ...im })) });
  emit();
}

/** 送信ずみの名刺に足す写真を「未送信」に入れる（entry.append_to が足す先の名刺） */
export async function enqueueAppend(entry) {
  await enqueueCard(entry);
}

export async function removeEntry(id) {
  await txMany(['queue', 'kv'], (store) => {
    store('queue').delete(id);
    store('kv').delete(keysFrom(`${Q_IMG}${id}:`));
  });
  memoClear(BROKEN_KEY, id);
  emit();
}

/** 記録だけを書き直す（回数・理由など）。写真のデータには触らない */
async function putEntry(entry) {
  await tx('queue', 'readwrite', (s) => s.put(storedForm(entry)));
}

/**
 * 送る前に、写真のデータをメモリに読み出す。戻り値は { entry }（images に blob が入る）か、読めなければ { error }。
 * 版0.1.22 までに置いた記録は Blob のままなので、読み出せたら今の形（バイトの並び）に置き直す。
 * 読めなかった記録には手を付けない（あとで読めるようになるかもしれないので、消さない・書き直さない）。
 */
async function openEntry(raw) {
  const images = [];
  let old = false;
  try {
    for (const im of raw.images || []) {
      const { blob, ...rest } = im;
      let mem = null;
      if (im.img) mem = await getBytes(im.img);
      if (!mem && isBlob(blob)) {
        mem = memBlob(await bytesOf(blob), blob.type);
        old = true;
        delete rest.img;
      }
      if (!mem) throw new Error('写真のデータが見つかりません');
      images.push({ ...rest, blob: mem });
    }
  } catch (e) {
    return { error: rawError(e) };
  }
  const entry = { ...raw, images };
  if (old) {
    try {
      await writeEntryWithBytes(entry);
    } catch (e) {
      return { error: `置き直せませんでした（${rawError(e)}）` };
    }
  }
  return { entry };
}

// ───────── 撮りかけの束 ─────────
//
// 「並び順と印」の記録1つ（kv の 'tray'）と、写真1枚ごとの記録（kv の 'tray-img:<番号>'）に分けて置く。
// 写真のデータは、1枚につき1回だけ書く（✓ を付け外しするたびに、全部の写真を書き直さないため）。
// 画面の側は今までどおり { blob, alt, … } の形で渡し、受け取る。

const trayIds = new WeakMap(); // Blob → 置くときの番号
const trayStored = new Set(); // いま置いてある番号
let traySeq = 0;
let trayChain = Promise.resolve(); // 保存・読み込み・消すのは、頼まれた順に1つずつ（あとの保存が、先の保存に追い越されないように）

function trayIdOf(blob) {
  let id = trayIds.get(blob);
  if (!id) {
    traySeq += 1;
    id = `${Date.now().toString(36)}-${traySeq}`;
    trayIds.set(blob, id);
  }
  return id;
}

async function writeTray(snap) {
  const meta = { v: snap.v, startedAt: snap.startedAt || null, split: true, images: [] };
  const want = new Set();
  for (const im of snap.images) {
    const { blob, alt, fing, ...rest } = im;
    if (!isBlob(blob)) continue;
    const pair = [[trayIdOf(blob), blob]];
    if (isBlob(alt)) pair.push([trayIdOf(alt), alt]);
    const fingId = isBlob(fing) ? trayIdOf(fing) : null; // 指を消す前（か後）の、もう片方
    const altId = isBlob(alt) ? pair[1][0] : null;
    if (fingId) pair.push([fingId, fing]);
    for (const [id, b] of pair) {
      want.add(id);
      if (trayStored.has(id)) continue;
      const rec = { buf: await bytesOf(b), type: b.type || 'image/jpeg' };
      await tx('kv', 'readwrite', (s) => s.put(rec, TRAY_IMG + id));
      trayStored.add(id);
    }
    meta.images.push({ ...rest, img: pair[0][0], altImg: altId, fingImg: fingId });
  }
  // 写真 → 並び順 → 要らなくなった写真、の順に書く（途中で切れても、並び順が指す写真は必ずある）
  await tx('kv', 'readwrite', (s) => s.put(meta, 'tray'));
  for (const id of [...trayStored]) {
    if (want.has(id)) continue;
    await tx('kv', 'readwrite', (s) => s.delete(TRAY_IMG + id));
    trayStored.delete(id);
  }
}

export function saveTray(tray) {
  // 頼まれた時点の中身を写しておく（保存を待つあいだに、画面の側で書き換わるため）
  const snap = { ...tray, images: (tray.images || []).map((im) => ({ ...im })) };
  trayChain = trayChain.then(() => writeTray(snap)).catch(() => { /* 残せなくても、画面を開いている間は使える */ });
  return trayChain;
}

async function readTray() {
  const saved = await tx('kv', 'readonly', (s) => s.get('tray'));
  if (!saved || !Array.isArray(saved.images)) return null;
  const images = [];
  for (const im of saved.images) {
    if (!im) continue;
    const { img, altImg, fingImg, blob, alt, ...rest } = im;
    try {
      const out = { ...rest };
      if (saved.split) {
        out.blob = await getBytes(TRAY_IMG + img);
        if (!out.blob) continue;
        trayIds.set(out.blob, img);
        trayStored.add(img);
        if (altImg) {
          out.alt = await getBytes(TRAY_IMG + altImg);
          if (out.alt) { trayIds.set(out.alt, altImg); trayStored.add(altImg); }
        }
        if (fingImg) {
          out.fing = await getBytes(TRAY_IMG + fingImg);
          if (out.fing) { trayIds.set(out.fing, fingImg); trayStored.add(fingImg); }
        }
      } else {
        // 版0.1.22 までの形（Blob のまま）。読み出して、メモリの上の Blob に作り直す
        if (!isBlob(blob)) continue;
        out.blob = memBlob(await bytesOf(blob), blob.type);
        try { if (isBlob(alt)) out.alt = memBlob(await bytesOf(alt), alt.type); } catch (e) { /* 控えは無くてもよい */ }
      }
      if (!out.alt) out.alt = null;
      images.push(out);
    } catch (e) {
      /* 読み出せない写真は、戻さない */
    }
  }
  return { v: saved.v, startedAt: saved.startedAt || null, images };
}

export function loadTray() {
  const p = trayChain.then(readTray).catch(() => null);
  trayChain = p.then(() => {});
  return p;
}

export function clearTray() {
  trayChain = trayChain.then(async () => {
    trayStored.clear();
    await tx('kv', 'readwrite', (s) => { s.delete('tray'); s.delete(keysFrom(TRAY_IMG)); });
  }).catch(() => { /* 無視 */ });
  return trayChain;
}

// ───────── 一覧用の小さな画像 ─────────

export async function putThumb(cardId, blob) {
  try {
    const rec = { id: cardId, buf: await bytesOf(blob), type: blob.type || 'image/jpeg', at: Date.now() };
    await tx('thumbs', 'readwrite', (s) => s.put(rec));
    const all = (await tx('thumbs', 'readonly', (s) => s.getAll())) || [];
    if (all.length > THUMB_KEEP) {
      const old = all.sort((a, b) => a.at - b.at).slice(0, all.length - THUMB_KEEP);
      for (const t of old) await tx('thumbs', 'readwrite', (s) => s.delete(t.id));
    }
  } catch (e) {
    /* 小さな画像は無くても困らない */
  }
}

/** Map(card_id → Blob) */
export async function getThumbs() {
  try {
    const all = (await tx('thumbs', 'readonly', (s) => s.getAll())) || [];
    // 版0.1.22 までに置いた分は Blob のまま（t.blob）
    return new Map(all.map((t) => [t.id, t.buf ? memBlob(t.buf, t.type) : t.blob]).filter(([, b]) => isBlob(b)));
  } catch (e) {
    return new Map();
  }
}

export async function removeThumb(cardId) {
  try {
    await tx('thumbs', 'readwrite', (s) => s.delete(cardId));
  } catch (e) {
    /* 無視 */
  }
}

// ───────── 「読み取りを頼めなかった」理由の控え ─────────
// 画像は送れたのに読み取りの依頼だけ断られた名刺について、サーバーの返事を覚えておき、
// ホームの一覧に「理由」と「もう一度読み取る」を出す。

const READ_ERR_KEY = 'meishi.readErrors';
// 読み取りは受け付けられたが、サーバーからひとこと添えられた名刺（例:「AIの自動起動は、まだ設定されていません」）。
// エラーではないので、一覧では「読み取り待ち」の下に小さく出す。
const READ_NOTE_KEY = 'meishi.readNotes';

function memoGet(key) {
  return store.get(key, {}) || {};
}

function memoSet(key, cardId, message) {
  const all = memoGet(key);
  delete all[cardId];
  all[cardId] = String(message);
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete all[k]; // 古い控えは捨てる
  store.set(key, all);
}

function memoClear(key, cardId) {
  const all = memoGet(key);
  if (cardId in all) {
    delete all[cardId];
    store.set(key, all);
  }
}

export const getReadErrors = () => memoGet(READ_ERR_KEY);
export const setReadError = (cardId, message) => memoSet(READ_ERR_KEY, cardId, message || '読み取りを頼めませんでした');
export const clearReadError = (cardId) => memoClear(READ_ERR_KEY, cardId);

// ───────── メモ（取り込んだ直後に残す）: まだサーバーへ書けていない分 ─────────
// 電波が無いとき・名刺がまだ保存待ちのときも、メモはその場で残せる。まずこの端末に置き、書けるようになったら書く。
//   { 名刺の id: { text, person_id（人のメモとして書くとき。名刺のメモなら null）, at } }
const CARD_MEMO_KEY = 'meishi.cardMemos';

export const getPendingMemos = () => store.get(CARD_MEMO_KEY, {}) || {};
export function setPendingMemo(cardId, rec) {
  const all = getPendingMemos();
  all[cardId] = { text: String(rec.text || ''), person_id: rec.person_id || null, at: Date.now() };
  store.set(CARD_MEMO_KEY, all);
}
function clearPendingMemo(cardId, at) {
  const all = getPendingMemos();
  if (!all[cardId] || (at && all[cardId].at !== at)) return; // 書いているあいだに書き直されたら、消さない
  delete all[cardId];
  store.set(CARD_MEMO_KEY, all);
}

let memoFlushing = null;
/** 置いてあるメモを、サーバーへ書く。まだ書けなかった件数を返す（名刺が保存待ち・電波が無い） */
export function flushMemos() {
  if (memoFlushing) return memoFlushing;
  memoFlushing = (async () => {
    for (const [cardId, rec] of Object.entries(getPendingMemos())) {
      try {
        const ok = rec.person_id ? await db.savePersonMemo(rec.person_id, rec.text) : await db.saveCardMemo(cardId, rec.text);
        // 人のメモとして書くはずが、その人がもう居ない（表と裏をまとめて消えた等）ときは、名刺のメモとして書く
        if (!ok && rec.person_id && await db.saveCardMemo(cardId, rec.text)) { clearPendingMemo(cardId, rec.at); continue; }
        if (ok) clearPendingMemo(cardId, rec.at);
      } catch (e) {
        if (!isNetworkError(e)) logSend('メモを書く', false, rawError(e));
      }
    }
    return Object.keys(getPendingMemos()).length;
  })().finally(() => { memoFlushing = null; });
  return memoFlushing;
}

export const getReadNotes = () => memoGet(READ_NOTE_KEY);
export const setReadNote = (cardId, message) => memoSet(READ_NOTE_KEY, cardId, message);
export const clearReadNote = (cardId) => memoClear(READ_NOTE_KEY, cardId);

// ───────── 送れなかった理由の控え・送信の記録 ─────────

// 写真のデータを読み出せなかった名刺と、その理由（記録そのものには手を付けないので、別に控える）
const BROKEN_KEY = 'meishi.queueBroken';
const BROKEN_TEXT = '写真のデータを、スマホの中から読み出せませんでした。お手数ですが、この名刺は撮り直してください';

// 送信の記録（直近の分だけ。設定の画面のいちばん下に出す）。
// 手元で再現できない不具合を、さとるさんの画面写しから追えるようにするためのもの。名刺の中身は入れない。
const SEND_LOG_KEY = 'meishi.sendLog';
const SEND_LOG_MAX = 30;

function logSend(step, ok, detail = '') {
  try {
    const all = store.get(SEND_LOG_KEY, []) || [];
    all.push({ at: Date.now(), step, ok: !!ok, detail: String(detail || '').slice(0, 160) });
    store.set(SEND_LOG_KEY, all.slice(-SEND_LOG_MAX));
  } catch (e) {
    /* 記録は残せなくてもよい */
  }
}

/** 送信の記録（古い順）。[{ at, step, ok, detail }] */
export const getSendLog = () => store.get(SEND_LOG_KEY, []) || [];

// ───────── 送信の本体 ─────────

// 電波はあるはずなのに、同じ名刺が通信で失敗し続けた回数。これ以上になったら、理由を画面に出して、後ろの名刺を先に送る
// （1件が通らないだけで、あとの名刺が全部止まったままになるのを防ぐ。2026-12-13 に実際に起きた）
const NET_TRIES_SHOW = 3;
const kb = (blob) => `${Math.max(1, Math.round(blob.size / 1024))}KB`;

let running = null;
let again = false;
let currentUser = null; // { id }。app.js がログインのたびに教える

/** 誰としてログインしているかを教える（null でログアウト） */
export function setQueueUser(user) {
  currentUser = user ? { id: user.id } : null;
}

/** 今、送信が動いているか */
export function isSending() {
  return !!running;
}

/**
 * 未送信の名刺を古い順に1件ずつ送る。同時に2つは走らせない。
 * 呼ぶ場面: 束を保存したとき／電波が戻ったとき／画面に戻ってきたとき／アプリを開いたとき／「今すぐ保存する」
 */
export function processQueue() {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do {
        again = false;
        await runOnce();
      } while (again);
    } finally {
      running = null;
      emit('idle');
    }
  })();
  return running;
}

async function runOnce() {
  if (!currentUser) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  let entries;
  try {
    entries = await listQueue();
  } catch (e) {
    return;
  }
  for (const raw of entries) {
    if (!currentUser) return;
    if (raw.uid && raw.uid !== currentUser.id) continue; // 別の人がこの端末で撮った分は送らない
    const opened = await openEntry(raw);
    if (!opened.entry) {
      // 写真のデータが読み出せない。理由を控えて、後ろの名刺へ進む（この1件で全部を止めない）
      memoSet(BROKEN_KEY, raw.id, `${BROKEN_TEXT}（${opened.error}）`);
      logSend('写真を読み出す', false, opened.error);
      emit();
      continue;
    }
    memoClear(BROKEN_KEY, raw.id);
    const result = await sendEntry(opened.entry, currentUser.id);
    // 電波が原因らしいうちは、次のきっかけまで待つ。同じ名刺だけ何度も通らないなら、後ろの名刺を先に送る
    if (result === 'network' && (opened.entry.tries || 0) < NET_TRIES_SHOW) return;
  }
}

/** 通信で失敗したときに、記録に残す理由。回数が少ないうちは出さない（電波が戻れば、自動で送れるため） */
function networkNote(entry, step, e) {
  if ((entry.tries || 0) < NET_TRIES_SHOW) return null;
  return `通信の途中で失敗しました。電波の良い所で「今すぐ保存する」を押してください（${step}：${rawError(e)}）`;
}

/**
 * 1件送る。手順は決まった順番で、途中で切れてもう一度やっても同じ結果になる。
 *   名刺の行を作る → 画像を送る → 画像の行を作る → 「送信済み」にする → AI の読み取りを頼む
 * 戻り値: 'done' | 'network'（電波が原因・あとで自動でやり直す）| 'error'（それ以外・控えに理由を残す）
 */
async function sendEntry(entry, uid) {
  if (entry.append_to) return sendAppend(entry, uid);
  const retry = (entry.tries || 0) > 0;
  let reachedUploaded = false;
  let step = '記録を書く';
  try {
    entry.tries = (entry.tries || 0) + 1;
    entry.last_error = null;
    await putEntry(entry);
    emit('progress', { id: entry.id });

    if (retry) {
      // 前回、返事を受け取る前に切れただけで、サーバー側ではもう先へ進んでいるかもしれない
      step = '前回の続きを確かめる';
      const status = await db.getCardStatus(entry.id);
      if (status && ['queued', 'reading', 'done', 'error'].includes(status)) {
        await removeEntry(entry.id);
        return 'done';
      }
    }

    if (entry.uploaded) {
      // 画像は前回すでに届いている。読み取りの依頼だけやり直す
      reachedUploaded = true;
    } else {
      step = '名刺の受付';
      await db.insertCardIfMissing({
        id: entry.id,
        event_id: entry.event_id || null,
        status: 'uploading',
        captured_at: entry.captured_at,
      });
      const rows = [];
      for (const im of entry.images) {
        step = `写真を送る（${im.seq}枚目・${kb(im.blob)}）`;
        const path = `${uid}/${entry.id}/${im.seq}.jpg`;
        await db.uploadCardImage(path, await bytesOf(im.blob));
        rows.push({ card_id: entry.id, seq: im.seq, storage_path: path, width: im.width, height: im.height });
      }
      step = '写真の記録を書く';
      await db.upsertCardImages(rows);
      await db.markCardUploaded(entry.id);
      reachedUploaded = true;
      entry.uploaded = true;
      await putEntry(entry);
      emit('progress', { id: entry.id });
    }

    step = '読み取りを頼む';
    const res = await db.readRequest(entry.id);
    clearReadError(entry.id);
    // 受け付けられたが、まだ自動では始まらない場合のひとこと（エラーではない）
    if (res && res.fired === false && res.message) setReadNote(entry.id, res.message);
    else clearReadNote(entry.id);
    await removeEntry(entry.id);
    logSend('送信', true, `写真${entry.images.length}枚`);
    return 'done';
  } catch (e) {
    const network = isNetworkError(e);
    logSend(step, false, rawError(e));
    if (reachedUploaded && !network) {
      // 画像は届いている。読み取りの依頼だけ断られた → 控えを残して未送信からは外す（ホームでやり直せる）
      setReadError(entry.id, e.message);
      try { await removeEntry(entry.id); } catch (e2) { /* 無視 */ }
      emit('notice', { message: e.message, error: true });
      return 'error';
    }
    entry.last_error = network ? networkNote(entry, step, e) : String((e && e.message) || e);
    try { await putEntry(entry); } catch (e2) { /* 無視 */ }
    emit();
    return network ? 'network' : 'error';
  }
}

/**
 * 送信ずみの名刺に、あとから撮った写真を足す。
 *   画像を送る → 画像の行を足す（番号は今ある最後の次） → もう一度 AI の読み取りを頼む
 * 画像の置き場所は1枚ごとに決まった名前なので、途中で切れてもう一度やっても同じ結果になる。
 */
async function sendAppend(entry, uid) {
  const cardId = entry.append_to;
  let reachedUploaded = false;
  let step = '記録を書く';
  try {
    entry.tries = (entry.tries || 0) + 1;
    entry.last_error = null;
    await putEntry(entry);
    emit('progress', { id: entry.id });

    if (entry.uploaded) {
      reachedUploaded = true;
    } else {
      step = '足す先の名刺を確かめる';
      const status = await db.getCardStatus(cardId);
      if (!status) {
        // 足す先の名刺が、もう無い（消された）
        await removeEntry(entry.id);
        emit('notice', { message: '写真を足す先の名刺が見つかりませんでした（消されたかもしれません）', error: true });
        return 'error';
      }
      const items = [];
      for (const im of entry.images) {
        step = `足す写真を送る（${kb(im.blob)}）`;
        const path = `${uid}/${cardId}/add-${im.key}.jpg`;
        await db.uploadCardImage(path, await bytesOf(im.blob));
        items.push({ storage_path: path, width: im.width, height: im.height });
      }
      step = '写真の記録を書く';
      await db.appendCardImages(cardId, items);
      reachedUploaded = true;
      entry.uploaded = true;
      await putEntry(entry);
      emit('progress', { id: entry.id });
    }

    step = '読み取りを頼む';
    const res = await db.readRequest(cardId);
    clearReadError(cardId);
    if (res && res.fired === false && res.message) setReadNote(cardId, res.message);
    else clearReadNote(cardId);
    await removeEntry(entry.id);
    logSend('送信（足す写真）', true, `写真${entry.images.length}枚`);
    return 'done';
  } catch (e) {
    const network = isNetworkError(e);
    logSend(step, false, rawError(e));
    if (reachedUploaded && !network) {
      // 写真は足せた。読み取りの依頼だけ断られた → 控えを残して未送信からは外す（ホームでやり直せる）
      setReadError(cardId, e.message);
      try { await removeEntry(entry.id); } catch (e2) { /* 無視 */ }
      emit('notice', { message: e.message, error: true });
      return 'error';
    }
    entry.last_error = network ? networkNote(entry, step, e) : String((e && e.message) || e);
    try { await putEntry(entry); } catch (e2) { /* 無視 */ }
    emit();
    return network ? 'network' : 'error';
  }
}

let triggersStarted = false;

/** 電波が戻ったとき・画面に戻ってきたときに、自動で送信を始める */
export function startQueueTriggers() {
  if (triggersStarted) return;
  triggersStarted = true;
  window.addEventListener('online', () => { processQueue(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') processQueue();
  });
  // スマホが「しばらく使っていないデータ」を勝手に消さないよう頼む（断られても動く）
  try {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  } catch (e) {
    /* 無視 */
  }
}
