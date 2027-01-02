/* eslint-env worker */
// 紙のふち（四すみ）を探す係。画面を止めないよう、裏側（Web Worker）で動く。
// OpenCV.js（画像処理の部品、約10MB）はここでだけ読み込む。
// 読み込めなくてもアプリ本体は動く（そのときは手で四すみを合わせてもらう）。
//
// 探し方（長い辺640pxの小さな写しの上で行う）:
//   1) 候補を集める
//      a. 輪郭から … 細かい模様（文字・木目）をならしてから、赤・緑・青・白黒・色の濃さのそれぞれで
//         ふちの線（Canny）→ 太らせる → 輪郭 → 「4つの角の、へこみのない形」。
//         明るさで二つに分けた形（しきい値）、「机の色（写真のふち近くの色）と違う所」をひとかたまりにした形からも集める。
//      b. まっすぐな線から … ふちの線から線分を拾い、同じ線の上のものをまとめ、
//         向かい合う2本ずつを組み合わせて四角を作る。
//         （木目の机や、絵柄の多い名刺では、輪郭がきれいな四角にならず a では候補が1つも出ないため）
//   2) 候補を確かめる … 四角の4辺それぞれで「すぐ内側とすぐ外側の色の差」を測り、4辺ともはっきりしている四角だけを残す。
//        さらに、4辺が「まっすぐな線分の上にあるか」（支え）で、確かさの段階（strict / partial）をつける。
//        指で1つのすみが隠れていても、ほかの3つのすみが確かで、向かい合う辺がほぼ平行なら partial にする
//        （隠れたすみは、そこにつながる2辺を延ばして交わる所＝見えている3つのすみから決まる）。
//        明るさの近いふち（茶色の紙と黒っぽいキーボードなど）で線が途切れ途切れの辺も、1辺までなら、
//        辺ぜんたいで内外の色がはっきり違えば支えとみなす。
//        さらに、「長方形の紙を斜めから見た形」として成り立つかを確かめる（rectFit）。
//        カメラの写る広さ（焦点距離）をいくつか仮定し、空間の中で紙の角が直角になるかを計算する。
//        どの仮定でも直角にならない四角（1辺だけ斜めに走る台形など）は落とす。画面のはしに触れている四角は確かめない。
//   ※ ここまでで1つも選べなかったときは、弱めのふちの線も足して線分を作り直し、もう1回探す。
//      1辺だけ色の差が弱い四角（線にはしっかり支えられているもの）も、控えとして使う。
//   3) 選ぶ
//      ・名刺の形（縦横の比が 1.45〜1.9・傾きが小さい）の四角があれば、その中から選ぶ（cardShape）。
//        机のはしやノートパソコンのふちまで広がった四角より、名刺そのものを選ぶため。
//        名刺の形の四角から広げるときも、広げた先が名刺の形でなければ広げない。
//      ・輪郭からの四角は、いちばんはっきりした四角と同じくらい確かなものを残し、
//        「辺を2本以上共有する、ひと回り大きい四角」（＝色つきの帯まで含めた紙ぜんたい）へ広げ、いちばん大きいものを選ぶ。
//        それをすっぽりふくむ、支えの確かな四角があれば、そちらにする
//        （選んだ四角のふちがまっすぐなら「帯の分だけ広げた形」に限る。名刺の下のノートなど、別の物へは広げない）。
//      ・輪郭から取れなかったときは、線から作った四角のうち、支えの確かなものを選ぶ。
//      ・紙の中の区切り（写真の帯・色の帯）で止まっていたら、1辺を外側の平行な線に置きかえて、紙ぜんたいへ広げる。
//        （縦長の名刺で、上が写真・下が白地のとき、白地だけで止まらないように）
//      ・小さすぎる四角（キーボードのキーなど）、辺の線がすみを越えて先へ続いている四角（机のはし・木目のすじなど）は返さない。
//        選んだ四角がこれで落ちたら、次に大きい四角で、同じ確かめをやり直す。
//      ・選んだ四角の外側に、紙のふちと紙のすみが確かめられたら、いちばん外側に見えている紙のふちまで広げる。
//        （紙の中の写真の四角を選んでしまったとき。紙が画面からはみ出している辺は、画面のはしまで＝clipped）
//      ・すぐ外にも同じ紙の色が続いていたら、紙の色が終わるふちまで広げる（paperFrame）。
//        色の帯の境目で止まっていたら、名刺の形まで1辺を広げる（bandFrame。隠れた辺は、名刺の比から決める）。
//      ・それでも紙の中で止まっていたら、紙の色が続く範囲を塗りつぶし、その外形から名刺を取る（regionFrame）。
//        「外側」の指示（opts.outer）があるときは、この見直しの条件をゆるめる。
//      ・ここまでで何も見つからなければ、名刺の形にしぼって、1辺の弱さを許して探す（cardSearch）。
//      ・それでもなければ、暗い所を明るく持ち上げて、黒い背景の前の黒い名刺を探す（darkSearch）。
//   4) 仕上げ … 4辺それぞれを、色がいちばん大きく変わる位置へ寄せ直し、辺と辺の交点を四すみにする。
//        （角の丸い名刺でも、まっすぐな辺から四すみを決められる）

let cvMod = null;
let initPromise = null;

function init(url) {
  if (initPromise) return initPromise;
  initPromise = new Promise((resolve, reject) => {
    try {
      importScripts(url);
      const c = self.cv;
      if (!c) throw new Error('OpenCV を読み込めませんでした');
      const done = (m) => { cvMod = m; resolve(true); };
      if (c.Mat) done(c);
      // 新しい版は「準備ができたら渡す約束（Promise）」が返る
      else if (typeof c.then === 'function') c.then((m) => done(m), (e) => reject(e));
      else c.onRuntimeInitialized = () => done(c);
    } catch (e) {
      reject(e);
    }
  });
  return initPromise;
}

// ───────── 色の差を測る道具（OpenCV を使わない、ただの計算） ─────────

const MIN_AREA_RATIO = 0.045; // 画面の4.5%より小さい四角は相手にしない（縦長の画面で、横向きの名刺が横幅の約36%にあたる）
const MIN_CONTRAST = 30;     // 内側と外側の色の差の下限（赤・緑・青の差の合計。0〜765）
const REL_CONTRAST = 0.45;   // いちばんはっきりした四角の何割以上なら「同じくらい確か」とみなすか
const MAX_COS = 0.65;        // 角の開き具合の限度（これより大きいと、つぶれすぎた四角）

/** (x,y) の色をなめらかに読む。画像の外なら null */
function colorAt(buf, w, h, x, y) {
  const fx = x - 0.5, fy = y - 0.5;
  if (fx < 0 || fy < 0 || fx > w - 1 || fy > h - 1) return null;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const ax = fx - x0, ay = fy - y0;
  const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4, i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    out[c] = (buf[i00 + c] * (1 - ax) + buf[i10 + c] * ax) * (1 - ay) + (buf[i01 + c] * (1 - ax) + buf[i11 + c] * ax) * ay;
  }
  return out;
}

const colorDiff = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 四角形の向き（時計回りかどうか）に合わせた、各辺の「内向きの法線」を返す */
function edgeFrames(pts) {
  let area2 = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i], b = pts[(i + 1) % 4];
    area2 += a.x * b.y - b.x * a.y;
  }
  const sign = area2 >= 0 ? 1 : -1;
  const frames = [];
  for (let i = 0; i < 4; i++) {
    const a = pts[i], b = pts[(i + 1) % 4];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    frames.push({ a, b, len, nx: (-dy / len) * sign, ny: (dx / len) * sign });
  }
  return frames;
}

/**
 * 4辺それぞれの「内側と外側の色の差」。
 * 辺に沿って何か所かで内側と外側の色の差を測り、小さいほうから4分の1の位置の値を、その辺の確かさにする。
 * （中央値ではなく4分の1の位置を使うのは、「辺のほとんど全部で色が変わっている」ときだけ大きな値にするため。
 *   紙のふちに途中までしか沿っていない、ななめにそれた線は小さくなる。指が少しかかったくらいでは下がらない）
 */
function edgeContrasts(buf, w, h, pts, d = 4) {
  return edgeStats(buf, w, h, pts, d).map((s) => s.q25);
}

/** 4辺それぞれの { q25: 小さいほうから4分の1の位置の色の差, cov: 色の差がはっきりある所の割合（0〜1） } */
function edgeStats(buf, w, h, pts, d = 4) {
  return edgeFrames(pts).map((e) => {
    const vals = [];
    const K = 24;
    let brighter = 0; // 内側のほうが明るい所の数 − 暗い所の数（この辺の「色の向き」）
    for (let k = 0; k < K; k++) {
      const f = 0.12 + (0.76 * k) / (K - 1);
      const px = e.a.x + (e.b.x - e.a.x) * f, py = e.a.y + (e.b.y - e.a.y) * f;
      const inside = colorAt(buf, w, h, px + e.nx * d, py + e.ny * d);
      const outside = colorAt(buf, w, h, px - e.nx * d, py - e.ny * d);
      const v = inside && outside ? colorDiff(inside, outside) : 0; // 画像の端にぴったりの辺は「差なし」とみなす
      vals.push(v);
      if (v >= MIN_CONTRAST) brighter += inside[0] + inside[1] + inside[2] >= outside[0] + outside[1] + outside[2] ? 1 : -1;
    }
    // 両はし（すみの近く）で、内と外の色が「同じ向きに」はっきり違う所の数（7か所のうち）。
    // 紙のふちなら、すみの近くでも「内が明るい（または暗い）」がそろう。木目の上にたまたま引いた線ではそろわない
    const near = (from, to) => {
      let pos = 0, neg = 0;
      for (let k = 0; k < 7; k++) {
        const f = from + ((to - from) * k) / 6;
        const px = e.a.x + (e.b.x - e.a.x) * f, py = e.a.y + (e.b.y - e.a.y) * f;
        const ox = px - e.nx * d, oy = py - e.ny * d;
        if (ox < 6 || oy < 6 || ox > w - 6 || oy > h - 6) continue; // 画像のはしは、あてにしない
        const inside = colorAt(buf, w, h, px + e.nx * d, py + e.ny * d);
        const outside = colorAt(buf, w, h, ox, oy);
        if (!inside || !outside || colorDiff(inside, outside) < MIN_CONTRAST) continue;
        if (inside[0] + inside[1] + inside[2] >= outside[0] + outside[1] + outside[2]) pos += 1; else neg += 1;
      }
      return Math.max(pos, neg);
    };
    const e0 = near(0.03, 0.18), e1 = near(0.97, 0.82);
    // すみを越えた先（辺の長さの6〜30%）でも、同じ向きで、同じくらい強い色の差が続いている所の数（7か所のうち）。画像の外なら -1。
    // 紙の中の区切りで止まった四角は、辺を延ばした先にも紙のふちが続いている。
    // （木目に沿った辺では、先にも木目のすじが続くが、紙のふちほど色は違わない。だから「この辺の色の差の半分以上」を条件にする）
    const strong = Math.max(MIN_CONTRAST, median(vals) * 0.5);
    const beyond = (from, to) => {
      let n = 0;
      for (let k = 0; k < 7; k++) {
        const f = from + ((to - from) * k) / 6;
        const px = e.a.x + (e.b.x - e.a.x) * f, py = e.a.y + (e.b.y - e.a.y) * f;
        const inside = colorAt(buf, w, h, px + e.nx * d, py + e.ny * d);
        const outside = colorAt(buf, w, h, px - e.nx * d, py - e.ny * d);
        if (!inside || !outside) return -1;
        if (colorDiff(inside, outside) < strong) continue;
        const sgn = inside[0] + inside[1] + inside[2] >= outside[0] + outside[1] + outside[2] ? 1 : -1;
        if (sgn * brighter > 0) n += 1;
      }
      return n;
    };
    const c0 = beyond(-0.06, -0.3), c1 = beyond(1.06, 1.3);
    const ends = Math.min(e0, e1);
    vals.sort((p, q) => p - q);
    return { q25: vals[Math.floor((K - 1) * 0.25)], cov: vals.filter((v) => v >= MIN_CONTRAST).length / K, ends, e0, e1, c0, c1 };
  });
}

function maxCosine(pts) {
  let worst = 0;
  for (let i = 0; i < 4; i++) {
    const p0 = pts[(i + 3) % 4], p1 = pts[i], p2 = pts[(i + 1) % 4];
    const ax = p0.x - p1.x, ay = p0.y - p1.y, bx = p2.x - p1.x, by = p2.y - p1.y;
    const cos = Math.abs((ax * bx + ay * by) / ((Math.hypot(ax, ay) || 1) * (Math.hypot(bx, by) || 1)));
    if (cos > worst) worst = cos;
  }
  return worst;
}

/** 点 p から、u→v を通る直線までの距離 */
function distToLine(p, u, v) {
  const dx = v.x - u.x, dy = v.y - u.y;
  const len = Math.hypot(dx, dy) || 1;
  return Math.abs((p.x - u.x) * dy - (p.y - u.y) * dx) / len;
}

/** 内側の四角 inner の辺のうち、外側の四角 outer の辺の上に乗っているものの数 */
function sharedEdges(inner, outer, tol) {
  let n = 0;
  for (let i = 0; i < 4; i++) {
    const p = inner[i], q = inner[(i + 1) % 4];
    for (let j = 0; j < 4; j++) {
      const u = outer[j], v = outer[(j + 1) % 4];
      if (distToLine(p, u, v) <= tol && distToLine(q, u, v) <= tol) { n += 1; break; }
    }
  }
  return n;
}

/**
 * 外側の四角 outer が、内側の四角 inner を「帯の分だけ広げた形」になっているか。
 * inner の辺のうち outer の辺に乗っていないものは、outer のいちばん近い辺と「ほぼ平行に、同じくらい離れて」いなければならない
 * （色つきの帯は幅が一定なので、帯の外側のふちは内側のふちと平行になる）。
 * 片方の端だけがくっついて、もう片方が離れていく形は、机の明るい所などへ斜めに広がった四角なので、広げない。
 */
function isBandExpansion(inner, outer, tol) {
  let shared = 0;
  for (let i = 0; i < 4; i++) {
    const p = inner[i], q = inner[(i + 1) % 4];
    let best = null;
    for (let j = 0; j < 4; j++) {
      const u = outer[j], v = outer[(j + 1) % 4];
      const dp = distToLine(p, u, v), dq = distToLine(q, u, v);
      if (!best || Math.max(dp, dq) < Math.max(best.dp, best.dq)) best = { dp, dq };
    }
    if (best.dp <= tol && best.dq <= tol) { shared += 1; continue; }
    const near = Math.min(best.dp, best.dq), far = Math.max(best.dp, best.dq);
    if (near < far * 0.4) return false;
  }
  return shared >= 2;
}

/** 机の色の見当をつける：写真のふち近く（幅3%の帯）の色の中央値 */
function borderColor(buf, w, h) {
  const band = Math.max(2, Math.round(Math.min(w, h) * 0.03));
  const rs = [], gs = [], bs = [];
  const add = (x, y) => { const i = (y * w + x) * 4; rs.push(buf[i]); gs.push(buf[i + 1]); bs.push(buf[i + 2]); };
  for (let y = 0; y < h; y += 2) {
    const edgeRow = y < band || y >= h - band;
    for (let x = 0; x < w; x += 2) {
      if (edgeRow || x < band || x >= w - band) add(x, y);
    }
  }
  return [median(rs), median(gs), median(bs)];
}

function intersect(l1, l2) {
  const d1x = l1.b.x - l1.a.x, d1y = l1.b.y - l1.a.y;
  const d2x = l2.b.x - l2.a.x, d2y = l2.b.y - l2.a.y;
  const den = d1x * d2y - d1y * d2x;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((l2.a.x - l1.a.x) * d2y - (l2.a.y - l1.a.y) * d2x) / den;
  return { x: l1.a.x + d1x * t, y: l1.a.y + d1y * t };
}

/**
 * 仕上げ。4辺それぞれを「色がいちばん大きく変わる位置」へ寄せ直して、辺どうしの交点を四すみにする。
 * range は、辺から内外へ何 px まで探すか。
 */
