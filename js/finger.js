// 名刺を持った「指」を見つけて、紙の色で塗りつぶす係（2026-12-29 さとるさん「撮った後指を消して、補正するモードを作ってください」）。
// 画面にも通信にも触らない（Node のテストからも、そのまま呼べる）。端末の中だけで動く。AI は使わない。
//
// 使えるのは、紙を整えたあと（enhance.js で、紙の地が白くそろったあと）の、白い紙の名刺だけ。
// 指とみなすのは、次のぜんぶに当てはまるかたまりだけ。迷うものは、さわらない（顔写真や、印刷の色を消さないため）。
//   ・肌の色（赤み〜だいだい）で、画像のふちから入ってきている
//   ・大きすぎない（1つで画像の 9% まで・ふちに触れている長さが辺の 45% まで）
//   ・まわりが白い紙（顔写真は、まわりに髪や服や背景がある）
//   ・色にむらがある（印刷のベタ塗りは、むらが無い）
// 指の下にかくれた文字は、写真に写っていないので戻せない。

const LONG = 320;          // 見つけるときの、縮めた画像の長い辺
const MAX_AREA = 0.09;
const MIN_AREA = 0.0006;
const MAX_CONTACT = 0.45;
const RING_PAPER = 0.62;   // まわりのうち、白い紙でなければならない割合
const MIN_STD = 3;         // 明るさのむら（標準偏差）
const GROW = 5;            // 見つけたかたまりを、これだけ広げて塗る（ふちの影・にじみまで）

const isPaper = (r, g, b) => Math.min(r, g, b) >= 205 && Math.max(r, g, b) - Math.min(r, g, b) <= 16;
/** 肌の色か（整えたあとの画像で。白く飛びかけた指先の、うすい桃色も入れる） */
function isSkin(r, g, b) {
  const d = r - b;
  if (d < 20 || r < 90 || g > r || b > g + 6) return false;
  const hue = (60 * (g - b)) / d;
  return hue >= -8 && hue <= 44;
}

/** 0/1 の面を、まわりの四角（半径 k）で広げる（on=1）・縮める（on=0） */
function spread(src, w, h, k, on) {
  const pass = (inp, dx, dy) => {
    const out = new Uint8Array(inp.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let hit = !on;
      for (let s = -k; s <= k; s++) {
        const X = x + dx * s, Y = y + dy * s;
        const v = X >= 0 && Y >= 0 && X < w && Y < h ? inp[Y * w + X] : 0;
        if (on ? v : !v) { hit = !!on; break; }
      }
      out[y * w + x] = hit ? 1 : 0;
    }
    return out;
  };
  return pass(pass(src, 1, 0), 0, 1);
}

/**
 * 指を消す（data を書きかえる）。
 * 戻り値: { found: 消した指の数, area: 画像に占める割合, reason }
 */
