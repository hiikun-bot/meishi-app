// 切り取ったあとの画像を、スキャンしたように整える係（紙を白く・影と明るさのむらをならす・色かぶりを取る）。
//
// 手がかりは「四すみで切り取ったあとなので、画像ぜんたいが1枚の紙」ということ。
//   ・紙の地の色は、明るい所でいちばん多い色として決められる。
//   ・紙の地はどこも同じ色のはずなので、地の明るさが場所で違えば、それは光の当たり方（影・むら）。
//
// やり方（小さな写しの上で調べ、元の大きさの画像には「場所ごとの倍率」を掛けるだけ）:
//   1) 小さな写しを作る。文字は消しておく（まわりの紙の明るさで埋める）。
//   2) 紙の地の色を決め、「紙の地らしい所」に印を付ける。
//        ・明るい所でいちばん多い色あい＝紙の地の色。白っぽい紙でなければ、ここでやめる
//          （色つきの紙・黒い紙・写真だけのカードは、さわらない）。
//        ・影の中は色あいが少し変わるので、明るい紙から、なだらかにつながっている所も仲間に入れる。
//        ・写真のぼかし（白い地から人物の服へ溶けこむ所など）と、写真の中の白い所（白い服・白い壁）は、仲間から外す。
//   3) 光の当たり方の地図を作る。となり合う「紙の地らしい所」の明るさの差のうち、
//        ・なだらかな差 … 影・むら（光のせい）→ 地図に入れる
//        ・くっきりした段差 … 印刷（うすい灰色の帯など）→ 地図に入れない
//      として、差がいちばんよく合う地図を解く。写真など、紙の地でない所は、まわりからなめらかにつなぐ。
//      （写真にも、まわりの紙と同じ倍率が掛かる＝写真の中の明るい暗いは、そのまま残る）
//   4) 色かぶりは、画像ぜんたいで同じだけ戻す。影の中だけは、その場所の色あいに合わせて戻す。
//   5) 元の画像の1点ごとに「白にする倍率 × 色かぶりを戻す倍率」を掛け、少しだけくっきりさせる。
//
// 直しきれないもの: 写真の上に落ちた影（写真の中は、まわりの紙から推しはかるだけ）／ふちのくっきりした濃い影／
//   紙の半分以上が、もともと なだらかな灰色のグラデーションのデザイン（光のむらと見分けがつかない）。
//
// この係は画面（canvas）を使わない。RGBA の並びを受け取って、その場で書きかえる。

const FINE_LONG = 288;      // 調べるための写しの、長い辺（px）
const STEP = 3;             // 光の地図は、写しの 3×3 ごとに1点
const MIN_LONG = 120;       // これより小さい画像は、さわらない
const CLOSE_R = 2;          // 文字を消すときに見る、まわりの広さ（写しの px）

const CHROMA_BIN = 0.02;    // 色あい（log の比）を数えるときの刻み
const CHROMA_RANGE = 0.7;
const CHROMA_TOL = 0.08;    // 紙の地と「同じ色あい」とみなす幅
const CHROMA_SHADOW = 0.09; // 影の中は色あいが変わるので、暗い所ほど、この分まで幅を広げる（明るい紙から、なだらかにつながる所だけ）
const SHADOW_FLOOR = 0.35;  // 紙の明るい所の 35% より暗ければ、影ではなく印刷とみなす
const MIN_PAPER_FRAC = 0.2; // 紙の地らしい所が、これより少なければ、さわらない
const MIN_PAPER_Y = 100;    // 紙の明るい所がこれより暗ければ、さわらない（黒い紙・暗すぎる写真）
const SAT_FULL = 0.16;      // 紙の地の色の濃さがここまでなら、色かぶりとみて、白に戻す
const SAT_NONE = 0.30;      // ここより濃ければ、色つきの紙とみて、さわらない

const RAMP_G = 0.02;        // となりとの差がこれ以上（log。1点あたり約2%）続く所は「坂」（影のふち、または、写真のぼかし）
const SOLID_R = 2, SOLID_FRAC = 0.6; // まわり (2*R+1)^2 のうち、紙の地がこの割合に満たない所は、まばらな点として外す
const KEEP_FRAC = 0.25;     // 紙の地のかたまりは、いちばん大きいものの この割合より小さければ、紙とみなさない（写真の中の白い服など）
const SHADOW_TINT_FROM = 0.08, SHADOW_TINT_FULL = 0.28; // 影の中だけ、その場所の色かぶりを戻す（明るい紙より、これだけ暗い所から／ここで全部）

const SHARP_MIN = 0.025;    // これより小さい差は、段差とはみなさない（log。約2.5%）
const SHARP_RATIO = 0.42;   // となり1つ分の差が、まわり5つ分の差の何割を占めたら「くっきりした段差」か
const WEAK = 0.08;          // 紙の地でない所をつなぐ、ゆるい重み
const SOR_SWEEPS = 2.6;     // 解くときの回数の上限（地図の長い辺 × これ）
const SOR_DONE = 0.0005;    // 1回の動きがこれより小さくなったら、解けたとみなす（明るさで 0.05%）