function refineQuad(buf, w, h, pts, range) {
  const frames = edgeFrames(pts);
  const lines = frames.map((e) => {
    const found = [];
    const K = 28;
    for (let k = 0; k < K; k++) {
      const f = 0.1 + (0.8 * k) / (K - 1);
      const px = e.a.x + (e.b.x - e.a.x) * f, py = e.a.y + (e.b.y - e.a.y) * f;
      let bestO = null, bestG = 0;
      for (let o = -range; o <= range + 1e-9; o += 0.5) {
        const c1 = colorAt(buf, w, h, px + e.nx * (o + 1.5), py + e.ny * (o + 1.5));
        const c2 = colorAt(buf, w, h, px + e.nx * (o - 1.5), py + e.ny * (o - 1.5));
        if (!c1 || !c2) continue;
        const g = colorDiff(c1, c2);
        if (g > bestG) { bestG = g; bestO = o; }
      }
      if (bestO !== null && bestG >= MIN_CONTRAST * 0.5) found.push({ f, o: bestO });
    }
    if (found.length < 8) return { a: e.a, b: e.b };
    // 外れた点（文字や影に引っぱられた所）を捨ててから、まっすぐな線を当てはめる
    const med = median(found.map((p) => p.o));
    const good = found.filter((p) => Math.abs(p.o - med) <= 2);
    if (good.length < 6) return { a: e.a, b: e.b };
    let sf = 0, so = 0, sff = 0, sfo = 0;
    for (const p of good) { sf += p.f; so += p.o; sff += p.f * p.f; sfo += p.f * p.o; }
    const n = good.length;
    const den = n * sff - sf * sf;
    const slope = Math.abs(den) > 1e-9 ? (n * sfo - sf * so) / den : 0;
    const base = (so - slope * sf) / n;
    const clamp = (v) => Math.max(-range, Math.min(range, v));
    const o0 = clamp(base), o1 = clamp(base + slope);
    return {
      a: { x: e.a.x + e.nx * o0, y: e.a.y + e.ny * o0 },
      b: { x: e.b.x + e.nx * o1, y: e.b.y + e.ny * o1 },
    };
  });
  const out = [];
  for (let i = 0; i < 4; i++) {
    const p = intersect(lines[(i + 3) % 4], lines[i]);
    // 交点が元のすみから大きく外れたら、その角は元のまま（計算が暴れたときの安全策）
    if (!p || Math.hypot(p.x - pts[i].x, p.y - pts[i].y) > range * 3) out.push({ x: pts[i].x, y: pts[i].y });
    else out.push(p);
  }
  return out;
}

// ───────── まっすぐな線から四角を組み立てる道具 ─────────
// 木目の机や、絵柄の多い名刺では、輪郭がきれいな四角にならず候補が1つも出ないことがある。
// そこで「まっすぐな線（線分）」を拾い、向かい合う2本ずつを組み合わせて四角を作る。
// 同じ線分を使って、四角の4辺が「本当にまっすぐなふちの上にあるか」（支え）も測る。

const sinDeg = (deg) => Math.sin((deg * Math.PI) / 180);
const SIN_GROUP = sinDeg(4);    // 同じ線とみなす、向きの差
const LINE_COVER = 0.45;         // 四角の辺が、もとの線の線分でどれだけ埋まっていればよいか
const PAIRS_PER_DIR = 48;        // 向かい合う2本の組を、向き（20度きざみ）ごとに何組まで使うか
const SIN_REFIT = sinDeg(5);    // 線を当てはめ直すときに集める線分の、向きの差
const SIN_SAME = sinDeg(2);     // 同じ線が2つできたとみなす、向きの差
const SIN_PARALLEL = sinDeg(10); // 向かい合う2辺とみなす、向きの差（名刺は長方形。少し斜めから写しても、向かい合う辺の向きはあまり違わない）
const SIN_RECT = sinDeg(8);      // すみが1つ隠れた四角を認めるときの、向かい合う辺の向きの差の上限
const EDGE_SOFT = [30, 90];      // 2回目に探すときに足す、弱めのふちの線のしきい値
const SOFT_CONTRAST = 8;         // 控えの四角で、色の差が弱い1辺に求める、色の差の下限
const SOFT_SIDE_SUPPORT = 0.85;  // 控えの四角で、色の差が弱い1辺に求める、まっすぐな線の支え
const COLOR_SIDE_MIN = 0.3;      // 色の差で支えを補える辺の、線分での支えの下限
const COLOR_SIDE_COV = 0.9;      // 色の差で支えを補うとき、辺のうち内外の色がはっきり違う所の割合
const COLOR_SIDE_Q25 = 40;       // 色の差で支えを補うとき、辺の色の差（下から4分の1の値）の下限
const PARTIAL_NEAR = 0.75;       // 'partial' の四角どうしで「ほぼ同じ大きさ」とみなす、いちばん大きい四角との比
const SIN_SUPPORT = sinDeg(6);   // 辺を支える線分とみなす、向きの差
const SIN_GROW = sinDeg(8);      // 紙ぜんたいへ広げるとき、もとの辺と「ほぼ平行」とみなす向きの差
const GROW_ENDS = 5;             // 広げるとき、延ばした辺のすみ近く（7か所）のうち、内外の色がそろって違えばよい数
const OVERSHOOT = 0.6;           // 辺の線が、すみを越えた先でもこの割合以上続いていたら「先へ続いている」とみなす
const MAX_ALTS = 3;               // 選んだ四角が最後の確かめで落ちたとき、次の候補を何個まで試すか
const SMALL_AREA_RATIO = 0.10;   // これより小さい四角は、輪郭から取れて、4辺ともまっすぐなふちに支えられたものだけ

/** ふちの線の絵から、まっすぐな線分を取り出す（長い順） */
function findSegments(cv, edges, w, h) {
  const out = [];
  const lines = new cv.Mat();
  try {
    const minLen = Math.max(18, Math.round(Math.max(w, h) * 0.045));
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 22, minLen, 5);
    const d = lines.data32S;
    for (let i = 0; i < lines.rows; i++) {
      const x1 = d[i * 4] + 0.5, y1 = d[i * 4 + 1] + 0.5, x2 = d[i * 4 + 2] + 0.5, y2 = d[i * 4 + 3] + 0.5;
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len < 1) continue;
      out.push({ x1, y1, x2, y2, len, ux: (x2 - x1) / len, uy: (y2 - y1) / len });
    }
  } finally {
    lines.delete();
  }
  out.sort((a, b) => b.len - a.len);
  return out;
}

/** 区間の集まりをまとめる（すき間が gap 以下ならつなぐ） */
/** ふちの線をなぞって折れ線にし、まっすぐで長い区間を線分として取り出す */
function polySegments(cv, edges, w, h) {
  const minLen = Math.max(18, Math.round(Math.max(w, h) * 0.045));
  const out = [];
  const tmp = edges.clone();
  const contours = new cv.MatVector();
  const hier = new cv.Mat();
  try {
    cv.findContours(tmp, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_NONE);
    const n = contours.size();
    for (let i = 0; i < n; i++) {
      const c = contours.get(i);
      try {
        if (c.rows < minLen) continue;
        const approx = new cv.Mat();
        try {
          cv.approxPolyDP(c, approx, 1.5, true);
          const d = approx.data32S, m = approx.rows;
          for (let k = 0; k < m; k++) {
            const x1 = d[k * 2] + 0.5, y1 = d[k * 2 + 1] + 0.5, x2 = d[((k + 1) % m) * 2] + 0.5, y2 = d[((k + 1) % m) * 2 + 1] + 0.5;
            const len = Math.hypot(x2 - x1, y2 - y1);
            if (len < minLen) continue;
            out.push({ x1, y1, x2, y2, len, ux: (x2 - x1) / len, uy: (y2 - y1) / len });
          }
        } finally { approx.delete(); }
      } finally { c.delete(); }
    }
  } finally { tmp.delete(); contours.delete(); hier.delete(); }
  return out;
}

function mergeIntervals(ints, gap) {
  if (!ints.length) return [];
  ints.sort((a, b) => a[0] - b[0]);
  const out = [[ints[0][0], ints[0][1]]];
  for (let i = 1; i < ints.length; i++) {
    const last = out[out.length - 1];
    if (ints[i][0] <= last[1] + gap) { if (ints[i][1] > last[1]) last[1] = ints[i][1]; } else out.push([ints[i][0], ints[i][1]]);
  }
  return out;
}

/** まとめた区間のうち、lo〜hi に重なる長さ */
function covered(ints, lo, hi) {
  let sum = 0;
  for (const [a, b] of ints) {
    const x = Math.max(a, lo), y = Math.min(b, hi);
    if (y > x) sum += y - x;
  }
  return sum;
}

/** 同じ直線の上にある線分をまとめて「線」にする */
function groupLines(segs) {
  // 1) 長い線分から順に、同じ線の上にあるものをまとめる（あらい仕分け）
  const seeds = [];
  for (const s of segs) {
    let hit = false;
    for (const c of seeds) {
      if (Math.abs(c.ux * s.uy - c.uy * s.ux) > SIN_GROUP) continue;
      if (Math.abs((s.x1 - c.px) * c.uy - (s.y1 - c.py) * c.ux) > 3) continue;
      if (Math.abs((s.x2 - c.px) * c.uy - (s.y2 - c.py) * c.ux) > 3) continue;
      hit = true;
      break;
    }
    if (!hit) seeds.push({ px: s.x1, py: s.y1, ux: s.ux, uy: s.uy });
  }
  // 2) それぞれの線を、近くの線分ぜんぶに当てはめ直す（2回）。
  //    1本の短い線分の向きだけで決めると、紙の辺が途中で切れているとき（写真の帯・指）に、先のほうでずれてしまうため
  const groups = [];
  for (const g of seeds) {
    let members = [];
    for (let round = 0; round < 2; round++) {
      members = segs.filter((s) => Math.abs(g.ux * s.uy - g.uy * s.ux) <= SIN_REFIT
        && Math.abs((s.x1 - g.px) * g.uy - (s.y1 - g.py) * g.ux) <= 4.5
        && Math.abs((s.x2 - g.px) * g.uy - (s.y2 - g.py) * g.ux) <= 4.5);
      if (!members.length) break;
      let sw = 0, mx = 0, my = 0;
      for (const s of members) { sw += 2 * s.len; mx += (s.x1 + s.x2) * s.len; my += (s.y1 + s.y2) * s.len; }
      mx /= sw; my /= sw;
      let sxx = 0, sxy = 0, syy = 0;
      for (const s of members) {
        for (const [x, y] of [[s.x1, s.y1], [s.x2, s.y2]]) { const dx = x - mx, dy = y - my; sxx += s.len * dx * dx; sxy += s.len * dx * dy; syy += s.len * dy * dy; }
      }
      const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      g.px = mx; g.py = my; g.ux = Math.cos(ang); g.uy = Math.sin(ang);
    }
    if (!members.length) continue;
    const ints = [];
    for (const s of members) {
      // 当てはめ直したあとの線に、ぴったり近いものだけを数える
      if (Math.abs((s.x1 - g.px) * g.uy - (s.y1 - g.py) * g.ux) > 3 || Math.abs((s.x2 - g.px) * g.uy - (s.y2 - g.py) * g.ux) > 3) continue;
      const t1 = (s.x1 - g.px) * g.ux + (s.y1 - g.py) * g.uy, t2 = (s.x2 - g.px) * g.ux + (s.y2 - g.py) * g.uy;
      ints.push(t1 < t2 ? [t1, t2] : [t2, t1]);
    }
    if (!ints.length) continue;
    g.ints = mergeIntervals(ints, 6);
    g.cover = g.ints.reduce((sum, r) => sum + (r[1] - r[0]), 0);
    g.t0 = g.ints[0][0];
    g.t1 = g.ints[g.ints.length - 1][1];
    groups.push(g);
  }
  // 3) 同じ線になったものを1つにする（長いほうを残す）
  groups.sort((p, q) => q.cover - p.cover);
  const out = [];
  for (const g of groups) {
    const gm = (g.t0 + g.t1) / 2, gx = g.px + g.ux * gm, gy = g.py + g.uy * gm;
    const dup = out.some((k) => Math.abs(k.ux * g.uy - k.uy * g.ux) <= SIN_SAME
      && Math.abs((gx - k.px) * k.uy - (gy - k.py) * k.ux) <= 2
      && Math.abs((g.px + g.ux * g.t0 - k.px) * k.uy - (g.py + g.uy * g.t0 - k.py) * k.ux) <= 3
      && Math.abs((g.px + g.ux * g.t1 - k.px) * k.uy - (g.py + g.uy * g.t1 - k.py) * k.ux) <= 3);
    if (!dup) out.push(g);
  }
  return out;
}

/** 長い線から順に選ぶ。同じ向き（木目など）ばかりにならないよう、向きごとに上限をつける */
function pickLines(groups, perBin = 22, total = 100) {
  groups.sort((a, b) => b.cover - a.cover);
  const bins = new Array(9).fill(0);
  const out = [];
  for (const g of groups) {
    let ang = Math.atan2(g.uy, g.ux);
    if (ang < 0) ang += Math.PI;
    const b = Math.min(8, Math.floor(ang / (Math.PI / 9)));
    if (bins[b] >= perBin) continue;
    bins[b] += 1;
    out.push(g);
    if (out.length >= total) break;
  }
  return out;
}

function crossLines(a, b) {
  const den = a.ux * b.uy - a.uy * b.ux;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((b.px - a.px) * b.uy - (b.py - a.py) * b.ux) / den;
  return { x: a.px + a.ux * t, y: a.py + a.uy * t };
}

/** 線の上の、点 p〜q の間が、その線の線分でどれだけ埋まっているか（0〜1） */
function lineCover(line, p, q) {
  const tp = (p.x - line.px) * line.ux + (p.y - line.py) * line.uy;
  const tq = (q.x - line.px) * line.ux + (q.y - line.py) * line.uy;
  const lo = Math.min(tp, tq), hi = Math.max(tp, tq);
  if (hi - lo < 1) return 0;
  return covered(line.ints, lo, hi) / (hi - lo);
}

/** 向かい合う線を2組えらんで、四角を作る */
function lineQuads(lines, w, h, minArea, loose = false) {
  const minSep = Math.min(w, h) * 0.09;
  const pairs = [];
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      if (Math.abs(a.ux * b.uy - a.uy * b.ux) > SIN_PARALLEL) continue;
      const bm = (b.t0 + b.t1) / 2;
      const bx = b.px + b.ux * bm, by = b.py + b.uy * bm;
      if (Math.abs((bx - a.px) * a.uy - (by - a.py) * a.ux) < minSep) continue;
      // 2本が、横にずれすぎていないこと（向かい合っていること）
      const e0 = (b.px + b.ux * b.t0 - a.px) * a.ux + (b.py + b.uy * b.t0 - a.py) * a.uy;
      const e1 = (b.px + b.ux * b.t1 - a.px) * a.ux + (b.py + b.uy * b.t1 - a.py) * a.uy;
      const lo = Math.max(a.t0, Math.min(e0, e1)), hi = Math.min(a.t1, Math.max(e0, e1));
      if (hi - lo < Math.min(a.t1 - a.t0, Math.abs(e1 - e0)) * 0.4) continue;
      pairs.push({ a, b, weight: Math.min(a.cover, b.cover) });
    }
  }
  // 向きごとに、長い組から選ぶ（木目のような同じ向きの長い線ばかりで、枠がうまらないように）
  pairs.sort((p, q) => q.weight - p.weight);
  const P = [];
  const perDir = new Array(9).fill(0);
  for (const p of pairs) {
    let ang = Math.atan2(p.a.uy, p.a.ux);
    if (ang < 0) ang += Math.PI;
    const b = Math.min(8, Math.floor(ang / (Math.PI / 9)));
    if (perDir[b] >= PAIRS_PER_DIR) continue;
    perDir[b] += 1;
    P.push(p);
  }
  const quads = [];
  const seen = new Set();
  for (let i = 0; i < P.length; i++) {
    const p = P[i];
    for (let j = i + 1; j < P.length; j++) {
      const q = P[j];
      if (Math.abs(p.a.ux * q.a.ux + p.a.uy * q.a.uy) > 0.5) continue; // 60〜120度で交わる組だけ
      const A = crossLines(p.a, q.a), B = crossLines(p.a, q.b), C = crossLines(p.b, q.b), D = crossLines(p.b, q.a);
      if (!A || !B || !C || !D) continue;
      const pts = [A, B, C, D];
      if (pts.some((c) => c.x < -2 || c.y < -2 || c.x > w + 2 || c.y > h + 2)) continue;
      let area2 = 0;
      for (let k = 0; k < 4; k++) { const u = pts[k], v = pts[(k + 1) % 4]; area2 += u.x * v.y - v.x * u.y; }
      const area = Math.abs(area2) / 2;
      if (area < minArea) continue;
      if (maxCosine(pts) > MAX_COS) continue;
      const sides = [Math.hypot(B.x - A.x, B.y - A.y), Math.hypot(C.x - B.x, C.y - B.y), Math.hypot(D.x - C.x, D.y - C.y), Math.hypot(A.x - D.x, A.y - D.y)];
      if (Math.max(...sides) > Math.min(...sides) * 3.6) continue;
      // 4辺とも、もとの線の線分で半分近く埋まっていること（1辺だけは3割でよい。明るさの近いふちは、線が途切れ途切れになる。
      // その辺は、あとで色の差がはっきりしているかを確かめる）
      const covs = [lineCover(p.a, A, B), lineCover(q.b, B, C), lineCover(p.b, C, D), lineCover(q.a, D, A)];
      if (loose ? covs.some((v) => v < 0.18) || covs.filter((v) => v < LINE_COVER).length > 2 || !cardShape(pts, w, h)
        : covs.some((v) => v < COLOR_SIDE_MIN) || covs.filter((v) => v < LINE_COVER).length > 1) continue;
      const key = pts.map((c) => `${Math.round(c.x / 2)},${Math.round(c.y / 2)}`).join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      quads.push({ pts, area, method: 'lines' });
      if (quads.length >= 600) return quads;
    }
  }
  return quads;
}

