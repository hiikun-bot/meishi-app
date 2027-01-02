// 「撮る」画面の見せ方。
//   1) かざしている間の枠 … 見つけた紙を四角い枠で囲み、ぴたっと止まったら緑にする
//   2) スキャンの演出 … 撮った瞬間に、枠の中を光の線が走り、紙がまっすぐになって手前に浮かび上がる
// 紙を探す計算そのものは scan.js、切り取りは crop.js。ここは画面に描くだけ。

import { outputSize, orderCorners, solveHomography } from './crop.js';

const GREEN = [57, 229, 140];  // 「撮ってOK」の緑（#39E58C）
const WHITE = [255, 255, 255];

const STABLE_MOVE = 0.02;   // 前の検出からの動きが、画面の対角線の2%以内なら「止まっている」
const UNLOCK_MOVE = 0.05;   // これより大きく動いたら、緑をやめる
const STABLE_NEED = 2;      // 「止まっている」が何回続いたら緑にするか
const EDGE_MARGIN = 0.012;  // 四すみが、画面の端からこれだけ内側に入っていること（はみ出した紙は緑にしない）
const LOST_MS = 650;        // これだけ見つからなければ、枠を消す

const rgba = (c, a) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;
const mix = (a, b, t) => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t));
const easeOut = (t) => 1 - (1 - t) ** 3;

/** 動画の座標 → 画面（映像の枠）の座標。映像は枠の中に、欠けないように収めてある（object-fit: contain） */
function mapping(view, video) {
  const vw = video.videoWidth || 1, vh = video.videoHeight || 1;
  const cw = view.clientWidth, ch = view.clientHeight;
  const s = Math.min(cw / vw, ch / vh);
  return { s, ox: (cw - vw * s) / 2, oy: (ch - vh * s) / 2, cw, ch, vw, vh };
}

export const reducedMotion = () => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
};

// ───────── 1) かざしている間の枠 ─────────

/**
 * @param {object} o
 * @param {HTMLElement} o.view   映像の枠
 * @param {HTMLVideoElement} o.video
 * @param {HTMLCanvasElement} o.canvas 枠を描く透明な板（映像の上に重ねる）
 * @param {(state:'search'|'found'|'edge'|'locked')=>void} [o.onState] 状態が変わったら呼ぶ
 */