const TARGET = 246;         // 紙の地を、この明るさにそろえる（出来上がりは 244 くらい。真っ白まで上げると、うすい色の模様や細い文字が飛ぶ）
const KNEE = 230;           // ここより明るい所は、なだらかに白へ近づける（写真の白とびをやわらげる）
const SHOULDER = 1.0;       // 肩の丸め方（大きいほど、早く白に着く）
const GAMMA = 1.22;         // 濃い所を濃くする（細い文字をくっきり）
const GAIN_MIN = 0.7, GAIN_MAX = 3.2;

// 「暗い紙に、明るい文字」の見分け（黒い名刺に光が映りこむと、その照り返しが白い紙の地に見えてしまう。2026-12-20）
const INK_WIN = 10;         // まわりの地の明るさを決めるときに見る広さ（写しの px。前後左右にこれだけ）
const INK_GRID = 4;         // まわりの地の明るさは、この間隔で決める（1点ごとには決めない）
const INK_STEP = 1.3;       // まわりの地の この倍より明るい（1/この倍より暗い）点を、文字とみる
const INK_MIN = 24;         // ただし、明るさの差がこれより小さいものは数えない（ざらつき）
const INK_LIGHT_FRAC = 0.003; // 明るい文字が、画像のこの割合より多くて、
const INK_LIGHT_RATIO = 3;  // 暗い文字の この倍より多ければ、「暗い紙」とみて、さわらない

function percentile(values, n, p) {
  if (!n) return 0;
  const a = Float32Array.from(values.subarray(0, n)).sort();
  return a[Math.min(n - 1, Math.max(0, Math.round((n - 1) * p)))];
}

/** 元の画像 → 小さな写し。ます目ごとの平均を取ってから、2×2 のうち明るいほうを残す（細い文字が消える） */
function shrink(data, w, h, fw, fh) {
  const mw = fw * 2, mh = fh * 2;
  const n = mw * mh;
  const sr = new Float32Array(n), sg = new Float32Array(n), sb = new Float32Array(n);
  const cnt = new Uint32Array(n);
  const xi = new Int32Array(w);
  for (let x = 0; x < w; x++) xi[x] = Math.min(mw - 1, Math.floor((x * mw) / w));
  for (let y = 0; y < h; y++) {
    const row = Math.min(mh - 1, Math.floor((y * mh) / h)) * mw;
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const k = row + xi[x];
      sr[k] += data[i]; sg[k] += data[i + 1]; sb[k] += data[i + 2];
      cnt[k]++;
    }
  }
  const r = new Float32Array(fw * fh), g = new Float32Array(fw * fh), b = new Float32Array(fw * fh);
  const mean = new Float32Array(fw * fh); // ふつうの平均の明るさ（細い文字も、うすく残る）
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      let mr = 0, mg = 0, mb = 0, sy = 0, sc = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const k = (y * 2 + dy) * mw + x * 2 + dx;
          const c = cnt[k];
          if (!c) continue;
          const vr = sr[k] / c, vg = sg[k] / c, vb = sb[k] / c;
          sy += 0.299 * sr[k] + 0.587 * sg[k] + 0.114 * sb[k]; sc += c;
          if (vr > mr) mr = vr;
          if (vg > mg) mg = vg;
          if (vb > mb) mb = vb;
        }
      }
      const o = y * fw + x;
      r[o] = mr; g[o] = mg; b[o] = mb;
      mean[o] = sc ? sy / sc : 0;
    }
  }
  return { r, g, b, mean };
}

/** まわり（半径 rad）でいちばん明るい値／暗い値にそろえる（縦と横に分けて行う） */
function spread(src, w, h, rad, takeMax) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = src[y * w + x];
      const x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);
      for (let k = x0; k <= x1; k++) {
        const t = src[y * w + k];
        if (takeMax ? t > v : t < v) v = t;
      }
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad);
    for (let x = 0; x < w; x++) {
      let v = tmp[y * w + x];
      for (let k = y0; k <= y1; k++) {
        const t = tmp[k * w + x];
        if (takeMax ? t > v : t < v) v = t;
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

/** 文字など、紙より暗くて小さいものを消す（明るいほうへ広げてから、同じだけ戻す） */
const closeDark = (src, w, h, rad) => spread(spread(src, w, h, rad, true), w, h, rad, false);

/**
 * 文字（細い線・小さな形）が、まわりの地より明るいか暗いかを数える。{ light, dark }（どちらも、画像に占める割合）
 * 白い紙なら、文字は地より暗い。黒い紙なら、文字は地より明るい（光が映りこんで、地の一部が白く見えていても、これは変わらない）。
 * 「まわりの地」は、まわりでいちばん多い明るさ（まんなかの値）。文字は、行の中でも面積の少ないほうなので、地にはならない。
 */
function inkPolarity(y, w, h) {
  const cw = Math.ceil(w / INK_GRID), ch = Math.ceil(h / INK_GRID);
  const ground = new Float32Array(cw * ch);
  const buf = new Float32Array((INK_WIN + 1) * (INK_WIN + 1));
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      const px = Math.min(w - 1, cx * INK_GRID + (INK_GRID >> 1)), py = Math.min(h - 1, cy * INK_GRID + (INK_GRID >> 1));
      let n = 0;
      for (let yy = py - INK_WIN; yy <= py + INK_WIN; yy += 2) {
        if (yy < 0 || yy >= h) continue;
        for (let xx = px - INK_WIN; xx <= px + INK_WIN; xx += 2) {
          if (xx >= 0 && xx < w) buf[n++] = y[yy * w + xx];
        }
      }
      const part = buf.subarray(0, n).sort();
      ground[cy * cw + cx] = part[n >> 1];
    }
  }
  let light = 0, dark = 0;
  for (let yy = 0; yy < h; yy++) {
    const row = Math.floor(yy / INK_GRID) * cw;
    for (let xx = 0; xx < w; xx++) {
      const v = y[yy * w + xx], g = ground[row + Math.floor(xx / INK_GRID)];
      if (v - g > INK_MIN && v > g * INK_STEP) light++;
      else if (g - v > INK_MIN && g > v * INK_STEP) dark++;
    }
  }
  return { light: light / (w * h), dark: dark / (w * h) };
}

