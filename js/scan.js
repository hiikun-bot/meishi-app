// 紙のふち（四すみ）を自動で探す窓口。
// 実際の計算は scan-worker.js（裏側で動く係）が OpenCV.js を使って行う。
// OpenCV.js は大きい（約10MB）ので、「撮る」画面を開いたときに初めて読み込む。
// 読み込めない・間に合わないときは、画像全体を3%内側に寄せた四すみを返す（手で直せる）。

import { orderCorners, insetCorners } from './crop.js';

const DETECT_LONG = 640; // 探すときは小さくした写しで行う（速くて十分）

let worker = null;
let readyPromise = null;
let state = 'idle'; // idle | loading | ready | failed
let seq = 0;
const waiting = new Map(); // id → { resolve, timer }

/** 今の状態（画面の案内に使う） */
export function scannerState() {
  return state;
}

/** OpenCV の読み込みを始める（何度呼んでもよい）。準備ができたら解決する */
export function loadScanner() {
  if (readyPromise) return readyPromise;
  state = 'loading';
  readyPromise = new Promise((resolve, reject) => {
    let settled = false;
    const fail = (msg) => {
      if (settled) return;
      settled = true;
      state = 'failed';
      try { if (worker) worker.terminate(); } catch (e) { /* 無視 */ }
      worker = null;
      readyPromise = null; // 次に画面を開いたとき、もう一度試せるようにする
      for (const [, w] of waiting) { clearTimeout(w.timer); w.resolve(null); }
      waiting.clear();
      reject(new Error(msg));
    };
    try {
      if (typeof Worker !== 'function') { fail('Worker が使えません'); return; }
      worker = new Worker(new URL('./scan-worker.js', import.meta.url));
      const timer = setTimeout(() => fail('OpenCV の読み込みに時間がかかりすぎました'), 120000);
      worker.onmessage = (ev) => {
        const m = ev.data || {};
        if (m.type === 'ready') {
          clearTimeout(timer);
          settled = true;
          state = 'ready';
          resolve(true);
        } else if (m.type === 'init-error') {
          clearTimeout(timer);
          fail(m.message || 'OpenCV を読み込めませんでした');
        } else if (m.type === 'result') {
          const w = waiting.get(m.id);
          if (w) { clearTimeout(w.timer); waiting.delete(m.id); w.resolve(m); }
        }
      };
      worker.onerror = (e) => {
        clearTimeout(timer);
        if (e && e.preventDefault) e.preventDefault();
        fail((e && e.message) || 'OpenCV を読み込めませんでした');
      };
      worker.postMessage({ type: 'init', url: new URL('../vendor/opencv.js', import.meta.url).href });
    } catch (e) {
      fail(String((e && e.message) || e));
    }
  });
  // 失敗しても「未処理のエラー」にしない（呼び出し側は detectCorners の結果で判断する）
  readyPromise.catch(() => {});
  return readyPromise;
}

function request(msg, transfer, timeoutMs) {
  return new Promise((resolve) => {
    if (!worker) { resolve(null); return; }
    const id = ++seq;
    const timer = setTimeout(() => { waiting.delete(id); resolve(null); }, timeoutMs);
    waiting.set(id, { resolve, timer });
    try {
      worker.postMessage({ ...msg, id }, transfer);
    } catch (e) {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(null);
    }
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 写真（canvas）から紙の四すみを探す。
 * 戻り値: { corners:[左上,右上,右下,左下]（元の写真の座標）, found:自動で見つかったか, method }
 * outer: 「外側」の指示があるとき（中の写真や文字の四角ではなく、できるだけ外の名刺の形を採る）
 * waitMs: OpenCV がまだ読み込み中のとき、最大どれだけ待つか
 */
export async function detectCorners(source, { waitMs = 4000, debug = false, outer = false } = {}) {
  const w = source.width, h = source.height;
  const fallback = (method = 'fallback') => ({ corners: insetCorners(w, h, 0.03), found: false, method });
  try {
    const ok = await Promise.race([
      loadScanner().then(() => true, () => false),
      sleep(waitMs).then(() => false),
    ]);
    if (!ok) return fallback(state === 'failed' ? 'no-opencv' : 'not-ready');

    const scale = Math.min(1, DETECT_LONG / Math.max(w, h));
    const dw = Math.max(1, Math.round(w * scale));
    const dh = Math.max(1, Math.round(h * scale));
    const small = document.createElement('canvas');
    small.width = dw; small.height = dh;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, dw, dh);
    const img = ctx.getImageData(0, 0, dw, dh);
    small.width = 1; small.height = 1;

    const res = await request({ type: 'detect', width: dw, height: dh, data: img.data.buffer, debug, outer }, [img.data.buffer], 4000);
    if (!res || !res.corners || res.corners.length !== 4) return { ...fallback('not-found'), debug: res && res.debug, detW: dw, detH: dh };

    const sx = w / dw, sy = h / dh;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const corners = orderCorners(res.corners.map((p) => ({
      x: clamp(p.x * sx, 0, w),
      y: clamp(p.y * sy, 0, h),
    })));
    return { corners, found: true, method: res.method, grade: res.grade, clipped: !!res.clipped, ms: res.ms, areaRatio: res.areaRatio, contrast: res.contrast, candidates: res.candidates, debug: res.debug, detW: dw, detH: dh };
  } catch (e) {
    return fallback('error');
  }
}

// ───────── かざしている間の検出 ─────────

let liveCanvas = null;
let liveCtx = null;

/**
 * カメラの「いまのコマ」から紙の四すみを探す（撮る前に、画面に枠を出すため）。
 * 準備ができていなければ、待たずに null を返す。見つからないときも null。
 * 戻り値: { corners:[左上,右上,右下,左下]（動画の座標）, clipped:紙が画面からはみ出している, aspect:紙の縦横の比の見積もり（出せないときは null）, areaRatio, contrast, ms }
 */
export async function detectLive(video, { outer = false } = {}) {
  if (state !== 'ready' || !worker) return null;
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return null;
  try {
    const scale = Math.min(1, DETECT_LONG / Math.max(w, h));
    const dw = Math.max(1, Math.round(w * scale));
    const dh = Math.max(1, Math.round(h * scale));
    if (!liveCanvas) {
      liveCanvas = document.createElement('canvas');
      liveCtx = liveCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (liveCanvas.width !== dw || liveCanvas.height !== dh) { liveCanvas.width = dw; liveCanvas.height = dh; }
    liveCtx.drawImage(video, 0, 0, dw, dh);
    const img = liveCtx.getImageData(0, 0, dw, dh);
    const res = await request({ type: 'detect', width: dw, height: dh, data: img.data.buffer, outer }, [img.data.buffer], 3000);
    if (!res || !res.corners || res.corners.length !== 4) return null;
    const sx = w / dw, sy = h / dh;
    const corners = orderCorners(res.corners.map((p) => ({ x: p.x * sx, y: p.y * sy })));
    return { corners, clipped: !!res.clipped, aspect: res.aspect == null ? null : res.aspect, areaRatio: res.areaRatio, contrast: res.contrast, ms: res.ms };
  } catch (e) {
    return null;
  }
}