/** 辺 a→b が、まっすぐな線分でどれだけ支えられているか。all=全体、head/tail=両はし（すみの近く） */
function sideSupport(segs, a, b) {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  if (L < 1) return { all: 0, head: 0, tail: 0 };
  const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  const ints = [];
  for (const s of segs) {
    if (Math.abs(ux * s.uy - uy * s.ux) > SIN_SUPPORT) continue;
    if (Math.abs((s.x1 - a.x) * uy - (s.y1 - a.y) * ux) > 3.5) continue;
    if (Math.abs((s.x2 - a.x) * uy - (s.y2 - a.y) * ux) > 3.5) continue;
    let t1 = (s.x1 - a.x) * ux + (s.y1 - a.y) * uy, t2 = (s.x2 - a.x) * ux + (s.y2 - a.y) * uy;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    if (t2 < 0 || t1 > L) continue;
    ints.push([Math.max(0, t1), Math.min(L, t2)]);
  }
  const m = mergeIntervals(ints, 5);
  const part = (lo, hi) => covered(m, lo * L, hi * L) / ((hi - lo) * L);
  return { all: part(0.06, 0.94), head: part(0.06, 0.24), tail: part(0.76, 0.94) };
}

/**
 * 辺 a→b の線が、両はしのすみを越えて、まだ先へ続いているか（0〜1）。
 * 紙のふちは、すみで終わる。机のはしやキーボードのふちは、すみを越えて続く。
 */
function overshootEnds(segs, a, b, w, h) {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  if (L < 1) return [-1, -1];
  const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  const ints = [];
  for (const s of segs) {
    if (Math.abs(ux * s.uy - uy * s.ux) > SIN_SUPPORT) continue;
    if (Math.abs((s.x1 - a.x) * uy - (s.y1 - a.y) * ux) > 3.5) continue;
    if (Math.abs((s.x2 - a.x) * uy - (s.y2 - a.y) * ux) > 3.5) continue;
    let t1 = (s.x1 - a.x) * ux + (s.y1 - a.y) * uy, t2 = (s.x2 - a.x) * ux + (s.y2 - a.y) * uy;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
    ints.push([t1, t2]);
  }
  const m = mergeIntervals(ints, 5);
  const inImage = (t) => { const x = a.x + ux * t, y = a.y + uy * t; return x >= 0 && y >= 0 && x <= w && y <= h; };
  // すみから辺の長さの6%〜30%だけ先まで。そこが画像の外なら「測れない」(-1)
  const part = (lo, hi) => (inImage(lo) && inImage(hi) ? covered(m, Math.min(lo, hi), Math.max(lo, hi)) / Math.abs(hi - lo) : -1);
  return [part(-0.3 * L, -0.06 * L), part(1.06 * L, 1.3 * L)];
}

function overshoot(segs, a, b, w, h) {
  return Math.max(...overshootEnds(segs, a, b, w, h));
}

/**
 * 四角の4辺の支えから、確かさの段階を決める。
 *   'strict'  … 4辺とも、すみの近くまでまっすぐなふちの上にある（紙のふちと考えてよい）
 *   'partial' … 4辺ともほぼ支えがあり、支えのない所は1つのすみの近くだけ（指がすみにかかった紙など）
 *   ''        … どちらでもない
 */
function supportGrade(segs, pts, st) {
  const sup = [0, 1, 2, 3].map((i) => sideSupport(segs, pts[i], pts[(i + 1) % 4]));
  // 1辺だけ、まっすぐな線としては途切れ途切れでも（茶色の紙と黒っぽいキーボードのように、明るさの近いふち）、
  // 辺ぜんたいで内と外の色がはっきり違えば、その辺は支えられているとみなす（すみの近くは、線で支えられていること）。
  // 長方形に近い四角に限る（木目のすじや、キーの列に沿った辺を拾わないよう、色の差は辺の9割以上で求める）
  const plain = gradeOf(sup, pts);
  if (plain === 'strict' || !st || !nearRectangle(pts, SIN_RECT)) return plain;
  // どの辺を補うかで結果が変わるので（指で隠れたすみの辺は、補わなくても4割でよい）、補える辺を1つずつ試す
  let best = plain;
  for (let i = 0; i < 4 && best !== 'strict'; i++) {
    const s = sup[i], e = st[i];
    if (s.all >= 0.6 || s.all < COLOR_SIDE_MIN || e.cov < COLOR_SIDE_COV || e.q25 < COLOR_SIDE_Q25) continue;
    const alt = sup.slice();
    alt[i] = { ...s, all: 0.6 }; // すみの近くの支え（head・tail）は、そのまま（すみは、線で確かめる）
    const g = gradeOf(alt, pts);
    if (g === 'strict' || (g === 'partial' && !best)) best = g;
  }
  return best;
}

// カメラのレンズの「焦点の長さ」の見込み（画像の長い辺の何倍か）。スマホのふつうのカメラ〜2倍のレンズ・パソコンのカメラ
const RECT_FOCALS = [0.6, 0.7, 0.8, 0.9, 1.0, 1.15, 1.3, 1.45, 1.6];
const RECT_COS = 0.06;           // 「長方形を写した形」とみなす、直角からのずれの上限（約3.5度）。これを超える四角は、紙ではない
const RECT_TILT = 60;            // 紙の面の傾きの上限（度）
const CARD_COS = 0.035;          // 「名刺の形」とみなす、直角からのずれの上限（約2度）
const CARD_TILT = 50;            // 「名刺の形」とみなす、紙の面の傾きの上限（度）
const CARD_ASPECT = [1.45, 1.9]; // 「名刺の形」とみなす、長い辺÷短い辺（91×55mm は 1.65。欧米の名刺や、測りのずれの分だけ幅を持たせる）

/**
 * 四角が「長方形の紙を、カメラで斜めから写した形」として、どれだけ無理がないかを調べる。
 * 長方形を写した四角は、向かい合う辺どうしが（空間の中で）平行で、となり合う辺どうしが直角になる。
 * レンズの焦点の長さをいくつか仮に決めて、空間の中での2組の辺の向きを出し、いちばん直角に近いものを取る。
 *   cos    … となり合う辺の向きの、直角からのずれ（0 なら直角。0.1 で約6度）
 *   aspect … 紙の、長い辺÷短い辺（名刺は約1.65）
 *   tilt   … 紙の面の、カメラに対する傾き（度。0 なら真正面）
 * 画像のまんなかがレンズの中心、という前提（カメラの映像・撮ったままの写真なら成り立つ）
 */
function rectFit(pts, w, h) {
  const cx = w / 2, cy = h / 2, L = Math.max(w, h);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = (a) => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  let best = null;
  for (const k of RECT_FOCALS) {
    const f = k * L;
    const ray = pts.map((p) => unit([p.x - cx, p.y - cy, f]));
    // 辺 i と視点を通る面の向き。向かい合う2辺の面が交わる線の向きが、その2辺の（空間の中での）向き
    const n = [0, 1, 2, 3].map((i) => unit(cross(ray[i], ray[(i + 1) % 4])));
    const da = unit(cross(n[0], n[2])), db = unit(cross(n[1], n[3]));
    const c = Math.abs(dot(da, db));
    if (!best || c < best.cos) best = { cos: c, f: k, da, db, ray };
  }
  // 紙の面（2組の辺の向きに垂直な面）に四すみを置いて、辺の長さの比と傾きを出す
  const N = unit(cross(best.da, best.db));
  const X = best.ray.map((r) => { const t = dot(N, r); return Math.abs(t) < 1e-6 ? null : [r[0] / t, r[1] / t, r[2] / t]; });
  let aspect = 0;
  if (X.every(Boolean) && X.every((x) => x[2] * X[0][2] > 0)) {
    const len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const a = (len(X[0], X[1]) + len(X[3], X[2])) / 2, b = (len(X[1], X[2]) + len(X[0], X[3])) / 2;
    aspect = Math.max(a, b) / Math.max(1e-9, Math.min(a, b));
  }
  const tilt = (Math.acos(Math.min(1, Math.abs(N[2]))) * 180) / Math.PI;
  return { cos: best.cos, f: best.f, aspect, tilt };
}

/** 四すみのどれかが、画像のはしにある（紙が画面からはみ出している）か。そういう四角は、形では確かめられない */
function touchesBorder(pts, w, h) {
  return pts.some((p) => p.x < 3 || p.y < 3 || p.x > w - 3 || p.y > h - 3);
}

/** 長方形の紙を写した形として、無理がないか（1辺だけ斜めの四角・台形のようにゆがんだ四角は、紙ではない） */
function plausibleRect(pts, w, h) {
  if (touchesBorder(pts, w, h)) return true;
  const r = rectFit(pts, w, h);
  return r.cos <= RECT_COS && r.tilt <= RECT_TILT;
}

/** 名刺の形（長方形で、長い辺÷短い辺が名刺に近い）か */
function cardShape(pts, w, h) {
  if (touchesBorder(pts, w, h)) return false;
  const r = rectFit(pts, w, h);
  return r.cos <= CARD_COS && r.tilt <= CARD_TILT && r.aspect >= CARD_ASPECT[0] && r.aspect <= CARD_ASPECT[1];
}

/** 四角 a の辺のうち、四角 b のどれかの辺と同じ線の上にある（両はしが tol 以内）ものの数 */
function sharedSides(a, b, tol) {
  let n = 0;
  for (let i = 0; i < 4; i++) {
    const p = a[i], q = a[(i + 1) % 4];
    for (let j = 0; j < 4; j++) {
      const u = b[j], v = b[(j + 1) % 4];
      const L = Math.hypot(v.x - u.x, v.y - u.y);
      if (L < 1) continue;
      const off = (r) => Math.abs((r.x - u.x) * (v.y - u.y) - (r.y - u.y) * (v.x - u.x)) / L;
      if (off(p) <= tol && off(q) <= tol) { n += 1; break; }
    }
  }
  return n;
}

/** 向かい合う辺どうしが、ほぼ平行か（名刺・紙は長方形なので、少し斜めから写しても、向かい合う辺の向きはあまり違わない） */
function nearRectangle(pts, maxSin) {
  const dir = (a, b) => { const L = Math.hypot(b.x - a.x, b.y - a.y) || 1; return [(b.x - a.x) / L, (b.y - a.y) / L]; };
  const d = [0, 1, 2, 3].map((i) => dir(pts[i], pts[(i + 1) % 4]));
  return Math.abs(d[0][0] * d[2][1] - d[0][1] * d[2][0]) <= maxSin && Math.abs(d[1][0] * d[3][1] - d[1][1] * d[3][0]) <= maxSin;
}

function gradeOf(sup, pts) {
  if (sup.every((s) => s.all >= 0.7 && s.head >= 0.4 && s.tail >= 0.4)) return 'strict';
  // 支えの弱いはし。辺 i のおわり（tail）と、辺 i+1 のはじめ（head）は、同じすみ（pts[i+1]）
  const weakCorners = new Set();
  for (let i = 0; i < 4; i++) {
    if (sup[i].head < 0.4) weakCorners.add(i);
    if (sup[i].tail < 0.4) weakCorners.add((i + 1) % 4);
  }
  if (weakCorners.size > 1) return '';
  if (sup.every((s) => s.all >= 0.6)) return 'partial';
  // 3つのすみが確かで、残りの1つのすみ（指で隠れた所など）だけが見えないとき。
  // 隠れたすみにつながる2辺は、4割以上が見えていればよい（4つ目のすみは、その2辺を延ばして交わる所＝見えている3つのすみから決まる）。
  // ただし、向かい合う辺がほぼ平行な四角に限る（名刺は長方形。1辺だけ斜めに走る四角は、紙ではない）
  if (weakCorners.size !== 1 || !pts || !nearRectangle(pts, SIN_RECT)) return '';
  const k = [...weakCorners][0]; // 隠れたすみ pts[k] につながるのは、辺 k-1 と辺 k
  const ok = sup.every((s, i) => s.all >= ((i === k || i === (k + 3) % 4) ? 0.4 : 0.6));
  return ok ? 'partial' : '';
}

/**
 * 四角の4辺とも、線がすみで終わっているか。
 * 紙のふちは、すみで終わる。木目のすじ・机のはしは、すみを越えて同じ強さで続き、しかも、となりの辺のすみ近くには色の差がない。
 *   ・辺の線が先へ続いていない（または、続いていても色の差は続いていない）
 *   ・そうでなければ、となりの辺の、すみの近く（7か所）のうち GROW_ENDS か所以上で、内外の色がそろって違う
 */
function cornersClosed(buf, segs, w, h, pts) {
  const st = edgeStats(buf, w, h, pts);
  for (let i = 0; i < 4; i++) {
    const os = overshootEnds(segs, pts[i], pts[(i + 1) % 4], w, h);
    const iPrev = (i + 3) % 4, iNext = (i + 1) % 4;
    const endA = (os[0] >= 0 && (os[0] < 0.35 || st[i].c0 <= 3)) || st[iPrev].e1 >= GROW_ENDS;
    const endB = (os[1] >= 0 && (os[1] < 0.35 || st[i].c1 <= 3)) || st[iNext].e0 >= GROW_ENDS;
    if (!endA || !endB) return false;
  }
  return true;
}

/** 四角 inner の四すみが、ぜんぶ四角 outer の中（少しのはみ出しは許す）にあるか */
function insideQuad(inner, outer, tol) {
  const frames = edgeFrames(outer);
  return inner.every((p) => frames.every((e) => (p.x - e.a.x) * e.nx + (p.y - e.a.y) * e.ny >= -tol));
}

// ───────── 紙ぜんたい（いちばん外側に見えているふち）へ広げる ─────────
// 選んだ四角が、紙の中の絵柄（写真の枠など）だったときの見直し。
// 四角の各辺について「そのままの辺」「外側にある、ほぼ平行なまっすぐなふち」「画面のはし（紙がはみ出している）」を候補にし、
// 4辺の組み合わせの中から、紙のふち・紙のすみだと確かめられる、いちばん大きい四角を選ぶ。

const OUTER_MIN_GAIN = 1.15; // もとの四角より、これだけ大きくなるときだけ広げる
const OUTER_COV = 0.6;       // 「ふち」とみなす、両側の色がはっきり違う所の割合
const OUTER_TIGHT = 0.35;    // 2本とも外側の線でできたすみは、もとの四角のすぐ近く（となりの辺の長さのこの割合まで）にあること
const OUTER_PER_SIDE = 6;    // 1辺あたり、外側の線を何本まで試すか（近い順）
const OUTER_TRIES = 240;     // 組み合わせを、大きい順に何個まで確かめるか
const OUTER_REL = 0.5;       // 延ばした先・すみを越えた先の「ふち」は、もとの辺の色の差のこの割合以上（木目のすじは、紙のふちほど色が違わない）
const OUTER_WEAK = 0.25;     // いちばんはっきりした辺の、この割合より色の差が弱い辺は、紙のふちとみなさない（木目のすじ）