/** 重みつきの、ならし（データの無い所は、まわりから埋まる）。val と wgt をその場で書きかえる */
function blurFill(val, wgt, w, h, rad, passes) {
  const n = w * h;
  const tv = new Float32Array(n), tw = new Float32Array(n);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sv = 0, sw = 0;
        const x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);
        for (let k = x0; k <= x1; k++) { sv += val[y * w + k] * wgt[y * w + k]; sw += wgt[y * w + k]; }
        tv[y * w + x] = sv; tw[y * w + x] = sw;
      }
    }
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad);
      for (let x = 0; x < w; x++) {
        let sv = 0, sw = 0;
        for (let k = y0; k <= y1; k++) { sv += tv[k * w + x]; sw += tw[k * w + x]; }
        const o = y * w + x;
        if (sw > 1e-6) { val[o] = sv / sw; wgt[o] = Math.min(1, sw); } else { val[o] = 0; wgt[o] = 0; }
      }
    }
  }
}

/**
 * 紙の画像を整える。data（RGBA・幅 w・高さ h）をその場で書きかえる。
 * 戻り値: { applied:true, paper:[r,g,b], sat, frac, gainMin, gainMax } か { applied:false, reason }
 *   reason … 'small'（小さすぎる）／'no-paper'（白っぽい紙の地が少ない）／'dark'（暗い紙。glare:true は、光が映りこんだ暗い紙）／'colored'（色つきの紙）
 */