export function createLiveOverlay({ view, video, canvas, onState }) {
  const ctx = canvas.getContext('2d');
  let running = false, raf = 0, lastT = 0;
  let target = null;   // 最新の検出（動画の座標）
  let shown = null;    // 画面に出している四すみ（target をなめらかに追いかける）
  let lastSeen = 0, miss = 0, stable = 0;
  let locked = false, lockAt = -1e9;
  let alpha = 0;       // 枠の濃さ（0〜1）
  let lockT = 0;       // 緑への変わり具合（0〜1）
  let state = 'search';
  let cw = 0, ch = 0, dpr = 1;

  function setState(next) {
    if (next === state) return;
    state = next;
    if (onState) onState(next);
  }

  function setLocked(v) {
    if (v === locked) return;
    locked = v;
    if (v) {
      lockAt = performance.now();
      try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) { /* 震えなくてもよい */ }
    }
  }

  /** 検出の結果を1回分わたす（見つからなかったら null） */
  function feed(det) {
    const now = performance.now();
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!det || !vw || !vh) {
      miss += 1;
      if (miss >= 2) { stable = 0; setLocked(false); }
      return;
    }
    miss = 0;
    const diag = Math.hypot(vw, vh);
    const moved = target
      ? Math.max(...det.corners.map((p, i) => Math.hypot(p.x - target[i].x, p.y - target[i].y))) / diag
      : 1;
    target = det.corners.map((p) => ({ x: p.x, y: p.y }));
    lastSeen = now;
    if (!shown) shown = target.map((p) => ({ x: p.x, y: p.y }));
    if (moved <= STABLE_MOVE) stable += 1;
    else {
      stable = 0;
      if (moved > UNLOCK_MOVE) setLocked(false);
    }
    const mx = vw * EDGE_MARGIN, my = vh * EDGE_MARGIN;
    const inside = target.every((p) => p.x >= mx && p.x <= vw - mx && p.y >= my && p.y <= vh - my);
    // 紙が画面からはみ出している（検出の係が、画面のはしまでの四角を返した）ときも、緑にしない
    if (!inside || det.clipped) { setLocked(false); setState('edge'); return; }
    if (stable >= STABLE_NEED) setLocked(true);
    setState(locked ? 'locked' : 'found');
  }

  function layout() {
    const w = view.clientWidth, h = view.clientHeight;
    const d = Math.min(2, window.devicePixelRatio || 1);
    if (w === cw && h === ch && d === dpr) return;
    cw = w; ch = h; dpr = d;
    canvas.width = Math.max(1, Math.round(w * d));
    canvas.height = Math.max(1, Math.round(h * d));
  }

  const path = (q) => {
    ctx.moveTo(q[0].x, q[0].y);
    for (let i = 1; i < q.length; i++) ctx.lineTo(q[i].x, q[i].y);
    ctx.closePath();
  };

  /** すみのかぎ形（「 」の形）を1つ描く。c がすみ、a・b はとなりのすみ */
  function bracket(c, a, b, len) {
    const ua = Math.hypot(a.x - c.x, a.y - c.y) || 1, ub = Math.hypot(b.x - c.x, b.y - c.y) || 1;
    ctx.moveTo(c.x + ((a.x - c.x) / ua) * len, c.y + ((a.y - c.y) / ua) * len);
    ctx.lineTo(c.x, c.y);
    ctx.lineTo(c.x + ((b.x - c.x) / ub) * len, c.y + ((b.y - c.y) / ub) * len);
  }

  /** まだ紙を見つけていないときの目安（名刺の形の、四すみのかぎ形） */
  function drawIdle(now, k, m) {
    const aw = m.vw * m.s, ah = m.vh * m.s;
    const gw = Math.min(aw * 0.84, (ah * 0.72 * 91) / 55);
    const gh = (gw * 55) / 91;
    const x0 = m.ox + (aw - gw) / 2, y0 = m.oy + (ah - gh) / 2;
    const q = [{ x: x0, y: y0 }, { x: x0 + gw, y: y0 }, { x: x0 + gw, y: y0 + gh }, { x: x0, y: y0 + gh }];
    const breathe = 0.5 + 0.22 * Math.sin(now / 520);
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = rgba(WHITE, breathe * k);
    ctx.beginPath();
    for (let i = 0; i < 4; i++) bracket(q[i], q[(i + 3) % 4], q[(i + 1) % 4], Math.max(16, gw * 0.09));
    ctx.stroke();
  }

  /** 見つけた紙の枠 */
  function drawQuad(now, m) {
    const q = shown.map((p) => ({ x: m.ox + p.x * m.s, y: m.oy + p.y * m.s }));
    const col = mix(WHITE, GREEN, lockT);
    // 紙の外を少し暗くして、紙を浮かび上がらせる
    ctx.beginPath();
    ctx.rect(0, 0, cw, ch);
    path(q);
    ctx.fillStyle = rgba([0, 0, 0], 0.42 * alpha);
    ctx.fill('evenodd');
    // 緑のときは、中にもうっすら色をのせる
    if (lockT > 0.02) {
      ctx.beginPath();
      path(q);
      ctx.fillStyle = rgba(GREEN, 0.1 * lockT * alpha);
      ctx.fill();
    }
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = rgba(GREEN, 0.95);
    ctx.shadowBlur = lockT * (16 + 5 * Math.sin(now / 260));
    // 枠の線。合わせている途中は点線が流れ、緑になったら実線
    ctx.beginPath();
    path(q);
    ctx.lineWidth = 2 + lockT * 1.5;
    ctx.strokeStyle = rgba(col, 0.92 * alpha);
    if (lockT < 0.5) { ctx.setLineDash([11, 8]); ctx.lineDashOffset = -now / 26; }
    ctx.stroke();
    ctx.setLineDash([]);
    // 四すみのかぎ形
    ctx.beginPath();
    for (let i = 0; i < 4; i++) {
      const a = q[(i + 3) % 4], b = q[(i + 1) % 4], c = q[i];
      const shortest = Math.min(Math.hypot(a.x - c.x, a.y - c.y), Math.hypot(b.x - c.x, b.y - c.y));
      bracket(c, a, b, Math.max(14, Math.min(34, shortest * 0.16)));
    }
    ctx.lineWidth = 5 + lockT;
    ctx.strokeStyle = rgba(col, alpha);
    ctx.stroke();
    ctx.shadowBlur = 0;
    // 緑になった瞬間の「ぴっ」という広がり
    const t = (now - lockAt) / 520;
    if (locked && t >= 0 && t < 1) {
      const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
      const k = 1 + 0.1 * easeOut(t);
      ctx.beginPath();
      path(q.map((p) => ({ x: cx + (p.x - cx) * k, y: cy + (p.y - cy) * k })));
      ctx.lineWidth = 1 + 3 * (1 - t);
      ctx.strokeStyle = rgba(GREEN, 0.9 * (1 - t));
      ctx.stroke();
    }
  }

  function frame(now) {
    raf = 0;
    if (!running) return;
    const dt = Math.min(120, now - (lastT || now));
    lastT = now;
    const seen = !!target && now - lastSeen < LOST_MS;
    if (seen && shown) {
      const k = 1 - Math.exp(-dt / 70);
      for (let i = 0; i < 4; i++) {
        shown[i].x += (target[i].x - shown[i].x) * k;
        shown[i].y += (target[i].y - shown[i].y) * k;
      }
    }
    if (!seen) {
      setLocked(false);
      setState('search');
      if (alpha < 0.03) { target = null; shown = null; stable = 0; }
    }
    alpha += ((seen ? 1 : 0) - alpha) * (1 - Math.exp(-dt / 110));
    lockT += ((locked && seen ? 1 : 0) - lockT) * (1 - Math.exp(-dt / 80));

    layout();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const m = mapping(view, video);
    if (1 - alpha > 0.02) drawIdle(now, 1 - alpha, m);
    if (alpha > 0.02 && shown) drawQuad(now, m);
    raf = requestAnimationFrame(frame);
  }

  return {
    feed,
    start() {
      if (running) return;
      running = true;
      lastT = 0;
      raf = requestAnimationFrame(frame);
    },
    /** 止めて、枠を消す */
    stop() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      target = null; shown = null; stable = 0; miss = 0; alpha = 0; lockT = 0;
      setLocked(false);
      setState('search');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
    /** いま緑（撮ってOK）か */
    get locked() { return locked && !!target && performance.now() - lastSeen < LOST_MS; },
    /** いま見つけている四すみ（動画の座標）。なければ null */
    get quad() { return target ? target.map((p) => ({ x: p.x, y: p.y })) : null; },
    get state() { return state; },
  };
}