/**
 * 線分 a→b に沿って、両側（法線 n の側が「内」）の色の差を測る。
 * n=測れた数, hits=色の差が min 以上の数, cov=その割合, pol=内が明るい数−暗い数, med=色の差の中央値
 */
function lineContrast(buf, w, h, a, b, nx, ny, min = MIN_CONTRAST, d = 4) {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const K = Math.max(3, Math.min(24, Math.round(L / 5)));
  let n = 0, hits = 0, pol = 0;
  const vals = [];
  for (let k = 0; k < K; k++) {
    const f = (k + 0.5) / K;
    const px = a.x + (b.x - a.x) * f, py = a.y + (b.y - a.y) * f;
    const inside = colorAt(buf, w, h, px + nx * d, py + ny * d);
    const outside = colorAt(buf, w, h, px - nx * d, py - ny * d);
    if (!inside || !outside) continue;
    n += 1;
    const v = colorDiff(inside, outside);
    vals.push(v);
    if (v >= min) {
      hits += 1;
      pol += inside[0] + inside[1] + inside[2] >= outside[0] + outside[1] + outside[2] ? 1 : -1;
    }
  }
  return { n, hits, cov: n ? hits / n : 0, pol, med: median(vals) };
}

/** 線分 a→b を、画像の中だけに切りつめる。返り値 { a, b, cutA, cutB }（cut = そのはしが画像のはしで切られた）。画像の外なら null */
function clipToImage(a, b, w, h) {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const edges = [[-dx, a.x], [dx, w - a.x], [-dy, a.y], [dy, h - a.y]];
  for (const [pp, qq] of edges) {
    if (Math.abs(pp) < 1e-9) { if (qq < 0) return null; continue; }
    const r = qq / pp;
    if (pp < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return {
    a: { x: a.x + dx * t0, y: a.y + dy * t0 }, b: { x: a.x + dx * t1, y: a.y + dy * t1 },
    cutA: t0 > 1e-6, cutB: t1 < 1 - 1e-6,
  };
}

/**
 * 四角 q を、紙ぜんたい（いちばん外側に見えているふち）へ広げる。広げられなければ null。
 * 返り値 { pts, area, clipped }。clipped = 紙が画面からはみ出している（四すみのどれかが画面のはしにある）
 */
function outerFrame(buf, segs, lineList, w, h, q, tol) {
  const frames = edgeFrames(q.pts);
  const minSide = Math.min(w, h);
  const step = Math.max(tol, 3);
  const slack = minSide * 0.12; // すみが画面の外に出てよい限度（それより外なら、画面のはしを辺にする組み合わせで扱う）

  // 1) 辺ごとの候補
  const cands = frames.map((e) => {
    const ux = (e.b.x - e.a.x) / e.len, uy = (e.b.y - e.a.y) / e.len;
    const list = [{ type: 'own', px: e.a.x, py: e.a.y, ux, uy, dist: 0 }];
    const outs = [];
    for (const g of lineList) {
      if (Math.abs(ux * g.uy - uy * g.ux) > SIN_PARALLEL) continue;
      const ngx = -g.uy, ngy = g.ux;
      const den = e.nx * ngx + e.ny * ngy;
      if (Math.abs(den) < 0.5) continue;
      // 辺の両はしから、外向きに何 px 進むと、この線に当たるか
      const ta = ((e.a.x - g.px) * ngx + (e.a.y - g.py) * ngy) / den;
      const tb = ((e.b.x - g.px) * ngx + (e.b.y - g.py) * ngy) / den;
      if (Math.min(ta, tb) < -1 || (ta + tb) / 2 < step) continue;
      const A2 = { x: e.a.x - e.nx * ta, y: e.a.y - e.ny * ta }, B2 = { x: e.b.x - e.nx * tb, y: e.b.y - e.ny * tb };
      if (lineCover(g, A2, B2) < 0.4) continue; // 辺の正面に、線がじっさいにあること
      const lc = lineContrast(buf, w, h, A2, B2, e.nx, e.ny);
      if (lc.n < 4 || lc.cov < 0.5) continue;   // 両側の色が違う「ふち」であること
      outs.push({ type: 'outer', px: g.px, py: g.py, ux: g.ux, uy: g.uy, dist: (ta + tb) / 2, line: g });
    }
    outs.sort((p, r) => p.dist - r.dist);
    let last = -1e9;
    for (const o of outs) {
      if (o.dist - last < 2.5) continue; // 同じふちの二重線
      last = o.dist;
      list.push(o);
      if (list.length > OUTER_PER_SIDE) break;
    }
    // 画面のはし（この辺の外向きに近いほう）
    const bx = -e.nx, by = -e.ny;
    list.push(Math.abs(bx) >= Math.abs(by)
      ? { type: 'border', px: bx > 0 ? w : 0, py: 0, ux: 0, uy: 1, dist: 0 }
      : { type: 'border', px: 0, py: by > 0 ? h : 0, ux: 1, uy: 0, dist: 0 });
    return list;
  });
  if (!cands.some((l) => l.some((c) => c.type === 'outer'))) return null; // 外側に、ふちが1本もない

  // 2) 組み合わせを作り、大きい順に並べる
  /** 4本の線から四角を作る（すみ P＝線の交点、C＝画面の中へ寄せたすみ）。形にならなければ null */
  const build = (sel) => {
    const P = [];
    for (let i = 0; i < 4; i++) {
      const p = crossLines(sel[(i + 3) % 4], sel[i]);
      if (!p || p.x < -slack || p.y < -slack || p.x > w + slack || p.y > h + slack) return null;
      P.push(p);
    }
    const C = P.map((p) => ({ x: Math.max(0, Math.min(w, p.x)), y: Math.max(0, Math.min(h, p.y)) }));
    let area2 = 0, pos = 0, neg = 0;
    for (let k = 0; k < 4; k++) {
      const u = C[k], v = C[(k + 1) % 4], t = C[(k + 2) % 4];
      area2 += u.x * v.y - v.x * u.y;
      const cr = (v.x - u.x) * (t.y - v.y) - (v.y - u.y) * (t.x - v.x);
      if (cr > 1e-6) pos += 1; else if (cr < -1e-6) neg += 1;
    }
    if (pos && neg) return null; // へこんだ形
    const area = Math.abs(area2) / 2;
    if (area < q.area * OUTER_MIN_GAIN) return null;
    return { sel, P, C, area };
  };
  const combos = [];
  for (const s0 of cands[0]) for (const s1 of cands[1]) for (const s2 of cands[2]) for (const s3 of cands[3]) {
    const sel = [s0, s1, s2, s3];
    if (!sel.some((c) => c.type === 'outer')) continue; // 外側に「ふち」を1本も使わないなら、広げる根拠がない
    const cb = build(sel);
    if (cb) combos.push(cb);
  }
  if (!combos.length) return null;
  combos.sort((a, b) => b.area - a.area);

  // 3) 紙のふち・紙のすみだと確かめる
  const onBorder = (p) => p.x < 1 || p.y < 1 || p.x > w - 1 || p.y > h - 1;
  const validate = (cb) => {
    const { sel, P, C } = cb;
    if (!insideQuad(q.pts, C, tol)) return false;
    const clipped = sel.some((c) => c.type === 'border') || P.some((p) => p.x < 0 || p.y < 0 || p.x > w || p.y > h);
    if (maxCosine(C) > (clipped ? 0.8 : MAX_COS)) return false;
    const cx = (C[0].x + C[1].x + C[2].x + C[3].x) / 4, cy = (C[0].y + C[1].y + C[2].y + C[3].y) / 4;
    const real = (i) => sel[(i + 4) % 4].type !== 'border';
    // すみ i（辺 i-1 と辺 i の間）が、画面の中にある「2本のふちが出会うすみ」か
    const cornerIn = (i) => real(i - 1) && real(i) && !onBorder(P[i]) && P[i].x >= 0 && P[i].y >= 0 && P[i].x <= w && P[i].y <= h;
    let sign = 0;
    const meds = [];
    for (let i = 0; i < 4; i++) {
      const s = sel[i];
      if (s.type === 'border') continue;
      const vis = clipToImage(P[i], P[(i + 1) % 4], w, h);
      if (!vis) return false;
      const { a, b } = vis;
      const L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L < minSide * 0.12) return false;
      const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
      let nx = -uy, ny = ux;
      if ((cx - a.x) * nx + (cy - a.y) * ny < 0) { nx = -nx; ny = -ny; }
      const at = (t) => ({ x: a.x + ux * t, y: a.y + uy * t });
      // 辺ぜんたい：両側の色が違う。外側の線なら、まっすぐな線分にも支えられている
      const lc = lineContrast(buf, w, h, a, b, nx, ny);
      if (lc.n < 4 || lc.cov < OUTER_COV) return false;
      if (s.type === 'outer' && lineCover(s.line, a, b) < 0.45) return false;
      meds.push(lc.med);
      // 色の向き（内が明るい／暗い）が、ほかの辺とそろっている
      const clear = Math.abs(lc.pol) >= lc.hits * 0.5;
      if (clear) {
        const sg = lc.pol > 0 ? 1 : -1;
        if (sign && sign !== sg) return false;
        sign = sg;
      }
      const strong = Math.max(MIN_CONTRAST, lc.med * OUTER_REL);
      // 両はし
      for (const end of [0, 1]) {
        const ci = end === 0 ? i : (i + 1) % 4; // このはしの、すみの番号
        const dir = end === 0 ? 1 : -1;         // すみから、辺の中へ向かう向き
        const base = end === 0 ? 0 : L;
        const span = (t0, t1, min) => lineContrast(buf, w, h, at(base + dir * t0), at(base + dir * t1), nx, ny, min);
        if (cornerIn(ci)) {
          // 紙のすみ：すみの近くまで、ふちが来ている。すみを越えた先へは、同じ強さのふちが続いていない
          const near = span(L * 0.03, L * 0.18);
          if (near.n >= 3 && near.cov < 0.5) return false;
          const beyond = span(-L * 0.06, -L * 0.3, strong);
          if (beyond.n >= 3 && beyond.cov >= 0.5 && (!clear || beyond.pol * lc.pol > 0)) return false;
        } else {
          // 画面のはしで切れている：はしのきわまで、ふちが来ている
          const reach = span(0, Math.min(L / 2, Math.max(8, L * 0.12)));
          if (reach.n >= 3 && reach.cov < 0.7) return false;
        }
      }
      if (s.type === 'own') {
        // もとの辺を延ばした分にも、もとの辺と同じくらいはっきりした「ふち」がある
        // （名刺の辺を、机の上へ延ばしただけではない。木目のすじが続いているだけでもない）
        const olds = [q.pts[i], q.pts[(i + 1) % 4]];
        const own = lineContrast(buf, w, h, olds[0], olds[1], nx, ny);
        const need = Math.max(MIN_CONTRAST, own.med * OUTER_REL);
        const ends = [a, b];
        for (const end of [0, 1]) {
          const len = Math.hypot(olds[end].x - ends[end].x, olds[end].y - ends[end].y);
          if (len < 3) continue;
          const st = lineContrast(buf, w, h, ends[end], olds[end], nx, ny, need);
          if (st.n >= 2 && st.cov < OUTER_COV) return false;
        }
      }
    }
    // どの辺も、いちばんはっきりした辺と比べて、弱すぎない（木目のすじを、紙のふちとみなさない）
    if (Math.min(...meds) < Math.max(...meds) * OUTER_WEAK) return false;
    // 紙のすみが、少なくとも1つ確かめられること（外側の線が作るすみ）
    let evidence = false;
    for (let i = 0; i < 4 && !evidence; i++) {
      if (!cornerIn(i)) continue;
      const p = sel[(i + 3) % 4], n = sel[i];
      if (p.type === 'outer' && n.type === 'outer') {
        // 2本とも外側の線：もとの四角のすぐ近くのすみだけ（遠くの机のかどや、ほかの物のかどを、紙のすみとみなさない）
        if (p.dist <= OUTER_TIGHT * frames[i].len && n.dist <= OUTER_TIGHT * frames[(i + 3) % 4].len) evidence = true;
      } else if (p.type === 'outer' || n.type === 'outer') {
        evidence = true;
      }
    }
    return evidence ? { pts: C, area: cb.area, clipped, sel } : false;
  };
  let found = null;
  for (let i = 0; i < combos.length && i < OUTER_TRIES && !found; i++) found = validate(combos[i]);
  if (!found) return null;
  // 画面のはしを辺にした所は、その手前に紙のふちが見えていれば、そちらにする（遠い線から順に試す）
  // （紙の下のふちが写っているのに、その先の机まで含めてしまわないように）
  for (let i = 0; i < 4; i++) {
    if (found.sel[i].type !== 'border') continue;
    const outs = cands[i].filter((c) => c.type === 'outer').sort((p, r) => r.dist - p.dist);
    for (const o of outs) {
      const sel = found.sel.slice();
      sel[i] = o;
      const cb = build(sel);
      const r = cb && validate(cb);
      if (r) { found = r; break; }
    }
  }
  return { pts: found.pts, area: found.area, clipped: found.clipped, sides: found.sel.map((c) => `${c.type}${c.type === 'outer' ? Math.round(c.dist) : ''}`) };
}

const PAPER_NEAR = 54;       // 「同じ紙の色」とみなす、色の差の上限（赤・緑・青の差の合計）
const PAPER_SOFT = 14;       // 紙の外側のふちとして認める、弱い色の差の下限（白い紙の上に重ねた白い名刺）

/**
 * 選んだ四角のすぐ外にも、同じ紙の色が続いているとき（名刺の中の写真の枠・文字の行を、名刺のふちと取り違えたとき）、
 * 紙の色が終わる所のふちまで広げる。広げた先が名刺の形になるときだけ。広げられなければ null。
 *   ・白い名刺を暗い机に置いたときは、すぐ外が紙より暗いので、何もしない
 *   ・segs / lineList は、弱いふちの線も入れて作ったものを渡す（名刺の下に白い冊子があると、下のふちは弱くしか出ない）
 */
function paperFrame(buf, segs, lineList, w, h, q, tol) {
  const lum = (c) => c[0] + c[1] + c[2];
  const frames = edgeFrames(q.pts);
  const at = (e, f, d) => colorAt(buf, w, h, e.a.x + (e.b.x - e.a.x) * f + e.nx * d, e.a.y + (e.b.y - e.a.y) * f + e.ny * d);
  const mid = (cs) => [0, 1, 2].map((k) => median(cs.map((c) => c[k])));
  // 1) 辺ごとに、すぐ外が「そろった明るい色」か
  const sides = frames.map((e) => {
    const out = [], inn = [];
    for (let k = 0; k < 16; k++) {
      const f = 0.08 + (0.84 * k) / 15;
      for (const d of [6, 9]) { const c = at(e, f, -d); if (c) out.push(c); }
      const c = at(e, f, 6); if (c) inn.push(c);
    }
    if (out.length < 20 || inn.length < 10) return { open: false };
    const P = mid(out);
    const same = out.filter((c) => colorDiff(c, P) <= PAPER_NEAR).length / out.length;
    return { open: same >= 0.5 && lum(P) >= lum(mid(inn)) - 40, P };
  });
  if (!sides.some((s) => s.open)) return null;

  // 2) 辺ごとの候補：そのまま／外側の、ほぼ平行な線
  const cands = frames.map((e, i) => {
    const ux = (e.b.x - e.a.x) / e.len, uy = (e.b.y - e.a.y) / e.len;
    const list = [{ own: true, px: e.a.x, py: e.a.y, ux, uy, dist: 0 }];
    if (!sides[i].open) return list;
    const outs = [];
    for (const g of lineList) {
      if (Math.abs(ux * g.uy - uy * g.ux) > SIN_GROW) continue;
      const den = -e.nx * g.uy + e.ny * g.ux;
      if (Math.abs(den) < 0.5) continue;
      const ta = (-(e.a.x - g.px) * g.uy + (e.a.y - g.py) * g.ux) / den, tb = (-(e.b.x - g.px) * g.uy + (e.b.y - g.py) * g.ux) / den;
      if (Math.min(ta, tb) < 0 || (ta + tb) / 2 < tol) continue;
      outs.push({ px: g.px, py: g.py, ux: g.ux, uy: g.uy, dist: (ta + tb) / 2, cover: g.cover });
    }
    // 長い線から順に（広げる辺が多いときは、組み合わせが増えすぎないように少なめ）
    outs.sort((p, r) => r.cover - p.cover);
    return list.concat(outs.slice(0, sides.filter((x) => x.open).length > 2 ? 8 : 18));
  });

  let best = null;
  for (const s0 of cands[0]) for (const s1 of cands[1]) for (const s2 of cands[2]) for (const s3 of cands[3]) {
    const sel = [s0, s1, s2, s3];
    if (sel.every((c) => c.own)) continue;
    const pts = [0, 1, 2, 3].map((i) => crossLines(sel[(i + 3) % 4], sel[i]));
    if (pts.some((p) => !p || p.x < 3 || p.y < 3 || p.x > w - 3 || p.y > h - 3)) continue;
    let area2 = 0;
    for (let k = 0; k < 4; k++) { const u = pts[k], v = pts[(k + 1) % 4]; area2 += u.x * v.y - v.x * u.y; }
    const area = Math.abs(area2) / 2;
    if (area < q.area * 1.06 || maxCosine(pts) > MAX_COS || !nearRectangle(pts, SIN_RECT) || !cardShape(pts, w, h)) continue;
    const P = mid(sel.map((c, i) => (c.own ? null : sides[i].P)).filter(Boolean));
    // 3) もとの四角の外・新しい四角の中は、おおよそ紙の色（文字・ロゴ・指の分は、ちがってよい）
    let n = 0, hit = 0;
    for (let a = 0; a < 14; a++) for (let b = 0; b < 14; b++) {
      const u = 0.04 + (0.92 * a) / 13, v = 0.04 + (0.92 * b) / 13;
      const p = {
        x: (pts[0].x * (1 - u) + pts[1].x * u) * (1 - v) + (pts[3].x * (1 - u) + pts[2].x * u) * v,
        y: (pts[0].y * (1 - u) + pts[1].y * u) * (1 - v) + (pts[3].y * (1 - u) + pts[2].y * u) * v,
      };
      if (frames.every((e) => (p.x - e.a.x) * e.nx + (p.y - e.a.y) * e.ny > -2)) continue;
      const c = colorAt(buf, w, h, p.x, p.y);
      if (!c) continue;
      n += 1;
      if (colorDiff(c, P) <= PAPER_NEAR * 1.4) hit += 1;
    }
    if (n < 6 || hit < n * 0.6) continue;
    // 4) どの辺も、紙の色が終わるふちになっている。はっきりした辺が3つ以上（残りの1辺は弱くてもよい）
    let firm = 0, score = 0, ok = true;
    for (const [i, e] of edgeFrames(pts).entries()) {
      let hard = 0, weak = 0, paper = 0, m = 0;
      for (let k = 0; k < 24; k++) {
        const f = 0.05 + (0.9 * k) / 23, x = at(e, f, 4), y = at(e, f, -4);
        if (!x || !y) continue;
        m += 1;
        const d = colorDiff(x, y);
        if (d >= MIN_CONTRAST) hard += 1;
        if (d >= PAPER_SOFT) weak += 1;
        if (colorDiff(x, P) <= PAPER_NEAR * 1.4) paper += 1;
      }
      if (m < 12) { ok = false; break; }
      const sup = sideSupport(segs, pts[i], pts[(i + 1) % 4]).all;
      if (paper < m * 0.55 || weak < m * 0.5 || sup < 0.3) { ok = false; break; }
      if (hard >= m * 0.6) firm += 1;
      score += Math.min(sup, weak / m) + 0.5 * (hard / m) + 0.5 * (paper / m);
    }
    if (!ok || firm < 3) continue;
    if (!best || score > best.score) best = { pts, area, score };
  }
  return best;
}

const BAND_ASPECT = 1.654;   // 名刺（91×55mm）の、長い辺÷短い辺

/**
 * 名刺の中の「色の帯の境目」や文字の行で止まった四角を、名刺の形まで1辺だけ広げる。広げられなければ null。
 * （上が白・下が緑、のような名刺を手に持つと、下のふちは指でほとんど隠れて、短い線しか出ないか、まったく出ない）
 *   ・もとの四角は名刺の形から外れていて、広げると名刺の形になること
 *   ・となりの2辺が、すみを越えた先にも「ふち」として続いていること（紙のふちなら、紙のすみで終わる）
 *   ・見えているふちがあれば、そこに合わせる。無ければ、名刺の縦横の比（91×55mm）から、隠れた辺の位置を決める
 */
function bandFrame(buf, segs, lineList, w, h, q) {
  if (touchesBorder(q.pts, w, h)) return null;
  const start = rectFit(q.pts, w, h).aspect;
  const startCard = cardShape(q.pts, w, h);
  if (startCard && Math.abs(start - BAND_ASPECT) < 0.1) return null;
  let best = null;
  for (let i = 0; i < 4; i++) {
    const a = q.pts[i], b = q.pts[(i + 1) % 4], pa = q.pts[(i + 3) % 4], nb = q.pts[(i + 2) % 4];
    const L = Math.hypot(b.x - a.x, b.y - a.y), la = Math.hypot(a.x - pa.x, a.y - pa.y), lb = Math.hypot(b.x - nb.x, b.y - nb.y);
    if (Math.min(L, la, lb) < 1) continue;
    const sa = { px: pa.x, py: pa.y, ux: (a.x - pa.x) / la, uy: (a.y - pa.y) / la };
    const sb = { px: nb.x, py: nb.y, ux: (b.x - nb.x) / lb, uy: (b.y - nb.y) / lb };
    const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
    const test = (A, B, line) => {
      if (!A || !B) return;
      const ta = (A.x - pa.x) * sa.ux + (A.y - pa.y) * sa.uy, tb = (B.x - nb.x) * sb.ux + (B.y - nb.y) * sb.uy;
      if (ta < la * 1.04 || tb < lb * 1.04 || ta > la * 2 || tb > lb * 2) return;
      if ([A, B].some((p) => p.x < 3 || p.y < 3 || p.x > w - 3 || p.y > h - 3)) return;
      const pts = q.pts.map((p) => ({ x: p.x, y: p.y }));
      pts[i] = A; pts[(i + 1) % 4] = B;
      if (!nearRectangle(pts, SIN_RECT) || !cardShape(pts, w, h)) return;
      const off = Math.abs(rectFit(pts, w, h).aspect - BAND_ASPECT);
      if (off > Math.abs(start - BAND_ASPECT) - 0.03) return;
      // となりの2辺の、延ばした分。外側と内側の色が違う（片方は、指がかかっている分だけ少なくてよい）
      const f = edgeFrames(pts), ea = f[(i + 3) % 4], eb = f[(i + 1) % 4];
      const cov = (from, to, e) => lineContrast(buf, w, h, from, to, e.nx, e.ny).cov;
      const ca = cov(a, A, ea), cb = cov(b, B, eb);
      const near = (p, r, e) => cov(p, { x: p.x + (r.x - p.x) * 0.4, y: p.y + (r.y - p.y) * 0.4 }, e);
      const na = near(a, A, ea), nb2 = near(b, B, eb);
      // もう少しで名刺の形、という所まで取れているときは、片側が指で隠れていても、もう片側のふちがはっきり続いていればよい
      const little = startCard && Math.max(ta / la, tb / lb) <= 1.2 && ((ca >= 0.85 && na >= 0.85) || (cb >= 0.85 && nb2 >= 0.85));
      if (!little) {
        if (Math.max(ca, cb) < 0.7 || Math.min(ca, cb) < (line ? 0.35 : 0.5)) return;
        if (Math.min(na, nb2) < (line ? 0.4 : 0.7)) return;
      }
      // すみを越えた先にも、横のふちが続いているなら、まだ名刺の途中（文字の行など）
      const past = (p, d, e) => {
        const at = (t) => ({ x: p.x + d.ux * L * t, y: p.y + d.uy * L * t });
        return [[0.025, 0.07, 0.8], [0.03, 0.13, 0.7]].some(([t0, t1, min]) => {
          const c = lineContrast(buf, w, h, at(t0), at(t1), e.nx, e.ny);
          return c.n >= 3 && c.cov >= min;
        });
      };
      if (past(A, sa, ea) || past(B, sb, eb)) return;
      let score = -2 * off;
      if (line) {
        const sup = sideSupport(segs, A, B);
        if (sup.all < 0.15 || Math.max(sup.head, sup.tail) < 0.5) return;
        score += 0.3 + sup.all;
      }
      let area2 = 0;
      for (let k = 0; k < 4; k++) { const u = pts[k], v = pts[(k + 1) % 4]; area2 += u.x * v.y - v.x * u.y; }
      if (!best || score > best.score) best = { pts, area: Math.abs(area2) / 2, score };
    };
    for (const g of lineList) {
      if (Math.abs(ux * g.uy - uy * g.ux) > SIN_GROW) continue;
      test(crossLines(sa, g), crossLines(sb, g), true);
    }
    // ふちが見えないとき：いまの辺を、となりの2辺に沿って少しずつ先へずらして、名刺の比になる所
    for (let k = 1.04; k <= 2; k += 0.01) {
      test({ x: pa.x + sa.ux * la * k, y: pa.y + sa.uy * la * k }, { x: nb.x + sb.ux * lb * k, y: nb.y + sb.uy * lb * k }, false);
    }
  }
  return best;
}

/**
 * 最後の手段：ふつうの探し方で1つも見つからなかったとき、名刺の形の四角を、ゆるい条件で探す。
 * 白い名刺のうしろに白い冊子や書類があると、重なった所のふちは色の差がほとんどなく、すみの1つは指で隠れている。
 * そこで、「名刺の形」「ふちのすぐ内側が、どの辺も同じ紙の色」「3辺ははっきりしたふち」がそろえば、残りの1辺は弱くてもよい。
 */
function cardSearch(buf, segs, lineList, w, h, minArea) {
  let best = null;
  for (const q of lineQuads(lineList, w, h, Math.max(minArea, w * h * SMALL_AREA_RATIO), true)) {
    const frames = edgeFrames(q.pts);
    const at = (e, f, d) => colorAt(buf, w, h, e.a.x + (e.b.x - e.a.x) * f + e.nx * d, e.a.y + (e.b.y - e.a.y) * f + e.ny * d);
    const ring = [];
    const rows = frames.map((e) => {
      const r = [];
      for (let k = 0; k < 24; k++) {
        const f = 0.04 + (0.92 * k) / 23, x = at(e, f, 4), y = at(e, f, -4);
        if (x && y) { r.push([x, y]); ring.push(x); }
      }
      return r;
    });
    if (rows.some((r) => r.length < 18)) continue;
    const P = [0, 1, 2].map((k) => median(ring.map((c) => c[k])));
    let firm = 0, score = 0, ok = true;
    for (let i = 0; i < 4 && ok; i++) {
      const r = rows[i], n = r.length;
      const share = (fn) => r.filter(fn).length / n;
      const paper = share(([x]) => colorDiff(x, P) <= PAPER_NEAR);
      const hard = share(([x, y]) => colorDiff(x, y) >= MIN_CONTRAST && colorDiff(y, P) > colorDiff(x, P));
      const sup = sideSupport(segs, q.pts[i], q.pts[(i + 1) % 4]).all;
      if (paper < 0.65 || hard < 0.3 || sup < 0.25) { ok = false; break; }
      if (hard >= 0.7 && sup >= 0.55) firm += 1;
      score += paper + hard + sup;
    }
    if (!ok || firm < 3) continue;
    if (!best || score > best.score) best = { ...q, score };
  }
  return best;
}

const REGION_STEP = 9;       // となりの点へ塗り進めてよい、色の変わり方の上限（赤・緑・青の差の合計）
const REGION_NEAR = 42;      // 明るさをそろえて比べたとき、紙の色からこれより離れた所へは塗り進めない（指・机）
const REGION_LUM = [0.62, 1.3]; // 紙の明るさとの比。影で暗くなった紙までは、同じ紙とみなす
const REGION_INNER = 0.09;   // もとの四角が、広げた先のこの割合より小さいときは広げない（写真が白い用紙の上に置いてあるだけ、など）

/**
 * 紙の色が続いている所を塗りつぶし、その外形から名刺を見つける。見つからなければ null。
 * 名刺の中の写真・文字の行・それらをつないだ四角を選んでしまったときの、最後の見直し。
 * ふちの線を1本ずつ選ぶのではなく「紙ぜんたいの形」を見るので、中に写真や文字がいくつあっても、まどわされない。
 *   strong … 「外側」の指示があるとき。条件をゆるめて、できるだけ外の形を採る
 * 返り値 { pts, area, clipped }。clipped = 紙が画面からはみ出している
 */
function regionFrame(cv, buf, segs, lineList, w, h, q, strong) {
  const frames = edgeFrames(q.pts);
  const at = (e, f, d) => colorAt(buf, w, h, e.a.x + (e.b.x - e.a.x) * f + e.nx * d, e.a.y + (e.b.y - e.a.y) * f + e.ny * d);
  const lum = (c) => c[0] + c[1] + c[2];
  const mid = (cs) => [0, 1, 2].map((k) => median(cs.map((c) => c[k])));
  // 1) 塗り始める所：四角のすぐ外（または内）で、明るくそろっている色
  const groups = [];
  for (const e of frames) {
    for (const d of strong ? [-7, 7] : [-7]) {
      const cs = [], ps = [];
      for (let k = 0; k < 20; k++) {
        const f = 0.06 + (0.88 * k) / 19, c = at(e, f, d);
        if (c) { cs.push(c); ps.push([e.a.x + (e.b.x - e.a.x) * f + e.nx * d, e.a.y + (e.b.y - e.a.y) * f + e.ny * d]); }
      }
      if (cs.length < 12) continue;
      const P = mid(cs), ok = cs.map((c) => colorDiff(c, P) <= PAPER_NEAR);
      const n = ok.filter(Boolean).length;
      if (n < cs.length * 0.5) continue;
      groups.push({ P, seeds: ps.filter((v, i) => ok[i]), n });
    }
  }
  if (!groups.length) return null;
  const inner = mid(frames.flatMap((e) => [0.2, 0.4, 0.6, 0.8].map((f) => at(e, f, 7)).filter(Boolean)));

  // 2) 塗りつぶす。辺ごとの色から始めて、いちばん広がったものを紙とみなす（名刺の下の冊子などから始まった分は、広がらない）
  let mask = null, P = null, most = 0;
  const seen = new Uint8Array(w * h);
  for (const g of groups) {
    if (lum(g.P) < 240) continue;
    const m = new Uint8Array(w * h), stack = [];
    let n = 0;
    const LP = lum(g.P);
    for (const [x, y] of g.seeds) { const i = Math.floor(y) * w + Math.floor(x); if (i >= 0 && i < m.length && !seen[i] && !m[i]) { m[i] = 1; stack.push(i); } }
    while (stack.length) {
      const i = stack.pop(), x = i % w, p = i * 4;
      n += 1; seen[i] = 1;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= m.length || m[j]) continue;
        const r = j * 4;
        if (Math.abs(buf[r] - buf[p]) + Math.abs(buf[r + 1] - buf[p + 1]) + Math.abs(buf[r + 2] - buf[p + 2]) > REGION_STEP) continue;
        const k = (buf[r] + buf[r + 1] + buf[r + 2]) / LP;
        if (k < REGION_LUM[0] || k > REGION_LUM[1]) continue;
        if (Math.abs(buf[r] - g.P[0] * k) + Math.abs(buf[r + 1] - g.P[1] * k) + Math.abs(buf[r + 2] - g.P[2] * k) > REGION_NEAR) continue;
        m[j] = 1; stack.push(j);
      }
    }
    if (n > most) { most = n; mask = m; P = g.P; }
  }
  if (!mask) return null;

  // 3) 文字・写真の穴を埋め、細いもれを切って、いちばん大きいかたまりの外形をとる
  const mats = [];
  const keep = (m) => { mats.push(m); return m; };
  try {
    const m = keep(new cv.Mat(h, w, cv.CV_8UC1));
    for (let i = 0; i < mask.length; i++) m.data[i] = mask[i] ? 255 : 0;
    const big = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7)));
    const anchor = new cv.Point(-1, -1), border = cv.morphologyDefaultBorderValue();
    cv.morphologyEx(m, m, cv.MORPH_CLOSE, big, anchor, 1, cv.BORDER_CONSTANT, border);
    const outline = (src) => {
      const cs = keep(new cv.MatVector()), hi = keep(new cv.Mat());
      cv.findContours(src, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
      let top = -1, a = 0;
      for (let i = 0; i < cs.size(); i++) { const c = cs.get(i), v = cv.contourArea(c); c.delete(); if (v > a) { a = v; top = i; } }
      const out = keep(cv.Mat.zeros(h, w, cv.CV_8UC1));
      if (top >= 0) cv.drawContours(out, cs, top, new cv.Scalar(255, 255, 255, 255), -1);
      return { out, a };
    };
    let o = outline(m);
    cv.morphologyEx(o.out, o.out, cv.MORPH_OPEN, big, anchor, 2, cv.BORDER_CONSTANT, border);
    o = outline(o.out);
    const total = o.a;
    if (total < q.area * 1.1 || total < w * h * 0.06) return null;
    const fill = o.out.data;

    // 4) 外形のまっすぐな所から四角を組み立てて、塗った形にいちばん合うものを選ぶ
    const edge = keep(new cv.Mat());
    const cross = keep(cv.getStructuringElement(cv.MORPH_CROSS, new cv.Size(3, 3)));
    cv.erode(o.out, edge, cross, anchor, 1, cv.BORDER_CONSTANT, border);
    cv.subtract(o.out, edge, edge);
    const sg = findSegments(cv, edge, w, h).concat(polySegments(cv, edge, w, h)).sort((a, b) => b.len - a.len);
    // 外形の線に、写真のふちの線（弱いものも）を足す。指やもれで外形がくずれた辺を補うため
    const own = pickLines(groupLines(sg), 8, 24);
    const lines = own.concat(lineList.filter((g) => !own.some((k) => Math.abs(k.ux * g.uy - k.uy * g.ux) < 0.02 && Math.abs((g.px - k.px) * k.uy - (g.py - k.py) * k.ux) < 2)).slice(0, 40));
    const all = sg.concat(segs);
    let best = null;
    // 「外側」の指示でも、もう名刺の形で取れているものを、少しだけ広げることはしない
    const gain = strong && cardShape(q.pts, w, h) ? 1.3 : 1.06;
    for (const c of lineQuads(lines, w, h, Math.max(q.area * gain, w * h * 0.06), true)) {
      if (!strong && q.area < c.area * REGION_INNER) continue;
      if (!insideQuad(q.pts, c.pts, Math.max(w, h) * 0.03)) continue;
      const fs = edgeFrames(c.pts);
      // どの辺も、紙の色が終わるふちか（内が紙、外が紙でない）
      let firm = 0, sum = 0, ok = true;
      for (let i = 0; i < 4 && ok; i++) {
        let n = 0, hard = 0, soft = 0, more = 0;
        for (let k = 0; k < 24; k++) {
          const f = 0.06 + (0.88 * k) / 23, x = at(fs[i], f, 4), y = at(fs[i], f, -4);
          if (!x || !y) continue;
          n += 1;
          const d = colorDiff(x, y);
          if (d >= MIN_CONTRAST) hard += 1;
          if (d >= PAPER_SOFT) soft += 1;
          // すぐ外にも、塗った紙が続いている（＝まだ紙の途中）
          const px = Math.floor(fs[i].a.x + (fs[i].b.x - fs[i].a.x) * f - fs[i].nx * 7), py = Math.floor(fs[i].a.y + (fs[i].b.y - fs[i].a.y) * f - fs[i].ny * 7);
          if (px >= 0 && py >= 0 && px < w && py < h && fill[py * w + px]) more += 1;
        }
        if (more > n * 0.5) { ok = false; break; }
        const sup = sideSupport(all, c.pts[i], c.pts[(i + 1) % 4]).all;
        if (n < 16 || sup < (strong ? 0.2 : 0.3) || soft < n * (strong ? 0.35 : 0.5)) { ok = false; break; }
        if (hard >= n * 0.6 && sup >= 0.5) firm += 1;
        sum += hard / n + sup;
      }
      if (!ok || firm < (strong ? 2 : 3)) continue;
      let hit = 0, n = 0;
      const bx = c.pts.map((p) => p.x), by = c.pts.map((p) => p.y);
      for (let y = Math.max(0, Math.floor(Math.min(...by))); y < Math.min(h, Math.max(...by)); y += 4) for (let x = Math.max(0, Math.floor(Math.min(...bx))); x < Math.min(w, Math.max(...bx)); x += 4) {
        if (!fs.every((e) => (x - e.a.x) * e.nx + (y - e.a.y) * e.ny >= 0)) continue;
        n += 1; if (fill[y * w + x]) hit += 1;
      }
      const inside = hit / Math.max(1, n), spill = Math.max(0, 1 - (hit * 16) / total);
      if (inside < (strong ? 0.6 : 0.7) || spill > (strong ? 0.4 : 0.3)) continue;
      const score = inside * 2 - spill * 3 + sum / 4;
      if (!best || score > best.score) best = { pts: c.pts, area: c.area, clipped: false, score };
    }
    if (best) return best;

    // 5) 名刺の四角が作れない。画面からはみ出しているか（名刺の辺が、画面のはしに長く接している）
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    const touch = [0, 0, 0, 0];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!fill[y * w + x]) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x <= 2) touch[3] += 1; if (x >= w - 3) touch[1] += 1; if (y <= 2) touch[0] += 1; if (y >= h - 3) touch[2] += 1;
    }
    const cut = [x1 - x0, y1 - y0, x1 - x0, y1 - y0].filter((L, i) => touch[i] / 3 > L * 0.35).length;
    if (cut) {
      // 中が紙とちがう色（写真など）のときだけ。白い机に置いた白い名刺を、机ごと「はみ出し」にしない
      if (cut > 2 || colorDiff(inner, P) < 60) return null;
      return { pts: [{ x: x0, y: y0 }, { x: x1 + 1, y: y0 }, { x: x1 + 1, y: y1 + 1 }, { x: x0, y: y1 + 1 }], area: (x1 - x0) * (y1 - y0), clipped: true };
    }
    return null;
  } finally {
    for (const m of mats) { try { m.delete(); } catch (e) { /* 片づけの失敗は無視 */ } }
  }
}