export function enhancePaper(data, w, h, { debug = false } = {}) {
  const long = Math.max(w, h);
  if (long < MIN_LONG || Math.min(w, h) < 24) return { applied: false, reason: 'small' };

  // ── 1) 小さな写し（文字を消したもの） ──
  const fineLong = Math.min(FINE_LONG, Math.floor(long / 2));
  const fw = Math.max(STEP * 2, Math.round((w * fineLong) / long));
  const fh = Math.max(STEP * 2, Math.round((h * fineLong) / long));
  const fn = fw * fh;
  const small = shrink(data, w, h, fw, fh);
  const R = closeDark(small.r, fw, fh, CLOSE_R);
  const G = closeDark(small.g, fw, fh, CLOSE_R);
  const B = closeDark(small.b, fw, fh, CLOSE_R);
  const Y = new Float32Array(fn), L = new Float32Array(fn), CR = new Float32Array(fn), CB = new Float32Array(fn);
  for (let i = 0; i < fn; i++) {
    const r = Math.max(R[i], 4), g = Math.max(G[i], 4), b = Math.max(B[i], 4);
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    L[i] = Math.log(Y[i]);
    CR[i] = Math.log(r / g);
    CB[i] = Math.log(b / g);
  }

  // ── 2) 紙の地の色と、紙の地らしい所 ──
  const y90 = percentile(Y, fn, 0.9);
  const bins = Math.round((CHROMA_RANGE * 2) / CHROMA_BIN);
  const hist = new Float32Array(bins * bins);
  const binOf = (v) => Math.min(bins - 1, Math.max(0, Math.floor((v + CHROMA_RANGE) / CHROMA_BIN)));
  for (let i = 0; i < fn; i++) {
    if (Y[i] >= y90 * 0.5) hist[binOf(CB[i]) * bins + binOf(CR[i])]++;
  }
  let best = -1, bestAt = 0;
  for (let by = 1; by < bins - 1; by++) {
    for (let bx = 1; bx < bins - 1; bx++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += hist[(by + dy) * bins + bx + dx];
      if (s > best) { best = s; bestAt = by * bins + bx; }
    }
  }
  let cr0 = ((bestAt % bins) + 0.5) * CHROMA_BIN - CHROMA_RANGE;
  let cb0 = (Math.floor(bestAt / bins) + 0.5) * CHROMA_BIN - CHROMA_RANGE;
  {
    let sr = 0, sb = 0, c = 0;
    for (let i = 0; i < fn; i++) {
      if (Y[i] >= y90 * 0.5 && Math.abs(CR[i] - cr0) <= CHROMA_BIN * 1.5 && Math.abs(CB[i] - cb0) <= CHROMA_BIN * 1.5) { sr += CR[i]; sb += CB[i]; c++; }
    }
    if (c) { cr0 = sr / c; cb0 = sb / c; }
  }
  const sameColor = new Uint8Array(fn);
  const lit = new Float32Array(fn);
  let nSame = 0;
  for (let i = 0; i < fn; i++) {
    if (Math.abs(CR[i] - cr0) <= CHROMA_TOL && Math.abs(CB[i] - cb0) <= CHROMA_TOL) { sameColor[i] = 1; lit[nSame++] = Y[i]; }
  }
  const yLit = percentile(lit, nSame, 0.9);
  const paper = new Uint8Array(fn);
  const queue = new Int32Array(fn);
  let nPaper = 0;
  for (let i = 0; i < fn; i++) {
    if (sameColor[i] && Y[i] >= yLit * SHADOW_FLOOR) { paper[i] = 1; queue[nPaper++] = i; }
  }
  const frac = nPaper / fn;
  const kr0 = Math.exp(cr0), kb0 = Math.exp(cb0);
  const sat = 1 - Math.min(kr0, 1, kb0) / Math.max(kr0, 1, kb0);
  if (frac < MIN_PAPER_FRAC) return { applied: false, reason: 'no-paper', frac, sat };
  if (yLit < MIN_PAPER_Y) return { applied: false, reason: 'dark', frac, sat };
  if (sat > SAT_NONE) return { applied: false, reason: 'colored', frac, sat };
  // 黒い名刺に光が映りこむと、照り返しの所が「白い紙の地」に見える。そのまま白くすると、照り返しを広げて文字を消してしまう。
  // 文字が地より明るい紙は、暗い紙なので、さわらない。
  const ink = inkPolarity(small.mean, fw, fh);
  if (ink.light > INK_LIGHT_FRAC && ink.light > ink.dark * INK_LIGHT_RATIO) return { applied: false, reason: 'dark', frac, sat, glare: true, ink };
  const wbStrength = Math.min(1, (SAT_NONE - sat) / (SAT_NONE - SAT_FULL));

  // となり合う2点の差が「なだらか」か（くっきりした段差でないか）。a と b は、横か縦のとなりどうし（a < b）
  const softStep = (a, b) => {
    const d = L[b] - L[a];
    if (Math.abs(d) < SHARP_MIN) return true;
    let wide;
    if (b - a === 1) {
      const y = Math.floor(a / fw), x = a - y * fw;
      wide = L[y * fw + Math.min(fw - 1, x + 3)] - L[y * fw + Math.max(0, x - 2)];
    } else {
      const y = Math.floor(a / fw), x = a - y * fw;
      wide = L[Math.min(fh - 1, y + 3) * fw + x] - L[Math.max(0, y - 2) * fw + x];
    }
    return Math.abs(d) < SHARP_RATIO * Math.abs(wide);
  };

  // 影の中の紙を足す。影の中は色あいが少し変わるので、色あいの幅を広げて、
  // 「もう紙の地と分かっている所から、なだらかにつながっている所」だけを仲間に入れる（写真の中へは入らない）
  {
    const loose = (i) => {
      const ratio = Y[i] / yLit;
      if (ratio < SHADOW_FLOOR) return false;
      const tol = CHROMA_TOL + CHROMA_SHADOW * Math.min(1, Math.max(0, (1 - ratio) / (1 - SHADOW_FLOOR)));
      return Math.abs(CR[i] - cr0) <= tol && Math.abs(CB[i] - cb0) <= tol;
    };
    let head = 0, tail = nPaper;
    const tryAdd = (from, to) => {
      if (paper[to] || !loose(to)) return;
      if (!softStep(Math.min(from, to), Math.max(from, to))) return;
      paper[to] = 1;
      queue[tail++] = to;
    };
    while (head < tail) {
      const i = queue[head++];
      const x = i % fw;
      if (x > 0) tryAdd(i, i - 1);
      if (x + 1 < fw) tryAdd(i, i + 1);
      if (i >= fw) tryAdd(i, i - fw);
      if (i + fw < fn) tryAdd(i, i + fw);
    }
  }

  // 紙の地でない所（写真・文字の残り）ととなり合う点は、色がまざっていて当てにならないので、紙の地から外す
  {
    const edge = new Uint8Array(fn);
    for (let y = 0; y < fh; y++) {
      for (let x = 0; x < fw; x++) {
        const i = y * fw + x;
        if (!paper[i]) continue;
        if ((x > 0 && !paper[i - 1]) || (x + 1 < fw && !paper[i + 1]) || (y > 0 && !paper[i - fw]) || (y + 1 < fh && !paper[i + fw])) edge[i] = 1;
      }
    }
    for (let i = 0; i < fn; i++) if (edge[i]) paper[i] = 0;
  }

  // 坂（明るさが続けて変わっていく所）を、1点ずつ確かめる。坂を下へたどっていって、
  //   平らな紙の地（影の中）に着く … 影のふち → 紙の地のまま
  //   紙の地でない所に着く … 写真のぼかし（白い地から人物の服へ溶けこむ所・髪のまわり）か、写真のきわの影 → 紙の地から外す
  // 外した所は、まわりの平らな紙と同じ倍率になる（ぼかしが、そのまま残る。写真の中の人物を、明るくしすぎない）
  const grad = new Float32Array(fn);
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      const i = y * fw + x;
      if (!paper[i]) continue;
      const l = x > 0 && paper[i - 1], r = x + 1 < fw && paper[i + 1];
      const t = y > 0 && paper[i - fw], b = y + 1 < fh && paper[i + fw];
      const gx = l && r ? (L[i + 1] - L[i - 1]) / 2 : r ? L[i + 1] - L[i] : l ? L[i] - L[i - 1] : 0;
      const gy = t && b ? (L[i + fw] - L[i - fw]) / 2 : b ? L[i + fw] - L[i] : t ? L[i] - L[i - fw] : 0;
      grad[i] = Math.max(Math.abs(gx), Math.abs(gy));
    }
  }
  const label = new Int32Array(fn);
  const nbrs = (i, visit) => {
    const x = i % fw;
    if (x > 0) visit(i - 1);
    if (x + 1 < fw) visit(i + 1);
    if (i >= fw) visit(i - fw);
    if (i + fw < fn) visit(i + fw);
  };
  {
    const KEEP = 1, FADE = 2, BUSY = 3;
    const cls = new Uint8Array(fn);
    for (let s = 0; s < fn; s++) {
      if (!paper[s] || grad[s] < RAMP_G || cls[s]) continue;
      let n = 0, i = s, result = KEEP;
      for (;;) {
        if (cls[i]) { result = cls[i] === BUSY ? KEEP : cls[i]; break; }
        cls[i] = BUSY;
        queue[n++] = i;
        let j = -1, low = L[i];
        nbrs(i, (k) => { if (L[k] < low) { low = L[k]; j = k; } });
        if (j < 0) break; // 谷の底
        if (!paper[j]) { result = FADE; break; }
        if (grad[j] < RAMP_G) break; // 平らな紙の地に着いた
        i = j;
      }
      for (let k = 0; k < n; k++) cls[queue[k]] = result;
    }
    for (let i = 0; i < fn; i++) if (cls[i] === FADE) paper[i] = 0;
  }

  // まばらな点を外す。まわり 5×5 のうち、紙の地が6割に満たない所は、紙の地とみなさない
  // （髪の毛のすきま・細かい模様の間に残った点。暗い値を持っていて、写真の中の倍率を引き上げてしまう）
  {
    const sum = new Int32Array((fw + 1) * (fh + 1)); // 左上からの個数（どの四角の中の個数も、4回の足し引きで出せる）
    for (let y = 0; y < fh; y++) {
      let row = 0;
      for (let x = 0; x < fw; x++) {
        row += paper[y * fw + x];
        sum[(y + 1) * (fw + 1) + x + 1] = sum[y * (fw + 1) + x + 1] + row;
      }
    }
    const thin = new Uint8Array(fn);
    for (let y = 0; y < fh; y++) {
      const y0 = Math.max(0, y - SOLID_R), y1 = Math.min(fh, y + SOLID_R + 1);
      for (let x = 0; x < fw; x++) {
        const i = y * fw + x;
        if (!paper[i]) continue;
        const x0 = Math.max(0, x - SOLID_R), x1 = Math.min(fw, x + SOLID_R + 1);
        const inside = sum[y1 * (fw + 1) + x1] - sum[y0 * (fw + 1) + x1] - sum[y1 * (fw + 1) + x0] + sum[y0 * (fw + 1) + x0];
        if (inside < (x1 - x0) * (y1 - y0) * SOLID_FRAC) thin[i] = 1;
      }
    }
    for (let i = 0; i < fn; i++) if (thin[i]) paper[i] = 0;
  }

  // 紙の地のかたまり（なだらかにつながっている仲間）ごとに分け、小さいかたまりは紙とみなさない。
  // （写真の中の白い服・白い壁などは、紙と色が同じでも、くっきりしたふちで紙から切れている）
  {
    label.fill(0);
    const sizes = [0];
    for (let s = 0; s < fn; s++) {
      if (!paper[s] || label[s]) continue;
      const id = sizes.length;
      let head = 0, tail = 0;
      queue[tail++] = s; label[s] = id;
      while (head < tail) {
        const i = queue[head++];
        nbrs(i, (j) => {
          if (!paper[j] || label[j] || !softStep(Math.min(i, j), Math.max(i, j))) return;
          label[j] = id; queue[tail++] = j;
        });
      }
      sizes.push(tail);
    }
    let largest = 0;
    for (let k = 1; k < sizes.length; k++) if (sizes[k] > largest) largest = sizes[k];
    let kept = 0;
    for (let i = 0; i < fn; i++) {
      if (!paper[i]) continue;
      if (sizes[label[i]] < largest * KEEP_FRAC) paper[i] = 0; else kept++;
    }
    if (kept / fn < MIN_PAPER_FRAC / 2) return { applied: false, reason: 'no-paper', frac, sat };
  }

  // ── 3) 光の当たり方の地図 ──
  // 3-a) 写しの上で、となり合う2点の「なだらかな差」を出す（くっきりした段差は 0。どちらかが紙の地でなければ NaN）
  const softH = new Float32Array(fn).fill(NaN); // (x, y) と (x+1, y)
  const softV = new Float32Array(fn).fill(NaN); // (x, y) と (x, y+1)
  for (let y = 0; y < fh; y++) {
    for (let x = 0; x < fw; x++) {
      const i = y * fw + x;
      if (!paper[i]) continue;
      if (x + 1 < fw && paper[i + 1]) softH[i] = softStep(i, i + 1) ? L[i + 1] - L[i] : 0;
      if (y + 1 < fh && paper[i + fw]) softV[i] = softStep(i, i + fw) ? L[i + fw] - L[i] : 0;
    }
  }

  // 3-b) 地図のます目（写し STEP×STEP ごと）。ます目の中心どうしを結ぶ道の「なだらかな差」を足し合わせる
  const cw = Math.ceil(fw / STEP), ch = Math.ceil(fh / STEP);
  const cn = cw * ch;
  const center = (c, max) => Math.min(max - 1, c * STEP + 1);
  const gH = new Float32Array(cn), wH = new Float32Array(cn); // ます目 (X, Y) と (X+1, Y)
  const gV = new Float32Array(cn), wV = new Float32Array(cn); // ます目 (X, Y) と (X, Y+1)
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      const o = cy * cw + cx;
      if (cx + 1 < cw) {
        const xa = center(cx, fw), xb = center(cx + 1, fw);
        let sum = 0, ok = 0, rows = 0;
        for (let y = cy * STEP; y < Math.min(fh, cy * STEP + STEP); y++) {
          rows++;
          let s = 0, valid = true;
          for (let x = xa; x < xb; x++) {
            const v = softH[y * fw + x];
            if (v !== v) { valid = false; break; }
            s += v;
          }
          if (valid) { sum += s; ok++; }
        }
        if (ok) { gH[o] = sum / ok; wH[o] = Math.max(WEAK, ok / rows); } else { gH[o] = 0; wH[o] = WEAK; }
      }
      if (cy + 1 < ch) {
        const ya = center(cy, fh), yb = center(cy + 1, fh);
        let sum = 0, ok = 0, cols = 0;
        for (let x = cx * STEP; x < Math.min(fw, cx * STEP + STEP); x++) {
          cols++;
          let s = 0, valid = true;
          for (let y = ya; y < yb; y++) {
            const v = softV[y * fw + x];
            if (v !== v) { valid = false; break; }
            s += v;
          }
          if (valid) { sum += s; ok++; }
        }
        if (ok) { gV[o] = sum / ok; wV[o] = Math.max(WEAK, ok / cols); } else { gV[o] = 0; wV[o] = WEAK; }
      }
    }
  }

  // ます目ごとの、紙の地の明るさ・色あいの平均
  const cellL = new Float32Array(cn), cellN = new Float32Array(cn);
  const cellCR = new Float32Array(cn), cellCB = new Float32Array(cn);
  let sumL = 0, sumN = 0;
  for (let y = 0; y < fh; y++) {
    const cy = Math.floor(y / STEP);
    for (let x = 0; x < fw; x++) {
      const i = y * fw + x;
      if (!paper[i]) continue;
      const o = cy * cw + Math.floor(x / STEP);
      cellL[o] += L[i]; cellCR[o] += CR[i]; cellCB[o] += CB[i]; cellN[o]++;
      sumL += L[i]; sumN++;
    }
  }
  const meanL = sumN ? sumL / sumN : Math.log(yLit);
  const u = new Float32Array(cn);
  for (let o = 0; o < cn; o++) {
    if (cellN[o]) { cellL[o] /= cellN[o]; cellCR[o] /= cellN[o]; cellCB[o] /= cellN[o]; u[o] = cellL[o]; } else u[o] = meanL;
  }

  // 3-c) 差がいちばんよく合う地図を解く（となりとの差を少しずつ合わせていく。SOR）
  const omega = 2 / (1 + Math.sin(Math.PI / Math.max(cw, ch, 4)));
  const sweeps = Math.round(Math.max(cw, ch) * SOR_SWEEPS);
  let lastDelta = 0;
  for (let it = 0; it < sweeps; it++) {
    lastDelta = 0;
    for (let cy = 0; cy < ch; cy++) {
      for (let cx = 0; cx < cw; cx++) {
        const o = cy * cw + cx;
        let num = 0, den = 0;
        if (cx > 0) { const wt = wH[o - 1]; num += wt * (u[o - 1] + gH[o - 1]); den += wt; }
        if (cx + 1 < cw) { const wt = wH[o]; num += wt * (u[o + 1] - gH[o]); den += wt; }
        if (cy > 0) { const wt = wV[o - cw]; num += wt * (u[o - cw] + gV[o - cw]); den += wt; }
        if (cy + 1 < ch) { const wt = wV[o]; num += wt * (u[o + cw] - gV[o]); den += wt; }
        if (den > 0) {
          const step = omega * (num / den - u[o]);
          u[o] += step;
          if (step > lastDelta) lastDelta = step; else if (-step > lastDelta) lastDelta = -step;
        }
      }
    }
    if (lastDelta < SOR_DONE) break;
  }

  // 3-d) 地図の高さを決める。「紙の地らしい所」のうち、いちばん広い仲間（＝本当の紙の地）が、ちょうど白になるように。
  //      （うすい灰色の帯などは、紙の地より少し暗い仲間として残る）
  let shift = 0;
  {
    const RB = 0.01, RN = 400; // 0.01 刻みで ±2.0
    const rh = new Float32Array(RN);
    for (let o = 0; o < cn; o++) {
      if (!cellN[o]) continue;
      const k = Math.round((cellL[o] - u[o]) / RB) + RN / 2;
      if (k >= 0 && k < RN) rh[k] += cellN[o];
    }
    let top = -1, at = RN / 2;
    for (let k = 2; k < RN - 2; k++) {
      const v = rh[k - 2] + rh[k - 1] * 2 + rh[k] * 3 + rh[k + 1] * 2 + rh[k + 2];
      if (v > top) { top = v; at = k; }
    }
    let sv = 0, sn = 0;
    for (let k = at - 2; k <= at + 2; k++) { sv += rh[k] * (k - RN / 2) * RB; sn += rh[k]; }
    shift = sn ? sv / sn : (at - RN / 2) * RB;
  }
  // 明るい紙のところの、光の強さ（影の深さを測るもとにする）
  const lightAll = new Float32Array(cn);
  let nl = 0;
  for (let o = 0; o < cn; o++) if (cellN[o]) lightAll[nl++] = u[o] + shift;
  const litLog = percentile(lightAll, nl, 0.9);

  // ── 4) 色かぶりの地図（紙の地の色あいを、ごくなめらかにならす） ──
  const crMap = Float32Array.from(cellCR), cbMap = Float32Array.from(cellCB);
  const wgtR = new Float32Array(cn), wgtB = new Float32Array(cn);
  for (let o = 0; o < cn; o++) { wgtR[o] = wgtB[o] = cellN[o] ? 1 : 0; }
  const rad = Math.max(2, Math.round(Math.max(cw, ch) / 8));
  blurFill(crMap, wgtR, cw, ch, rad, 2);
  blurFill(cbMap, wgtB, cw, ch, rad, 2);

  // ます目ごとの「白にする倍率」
  const gainL = new Float32Array(cn);
  for (let o = 0; o < cn; o++) gainL[o] = Math.min(GAIN_MAX, Math.max(GAIN_MIN, TARGET / Math.exp(u[o] + shift)));

  // 安全弁:「印刷は、紙の白より明るくならない」。
  // 紙の地でない所（写真など）で、倍率を掛けたあとの明るさが紙の白を超えるなら、そこは まわりの紙ほどは暗くなっていない
  // （影ではなかった・影がうすかった）ので、超えない所まで倍率を下げる。下げた分は、まわりの写真の中へ なだらかに広げる。
  // （例: 写真の灰色の背景が、白い地へ溶けこんでいるデザイン。背景を影とみても、人物の顔までは白とびさせない）
  {
    const baseGain = TARGET / Math.exp(litLog); // 明るい紙のところの倍率。これより下げることはしない
    const top = new Float32Array(cn);           // ます目の中の、いちばん明るい値（赤・緑・青のうち、いちばん大きいもの。肌は赤から先に白とびする）
    for (let y = 0; y < fh; y++) {
      const cy = Math.floor(y / STEP);
      for (let x = 0; x < fw; x++) {
        const o = cy * cw + Math.floor(x / STEP);
        const i = y * fw + x;
        const m = Math.max(R[i], G[i], B[i]);
        if (m > top[o]) top[o] = m;
      }
    }
    const capped = Float32Array.from(gainL);
    let any = false;
    for (let o = 0; o < cn; o++) {
      if (cellN[o] || top[o] * gainL[o] <= TARGET) continue;
      capped[o] = Math.max(Math.min(gainL[o], baseGain), TARGET / top[o]);
      any = true;
    }
    if (any) {
      // 下げた所のまわり（紙の地でない所だけ）へ広げる: 3×3 のいちばん小さい値 → 5×5 の平均 → 元より上げない
      const low = new Float32Array(cn);
      for (let cy = 0; cy < ch; cy++) {
        for (let cx = 0; cx < cw; cx++) {
          const o = cy * cw + cx;
          let v = capped[o];
          if (!cellN[o]) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const x = cx + dx, y = cy + dy;
                if (x < 0 || y < 0 || x >= cw || y >= ch) continue;
                const k = y * cw + x;
                if (!cellN[k] && capped[k] < v) v = capped[k];
              }
            }
          }
          low[o] = v;
        }
      }
      for (let cy = 0; cy < ch; cy++) {
        for (let cx = 0; cx < cw; cx++) {
          const o = cy * cw + cx;
          if (cellN[o]) continue;
          let sum = 0, n = 0;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const x = cx + dx, y = cy + dy;
              if (x < 0 || y < 0 || x >= cw || y >= ch) continue;
              const k = y * cw + x;
              if (!cellN[k]) { sum += low[k]; n++; }
            }
          }
          gainL[o] = Math.min(gainL[o], sum / n);
        }
      }
    }
  }

  // ます目ごとの倍率（赤・緑・青）
  const gainR = new Float32Array(cn), gainG = new Float32Array(cn), gainB = new Float32Array(cn);
  let gainMin = Infinity, gainMax = 0;
  for (let o = 0; o < cn; o++) {
    const gl = gainL[o];
    if (gl < gainMin) gainMin = gl;
    if (gl > gainMax) gainMax = gl;
    // 色かぶりは、画像ぜんたいで同じだけ戻す。影の中だけは、その場所の色あいに合わせる
    // （明るい所で場所ごとに合わせると、うすい水色のグラデーションのようなデザインの色まで消してしまう）
    const dark = 1 - Math.exp(u[o] + shift - litLog);
    const local = Math.min(1, Math.max(0, (dark - SHADOW_TINT_FROM) / (SHADOW_TINT_FULL - SHADOW_TINT_FROM)));
    const cr = cr0 + (wgtR[o] > 0 ? crMap[o] - cr0 : 0) * local;
    const cb = cb0 + (wgtB[o] > 0 ? cbMap[o] - cb0 : 0) * local;
    const kr = Math.exp(-wbStrength * cr);
    const kb = Math.exp(-wbStrength * cb);
    const norm = 0.299 * kr + 0.587 + 0.114 * kb; // 色を戻しても、明るさは変えない
    gainR[o] = (gl * kr) / norm;
    gainG[o] = gl / norm;
    gainB[o] = (gl * kb) / norm;
  }

  // ── 5) 元の画像に掛ける ──
  const LUT_N = 2048; // 0.5 刻みで、0〜1023.5
  const lut = new Uint8ClampedArray(LUT_N);
  for (let i = 0; i < LUT_N; i++) {
    let v = TARGET * Math.pow(i / 2 / TARGET, GAMMA);
    if (v > KNEE) v = KNEE + (255 - KNEE) * Math.tanh(((v - KNEE) / (255 - KNEE)) * SHOULDER);
    lut[i] = v;
  }
  // 元の画像の x → 地図のます目の位置（ます目の中心は、写しの STEP*X+1 のところ）
  const mapPos = (len, flen, clen) => {
    const i0 = new Int32Array(len), t = new Float32Array(len);
    for (let p = 0; p < len; p++) {
      let c = (((p + 0.5) * flen) / len - 0.5 - 1) / STEP;
      if (c < 0) c = 0;
      if (c > clen - 1) c = clen - 1;
      const k = Math.min(clen - 2, Math.floor(c));
      i0[p] = Math.max(0, k);
      t[p] = clen > 1 ? c - Math.max(0, k) : 0;
    }
    return { i0, t };
  };
  const px = mapPos(w, fw, cw), py = mapPos(h, fh, ch);
  const rowR = new Float32Array(cw), rowG = new Float32Array(cw), rowB = new Float32Array(cw);
  for (let y = 0; y < h; y++) {
    const a = py.i0[y] * cw, b = Math.min(ch - 1, py.i0[y] + 1) * cw, ty = py.t[y];
    for (let c = 0; c < cw; c++) {
      rowR[c] = gainR[a + c] + (gainR[b + c] - gainR[a + c]) * ty;
      rowG[c] = gainG[a + c] + (gainG[b + c] - gainG[a + c]) * ty;
      rowB[c] = gainB[a + c] + (gainB[b + c] - gainB[a + c]) * ty;
    }
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const c0 = px.i0[x], c1 = Math.min(cw - 1, c0 + 1), tx = px.t[x];
      const vr = data[i] * (rowR[c0] + (rowR[c1] - rowR[c0]) * tx) * 2;
      const vg = data[i + 1] * (rowG[c0] + (rowG[c1] - rowG[c0]) * tx) * 2;
      const vb = data[i + 2] * (rowB[c0] + (rowB[c1] - rowB[c0]) * tx) * 2;
      data[i] = lut[vr < LUT_N ? vr | 0 : LUT_N - 1];
      data[i + 1] = lut[vg < LUT_N ? vg | 0 : LUT_N - 1];
      data[i + 2] = lut[vb < LUT_N ? vb | 0 : LUT_N - 1];
    }
  }

  const light = Math.exp(meanL);
  return {
    applied: true,
    paper: [Math.round(yLit * kr0), Math.round(yLit), Math.round(yLit * kb0)],
    sat: Math.round(sat * 1000) / 1000,
    frac: Math.round(frac * 1000) / 1000,
    gainMin: Math.round(gainMin * 100) / 100,
    gainMax: Math.round(gainMax * 100) / 100,
    light: Math.round(light),
    ink: { light: Math.round(ink.light * 10000) / 10000, dark: Math.round(ink.dark * 10000) / 10000 },
    debug: debug ? { lastDelta, sweeps, fw, fh, cw, ch, paper, Y, CR, CB, cr0, cb0, u, shift, gainG, wH, wV, gH, gV, yLit } : undefined,
  };
}
