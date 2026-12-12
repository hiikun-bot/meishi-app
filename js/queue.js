// 撮った名刺を、いったんスマホの中（IndexedDB＝ブラウザ内の保管場所）に置いてから
// 1件ずつ順番にサーバーへ送る係。電波がなくても撮り続けられ、つながったら自動で送る。
//
// 保管場所:
//   queue  … まだ送り終えていない名刺 { id, uid, event_id, captured_at, images:[{seq, blob, width, height}], tries, last_error }
//            送信ずみの名刺に足す写真も、ここに入る { id, append_to: 足す先の名刺, uid, captured_at, images:[{key, blob, width, height}], … }
//   kv     … 撮りかけの束（途中でアプリが閉じても残す）
//   thumbs … ホームの一覧に出す小さな画像（この端末で撮った分だけ。通信なしですぐ出せる）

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

// ───────── お知らせ（件数が変わった・送信が進んだ） ─────────

export const queueEvents = new EventTarget();
const emit = (type = 'change', detail = null) => queueEvents.dispatchEvent(new CustomEvent(type, { detail }));

// ───────── 未送信の名刺 ─────────

/** 未送信の名刺を古い順に返す */
export async function listQueue() {
  const all = (await tx('queue', 'readonly', (s) => s.getAll())) || [];
  return all.sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at)));
}

export async function countQueue() {
  return (await tx('queue', 'readonly', (s) => s.count())) || 0;
}

/** 1人分の束を「未送信」に入れる */
export async function enqueueCard(entry) {
  await tx('queue', 'readwrite', (s) => s.put({ tries: 0, last_error: null, ...entry }));
  emit();
}

/** 送信ずみの名刺に足す写真を「未送信」に入れる（entry.append_to が足す先の名刺） */
export async function enqueueAppend(entry) {
  await enqueueCard(entry);
}

export async function removeEntry(id) {
  await tx('queue', 'readwrite', (s) => s.delete(id));
  emit();
}

async function putEntry(entry) {
  await tx('queue', 'readwrite', (s) => s.put(entry));
}

// ───────── 撮りかけの束 ─────────

export async function saveTray(tray) {
  try {
    await tx('kv', 'readwrite', (s) => s.put(tray, 'tray'));
  } catch (e) {
    /* 残せなくても、画面を開いている間は使える */
  }
}

export async function loadTray() {
  try {
    return (await tx('kv', 'readonly', (s) => s.get('tray'))) || null;
  } catch (e) {
    return null;
  }
}

export async function clearTray() {
  try {
    await tx('kv', 'readwrite', (s) => s.delete('tray'));
  } catch (e) {
    /* 無視 */
  }
}

// ───────── 一覧用の小さな画像 ─────────

export async function putThumb(cardId, blob) {
  try {
    await tx('thumbs', 'readwrite', (s) => s.put({ id: cardId, blob, at: Date.now() }));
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
    return new Map(all.map((t) => [t.id, t.blob]));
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

export const getReadNotes = () => memoGet(READ_NOTE_KEY);
export const setReadNote = (cardId, message) => memoSet(READ_NOTE_KEY, cardId, message);
export const clearReadNote = (cardId) => memoClear(READ_NOTE_KEY, cardId);

// ───────── 送信の本体 ─────────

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
 * 呼ぶ場面: 束を保存したとき／電波が戻ったとき／画面に戻ってきたとき／アプリを開いたとき／「今すぐ送る」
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
  for (const entry of entries) {
    if (!currentUser) return;
    if (entry.uid && entry.uid !== currentUser.id) continue; // 別の人がこの端末で撮った分は送らない
    const result = await sendEntry(entry, currentUser.id);
    if (result === 'network') return; // 電波が原因なら、次のきっかけまで待つ
  }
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
  try {
    entry.tries = (entry.tries || 0) + 1;
    entry.last_error = null;
    await putEntry(entry);
    emit('progress', { id: entry.id });

    if (retry) {
      // 前回、返事を受け取る前に切れただけで、サーバー側ではもう先へ進んでいるかもしれない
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
      await db.insertCardIfMissing({
        id: entry.id,
        event_id: entry.event_id || null,
        status: 'uploading',
        captured_at: entry.captured_at,
      });
      const rows = [];
      for (const im of entry.images) {
        const path = `${uid}/${entry.id}/${im.seq}.jpg`;
        await db.uploadCardImage(path, im.blob);
        rows.push({ card_id: entry.id, seq: im.seq, storage_path: path, width: im.width, height: im.height });
      }
      await db.upsertCardImages(rows);
      await db.markCardUploaded(entry.id);
      reachedUploaded = true;
      entry.uploaded = true;
      await putEntry(entry);
      emit('progress', { id: entry.id });
    }

    const res = await db.readRequest(entry.id);
    clearReadError(entry.id);
    // 受け付けられたが、まだ自動では始まらない場合のひとこと（エラーではない）
    if (res && res.fired === false && res.message) setReadNote(entry.id, res.message);
    else clearReadNote(entry.id);
    await removeEntry(entry.id);
    return 'done';
  } catch (e) {
    const network = isNetworkError(e);
    if (reachedUploaded && !network) {
      // 画像は届いている。読み取りの依頼だけ断られた → 控えを残して未送信からは外す（ホームでやり直せる）
      setReadError(entry.id, e.message);
      try { await removeEntry(entry.id); } catch (e2) { /* 無視 */ }
      emit('notice', { message: e.message, error: true });
      return 'error';
    }
    entry.last_error = network ? null : String((e && e.message) || e);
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
  try {
    entry.tries = (entry.tries || 0) + 1;
    entry.last_error = null;
    await putEntry(entry);
    emit('progress', { id: entry.id });

    if (entry.uploaded) {
      reachedUploaded = true;
    } else {
      const status = await db.getCardStatus(cardId);
      if (!status) {
        // 足す先の名刺が、もう無い（消された）
        await removeEntry(entry.id);
        emit('notice', { message: '写真を足す先の名刺が見つかりませんでした（消されたかもしれません）', error: true });
        return 'error';
      }
      const items = [];
      for (const im of entry.images) {
        const path = `${uid}/${cardId}/add-${im.key}.jpg`;
        await db.uploadCardImage(path, im.blob);
        items.push({ storage_path: path, width: im.width, height: im.height });
      }
      await db.appendCardImages(cardId, items);
      reachedUploaded = true;
      entry.uploaded = true;
      await putEntry(entry);
      emit('progress', { id: entry.id });
    }

    const res = await db.readRequest(cardId);
    clearReadError(cardId);
    if (res && res.fired === false && res.message) setReadNote(cardId, res.message);
    else clearReadNote(cardId);
    await removeEntry(entry.id);
    return 'done';
  } catch (e) {
    const network = isNetworkError(e);
    if (reachedUploaded && !network) {
      // 写真は足せた。読み取りの依頼だけ断られた → 控えを残して未送信からは外す（ホームでやり直せる）
      setReadError(cardId, e.message);
      try { await removeEntry(entry.id); } catch (e2) { /* 無視 */ }
      emit('notice', { message: e.message, error: true });
      return 'error';
    }
    entry.last_error = network ? null : String((e && e.message) || e);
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
