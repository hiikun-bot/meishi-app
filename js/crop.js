// 紙の四すみから「まっすぐな長方形」を作る計算（台形補正）。
// 上半分は数字だけの計算で、画面（DOM）にも OpenCV にも頼らない。
// OpenCV が読み込めなくても、切り取りはここだけで動く。

import { enhancePaper } from './enhance.js';
import { eraseFingers } from './finger.js';

// ───────── 四すみの並べ替え・形の確認 ─────────

/**
 * 4点を「左上・右上・右下・左下」の順に並べる。
 * 1) 重心のまわりの角度で時計回りに並べる（どんな順で渡されても同じ結果になる）
 * 2) 4通りの回し方のうち、外接する四角の「左上・右上・右下・左下」に一番近い回し方を選ぶ
 */
export function orderCorners(pts) {
  if (!Array.isArray(pts) || pts.length !== 4) throw new Error('corners must be 4 points');
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
  const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
  // 画面は y が下向きなので、角度が増える向き＝見た目の時計回り
  const sorted = pts
    .map((p) => ({ x: p.x, y: p.y, a: Math.atan2(p.y - cy, p.x - cx) }))
    .sort((p, q) => p.a - q.a);
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const box = [{ x: minX, y: minY }, { x: maxX, y: minY }, { x: maxX, y: maxY }, { x: minX, y: maxY }];
  let best = 0, bestD = Infinity;
  for (let s = 0; s < 4; s++) {
    let d = 0;
    for (let i = 0; i < 4; i++) {
      const p = sorted[(s + i) % 4], q = box[i];
      d += (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
    }
    if (d < bestD - 1e-9) { bestD = d; best = s; }
  }
  return [0, 1, 2, 3].map((i) => ({ x: sorted[(best + i) % 4].x, y: sorted[(best + i) % 4].y }));
}

/** 四角形の面積（順に並んだ4点） */
export function quadArea(q) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/** へこみやねじれのない四角形か（順に並んだ4点） */
export function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * 切り取ったあとの大きさ。紙の形に合わせる。
 * 幅 = 上の辺と下の辺の長いほう、高さ = 左の辺と右の辺の長いほう。長い辺は maxLong まで。
 */
export function outputSize(q, maxLong = 1600) {
  const w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  const h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const scale = Math.min(1, maxLong / Math.max(w, h, 1));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    srcLong: Math.max(w, h),
  };
}

/** 画像全体を少し（既定3%）内側に寄せた四すみ。自動で見つからないときの出発点 */
export function insetCorners(w, h, ratio = 0.03) {
  const dx = w * ratio, dy = h * ratio;
  return [{ x: dx, y: dy }, { x: w - dx, y: dy }, { x: w - dx, y: h - dy }, { x: dx, y: h - dy }];
}

// ───────── 台形補正の行列（ホモグラフィ） ─────────

/** 連立一次方程式を解く（部分ピボットつきガウスの消去法）。解けなければ null */
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / M[col][col];
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let c = r + 1; c < n; c++) s -= M[r][c] * x[c];
    x[r] = s / M[r][r];
  }
  return x;
}

/**
 * from の4点を to の4点へ写す 3×3 行列（9個の数字、行ごと）を求める。
 * どちらも {x,y} の配列で、同じ順に対応していること。
 */
export function solveHomography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i];
    const { x: u, y: v } = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const h = solveLinear(A, b);
  if (!h) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/** 行列で点を写す */
export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return { x: (H[0] * x + H[1] * y + H[2]) / w, y: (H[3] * x + H[4] * y + H[5]) / w };
}

/**
 * 出来上がりの画像（outW×outH）の各点が、元の画像のどこにあたるかの行列を作る。
 * corners は元の画像の上での「左上・右上・右下・左下」。
 */
export function homographyForCrop(corners, outW, outH) {
  // まず 1×1 の正方形 → 四すみ で解き（計算が安定する）、あとで出来上がりの大きさに合わせる
  const unit = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const H = solveHomography(unit, corners);
  if (!H) return null;
  return [H[0] / outW, H[1] / outH, H[2], H[3] / outW, H[4] / outH, H[5], H[6] / outW, H[7] / outH, H[8]];
}

