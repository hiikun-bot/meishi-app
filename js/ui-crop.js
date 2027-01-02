// 切り取りの画面。撮った写真の上に四角形を重ね、四すみの丸を指で動かして紙のふちに合わせる。
// 「この範囲で切り取る」で、その四角形だけをまっすぐな長方形にして、スキャンしたように整えて返す。

import { cropToJpeg, orderCorners, isConvexQuad, quadArea, insetCorners, drawToCanvas } from './crop.js';
import { html, elFrom, $ } from './util.js';

const HANDLE = 52;      // 丸のさわれる大きさ（px）
const PAD = 30;         // 写真のまわりの余白（すみの丸が画面の外に出ないように）
const LOUPE = 128;      // 拡大鏡の大きさ（px）
const LOUPE_ZOOM = 2.4; // 拡大鏡の倍率（画面の表示に対して）

/**
 * 切り取りの画面を開く。
 * @param {object} o
 * @param {HTMLCanvasElement} o.source  撮った写真（長い辺は最大3200px）
 * @param {{x:number,y:number}[]} o.corners 最初の四すみ（写真の座標）
 * @param {boolean} o.found 自動で見つかったか（案内の文を変える）
 * @param {string} [o.retakeLabel] 「撮り直す」ボタンの文字
 * @param {string} [o.counter] 「2 / 3」のような、何枚目かの表示
 * @param {AbortSignal} [o.signal] 画面を離れるときに閉じるための合図
 * @returns {Promise<{action:'crop', blob:Blob, width:number, height:number, plain:Blob|null} | {action:'retake'}>}
 *   blob は、切り取って整えた画像（紙を白く・影をならす）。plain は、整える前の画像（整えなかったときは null）
 */