const DARK_LIFT = 0.45;        // 暗い所を持ち上げる強さ（明るさ 0〜1 を、この乗数でならす。小さいほど、暗い色どうしの差が大きくなる）
const DARK_SUM = 460;          // 持ち上げた絵で「暗い所」とみなす、赤・緑・青の合計の上限
const DARK_DIFF = 16;          // 持ち上げた絵で、弱い辺の内と外に求める明るさの差（合計）
const DARK_ASPECT = [1.5, 1.8]; // 暗い名刺を探すときの、縦横の比。1辺が弱い分、名刺（1.65）に近いものだけに絞る

/**
 * 辺 p→q が、q を越えたすぐ先（長さの2〜7%）でも、同じ向き・同じくらいの強さのふちとして続いているか。
 * 弱い辺の両どなりがどちらも続いていたら、そこは名刺の途中（文字の列など）
 */
function goesOn(buf, w, h, p, q) {
  const L = Math.hypot(q.x - p.x, q.y - p.y) || 1, nx = -(q.y - p.y) / L, ny = (q.x - p.x) / L;
  const at = (t) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  const near = lineContrast(buf, w, h, at(0.8), at(0.98), nx, ny);
  const past = lineContrast(buf, w, h, at(1.02), at(1.07), nx, ny, Math.max(MIN_CONTRAST, near.med * 0.5));
  return past.n >= 3 && past.cov >= 0.6 && past.pol * near.pol > 0;
}