/**
 * 台形補正の本体。src は RGBA の並び（幅 sw・高さ sh）。
 * H は「出来上がりの座標 → 元の座標」。まわり4点の色をなめらかに混ぜて取り出す（バイリニア）。
 * ss を 2 以上にすると、1点につき ss×ss か所を平均して、縮めるときのギザギザを減らす。
 */
export function warpRGBA(src, sw, sh, H, outW, outH, ss = 1) {
  const out = new Uint8ClampedArray(outW * outH * 4);
  const a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7], k = H[8];
  const n = Math.max(1, ss | 0);
  const norm = 1 / (n * n);
  const maxX = sw - 1, maxY = sh - 1;
  let o = 0;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      let r = 0, gg = 0, bb = 0;
      for (let sy = 0; sy < n; sy++) {
        const py = y + (sy + 0.5) / n;
        for (let sx = 0; sx < n; sx++) {
          const px = x + (sx + 0.5) / n;
          const w = g * px + h * py + k;
          let u = (a * px + b * py + c) / w - 0.5;
          let v = (d * px + e * py + f) / w - 0.5;
          if (!(u > 0)) u = 0; else if (u > maxX) u = maxX;
          if (!(v > 0)) v = 0; else if (v > maxY) v = maxY;
          const x0 = u | 0, y0 = v | 0;
          const x1 = x0 < maxX ? x0 + 1 : x0;
          const y1 = y0 < maxY ? y0 + 1 : y0;
          const fx = u - x0, fy = v - y0;
          const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
          const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4;
          const i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
          r += src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
          gg += src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
          bb += src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
        }
      }
      out[o] = r * norm;
      out[o + 1] = gg * norm;
      out[o + 2] = bb * norm;
      out[o + 3] = 255;
      o += 4;
    }
  }
  return out;
}

// ───────── ここから下は画面（canvas）を使う ─────────

export const WORK_MAX_LONG = 3200; // 作業用の画像の長い辺（これ以上は縮めて持つ。メモリ節約）
export const OUT_MAX_LONG = 1600;  // 切り取ったあとの長い辺の上限
export const JPEG_QUALITY = 0.85;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** 画像・動画のコマ・ほかの canvas を、長い辺 maxLong までに収めた canvas にする */
export function drawToCanvas(drawable, srcW, srcH, maxLong = WORK_MAX_LONG) {
  const scale = Math.min(1, maxLong / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(drawable, 0, 0, w, h);
  return c;
}

/**
 * 写真ファイルを canvas にする。スマホの写真に入っている「向き」の情報（EXIF）どおりに起こす。
 * createImageBitmap が使えない・失敗する環境では <img> で読む（今のブラウザは <img> でも向きを直してくれる）。
 */
export async function fileToCanvas(file, maxLong = WORK_MAX_LONG) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      try {
        return drawToCanvas(bmp, bmp.width, bmp.height, maxLong);
      } finally {
        if (bmp.close) bmp.close();
      }
    } catch (e) {
      // 下の <img> の方法でやり直す
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('この写真は開けませんでした'));
      im.src = url;
    });
    return drawToCanvas(img, img.naturalWidth, img.naturalHeight, maxLong);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** canvas を画像ファイル（Blob）にする */
export function canvasToBlob(canvas, type = 'image/jpeg', quality = JPEG_QUALITY) {
  return new Promise((resolve, reject) => {
    const fallback = () => {
      try {
        const [head, b64] = canvas.toDataURL(type, quality).split(',');
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        resolve(new Blob([arr], { type: (/data:([^;]+)/.exec(head) || [])[1] || type }));
      } catch (e) { reject(e); }
    };
    if (!canvas.toBlob) { fallback(); return; }
    canvas.toBlob((blob) => { if (blob) resolve(blob); else fallback(); }, type, quality);
  });
}

/**
 * 四すみで切り取って、まっすぐな長方形の canvas を返す。
 * 元の写真はここで使い終わり（呼び出し側で捨てる）。
 */