// ───────── 2) スキャンの演出 ─────────

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {HTMLElement} o.view   映像の枠
 * @param {HTMLVideoElement} o.video
 * @param {HTMLElement} o.layer  演出用の層（.scan-layer）
 */
export function createScanFx({ view, video, layer }) {
  const still = layer.querySelector('.scan-still');
  const card = layer.querySelector('.scan-card');
  const img = layer.querySelector('.scan-img');
  const badge = layer.querySelector('.scan-badge');
  const text = layer.querySelector('.scan-text');
  let size = null; // 浮かび上がったあとの紙の大きさと位置 { w, h, tx, ty }
  let url = null;
  let skip = null;

  layer.addEventListener('pointerdown', () => { if (skip) skip(); }); // 見せている間にさわったら、すぐ次へ

  /** 浮かび上がったあとの大きさ（紙の形のまま、画面のまんなかに） */
  function cardSize(quad) {
    const o = outputSize(orderCorners(quad));
    const aspect = o.width / o.height;
    const cw = view.clientWidth, ch = view.clientHeight;
    let w = Math.min(cw - 36, 520), h = w / aspect;
    const maxH = ch * 0.62;
    if (h > maxH) { h = maxH; w = h * aspect; }
    return { w, h, tx: (cw - w) / 2, ty: Math.max(12, (ch - h) / 2 - 16) };
  }

  /** 「w×h の長方形」を、画面の上の四すみ（かたむいた紙）にぴったり重ねる変形 */
  function matrixFor(quad, sz) {
    const m = mapping(view, video);
    const q = orderCorners(quad).map((p) => ({ x: m.ox + p.x * m.s, y: m.oy + p.y * m.s }));
    const H = solveHomography([{ x: 0, y: 0 }, { x: sz.w, y: 0 }, { x: sz.w, y: sz.h }, { x: 0, y: sz.h }], q);
    if (!H) return null;
    const f = (v) => v.toFixed(9);
    return `matrix3d(${f(H[0])}, ${f(H[3])}, 0, ${f(H[6])}, ${f(H[1])}, ${f(H[4])}, 0, ${f(H[7])}, 0, 0, 1, 0, ${f(H[2])}, ${f(H[5])}, 0, 1)`;
  }

  const flat = (sz) => `matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ${sz.tx.toFixed(3)}, ${sz.ty.toFixed(3)}, 0, 1)`;

  /** 枠を、動画の座標の四すみ quad に合わせる。animate なら、すっと動かす */
  function place(quad, animate = false) {
    size = cardSize(quad);
    card.style.width = size.w.toFixed(2) + 'px';
    card.style.height = size.h.toFixed(2) + 'px';
    card.style.transition = animate ? 'transform 0.16s ease-out' : 'none';
    card.style.transform = matrixFor(quad, size) || flat(size);
  }

  return {
    place,

    /** はじめ：撮った1枚を画面に止めて見せ、枠の中に光の線を走らせる */
    begin(source, quad) {
      const m = mapping(view, video);
      const dw = m.vw * m.s, dh = m.vh * m.s;
      const d = Math.min(2, window.devicePixelRatio || 1);
      still.width = Math.max(1, Math.round(dw * d));
      still.height = Math.max(1, Math.round(dh * d));
      still.style.left = m.ox + 'px';
      still.style.top = m.oy + 'px';
      still.style.width = dw + 'px';
      still.style.height = dh + 'px';
      still.getContext('2d').drawImage(source, 0, 0, still.width, still.height);
      img.style.backgroundImage = '';
      layer.className = 'scan-layer sweeping';
      layer.hidden = false;
      place(quad, false);
    },

    /** 切り取った紙が、まっすぐになって手前に浮かび上がる。見せ終わったら解決する */
    async lift(blob) {
      const quick = reducedMotion();
      url = URL.createObjectURL(blob);
      try {
        const im = new Image();
        im.src = url;
        if (im.decode) await im.decode(); // 先に読み込んでおく（切り替わる瞬間に、ちらつかせない）
      } catch (e) { /* 読めなくても、演出は続ける */ }
      img.style.backgroundImage = `url("${url}")`;
      layer.classList.remove('sweeping');
      layer.classList.add('lifting');
      void card.offsetWidth; // 今の形を確定させてから動かす
      card.style.transition = quick ? 'none' : 'transform 0.5s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.4s ease, border-radius 0.4s ease';
      card.style.transform = flat(size);
      await wait(quick ? 60 : 480);
      badge.style.left = (size.tx + size.w - 26) + 'px';
      badge.style.top = (size.ty - 20) + 'px';
      text.style.top = (size.ty + size.h + 18) + 'px';
      layer.classList.add('landed');
      await Promise.race([wait(quick ? 500 : 540), new Promise((r) => { skip = r; })]);
      skip = null;
      layer.classList.add('leaving');
      await wait(170);
    },

    /** おわり：層をしまう */
    end() {
      skip = null;
      layer.hidden = true;
      layer.className = 'scan-layer';
      card.style.transition = 'none';
      card.style.transform = '';
      img.style.backgroundImage = '';
      if (url) { URL.revokeObjectURL(url); url = null; }
      still.width = 1; still.height = 1;
    },
  };
}