/**
 * はっきりした3辺（向かい合う a・b と、その間の c）から、残りの1辺を割り出す。
 * 名刺の比（91×55mm）になるあたりを少しずつ動かし、持ち上げた絵で、内と外の差がいちばんそろう所を選ぶ。
 */
function threeSides(lines, buf, lifted, w, h, minArea) {
  const out = [];
  const inImg = (p) => p.x > 3 && p.y > 3 && p.x < w - 3 && p.y < h - 3;
  const firm = (p, q) => {
    const L = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    return lineContrast(buf, w, h, p, q, -(q.y - p.y) / L, (q.x - p.x) / L).cov >= 0.7;
  };
  for (const c of lines) {
    const cross = [];
    for (const g of lines) {
      if (Math.abs(c.ux * g.ux + c.uy * g.uy) > 0.35) continue;
      const p = crossLines(c, g);
      if (p && inImg(p)) cross.push({ g, p });
    }
    for (let i = 0; i < cross.length; i++) for (let j = i + 1; j < cross.length; j++) {
      const { g: a, p: A } = cross[i], { g: b, p: B } = cross[j];
      if (Math.abs(a.ux * b.uy - a.uy * b.ux) > SIN_RECT) continue;
      const S = Math.hypot(B.x - A.x, B.y - A.y);
      if (S < Math.min(w, h) * 0.2 || lineCover(c, A, B) < 0.5) continue;
      let cFirm = null;
      for (const side of [1, -1]) for (const ratio of [BAND_ASPECT, 1 / BAND_ASPECT]) {
        const T = S * ratio;
        if (S * T < minArea) continue;
        const sb = a.ux * b.ux + a.uy * b.uy >= 0 ? side : -side;
        const at = (t) => [{ x: A.x + a.ux * side * t, y: A.y + a.uy * side * t }, { x: B.x + b.ux * sb * t, y: B.y + b.uy * sb * t }];
        const [D0, E0] = at(T);
        if (!inImg(D0) || !inImg(E0) || lineCover(a, A, D0) < 0.45 || lineCover(b, B, E0) < 0.45) continue;
        if (cFirm === null) cFirm = firm(A, B);
        if (!cFirm || !firm(A, D0) || !firm(B, E0)) continue;
        let top = null;
        for (let k = 0.92; k <= 1.08; k += 0.01) {
          const [D, E] = at(T * k);
          if (!inImg(D) || !inImg(E) || (goesOn(buf, w, h, A, D) && goesOn(buf, w, h, B, E))) continue;
          let plus = 0, minus = 0; // 内が明るい所・暗い所を分けて足す（ふちなら、どちらかにそろう）
          for (let m = 0; m < 24; m++) {
            const f = 0.04 + (0.92 * m) / 23, x = D.x + (E.x - D.x) * f, y = D.y + (E.y - D.y) * f;
            const p = colorAt(lifted, w, h, x - a.ux * side * 3, y - a.uy * side * 3), q = colorAt(lifted, w, h, x + a.ux * side * 3, y + a.uy * side * 3);
            // 暗い所どうしの差だけを数える（名刺の中の白い文字の列に、引き寄せられないように）
            if (p && q && p[0] + p[1] + p[2] < DARK_SUM && q[0] + q[1] + q[2] < DARK_SUM) {
              const v = p[0] + p[1] + p[2] - q[0] - q[1] - q[2];
              if (v > 0) plus += Math.min(60, v); else minus += Math.min(60, -v);
            }
          }
          const sum = Math.max(plus, minus) - Math.min(plus, minus);
          if (!top || sum > top.sum) top = { sum, D, E };
        }
        if (top) out.push({ pts: [A, top.D, top.E, B], area: S * T, method: 'dark', guess: true });
        if (out.length >= 200) return out;
      }
    }
  }
  return out;
}

/** 四角のすぐ外が暗い辺が、2つ以上あるか */
function darkAround(buf, w, h, pts) {
  return edgeFrames(pts).filter((e) => {
    const v = [];
    for (let k = 0; k < 12; k++) {
      const f = 0.1 + (0.8 * k) / 11, c = colorAt(buf, w, h, e.a.x + (e.b.x - e.a.x) * f - e.nx * 7, e.a.y + (e.b.y - e.a.y) * f - e.ny * 7);
      if (c) v.push(c[0] + c[1] + c[2]);
    }
    return v.length > 6 && median(v) < 200;
  }).length >= 2;
}

/**
 * 黒い名刺を、黒い物（かばん・机・服）の前にかざしたとき。暗い色どうしの辺は、色の差がほとんど出ない。
 * 暗い所を明るく持ち上げた絵から、弱い線も拾い、「3辺ははっきりしたふち・残りの1辺は持ち上げた絵でだけ見えるふち」の、名刺の形を探す。
 * ほかの探し方で1つも見つからなかったときだけ使う。返り値 { pts, area, contrast, lifted }。なければ null
 */
function darkSearch(cv, buf, segs, w, h, minArea) {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.round(255 * ((i / 255) ** DARK_LIFT));
  const lifted = new Uint8Array(buf.length);
  for (let i = 0; i < buf.length; i += 4) { lifted[i] = lut[buf[i]]; lifted[i + 1] = lut[buf[i + 1]]; lifted[i + 2] = lut[buf[i + 2]]; lifted[i + 3] = 255; }
  const mats = [];
  const keep = (m) => { mats.push(m); return m; };
  let all;
  try {
    const src = keep(new cv.Mat(h, w, cv.CV_8UC4)), g = keep(new cv.Mat()), e = keep(new cv.Mat());
    src.data.set(lifted);
    cv.cvtColor(src, g, cv.COLOR_RGBA2GRAY);
    cv.Canny(g, e, 25, 70, 3, false);
    all = segs.concat(findSegments(cv, e, w, h), polySegments(cv, e, w, h)).sort((a, b) => b.len - a.len);
  } finally {
    for (const m of mats) { try { m.delete(); } catch (e) { /* 片づけの失敗は無視 */ } }
  }
  const least = Math.max(minArea, w * h * SMALL_AREA_RATIO);
  const lines = pickLines(groupLines(all));
  const quads = lineQuads(lines, w, h, least, true).concat(threeSides(lines, buf, lifted, w, h, least));
  let best = null;
  for (const q of quads) {
    const fit = rectFit(q.pts, w, h);
    if (fit.aspect < DARK_ASPECT[0] || fit.aspect > DARK_ASPECT[1] || !nearRectangle(q.pts, SIN_RECT)) continue;
    let firm = 0, score = -2 * Math.abs(fit.aspect - BAND_ASPECT), ok = true, dark = 0;
    const meds = [];
    for (const [i, e] of edgeFrames(q.pts).entries()) {
      const sup = sideSupport(all, e.a, e.b).all;
      const c = lineContrast(buf, w, h, e.a, e.b, e.nx, e.ny), l = lineContrast(lifted, w, h, e.a, e.b, e.nx, e.ny);
      if (c.n < 12) { ok = false; break; }
      if (c.cov >= 0.7 && sup >= 0.5) {
        firm += 1; meds.push(c.med);
        // 名刺のふちは、すみで終わる。先へ続いているなら、床や机のはし
        const at = (t) => ({ x: e.a.x + (e.b.x - e.a.x) * t, y: e.a.y + (e.b.y - e.a.y) * t });
        for (const [t0, t1] of [[-0.25, -0.05], [1.05, 1.25]]) {
          const b = lineContrast(buf, w, h, at(t0), at(t1), e.nx, e.ny, Math.max(MIN_CONTRAST, c.med * 0.5));
          if (b.n >= 3 && b.cov >= 0.7 && b.pol * c.pol > 0) ok = false;
        }
      } else {
        // 弱い辺：内も外も暗い所が半分以上で、持ち上げた絵では、どちらが明るいかがそろっている（文字の列では、そろわない）
        let n = 0, up = 0, down = 0;
        for (let k = 0; k < 20; k++) {
          const f = 0.05 + (0.9 * k) / 19, x = e.a.x + (e.b.x - e.a.x) * f, y = e.a.y + (e.b.y - e.a.y) * f;
          const a = colorAt(lifted, w, h, x + e.nx * 4, y + e.ny * 4), b = colorAt(lifted, w, h, x - e.nx * 4, y - e.ny * 4);
          if (!a || !b) continue;
          const la = a[0] + a[1] + a[2], lb = b[0] + b[1] + b[2];
          if (la > DARK_SUM || lb > DARK_SUM) continue;
          n += 1;
          if (la - lb >= DARK_DIFF) up += 1; else if (lb - la >= DARK_DIFF) down += 1;
        }
        dark += 1;
        if (goesOn(buf, w, h, q.pts[(i + 3) % 4], e.a) && goesOn(buf, w, h, q.pts[(i + 2) % 4], e.b)) ok = false;
        const even = Math.max(up, down) >= n * 0.6 && Math.min(up, down) <= n * 0.15;
        if (n < (q.guess ? 14 : 10) || !(even || (l.cov >= 0.5 && (sup >= 0.3 || q.guess)))) ok = false;
        score += (Math.max(up, down) - Math.min(up, down)) / 20;
      }
      if (!ok) break;
      score += Math.min(1, c.cov) + 0.5 * l.cov + sup;
    }
    if (!ok || firm < 3 || dark > 1) continue;
    if (!best || score > best.score) best = { ...q, score, contrast: Math.min(...meds), lifted };
  }
  return best;
}

