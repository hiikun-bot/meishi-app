// 撮る直前の1コマが「文字の読める写り」かを見る係。画面にも通信にも触らない（Node のテストからも、そのまま呼べる）。
//
// 見ているのは2つ:
//   ぼけ … 文字のふちが、何ドットかけて明るさを変えているか。ピントが合っていれば1〜2ドット、ぼけると何ドットにも広がる。
//          「となり2ドットの差」÷「まわり9ドットの明るさの幅」で測るので、名刺の色やデザインに左右されにくい。
//          手ぶれは片方の向きだけがぼけるので、横と縦を別々に測って、悪いほうを採る。
//   光   … 濃い色の名刺に、照明が白く映り込んでいる割合（白い名刺の白飛びは、紙の白と見分けられないので見ない）。
// 文字やもようが少なくて測れないときは、よしとする（止めない）。

/** この値より小さければ、ぼけとみなす（実物の名刺の写真で測ると、ピントが合うと 0.5〜0.9、はっきりぼけると 0.35 以下。tests/focus-test.mjs） */
export const SHARP_MIN = 0.38;
/** 濃い色の名刺で、白く飛んだ所がこの割合を超えたら、光っているとみなす */
export const GLARE_MAX = 0.12;
const EDGE_MIN = 40;    // 明るさの幅がこれより小さい所は、文字のふちとして数えない
const EDGE_COUNT = 150; // ふちがこれより少なければ、測れない

/** 明るさ（0〜255）の並びから、ふちの鋭さを測る。step＝となりの点までの距離（横なら 1、縦なら w） */
function sharpnessAlong(y, w, h, vertical) {
  const step = vertical ? w : 1;
  const hist = new Uint32Array(101);
  let n = 0;
  const x0 = vertical ? 0 : 4, x1 = vertical ? w : w - 4;
  const y0 = vertical ? 4 : 0, y1 = vertical ? h - 4 : h;
  const dy = vertical ? 1 : 2, dx = vertical ? 2 : 1;
  for (let j = y0; j < y1; j += dy) {
    for (let i = x0; i < x1; i += dx) {
      const p = j * w + i;
      const d = Math.abs(y[p + step] - y[p - step]);
      if (d < 12) continue;
      // ふちのまん中（いちばん急な所）だけを数える
      if (d < Math.abs(y[p + 2 * step] - y[p]) || d < Math.abs(y[p] - y[p - 2 * step])) continue;
      let lo = 255, hi = 0;
      for (let k = -4; k <= 4; k++) { const v = y[p + k * step]; if (v < lo) lo = v; if (v > hi) hi = v; }
      if (hi - lo < EDGE_MIN) continue;
      hist[Math.min(100, Math.round((d / (hi - lo)) * 100))] += 1;
      n += 1;
    }
  }
  if (n < EDGE_COUNT) return null;
  let left = n / 2;
  for (let k = 0; k <= 100; k++) { left -= hist[k]; if (left <= 0) return k / 100; }
  return 1;
}

/**
 * RGBA の画素から判定する。
 * 戻り値: { ok, why: '' | 'blur' | 'glare', sharp: 数 | null, glare: 割合 }
 */
export function judgeShot(data, w, h) {
  const y = new Uint8Array(w * h);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < y.length; i++, p += 4) {
    const v = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    y[i] = v;
    hist[v] += 1;
  }
  let half = y.length / 2, median = 0;
  for (let v = 0; v < 256; v++) { half -= hist[v]; if (half <= 0) { median = v; break; } }
  let white = 0;
  for (let v = 250; v < 256; v++) white += hist[v];
  const glare = median < 150 ? white / y.length : 0;
  const a = sharpnessAlong(y, w, h, false);
  const b = sharpnessAlong(y, w, h, true);
  const sharp = a == null ? b : (b == null ? a : Math.min(a, b));
  // 片方の向きだけが、もう片方よりずっと甘いときは、手ぶれ（実物の写真では、横と縦の差は2割未満）
  const shaky = a != null && b != null && sharp < 0.5 && sharp / Math.max(a, b) < 0.7;
  const why = (sharp != null && sharp < SHARP_MIN) || shaky ? 'blur' : (glare > GLARE_MAX ? 'glare' : '');
  return { ok: !why, why, sharp, glare, across: a, down: b };
}

let work = null;
/** 映像（か写真）の、四角の内がわを取り出して判定する。quad は source のドットで測った四すみ */
export function judgeQuad(source, quad) {
  const xs = quad.map((p) => p.x), ys = quad.map((p) => p.y);
  const L = Math.min(...xs), R = Math.max(...xs), T = Math.min(...ys), B = Math.max(...ys);
  // 紙のふちと机を入れないように、まわりを1割ずつ落とす
  const w = Math.min(1400, Math.floor((R - L) * 0.8)), h = Math.min(1400, Math.floor((B - T) * 0.8));
  if (!(w >= 40 && h >= 40)) return { ok: true, why: '', sharp: null, glare: 0 };
  if (!work) work = document.createElement('canvas');
  work.width = w; work.height = h;
  const g = work.getContext('2d', { willReadFrequently: true });
  // 縮めずに、まん中をそのままの細かさで写す（縮めると、ぼけが分からなくなる）
  g.drawImage(source, Math.round((L + R - w) / 2), Math.round((T + B - h) / 2), w, h, 0, 0, w, h);
  return judgeShot(g.getImageData(0, 0, w, h).data, w, h);
}