export function eraseFingers(data, w, h) {
  const none = (reason) => ({ found: 0, area: 0, reason });
  if (w < 200 || h < 120) return none('small');
  const k = Math.max(w, h) / LONG;
  const sw = Math.max(1, Math.round(w / k)), sh = Math.max(1, Math.round(h / k)), n = sw * sh;
  // 1) 縮めた写し（ます目の平均）
  const S = new Float32Array(n * 3);
  for (let y = 0; y < sh; y++) {
    const y0 = Math.floor((y * h) / sh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / sh));
    for (let x = 0; x < sw; x++) {
      const x0 = Math.floor((x * w) / sw), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / sw));
      let r = 0, g = 0, b = 0;
      for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) { const o = (j * w + i) * 4; r += data[o]; g += data[o + 1]; b += data[o + 2]; }
      const c = (x1 - x0) * (y1 - y0), o = (y * sw + x) * 3;
      S[o] = r / c; S[o + 1] = g / c; S[o + 2] = b / c;
    }
  }
  const paper = new Uint8Array(n), skin = new Uint8Array(n);
  let papers = 0;
  for (let i = 0; i < n; i++) {
    const r = S[i * 3], g = S[i * 3 + 1], b = S[i * 3 + 2];
    if (isPaper(r, g, b)) { paper[i] = 1; papers += 1; } else if (isSkin(r, g, b)) skin[i] = 1;
  }
  if (papers < n * 0.4) return none('no-paper');
  // 2) 細い線（机のふち・印刷の罫線）を落としてから、ふちに触れているかたまりを集める
  const body = spread(spread(skin, sw, sh, 1, 0), sw, sh, 1, 1);
  const label = new Int32Array(n);
  const picked = new Uint8Array(n), core = new Uint8Array(n); // 塗る所・そのうち指そのもの
  let found = 0, area = 0, id = 0;
  for (let s = 0; s < n; s++) {
    if (!body[s] || label[s]) continue;
    id += 1;
    const list = [s];
    label[s] = id;
    for (let q = 0; q < list.length; q++) {
      const p = list[q], x = p % sw, y = (p - x) / sw;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= sw || Y >= sh) continue;
        const t = Y * sw + X;
        if (body[t] && !label[t]) { label[t] = id; list.push(t); }
      }
    }
    if (list.length < n * MIN_AREA || list.length > n * MAX_AREA) continue;
    let x0 = sw, x1 = 0, y0 = sh, y1 = 0, sum = 0, sq = 0;
    const side = [new Set(), new Set(), new Set(), new Set()]; // 左・右・上・下
    for (const p of list) {
      const x = p % sw, y = (p - x) / sw;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x < 4) side[0].add(y); if (x >= sw - 4) side[1].add(y);
      if (y < 4) side[2].add(x); if (y >= sh - 4) side[3].add(x);
    }
    const touch = Math.max(side[0].size / sh, side[1].size / sh, side[2].size / sw, side[3].size / sw);
    if (!touch || touch > MAX_CONTACT) continue;
    if (list.length < (x1 - x0 + 1) * (y1 - y0 + 1) * 0.35) continue; // 細長い飾りの線など
    const one = new Uint8Array(n);
    for (const p of list) one[p] = 1;
    // 色のむらは、紙との境目（色がまざる所）を除いて見る
    const deep = spread(one, sw, sh, 2, 0);
    let dn = 0;
    for (const p of list) {
      if (!deep[p]) continue;
      const v = 0.299 * S[p * 3] + 0.587 * S[p * 3 + 1] + 0.114 * S[p * 3 + 2];
      sum += v; sq += v * v; dn += 1;
    }
    if (!dn || Math.sqrt(Math.max(0, sq / dn - (sum / dn) ** 2)) < MIN_STD) continue;
    // まわり（広げた所の、さらに外がわ）が白い紙か
    const grown = spread(one, sw, sh, GROW, 1), ring = spread(grown, sw, sh, 4, 1);
    let rn = 0, rp = 0;
    for (let i = 0; i < n; i++) if (ring[i] && !grown[i]) { rn += 1; rp += paper[i]; }
    if (!rn || rp / rn < RING_PAPER) continue;
    for (let i = 0; i < n; i++) { if (grown[i]) picked[i] = 1; if (one[i]) core[i] = 1; }
    found += 1;
    area += list.length / n;
  }
  if (!found) return none('none');

  // 3) 塗る色: まわりの紙の色を、内がわへ なだらかに広げる
  const F = new Float32Array(n * 3), known = new Uint8Array(n);
  const mean = [0, 0, 0];
  let mc = 0;
  for (let i = 0; i < n; i++) if (paper[i] && !picked[i]) { known[i] = 1; mc += 1; for (let c = 0; c < 3; c++) { F[i * 3 + c] = S[i * 3 + c]; mean[c] += S[i * 3 + c]; } }
  for (let i = 0; i < n; i++) if (!known[i]) for (let c = 0; c < 3; c++) F[i * 3 + c] = mean[c] / mc;
  for (let it = 0; it < 160; it++) {
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const i = y * sw + x;
      if (known[i]) continue;
      const l = x ? i - 1 : i, r = x < sw - 1 ? i + 1 : i, u = y ? i - sw : i, d = y < sh - 1 ? i + sw : i;
      for (let c = 0; c < 3; c++) F[i * 3 + c] = (F[l * 3 + c] + F[r * 3 + c] + F[u * 3 + c] + F[d * 3 + c]) / 4;
    }
  }
  // 4) もとの大きさで塗る（ふちは、ぼかしてなじませる）
  const at = (A, st, c, fx, fy) => {
    const X0 = Math.max(0, Math.min(sw - 1, Math.floor(fx))), Y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)));
    const X1 = Math.min(sw - 1, X0 + 1), Y1 = Math.min(sh - 1, Y0 + 1);
    const tx = Math.min(1, Math.max(0, fx - X0)), ty = Math.min(1, Math.max(0, fy - Y0));
    const p = (X, Y) => A[(Y * sw + X) * st + c];
    return (p(X0, Y0) * (1 - tx) + p(X1, Y0) * tx) * (1 - ty) + (p(X0, Y1) * (1 - tx) + p(X1, Y1) * tx) * ty;
  };
  const near = spread(picked, sw, sh, 1, 1), inner = spread(core, sw, sh, 1, 1);
  for (let y = 0; y < h; y++) {
    const fy = ((y + 0.5) * sh) / h - 0.5;
    for (let x = 0; x < w; x++) {
      const cell = Math.min(sh - 1, Math.floor((y * sh) / h)) * sw + Math.min(sw - 1, Math.floor((x * sw) / w));
      if (!near[cell]) continue;
      const fx = ((x + 0.5) * sw) / w - 0.5;
      const m = at(picked, 1, 0, fx, fy);
      if (m <= 0) continue;
      const o = (y * w + x) * 4;
      // 指のすぐそばの、黒い文字は残す
      if (!inner[cell]) {
        const hi = Math.max(data[o], data[o + 1], data[o + 2]);
        if (hi < 150 && hi - Math.min(data[o], data[o + 1], data[o + 2]) <= 28) continue;
      }
      for (let c = 0; c < 3; c++) data[o + c] = data[o + c] * (1 - m) + at(F, 3, c, fx, fy) * m;
    }
  }
  return { found, area: +area.toFixed(4), reason: '' };
}