export function openCropEditor({ source, corners, found, retakeLabel = '撮り直す', counter = '', signal = null }) {
  return new Promise((resolve) => {
    const srcW = source.width, srcH = source.height;
    let pts = corners.map((p) => ({ x: p.x, y: p.y }));
    let scale = 1, dispW = 1, dispH = 1, dpr = 1;
    let active = null; // { i, dx, dy }
    let raf = 0;
    let working = false;
    let closed = false;

    const ov = elFrom(html`
      <div class="crop-ov" role="dialog" aria-modal="true" aria-label="切り取る範囲を決める">
        <div class="crop-top">
          <p class="crop-hint">${found
            ? '紙のふちを見つけました。ずれていたら、四すみの丸を指で動かして直してください'
            : '紙のふちを自動では見つけられませんでした。四すみの丸を指で動かして、紙のふちに合わせてください'}</p>
          ${counter ? html`<span class="crop-counter">${counter}</span>` : ''}
        </div>
        <div class="crop-stage">
          <div class="crop-frame">
            <canvas class="crop-canvas"></canvas>
            <div class="crop-handle" data-i="0" aria-label="左上のすみ"></div>
            <div class="crop-handle" data-i="1" aria-label="右上のすみ"></div>
            <div class="crop-handle" data-i="2" aria-label="右下のすみ"></div>
            <div class="crop-handle" data-i="3" aria-label="左下のすみ"></div>
          </div>
          <canvas class="crop-loupe" hidden></canvas>
          <div class="crop-busy" hidden>切り取っています…</div>
        </div>
        <div class="crop-bottom">
          <button type="button" class="btn btn-dark" data-act="retake">${retakeLabel}</button>
          <button type="button" class="btn btn-dark" data-act="full">全体にする</button>
          <button type="button" class="btn btn-primary crop-go" data-act="crop">この範囲で切り取る</button>
        </div>
      </div>`);
    document.body.appendChild(ov);
    document.documentElement.classList.add('no-scroll');

    const stage = $('.crop-stage', ov);
    const frame = $('.crop-frame', ov);
    const canvas = $('.crop-canvas', ov);
    const loupe = $('.crop-loupe', ov);
    const hint = $('.crop-hint', ov);
    const busyBox = $('.crop-busy', ov);
    const handles = [...ov.querySelectorAll('.crop-handle')];
    const ctx = canvas.getContext('2d');
    const lctx = loupe.getContext('2d');

    // 画面に出すための軽い写し（動かすたびに描き直すので、小さめにしておく）
    const view = drawToCanvas(source, srcW, srcH, 1400);

    function layout() {
      const availW = Math.max(60, stage.clientWidth - PAD * 2);
      const availH = Math.max(60, stage.clientHeight - PAD * 2);
      scale = Math.min(availW / srcW, availH / srcH);
      dispW = Math.max(1, Math.round(srcW * scale));
      dispH = Math.max(1, Math.round(srcH * scale));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      frame.style.width = dispW + 'px';
      frame.style.height = dispH + 'px';
      canvas.width = Math.round(dispW * dpr);
      canvas.height = Math.round(dispH * dpr);
      canvas.style.width = dispW + 'px';
      canvas.style.height = dispH + 'px';
      loupe.width = Math.round(LOUPE * dpr);
      loupe.height = Math.round(LOUPE * dpr);
      draw();
    }

    function draw() {
      raf = 0;
      if (closed) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, dispW, dispH);
      ctx.drawImage(view, 0, 0, dispW, dispH);
      // 並べ替えてから描く（丸を交差させても、ねじれた形にならない）
      const q = orderCorners(pts).map((p) => ({ x: p.x * scale, y: p.y * scale }));
      // 四角の外を暗くする
      ctx.beginPath();
      ctx.rect(0, 0, dispW, dispH);
      ctx.moveTo(q[0].x, q[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(q[i].x, q[i].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
      ctx.fill('evenodd');
      // 四角の線
      ctx.beginPath();
      ctx.moveTo(q[0].x, q[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(q[i].x, q[i].y);
      ctx.closePath();
      ctx.lineJoin = 'round';
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.stroke();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#3ECFCA';
      ctx.stroke();
      // 丸の位置
      handles.forEach((h, i) => {
        const x = pts[i].x * scale - HANDLE / 2;
        const y = pts[i].y * scale - HANDLE / 2;
        h.style.transform = `translate(${x}px, ${y}px)`;
      });
      if (active) drawLoupe(pts[active.i]);
    }

    const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };

    /** 指で隠れるすみを、拡大して別の場所に見せる */
    function drawLoupe(p) {
      const size = LOUPE;
      const srcSpan = size / (scale * LOUPE_ZOOM); // 拡大鏡に映す元写真の幅
      const sx = p.x - srcSpan / 2, sy = p.y - srcSpan / 2;
      lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      lctx.fillStyle = '#000';
      lctx.fillRect(0, 0, size, size);
      // 写真の外にはみ出す分は自分で切り落とす
      const cx0 = Math.max(0, sx), cy0 = Math.max(0, sy);
      const cx1 = Math.min(srcW, sx + srcSpan), cy1 = Math.min(srcH, sy + srcSpan);
      if (cx1 > cx0 && cy1 > cy0) {
        const k = size / srcSpan;
        lctx.imageSmoothingEnabled = true;
        lctx.drawImage(source, cx0, cy0, cx1 - cx0, cy1 - cy0, (cx0 - sx) * k, (cy0 - sy) * k, (cx1 - cx0) * k, (cy1 - cy0) * k);
      }
      // まんなかの十字
      lctx.strokeStyle = 'rgba(0,0,0,0.55)';
      lctx.lineWidth = 3;
      lctx.beginPath();
      lctx.moveTo(size / 2, size / 2 - 14); lctx.lineTo(size / 2, size / 2 + 14);
      lctx.moveTo(size / 2 - 14, size / 2); lctx.lineTo(size / 2 + 14, size / 2);
      lctx.stroke();
      lctx.strokeStyle = '#3ECFCA';
      lctx.lineWidth = 1.5;
      lctx.stroke();
      // 指の近くに来たら、拡大鏡を反対側へよける
      const onLeft = p.x * scale < dispW / 2;
      const onTop = p.y * scale < dispH / 2;
      loupe.classList.toggle('right', onLeft && onTop);
    }

    function localPoint(e) {
      const r = frame.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

    handles.forEach((h, i) => {
      h.addEventListener('pointerdown', (e) => {
        if (working) return;
        e.preventDefault();
        try { h.setPointerCapture(e.pointerId); } catch (err) { /* 古い環境では無くても動く */ }
        const lp = localPoint(e);
        active = { i, id: e.pointerId, dx: pts[i].x * scale - lp.x, dy: pts[i].y * scale - lp.y };
        h.classList.add('active');
        loupe.hidden = false;
        schedule();
      });
      h.addEventListener('pointermove', (e) => {
        if (!active || active.i !== i || active.id !== e.pointerId) return;
        e.preventDefault();
        const lp = localPoint(e);
        pts[i] = {
          x: clamp((lp.x + active.dx) / scale, 0, srcW),
          y: clamp((lp.y + active.dy) / scale, 0, srcH),
        };
        schedule();
      });
      const end = (e) => {
        if (!active || active.i !== i) return;
        active = null;
        h.classList.remove('active');
        loupe.hidden = true;
        try { h.releasePointerCapture(e.pointerId); } catch (err) { /* 無視 */ }
        schedule();
      };
      h.addEventListener('pointerup', end);
      h.addEventListener('pointercancel', end);
    });

    function close(result) {
      if (closed) return;
      closed = true;
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', layout);
      window.removeEventListener('orientationchange', layout);
      if (signal) signal.removeEventListener('abort', onAbort);
      ov.remove();
      document.documentElement.classList.remove('no-scroll');
      view.width = 1; view.height = 1;
      resolve(result);
    }

    const onAbort = () => close({ action: 'retake' });

    async function doCrop() {
      if (working) return;
      const q = orderCorners(pts);
      if (!isConvexQuad(q) || quadArea(q) < srcW * srcH * 0.005) {
        hint.textContent = '四すみの位置を直してください（四角形がつぶれているか、へこんでいます）';
        hint.classList.add('warn');
        return;
      }
      working = true;
      busyBox.hidden = false;
      ov.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      // 「切り取っています…」を先に画面に出してから、重い計算を始める
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      try {
        const out = await cropToJpeg(source, q, { enhance: true });
        close({ action: 'crop', blob: out.blob, width: out.width, height: out.height, plain: out.plain, clean: out.clean });
      } catch (e) {
        working = false;
        busyBox.hidden = true;
        ov.querySelectorAll('button').forEach((b) => { b.disabled = false; });
        hint.textContent = '切り取れませんでした。四すみの位置を直して、もう一度お試しください';
        hint.classList.add('warn');
      }
    }

    ov.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn || working) return;
      const act = btn.dataset.act;
      if (act === 'retake') close({ action: 'retake' });
      else if (act === 'full') { pts = insetCorners(srcW, srcH, 0); schedule(); }
      else if (act === 'crop') doCrop();
    });

    window.addEventListener('resize', layout);
    window.addEventListener('orientationchange', layout);
    if (signal) {
      if (signal.aborted) { close({ action: 'retake' }); return; }
      signal.addEventListener('abort', onAbort);
    }
    layout();
  });
}