export function cropCanvas(source, corners, { maxLong = OUT_MAX_LONG } = {}) {
  const q = orderCorners(corners);
  if (!isConvexQuad(q)) throw new Error('四すみの位置が正しくありません');
  const size = outputSize(q, maxLong);
  const sw = source.width, sh = source.height;

  // 読み出すのは四すみを囲む範囲だけ（メモリと時間の節約）
  const xs = q.map((p) => p.x), ys = q.map((p) => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs)) - 2);
  const y0 = Math.max(0, Math.floor(Math.min(...ys)) - 2);
  const x1 = Math.min(sw, Math.ceil(Math.max(...xs)) + 2);
  const y1 = Math.min(sh, Math.ceil(Math.max(...ys)) + 2);
  const rw = Math.max(1, x1 - x0), rh = Math.max(1, y1 - y0);
  const ctx = source.getContext('2d', { willReadFrequently: true });
  const region = ctx.getImageData(x0, y0, rw, rh);
  const local = q.map((p) => ({ x: p.x - x0, y: p.y - y0 }));

  const H = homographyForCrop(local, size.width, size.height);
  if (!H) throw new Error('四すみの位置が正しくありません');
  const ratio = size.srcLong / Math.max(size.width, size.height);
  const ss = ratio > 2.6 ? 3 : ratio > 1.25 ? 2 : 1;
  const data = warpRGBA(region.data, rw, rh, H, size.width, size.height, ss);

  const out = makeCanvas(size.width, size.height);
  out.getContext('2d').putImageData(new ImageData(data, size.width, size.height), 0, 0);
  return out;
}

/**
 * 切り取って JPEG にする。{ blob, width, height, plain, clean }
 * enhance: true のときは、切り取ったあとに、スキャンしたように整える（紙を白く・影と明るさのむらをならす・色かぶりを取る）。
 *   整えたときは plain に「整える前」の JPEG も入れて返す（あとで「補正を外す」ため）。整えなかったときは plain は null。
 *   整えた画像に、名刺を持った指が写っていたら、指を消した JPEG も clean に入れて返す（無ければ null）。
 *   白っぽい紙でないとき（色つきの紙・黒い紙・写真だけのカード）は、整えない。
 */
export async function cropToJpeg(source, corners, opts = {}) {
  const canvas = cropCanvas(source, corners, opts);
  const quality = opts.quality || JPEG_QUALITY;
  let plain = null;
  let clean = null;
  if (opts.enhance) {
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (enhancePaper(img.data, canvas.width, canvas.height).applied) {
        plain = await canvasToBlob(canvas, 'image/jpeg', quality);
        ctx.putImageData(img, 0, 0);
      }
    } catch (e) {
      plain = null; // 整えられなくても、切り取った画像はそのまま使える
    }
  }
  const blob = await canvasToBlob(canvas, 'image/jpeg', quality);
  if (plain) {
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (eraseFingers(img.data, canvas.width, canvas.height).found) {
        ctx.putImageData(img, 0, 0);
        clean = await canvasToBlob(canvas, 'image/jpeg', quality);
      }
    } catch (e) {
      clean = null; // 指を消せなくても、そのまま使える
    }
  }
  const result = { blob, width: canvas.width, height: canvas.height, plain, clean };
  canvas.width = 1; canvas.height = 1; // メモリを早めに返す
  return result;
}

/** 画像ファイルを時計回りに90度回す。{ blob, width, height } */
export async function rotateJpeg90(blob) {
  const src = await fileToCanvas(blob, OUT_MAX_LONG);
  const out = makeCanvas(src.height, src.width);
  const ctx = out.getContext('2d');
  ctx.translate(out.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(src, 0, 0);
  const rotated = await canvasToBlob(out, 'image/jpeg', JPEG_QUALITY);
  return { blob: rotated, width: out.width, height: out.height };
}

/** 一覧に出す小さな画像（サムネイル）を作る */
export async function makeThumb(blob, maxLong = 320) {
  const c = await fileToCanvas(blob, maxLong);
  return canvasToBlob(c, 'image/jpeg', 0.7);
}