// ───────── 四すみを探す本体 ─────────

function detect(cv, rgba, w, h, opts = {}) {
  const mats = [];
  const keep = (m) => { mats.push(m); return m; };
  const frameArea = w * h;
  const minArea = frameArea * MIN_AREA_RATIO;
  const candidates = [];

  /** 白黒の絵から輪郭を取り出し、「4つの角の、へこみのない形」を候補に足す */
  const collect = (bin, method) => {
    const contours = new cv.MatVector();
    const hier = new cv.Mat();
    try {
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      const count = contours.size();
      for (let i = 0; i < count; i++) {
        const c = contours.get(i);
        try {
          if (cv.contourArea(c) < minArea) continue;
          const tryShape = (shape) => {
            const approx = new cv.Mat();
            try {
              cv.approxPolyDP(shape, approx, 0.02 * cv.arcLength(shape, true), true);
              if (approx.rows !== 4 || !cv.isContourConvex(approx)) return false;
              const area = cv.contourArea(approx);
              if (area < minArea) return false;
              const d = approx.data32S;
              // 画素の番号 → 画素のまんなかの座標（+0.5）
              const pts = [0, 1, 2, 3].map((k) => ({ x: d[k * 2] + 0.5, y: d[k * 2 + 1] + 0.5 }));
              if (maxCosine(pts) > MAX_COS) return false;
              candidates.push({ pts, area, method });
              return true;
            } finally {
              approx.delete();
            }
          };
          if (!tryShape(c)) {
            // 指がかかった・角が欠けた場合に備えて、外側をぴんと張った形でもう一度
            const hull = new cv.Mat();
            try {
              cv.convexHull(c, hull, false, true);
              tryShape(hull);
            } finally {
              hull.delete();
            }
          }
        } finally {
          c.delete();
        }
      }
    } finally {
      contours.delete();
      hier.delete();
    }
  };

  let smooth; // 色の差を測るための、軽くぼかした写し（RGBA の並び）
  let segs = []; // まっすぐな線分（四角の辺の「支え」を測るのにも使う）
  let edgeSoft = null; // 弱めのふちの線（2回目に探すとき用。使い終わったら片づける）
  let lineList = []; // 線分をまとめた、長い線（四角を組み立てる・広げるのに使う）
  try {
    const src = keep(new cv.Mat(h, w, cv.CV_8UC4));
    src.data.set(rgba);
    // 色の差を測る用：ざらつきだけ取る
    const soft = keep(new cv.Mat());
    cv.GaussianBlur(src, soft, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);
    smooth = new Uint8Array(soft.data); // 写しを取っておく（soft はこのあと片づける）

    // 候補を集める用：文字や木目のような細かい模様をならす（ふちの位置はずれにくい）
    const med = keep(new cv.Mat());
    cv.medianBlur(src, med, 5);
    const gray = keep(new cv.Mat());
    cv.cvtColor(med, gray, cv.COLOR_RGBA2GRAY);
    const planes = keep(new cv.MatVector());
    cv.split(med, planes);
    // 色の濃さ（いちばん強い色といちばん弱い色の差）も1つの絵として見る。茶色や紺の紙と、灰色のキーボード・黒い机のように、
    // 明るさは近くても「色があるか、ないか」が違うふちを拾うため（暗い所のざらつきで大きくならないよう、比ではなく差を使う）
    const chroma = keep(new cv.Mat(h, w, cv.CV_8UC1));
    {
      const md = med.data, cd = chroma.data;
      for (let i = 0, p = 0; i < cd.length; i++, p += 4) {
        const r = md[p], g = md[p + 1], b = md[p + 2];
        cd[i] = Math.max(r, g, b) - Math.min(r, g, b);
      }
    }
    const channels = [gray, keep(planes.get(0)), keep(planes.get(1)), keep(planes.get(2)), chroma];

    const kernel = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
    const anchor = new cv.Point(-1, -1);
    const border = cv.morphologyDefaultBorderValue();
    const work = keep(new cv.Mat());
    const edgeAll = keep(cv.Mat.zeros(h, w, cv.CV_8UC1)); // 4つの色それぞれのふちの線を重ねたもの（線分を拾う用）

    // 机の色と違う所をひとかたまりにした形から
    {
      const medBuf = med.data;
      const bg = borderColor(medBuf, w, h);
      const dist = keep(new cv.Mat(h, w, cv.CV_8UC1));
      const out = dist.data;
      for (let i = 0, p = 0; i < out.length; i++, p += 4) {
        const d = (Math.abs(medBuf[p] - bg[0]) + Math.abs(medBuf[p + 1] - bg[1]) + Math.abs(medBuf[p + 2] - bg[2])) / 2;
        out[i] = d > 255 ? 255 : d;
      }
      const levels = [0, 30, 45, 60, 80]; // 0 は「大津の方法で自動」のしるし
      for (const level of levels) {
        if (level === 0) cv.threshold(dist, work, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
        else cv.threshold(dist, work, level, 255, cv.THRESH_BINARY);
        // 木目などの細い筋で紙と机がつながらないよう、細い所を切る
        cv.morphologyEx(work, work, cv.MORPH_OPEN, kernel, anchor, 2, cv.BORDER_CONSTANT, border);
        collect(work, 'background');
      }
    }

    edgeSoft = cv.Mat.zeros(h, w, cv.CV_8UC1);
    for (const ch of channels) {
      // 弱めのふちの線（1回目で紙が見つからなかったときにだけ使う）
      cv.Canny(ch, work, EDGE_SOFT[0], EDGE_SOFT[1], 3, false);
      cv.bitwise_or(edgeSoft, work, edgeSoft);
      // ふちの線から
      for (const [lo, hi] of [[20, 60], [50, 150]]) {
        cv.Canny(ch, work, lo, hi, 3, false);
        if (lo >= 50) cv.bitwise_or(edgeAll, work, edgeAll);
        cv.dilate(work, work, kernel, anchor, 1, cv.BORDER_CONSTANT, border);
        collect(work, 'canny');
      }
      // 明るさで二つに分けた形から（大津の方法＋決まった5段階）
      cv.threshold(ch, work, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      collect(work, 'threshold');
      for (let level = 1; level <= 5; level++) {
        cv.threshold(ch, work, (level * 255) / 6, 255, cv.THRESH_BINARY);
        collect(work, 'threshold');
      }
    }

    {
      // ぼかしの弱い絵のふちも足す（上のふちは、細かい模様をならした絵から取るので、紙の細い白ふちが消えることがある）
      const sg = keep(new cv.Mat());
      cv.cvtColor(soft, sg, cv.COLOR_RGBA2GRAY);
      cv.Canny(sg, work, 50, 150, 3, false);
      cv.bitwise_or(edgeAll, work, edgeAll);
    }
    cv.bitwise_or(edgeSoft, edgeAll, edgeSoft);
    // まっすぐな線から四角を組み立てる
    segs = findSegments(cv, edgeAll, w, h).concat(polySegments(cv, edgeAll, w, h)).sort((a, b) => b.len - a.len);
    lineList = pickLines(groupLines(segs));
    for (const q of lineQuads(lineList, w, h, minArea)) candidates.push(q);
  } finally {
    for (const m of mats) { try { m.delete(); } catch (e) { /* 片づけの失敗は無視 */ } }
  }

  // 弱めのふちの線も入れた線分（要るときに1回だけ作る）
  let softMemo = null;
  const softLines = () => {
    if (!softMemo) {
      const sg = findSegments(cv, edgeSoft, w, h).concat(polySegments(cv, edgeSoft, w, h)).sort((a, b) => b.len - a.len);
      softMemo = { segs: sg, lines: pickLines(groupLines(sg)) };
    }
    return softMemo;
  };

  const run = (given = null) => {
  // 調べるとき用：見つからなかったときも、候補とその確かさを返す（ふだんは返さない）
  const segList = () => segs.map((g) => [Math.round(g.x1), Math.round(g.y1), Math.round(g.x2), Math.round(g.y2)]);
  const miss = (extra = {}) => (opts.debug ? { corners: null, candidates: candidates.length, debug: { solid: [], segs: segs.length, segList: segList(), lines: lineList.map((g) => [Math.round(g.px + g.ux * g.t0), Math.round(g.py + g.uy * g.t0), Math.round(g.px + g.ux * g.t1), Math.round(g.py + g.uy * g.t1), Math.round(g.cover)]), ...extra } } : null);
  if (!candidates.length || !smooth) return miss({ cands: [] });

  // 小さい四角（画面の1割未満）は、輪郭から取れて、4辺ともまっすぐなふちに支えられたものだけ
  // （キーボードのキーや、絵柄の中の四角を選ばない。線から組み立てた小さい四角は、ずれやすいので使わない）
  const tooSmall = (c) => c.area < frameArea * SMALL_AREA_RATIO && (c.grade !== 'strict' || c.method === 'lines');

  // 4辺とも、内側と外側の色がはっきり違う四角だけを残す
  // （小さすぎる四角は、ここで外す。絵柄の中の小さい四角が「いちばんはっきりした四角」になって、紙ぜんたいの四角をじゃましないように）
  const solid = [];
  const soft = []; // 控え（1辺だけ色の差が弱い四角）
  for (const c of candidates) {
    const st = edgeStats(smooth, w, h, c.pts);
    const cs = st.map((v) => v.q25);
    const weakest = Math.min(...cs);
    c.cs = cs;
    c.cov = st.map((v) => v.cov);
    c.ends = st.map((v) => v.ends);
    // 長方形の紙を写した形でない四角（1辺だけ斜め・台形）は、ここで外す
    if (!plausibleRect(c.pts, w, h)) continue;
    c.card = cardShape(c.pts, w, h);
    if (weakest >= MIN_CONTRAST) {
      const cand = { ...c, contrast: weakest, grade: supportGrade(segs, c.pts, st) };
      if (!tooSmall(cand)) solid.push(cand);
    } else {
      // 1辺だけ色の差が弱い四角（こげ茶の名刺の下のふちと、暗い画面や机のように、暗い色どうしのふち）。
      // その辺がまっすぐな線にしっかり支えられていて、ほかの3辺の色の差がはっきりしているものを、控えに取っておく。
      // ふつうの候補から1つも選べなかったときにだけ使う（木目のすじまで広げた四角を、先に選ばないように）
      const low = [0, 1, 2, 3].filter((i) => cs[i] < MIN_CONTRAST);
      if (low.length === 1 && cs[low[0]] >= SOFT_CONTRAST && nearRectangle(c.pts, SIN_RECT)) {
        const k = low[0];
        const sup = sideSupport(segs, c.pts[k], c.pts[(k + 1) % 4]);
        const grade = sup.all >= SOFT_SIDE_SUPPORT ? supportGrade(segs, c.pts, st) : '';
        const cand = { ...c, contrast: Math.min(...cs.filter((v, i) => i !== k)), grade, soft: true };
        if (grade && !tooSmall(cand)) soft.push(cand);
      }
    }
  }
  const candList = () => candidates.map((c) => ({ pts: c.pts, area: c.area / frameArea, method: c.method, cs: c.cs.map((v) => Math.round(v)), cov: c.cov.map((v) => +v.toFixed(2)), rect: (() => { const r = rectFit(c.pts, w, h); return [+r.cos.toFixed(3), r.f, +r.aspect.toFixed(2), Math.round(r.tilt)]; })(),
    sup: [0, 1, 2, 3].map((i) => { const s = sideSupport(segs, c.pts[i], c.pts[(i + 1) % 4]); return [+s.all.toFixed(2), +s.head.toFixed(2), +s.tail.toFixed(2)]; }) }));
  const pick = (solid) => {
  if (!solid.length) return miss({ cands: candList() });

  const tol = Math.max(4, Math.max(w, h) * 0.012);
  const largest = (list) => list.reduce((m, c) => (!m || c.area > m.area * 1.02 || (c.area > m.area * 0.98 && c.contrast > m.contrast) ? c : m), null);

  // ── (1) 輪郭から取った四角だけで選ぶ（色の差がいちばんはっきりした四角を基準にする、もとからの選び方） ──
  const classic = solid.filter((c) => c.method !== 'lines');
  let accepted = [];
  let best = null;
  if (classic.length) {
    // いちばんはっきりした四角と、同じくらい確かな四角を「採用」する
    const strongest = Math.max(...classic.map((c) => c.contrast));
    const floor = Math.max(MIN_CONTRAST, strongest * REL_CONTRAST);
    accepted = classic.filter((c) => c.contrast >= floor);
    // 採用した四角を「帯の分だけ広げた形」の、ひと回り大きい四角も採用する。
    // （白い面だけの四角 → 色つきの帯まで含めた紙ぜんたい、へ広げる。うしろの別の物や、机の明るい所へは広げない）
    const rest = classic.filter((c) => c.contrast < floor);
    let grew = true;
    while (grew) {
      grew = false;
      for (let i = rest.length - 1; i >= 0; i--) {
        const c = rest[i];
        if (accepted.some((a) => c.area > a.area * 1.04 && isBandExpansion(a.pts, c.pts, tol))) {
          accepted.push(c);
          rest.splice(i, 1);
          grew = true;
        }
      }
    }
    // 採用した中で、いちばん大きいものを選ぶ（ほぼ同じ大きさなら、はっきりしているほう）
    best = largest(accepted);
  }

  const bySize = (list) => list.slice().sort((p, q) => q.area - p.area);
  const preferCard = (list) => { const cards = list.filter((c) => c.card); return cards.length ? cards : list; };

  // ── (2) まっすぐなふちに4辺とも支えられた四角（strict）で、見直す・補う ──
  const strict = solid.filter((c) => c.grade === 'strict');
  let alts = []; // 最後の確かめで落ちたときに、次に試す四角（選びたい順）
  if (best) {
    if (best.grade !== 'strict') {
      // 選んだ四角のふちが、まっすぐな線に支えられていない。中に strict な四角があれば、紙はそちら
      // （机の一部までふくんだ四角や、机そのものを選んでしまうのを防ぐ）
      const inner = strict.filter((c) => c.area >= best.area * 0.3 && insideQuad(c.pts, best.pts, tol));
      if (inner.length) best = largest(inner);
    }
    // 選んだ四角をすっぽりふくむ strict な四角があれば、紙ぜんたいはそちら（絵柄の中の四角を選ばない）
    //   ・選んだ四角のふちがまっすぐな線に支えられている（それだけで紙らしい）ときは、「帯の分だけ広げた形」に限る
    //     （名刺の下のノートやマット・写真のふちなど、ひと回り大きい別の物へは広げない）
    //   ・線から組み立てた四角は、4辺ともすみで終わっているものだけ（木目のすじや机のはしまで広げた四角を選ばない）
    const outer = strict.filter((c) => c.area > best.area * 1.04 && insideQuad(best.pts, c.pts, tol)
      && (!best.grade || isBandExpansion(best.pts, c.pts, tol))
      && (c.method !== 'lines' || cornersClosed(smooth, segs, w, h, c.pts)));
    if (outer.length) { if (best.method !== 'lines') alts = [best]; best = largest(outer); } // 落ちたら、輪郭から選んだ四角へ戻す
  } else if (strict.length) {
    // 輪郭からは四角が取れなかった（木目の机・絵柄の多い紙など）。まっすぐなふちから組み立てた四角を使う
    // 名刺の形の四角があれば、その中から選ぶ（線から組み立てた四角には、形のちがう「はずれ」が多くまじるため）
    best = largest(preferCard(strict));
    // すみに指がかかった紙の中の、絵柄の四角を選ばない。
    // ただし、3辺が同じで1辺だけ外へ動いた四角（紙のふちの外の、キーボードの列や机のはしまで延ばしたもの）には替えない。
    // 1辺だけ広げるのは、(3) で確かめてから
    const partial = solid.filter((c) => c.grade === 'partial' && c.area > best.area * 1.1 && insideQuad(best.pts, c.pts, tol)
      && sharedSides(best.pts, c.pts, tol) < 3 && (!best.card || c.card)); // 名刺の形から、名刺でない形へは替えない
    if (partial.length) best = largest(partial);
    alts = bySize(preferCard(strict)).concat(bySize(strict.filter((c) => !c.card)), bySize(preferCard(solid.filter((c) => c.grade === 'partial'))));
  } else {
    const allPartial = solid.filter((c) => c.grade === 'partial');
    const partial = preferCard(allPartial); // 名刺の形の四角があれば、その中から選ぶ
    best = largest(partial);
    alts = bySize(partial).concat(bySize(allPartial.filter((c) => !partial.includes(c))));
    if (best) {
      // ほぼ同じ大きさの四角が並ぶときは（紙と、紙のふちの外のキーボードの列までふくんだ四角など）、
      // まっすぐな線に支えられていない長さが、いちばん短いものを選ぶ
      const gap = (c) => [0, 1, 2, 3].reduce((sum, i) => {
        const a = c.pts[i], b = c.pts[(i + 1) % 4];
        return sum + (1 - sideSupport(segs, a, b).all) * Math.hypot(b.x - a.x, b.y - a.y);
      }, 0);
      const near = partial.filter((c) => c.area >= best.area * PARTIAL_NEAR);
      const tight = near.reduce((m, c) => (gap(c) < gap(m) ? c : m), best);
      if (tight !== best) { alts = [best].concat(alts.filter((c) => c !== tight)); best = tight; }
    }
  }
  if (!best) return miss({ cands: candList() });

  // ── (3) 紙の中の区切り（写真の帯・色の帯・罫線）で止まっていたら、紙ぜんたいへ広げる ──
  // 選んだ四角の1辺を、その外側にある「ほぼ平行な、まっすぐな線」に置きかえた四角を作る（となりの2辺は、そのまま延ばす）。
  //   ・新しい辺は、すみからすみまで線に支えられ、内外の色もはっきり違う
  //   ・新しい辺の線は、すみで終わっている（机のはしやキーボードのふちは、すみを越えて続く）。
  //     画像のはしで測れないときは、延ばした辺の、すみの近くで内外の色がそろって違うこと
  //   ・延ばした2辺は、半分以上で内外の色が違う（途中に写真の帯があってもよい）
  // を満たすものがあれば、そちらを選ぶ。
  const grow = (start) => {
    let best = start;
    const startCard = cardShape(start.pts, w, h);
    for (let round = 0; round < 4; round++) {
      let next = null;
      const cx = (best.pts[0].x + best.pts[1].x + best.pts[2].x + best.pts[3].x) / 4, cy = (best.pts[0].y + best.pts[1].y + best.pts[2].y + best.pts[3].y) / 4;
      for (let i = 0; i < 4; i++) {
        const a = best.pts[i], b = best.pts[(i + 1) % 4], pa = best.pts[(i + 3) % 4], nb = best.pts[(i + 2) % 4];
        const L = Math.hypot(b.x - a.x, b.y - a.y);
        if (L < 1) continue;
        const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
        const la = Math.hypot(a.x - pa.x, a.y - pa.y), lb = Math.hypot(b.x - nb.x, b.y - nb.y);
        const sideA = { px: pa.x, py: pa.y, ux: (a.x - pa.x) / la, uy: (a.y - pa.y) / la };
        const sideB = { px: nb.x, py: nb.y, ux: (b.x - nb.x) / lb, uy: (b.y - nb.y) / lb };
        for (const g of lineList) {
          if (Math.abs(ux * g.uy - uy * g.ux) > SIN_GROW) continue;
          const A2 = crossLines(sideA, g), B2 = crossLines(sideB, g);
          if (!A2 || !B2) continue;
          // 新しいすみは、もとのすみより外側（となりの辺を延ばした先）
          const ta = (A2.x - pa.x) * sideA.ux + (A2.y - pa.y) * sideA.uy, tb = (B2.x - nb.x) * sideB.ux + (B2.y - nb.y) * sideB.uy;
          const step = Math.max(tol, Math.min(la, lb) * 0.05);
          if (ta < la + step || tb < lb + step) continue;
          if ([A2, B2].some((p) => p.x < -2 || p.y < -2 || p.x > w + 2 || p.y > h + 2)) continue;
          const pts = best.pts.map((p) => ({ x: p.x, y: p.y }));
          pts[i] = A2; pts[(i + 1) % 4] = B2;
          let area2 = 0;
          for (let k = 0; k < 4; k++) { const u = pts[k], v = pts[(k + 1) % 4]; area2 += u.x * v.y - v.x * u.y; }
          const area = Math.abs(area2) / 2;
          if (area < best.area * 1.04 || area < frameArea * 0.15 || maxCosine(pts) > MAX_COS) continue;
          if (next && area <= next.area) continue;
          // 広げた四角も、長方形の紙を写した形であること。名刺の形の四角は、名刺の形のままでいられるときだけ広げる
          // （名刺の下の机のはし・うしろのパソコンのふちまで広げた、台形や正方形に近い四角を作らない）
          if (!plausibleRect(pts, w, h) || (startCard && !cardShape(pts, w, h))) continue;
          const sup = sideSupport(segs, A2, B2);
          const st = edgeStats(smooth, w, h, pts);
          const iPrev = (i + 3) % 4, iNext = (i + 1) % 4;
          const os = overshootEnds(segs, A2, B2, w, h);
          if (sup.all < 0.7) continue;
          if (st[i].q25 < MIN_CONTRAST || st[iPrev].cov < 0.55 || st[iNext].cov < 0.55) continue;
          // 新しい辺が、すみで終わっているか（線が先へ続いていない／続いていても色の差は続いていない／延ばした辺のすみ近くが確か）
          const endA = (os[0] >= 0 && (os[0] < 0.35 || st[i].c0 <= 3)) || st[iPrev].e1 >= GROW_ENDS;
          const endB = (os[1] >= 0 && (os[1] < 0.35 || st[i].c1 <= 3)) || st[iNext].e0 >= GROW_ENDS;
          if (!endA || !endB) continue;
          const cs = st.map((v) => v.q25);
          next = { pts, area, method: best.method, grade: 'wide', cs, cov: st.map((v) => v.cov), ends: st.map((v) => v.ends), contrast: Math.min(...cs) };
        }
      }
      if (!next) break;
      best = next;
    }
    return best;
  };

  // どれかの辺の線が、すみを越えて先へ続いている四角は、紙ぜんたいではない
  // （紙の中の区切りで止まった四角・机のはしやキーボードのふちまで広がった四角・となり合うキーの列）
  const runsOn = (c) => {
    if (c.method !== 'lines') return false;
    const st = edgeStats(smooth, w, h, c.pts);
    for (let i = 0; i < 4; i++) {
      const os = overshootEnds(segs, c.pts[i], c.pts[(i + 1) % 4], w, h);
      if ((os[0] >= OVERSHOOT && st[i].c0 >= 6) || (os[1] >= OVERSHOOT && st[i].c1 >= 6)) return true;
    }
    return false;
  };
  // 選んだ四角を広げて、確かめる。落ちたら、次の四角で同じことをする（MAX_ALTS 個まで）
  // （いちばん大きい四角が「写真の中の線」を辺にしていて落ちても、その内側の、紙の白い面から広げ直せる）
  let chosen = null;
  const tried = []; // 調べるとき用：試した四角と、落ちた理由
  for (const cand of [best].concat(alts.filter((c) => c !== best).slice(0, MAX_ALTS))) {
    const g = grow(cand);
    const small = tooSmall(g), runs = !small && runsOn(g), odd = !plausibleRect(g.pts, w, h);
    if (opts.debug) tried.push({ pts: g.pts, grade: g.grade, method: g.method, area: g.area / frameArea, small, runs, odd });
    if (!small && !runs && !odd) { chosen = g; break; }
  }
  const solidList = () => solid.map((c) => ({ pts: c.pts, area: c.area / frameArea, contrast: Math.round(c.contrast), method: c.method, grade: c.grade }));
  if (!chosen) return miss({ cands: candList(), solid: solidList(), tried });
  best = chosen;

  // ── (4) 紙の中の絵柄（写真の枠など）を選んでいたら、いちばん外側に見えている紙のふちへ広げる ──
  // 紙が画面からはみ出しているときは、画面のはしまでの四角を返す（clipped。かざしている間は「少し離してください」になる）
  let clipped = false;
  const outerLog = []; // 調べるとき用：広げる前の四角と、どの辺をどう広げたか
  for (let round = 0; round < 2 && !clipped; round++) {
    const o = outerFrame(smooth, segs, lineList, w, h, best, tol);
    if (!o) break;
    if (!o.clipped && !plausibleRect(o.pts, w, h)) break; // 広げた先が、長方形の紙を写した形でない
    outerLog.push({ from: best.pts, fromGrade: best.grade, sides: o.sides });
    best = { ...best, pts: o.pts, area: o.area, grade: 'outer' };
    clipped = o.clipped;
  }

  // ── (5) すぐ外にも同じ紙の色が続いていたら（名刺の中の写真・文字の行で止まっていたら）、紙の色が終わる所まで広げる ──
  if (!clipped && !touchesBorder(best.pts, w, h)) {
    const sl = softLines();
    // (6) 名刺の中の色の帯の境目で止まっていたら、名刺の形まで1辺を広げる
    for (const [name, find] of [['paper', paperFrame], ['band', bandFrame]]) {
      // 辺を延ばすので、先に、辺を紙のふちへ寄せ直しておく（数pxの傾きでも、延ばすと外れる）
      let base = refineQuad(smooth, w, h, refineQuad(smooth, w, h, best.pts, 5), 2);
      if (!plausibleRect(base, w, h)) base = best.pts;
      const o = find(smooth, sl.segs, sl.lines, w, h, { ...best, pts: base }, tol);
      if (!o) continue;
      outerLog.push({ from: best.pts, fromGrade: best.grade, sides: [name] });
      best = { ...best, pts: o.pts, area: o.area, grade: 'outer' };
    }
  }

  // ── (7) まだ紙の中の四角で止まっていたら、紙の色が続く範囲の外形から、名刺ぜんたいを取る ──
  if (!clipped && !touchesBorder(best.pts, w, h)) {
    const sl = softLines();
    const o = regionFrame(cv, smooth, sl.segs, sl.lines, w, h, best, !!opts.outer);
    if (o) {
      outerLog.push({ from: best.pts, fromGrade: best.grade, sides: ['region'] });
      best = { ...best, pts: o.pts, area: o.area, grade: 'outer' };
      clipped = o.clipped;
    }
  }

  // 仕上げ：辺を寄せ直す（大きく1回、細かく1回）。画面のはしまでの四角は、そのまま
  let pts = best.pts;
  if (!clipped) {
    pts = refineQuad(smooth, w, h, pts, 5);
    pts = refineQuad(smooth, w, h, pts, 2);
    if (!plausibleRect(pts, w, h)) pts = best.pts; // 寄せ直して形がくずれたら、寄せ直す前にもどす
  }
  // 紙の縦横の比（長い辺÷短い辺）の見積もり。画面のはしに触れている四角は、紙ぜんたいが見えていないので出さない
  const fit = clipped || touchesBorder(pts, w, h) ? null : rectFit(pts, w, h);
  return {
    corners: pts,
    clipped,
    method: best.method,
    grade: best.grade,
    aspect: fit && fit.aspect > 0 ? Math.round(fit.aspect * 100) / 100 : null,
    areaRatio: best.area / frameArea,
    contrast: Math.round(best.contrast),
    candidates: candidates.length,
    // 調べるとき用：確かめに通った四角ぜんぶ（ふだんは返さない）
    debug: opts.debug ? { raw: best.pts, tried, outer: outerLog, cands: candList(), segs: segs.length, segList: segList(), solid: solid.map((c) => ({ pts: c.pts, area: c.area / frameArea, contrast: Math.round(c.contrast), method: c.method, grade: c.grade, accepted: accepted.includes(c) })) } : undefined,
  };
  };
  if (given) return pick([{ ...given, cs: [], cov: [], ends: [], contrast: MIN_CONTRAST, grade: 'partial', card: true, method: 'card' }]);
  const first = pick(solid);
  if ((first && first.corners) || !soft.length) return first;
  const second = pick(solid.concat(soft));
  return second && second.corners ? second : first;
  };

  // 1回目：はっきりしたふちの線だけで探す。
  // 見つからなければ2回目：弱めのふちの線も足して、線分と「線から組む四角」を作り直して探す
  // （こげ茶の名刺と暗い画面のように、暗い色どうしのふち。はじめから弱い線まで使うと、木目や絵柄の線が増えて、ほかの紙で選びまちがえる）
  try {
    let res = run();
    if (!(res && res.corners) && smooth && edgeSoft) {
      ({ segs, lines: lineList } = softLines());
      for (let i = candidates.length - 1; i >= 0; i--) if (candidates[i].method === 'lines') candidates.splice(i, 1);
      for (const q of lineQuads(lineList, w, h, minArea)) candidates.push(q);
      const again = run();
      if (again && again.corners) res = again;
      if (!(res && res.corners)) {
        // 3回目：名刺の形にしぼって、ゆるい条件で探す
        const c = cardSearch(smooth, segs, lineList, w, h, minArea);
        if (c) {
          candidates.push(c);
          const last = run(c);
          if (last && last.corners) res = last;
        }
      }
    }
    // 4回目：黒い名刺と黒い背景。暗い所を持ち上げて探す（見つけた形は広げず、辺を寄せ直すだけ）
    // 見つかっていても、確かさが低く、まわりが暗いときは見直す（黒い名刺の中の、白い名前の欄やQRコードで止まった四角）
    const found = res && res.corners;
    if (smooth && edgeSoft && (!found || (!res.clipped && res.grade === 'partial' && darkAround(smooth, w, h, res.corners)))) {
      const c = darkSearch(cv, smooth, softLines().segs, w, h, minArea);
      if (c && (!found || (c.area > res.areaRatio * frameArea * 1.2 && insideQuad(res.corners, c.pts, Math.max(w, h) * 0.02)))) {
        let pts = refineQuad(c.lifted, w, h, refineQuad(c.lifted, w, h, c.pts, 4), 2);
        if (!cardShape(pts, w, h)) pts = c.pts;
        res = { corners: pts, clipped: false, method: 'dark', grade: 'partial', aspect: Math.round(rectFit(pts, w, h).aspect * 100) / 100, areaRatio: c.area / frameArea, contrast: Math.round(c.contrast), candidates: candidates.length };
      }
    }
    return res;
  } finally {
    if (edgeSoft) { try { edgeSoft.delete(); } catch (e) { /* 片づけの失敗は無視 */ } }
  }
}

self.onmessage = async (ev) => {
  const m = ev.data || {};
  if (m.type === 'init') {
    try {
      await init(m.url);
      self.postMessage({ type: 'ready' });
    } catch (e) {
      initPromise = null;
      self.postMessage({ type: 'init-error', message: String((e && e.message) || e) });
    }
    return;
  }
  if (m.type === 'detect') {
    const t0 = Date.now();
    try {
      if (!cvMod) throw new Error('not ready');
      const res = detect(cvMod, new Uint8ClampedArray(m.data), m.width, m.height, { debug: !!m.debug, outer: !!m.outer });
      self.postMessage({
        type: 'result', id: m.id, ms: Date.now() - t0,
        corners: res ? res.corners : null,
        method: res ? res.method : null,
        grade: res ? res.grade : null,
        clipped: res ? !!res.clipped : false,
        aspect: res && res.aspect != null ? res.aspect : null,
        areaRatio: res ? res.areaRatio : null,
        contrast: res ? res.contrast : null,
        candidates: res ? res.candidates : 0,
        debug: res ? res.debug : undefined,
      });
    } catch (e) {
      self.postMessage({ type: 'result', id: m.id, corners: null, error: String((e && e.message) || e) });
    }
  }
};
