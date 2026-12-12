// 「撮る」画面。カメラで撮る（または写真を選ぶ）→ 紙だけを切り取る → 1人分の束にためる → 保存。
// 保存した束は js/queue.js が順番にサーバーへ送る。
// addTo に名刺の番号を渡すと「あとから写真を足す」になる（撮った束を、その名刺の続きとして送り、もう一度読み取る）。

import { html, setHtml, $, toast, seqLabel, newId, store, confirmDialog } from './util.js';
import { drawToCanvas, fileToCanvas, rotateJpeg90, makeThumb, cropToJpeg } from './crop.js';
import { loadScanner, detectCorners, detectLive, scannerState } from './scan.js';
import { openCropEditor } from './ui-crop.js';
import { createLiveOverlay, createScanFx, reducedMotion } from './ui-scanfx.js';
import * as queue from './queue.js';
import { cameraSupported, openCamera, restCamera, closeCamera } from './camera.js';

/** カメラが使えないときの案内（どの場合も「写真から選ぶ」へ誘導する） */
export function cameraErrorText(err) {
  const name = (err && err.name) || '';
  const tail = '下の「写真から選ぶ」を押すと、カメラで撮るか、撮ってある写真を選べます。';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return 'カメラを使う許可がありません。スマホの「設定」でこのアプリ（Safari）のカメラを許可してください。' + tail;
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') {
    return 'カメラが見つかりませんでした。' + tail;
  }
  if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError') {
    return 'カメラを起動できませんでした（ほかのアプリが使っているかもしれません）。' + tail;
  }
  return 'カメラを起動できませんでした。' + tail;
}

// かざしている間の案内（紙を自動で探せるときだけ使う）
const GUIDE_DEFAULT = '名刺ぜんたいが入るように写して、下の丸いボタンを押してください';
const GUIDE = {
  search: '名刺を、白いわくに合わせて写してください',
  found: 'そのまま、動かさずに…',
  edge: '名刺ぜんたいが入るように、少し離してください',
  locked: 'OK！ 下の丸いボタンを押してください',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function mountCapture(root, ctx, opts = {}) {
  const addTo = (opts && opts.addTo) || null; // 写真を足す先の名刺（ふつうに撮るときは null）
  let alive = true;
  let stream = null;
  let startSeq = 0; // カメラを開く呼び出しの通し番号（途中で画面を離れた・戻った分を見分ける）
  let mode = 'camera'; // camera | review
  let shooting = false;
  let saving = false;
  let tray = { startedAt: null, images: [] }; // images: [{ blob, width, height }]
  let lastAuto = null; // 自動で切り取った直近の1枚 { source, corners, blob }（「切り取りを直す」用に、元の写真を1枚だけ持っておく）
  let liveBusy = false;
  const urls = new Map(); // Blob → 表示用の URL
  const abort = new AbortController();

  setHtml(root, html`
    <div class="cap" data-mode="camera">
      <div class="cap-cam">
        <div class="cap-view">
          <video class="cap-video" playsinline muted autoplay></video>
          <canvas class="cap-overlay"></canvas>
          <p class="cap-guide">${GUIDE_DEFAULT}</p>
          <div class="cap-msg" hidden></div>
          <div class="scan-layer" hidden>
            <canvas class="scan-still"></canvas>
            <div class="scan-dim"></div>
            <div class="scan-card">
              <div class="scan-img"></div>
              <div class="scan-grid"></div>
              <div class="scan-beam"></div>
              <div class="scan-shine"></div>
              <div class="scan-frame"></div>
            </div>
            <div class="scan-badge" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>
            </div>
            <p class="scan-text" role="status">スキャンしました</p>
          </div>
          <div class="cap-flash"></div>
          <div class="cap-busy" hidden>紙のふちを探しています…</div>
        </div>
        <div class="cap-info">
          <span class="cap-event"></span>
          <button type="button" class="cap-count" data-act="review" hidden></button>
        </div>
        <div class="cap-ctrl">
          <label class="btn btn-dark cap-pick">
            写真から選ぶ
            <input type="file" class="visually-hidden cap-file" accept="image/*" multiple>
          </label>
          <button type="button" class="cap-shutter" data-act="shoot" aria-label="撮る"><span></span></button>
          <button type="button" class="btn btn-dark" data-act="end">終わる</button>
        </div>
      </div>
      <div class="cap-review page" hidden>
        <h1 class="page-title">${addTo ? 'この名刺に足す写真' : 'この人の名刺'}</h1>
        <p class="note">${addTo
          ? '裏面など、足したい紙を撮ってください。保存すると、足した写真も合わせて、もう一度読み取ります。'
          : '表・裏・チラシなど、同じ人の紙はここにまとめて、1人分として保存します。'}</p>
        <div class="rev-grid"></div>
        <p class="note rev-tone" hidden>明るさ・影・色かぶりを、自動で整えています。色が変わってしまったときは「補正を外す」で元に戻せます。</p>
        <div class="stack">
          <button type="button" class="btn btn-big" data-act="more">もう1枚撮る</button>
          ${addTo
            ? html`<button type="button" class="btn btn-big btn-primary" data-act="next">足して保存する</button>
                   <button type="button" class="btn btn-big" data-act="cancel">やめる</button>`
            : html`<button type="button" class="btn btn-big btn-primary" data-act="next">この人は完了（次の人へ）</button>
                   <button type="button" class="btn btn-big" data-act="end">終わる</button>`}
        </div>
      </div>
    </div>`);

  const wrap = $('.cap', root);
  const video = $('.cap-video', root);
  const msg = $('.cap-msg', root);
  const guide = $('.cap-guide', root);
  const busyBox = $('.cap-busy', root);
  const view = $('.cap-view', root);
  const shutter = $('.cap-shutter', root);
  const flash = $('.cap-flash', root);
  const countBtn = $('.cap-count', root);
  const fileInput = $('.cap-file', root);
  const camBox = $('.cap-cam', root);
  const reviewBox = $('.cap-review', root);
  const grid = $('.rev-grid', root);
  const toneNote = $('.rev-tone', root);

  const eventName = store.get('meishi.eventName', '');
  $('.cap-event', root).textContent = addTo ? '写真を足しています' : (eventName ? `会：${eventName}` : '会：指定なし');

  // 撮りかけの束をスマホに残すのは、ふつうに撮るときだけ（写真を足す束は、撮りかけの名刺と混ぜない）
  const keepTray = () => (addTo ? Promise.resolve() : queue.saveTray(tray));
  const labelOf = (i) => (addTo ? `足す${i + 1}枚目` : seqLabel(i + 1));

  // ───────── かざしている間の枠 ─────────

  function onLiveState(st) {
    wrap.dataset.live = st;
    guide.textContent = scannerState() === 'ready' ? GUIDE[st] : GUIDE_DEFAULT;
    guide.classList.toggle('ok', st === 'locked');
    shutter.classList.toggle('ready', st === 'locked');
  }

  const overlay = createLiveOverlay({ view, video, canvas: $('.cap-overlay', root), onState: onLiveState });
  const fx = createScanFx({ view, video, layer: $('.scan-layer', root) });

  /** カメラが映っている間、紙を探し続ける（1回終わったら次、の順番。重ならない） */
  async function liveLoop() {
    if (liveBusy) return;
    liveBusy = true;
    try {
      while (alive && mode === 'camera' && stream && !shooting && !document.hidden) {
        const t0 = performance.now();
        const det = await detectLive(video);
        if (!alive || mode !== 'camera' || !stream || shooting) break;
        if (scannerState() === 'ready') overlay.feed(det);
        await sleep(Math.max(50, 150 - (performance.now() - t0))); // 休みを入れる（電池と熱のため）
      }
    } finally {
      liveBusy = false;
    }
  }

  function startLive() {
    if (!alive || mode !== 'camera' || !stream || shooting) return;
    overlay.start();
    liveLoop();
  }

  function stopLive() {
    overlay.stop();
  }

  function dropAuto() {
    if (!lastAuto) return;
    lastAuto.source.width = 1; lastAuto.source.height = 1;
    lastAuto = null;
  }

  // ───────── カメラ ─────────

  function showMsg(text) {
    msg.textContent = text;
    msg.hidden = false;
    guide.hidden = true;
    stopLive();
  }

  async function startCamera() {
    if (!alive || stream || document.hidden) return;
    if (!cameraSupported()) {
      showMsg('この開き方では、カメラをその場で映せません。下の「写真から選ぶ」を押すと、カメラで撮るか、撮ってある写真を選べます。');
      return;
    }
    const mine = ++startSeq;
    // 途中で画面を離れた・戻ってきて新しい呼び出しが走った・もう映っている → この呼び出しは何もしない
    const stale = () => mine !== startSeq || !alive || document.hidden || !!stream;
    try {
      // カメラは js/camera.js が1つだけ持っている。もう開いていれば、開き直さずに使い回す
      // （iPhone は、開き直すたびに「カメラへのアクセスを求めています」と聞いてくるため）
      const s = await openCamera();
      if (stale()) return;
      stream = s;
      video.srcObject = s;
      try { await video.play(); } catch (e) { /* autoplay 属性で始まるので無視 */ }
      // iPhone がカメラを切ったとき（長く裏に回した・ほかのアプリがカメラを使った）は、開き直す
      const track = s.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          if (stream !== s) return;
          stopLive();
          stream = null;
          video.srcObject = null;
          if (alive && mode === 'camera' && !document.hidden) startCamera();
        }, { once: true, signal: abort.signal });
      }
      msg.hidden = true;
      guide.hidden = false;
      startLive();
    } catch (e) {
      if (mine !== startSeq || !alive) return;
      showMsg(cameraErrorText(e));
    }
  }

  /** カメラを使い終わる。iPhone では止めずに休ませる（次に開くとき、許可を聞かれない）。close: true なら本当に止める */
  function stopCamera({ close = false } = {}) {
    startSeq += 1; // 開いている途中の呼び出しがあれば、無かったことにする
    stopLive();
    stream = null;
    try { video.pause(); } catch (e) { /* 無視 */ }
    video.srcObject = null;
    if (close) closeCamera();
    else restCamera();
  }

  // ───────── 束（この人の名刺） ─────────

  function urlOf(blob) {
    if (!urls.has(blob)) urls.set(blob, URL.createObjectURL(blob));
    return urls.get(blob);
  }

  function dropUrl(blob) {
    const u = urls.get(blob);
    if (u) { URL.revokeObjectURL(u); urls.delete(blob); }
  }

  function renderTray() {
    const n = tray.images.length;
    countBtn.hidden = n === 0;
    countBtn.textContent = n ? `${addTo ? '足す写真' : 'この人'}：${n}枚（見る）` : '';
    setHtml(grid, n
      ? html`${tray.images.map((im, i) => html`
          <figure class="rev-item">
            <img src="${urlOf(im.blob)}" alt="${labelOf(i)}の画像">
            <figcaption>${labelOf(i)}</figcaption>
            <div class="rev-btns">
              ${lastAuto && lastAuto.blob === im.blob
                ? html`<button type="button" class="btn btn-small" data-act="recrop" data-i="${i}">切り取りを直す</button>`
                : ''}
              ${im.alt
                ? html`<button type="button" class="btn btn-small" data-act="tone" data-i="${i}">${im.enhanced ? '補正を外す' : '補正する'}</button>`
                : ''}
              <button type="button" class="btn btn-small" data-act="rotate" data-i="${i}">向きを回す</button>
              <button type="button" class="btn btn-small btn-danger-outline" data-act="remove" data-i="${i}">消す</button>
            </div>
          </figure>`)}`
      : html`<p class="empty">まだ1枚もありません。「もう1枚撮る」から撮ってください。</p>`);
    const next = $('[data-act="next"]', reviewBox);
    if (next) next.disabled = n === 0;
    toneNote.hidden = !tray.images.some((im) => im.alt);
  }

  /**
   * 切り取りの結果を、束に入れる形にする。
   * blob＝いま使うほう／alt＝もう片方（整える前か後）／enhanced＝いま使っているのが「整えたほう」か。
   * 整えなかった画像（色つきの紙など）は alt が無く、「補正を外す」のボタンも出ない。
   */
  const pack = (res) => ({ blob: res.blob, width: res.width, height: res.height, alt: res.plain || null, enhanced: !!res.plain });

  function setMode(next) {
    mode = next;
    wrap.dataset.mode = next;
    camBox.hidden = next !== 'camera';
    reviewBox.hidden = next !== 'review';
    document.documentElement.classList.toggle('cap-dark', next === 'camera');
    renderTray();
    if (next === 'camera') {
      if (stream) startLive();
      else startCamera();
    } else {
      stopLive();
      window.scrollTo(0, 0);
    }
  }

  /** 撮った（選んだ）1枚を、切り取りの画面に通して束に足す。足したら true */
  async function handleSource(source, { fromCamera, counter = '' }) {
    busyBox.hidden = false;
    let det;
    try {
      det = await detectCorners(source, { waitMs: 4000 });
    } finally {
      busyBox.hidden = true;
    }
    if (!alive) return false;
    const res = await openCropEditor({
      source,
      corners: det.corners,
      found: det.found,
      retakeLabel: fromCamera ? '撮り直す' : 'この写真は使わない',
      counter,
      signal: abort.signal,
    });
    // 元の写真はここで捨てる（残すのは切り取った長方形だけ）
    source.width = 1; source.height = 1;
    if (!alive || res.action !== 'crop') return false;
    if (!tray.images.length) tray.startedAt = new Date().toISOString();
    tray.images.push(pack(res));
    await keepTray();
    return true;
  }

  /**
   * 緑の枠が出ているときに撮った1枚を、そのまま自動で切り取る（スキャンの演出つき）。
   * 戻り値: true＝束に足した／false＝やめた／'manual'＝自動ではできなかったので、手で合わせる画面へ
   */
  async function autoScan(source, liveQuad) {
    const k = source.width / video.videoWidth; // 撮った1枚は、縮めて持つことがある
    fx.begin(source, liveQuad);
    try {
      // かざしている間の枠は少し前のコマのものなので、撮った1枚でもう一度きちんと探す（その間、光の線が走る）
      const [det] = await Promise.all([
        detectCorners(source, { waitMs: 1500 }),
        sleep(reducedMotion() ? 120 : 460),
      ]);
      if (!alive) return false;
      const corners = det.found ? det.corners : liveQuad.map((p) => ({ x: p.x * k, y: p.y * k }));
      fx.place(corners.map((p) => ({ x: p.x / k, y: p.y / k })), true);
      await sleep(190); // 枠が落ち着くのを待つ（このあとの切り取りは重い計算なので、動きが止まってから始める）
      let out;
      try {
        out = await cropToJpeg(source, corners, { enhance: true });
      } catch (e) {
        return 'manual';
      }
      if (!alive) return false;
      if (!tray.images.length) tray.startedAt = new Date().toISOString();
      tray.images.push(pack(out));
      dropAuto();
      lastAuto = { source, corners, blob: out.blob };
      const saved = keepTray(); // 保存は、演出と同時に進める
      await fx.lift(out.blob);
      await saved;
      return true;
    } finally {
      fx.end();
    }
  }

  async function shoot() {
    if (shooting || saving) return;
    if (!stream || !video.videoWidth) {
      toast('カメラの準備ができていません。少し待つか、「写真から選ぶ」を使ってください', 'info');
      return;
    }
    shooting = true;
    try {
      flash.classList.remove('on');
      void flash.offsetWidth; // アニメーションをやり直すためのおまじない
      flash.classList.add('on');
      const source = drawToCanvas(video, video.videoWidth, video.videoHeight);
      const liveQuad = overlay.locked ? overlay.quad : null;
      stopLive();
      let added = false;
      if (liveQuad) {
        added = await autoScan(source, liveQuad);
        // 自動で切り取れなかったときだけ、手で合わせる画面へ
        if (added === 'manual') added = await handleSource(source, { fromCamera: true });
      } else {
        added = await handleSource(source, { fromCamera: true });
      }
      if (added && alive) setMode('review');
    } catch (e) {
      toast('撮れませんでした。もう一度お試しください', 'error');
    } finally {
      shooting = false;
      startLive();
    }
  }

  /** 自動で切り取った直近の1枚を、手で合わせ直す */
  async function recropAt(i) {
    const im = tray.images[i];
    if (!im || saving || shooting || !lastAuto || lastAuto.blob !== im.blob) return;
    shooting = true;
    try {
      const res = await openCropEditor({
        source: lastAuto.source,
        corners: lastAuto.corners,
        found: true,
        retakeLabel: 'やめる',
        signal: abort.signal,
      });
      if (!alive || res.action !== 'crop' || !lastAuto) return;
      dropUrl(im.blob);
      tray.images[i] = pack(res);
      lastAuto.blob = res.blob; // もう一度直せるように、新しい画像と結びつけておく
      await keepTray();
      renderTray();
    } catch (e) {
      toast('切り取り直せませんでした', 'error');
    } finally {
      shooting = false;
    }
  }

  async function pickFiles(files) {
    if (shooting || saving || !files.length) return;
    shooting = true;
    let added = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        if (!alive) break;
        let source;
        try {
          source = await fileToCanvas(files[i]);
        } catch (e) {
          toast(`${i + 1}枚目の写真は開けませんでした`, 'error');
          continue;
        }
        const ok = await handleSource(source, {
          fromCamera: false,
          counter: files.length > 1 ? `${i + 1} / ${files.length}` : '',
        });
        if (ok) added += 1;
      }
    } finally {
      shooting = false;
    }
    if (alive && (added || tray.images.length)) setMode('review');
    else startLive();
  }

  /** 束を1人分として「未送信」に入れる。入れたら true */
  async function saveTrayAsCard() {
    if (!tray.images.length) return false;
    if (addTo) {
      // 送信ずみの名刺の続きとして送る（番号は送るときに、今ある最後の次を付ける）
      await queue.enqueueAppend({
        id: newId(),
        append_to: addTo,
        uid: ctx.user.id,
        captured_at: new Date().toISOString(),
        images: tray.images.map((im) => ({ key: newId(), blob: im.blob, width: im.width, height: im.height })),
      });
      for (const im of tray.images) dropUrl(im.blob);
      dropAuto();
      tray = { startedAt: null, images: [] };
      queue.processQueue();
      return true;
    }
    const id = newId();
    const images = tray.images.map((im, i) => ({ seq: i + 1, blob: im.blob, width: im.width, height: im.height }));
    const eventId = store.get('meishi.eventId', '') || null;
    await queue.enqueueCard({
      id,
      uid: ctx.user.id,
      event_id: eventId,
      captured_at: tray.startedAt || new Date().toISOString(),
      images,
    });
    try {
      await queue.putThumb(id, await makeThumb(images[0].blob));
    } catch (e) {
      /* 小さな画像は作れなくてもよい */
    }
    for (const im of tray.images) dropUrl(im.blob);
    dropAuto();
    tray = { startedAt: null, images: [] };
    await queue.clearTray();
    queue.processQueue();
    return true;
  }

  async function finishPerson() {
    if (saving || !tray.images.length) return;
    saving = true;
    try {
      await saveTrayAsCard();
      if (addTo) {
        toast('写真を足しました。もう一度読み取ります', 'ok');
        stopCamera();
        ctx.navigate('#/home');
        return;
      }
      toast('保存しました。次の人をどうぞ', 'ok');
      setMode('camera');
    } catch (e) {
      toast('保存できませんでした：' + ((e && e.message) || ''), 'error');
    } finally {
      saving = false;
    }
  }

  async function finishAll() {
    if (saving) return;
    saving = true;
    try {
      const saved = await saveTrayAsCard();
      if (saved) toast(addTo ? '写真を足しました。もう一度読み取ります' : '保存しました', 'ok');
      stopCamera();
      ctx.navigate('#/home');
    } catch (e) {
      toast('保存できませんでした：' + ((e && e.message) || ''), 'error');
    } finally {
      saving = false;
    }
  }

  /** 写真を足すのをやめる（撮った分は捨てる） */
  async function cancelAdd() {
    if (saving) return;
    if (tray.images.length) {
      const ok = await confirmDialog('撮った写真を足さずにやめます。よろしいですか？', { okLabel: '足さずにやめる', cancelLabel: '戻る', danger: true });
      if (!ok || !alive) return;
    }
    stopCamera();
    ctx.navigate('#/home');
  }

  async function rotateAt(i) {
    const im = tray.images[i];
    if (!im || saving) return;
    try {
      const r = await rotateJpeg90(im.blob);
      const alt = im.alt ? (await rotateJpeg90(im.alt)).blob : null; // 「補正を外す」用のもう片方も、同じ向きにしておく
      if (lastAuto && lastAuto.blob === im.blob) dropAuto(); // 回したあとは、元の写真からの切り取り直しはできない
      dropUrl(im.blob);
      tray.images[i] = { blob: r.blob, width: r.width, height: r.height, alt, enhanced: !!im.enhanced };
      await keepTray();
      renderTray();
    } catch (e) {
      toast('向きを変えられませんでした', 'error');
    }
  }

  /** 補正（紙を白く・影をならす）を外す／もう一度掛ける。整える前と後の画像を入れ替えるだけ */
  async function toneAt(i) {
    const im = tray.images[i];
    if (!im || !im.alt || saving) return;
    if (lastAuto && lastAuto.blob === im.blob) lastAuto.blob = im.alt; // 「切り取りを直す」が続けて使えるように
    dropUrl(im.blob);
    tray.images[i] = { blob: im.alt, width: im.width, height: im.height, alt: im.blob, enhanced: !im.enhanced };
    await keepTray();
    renderTray();
  }

  async function removeAt(i) {
    const im = tray.images[i];
    if (!im || saving) return;
    if (lastAuto && lastAuto.blob === im.blob) dropAuto();
    dropUrl(im.blob);
    tray.images.splice(i, 1);
    if (!tray.images.length) tray.startedAt = null;
    await keepTray();
    renderTray();
  }

  // ───────── 操作 ─────────

  // 注意: 操作は root ではなく、この画面のいちばん外の要素に付ける（画面を切り替えたら一緒に消えるように）
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'shoot') shoot();
    else if (act === 'end') finishAll();
    else if (act === 'review') setMode('review');
    else if (act === 'more') setMode('camera');
    else if (act === 'next') finishPerson();
    else if (act === 'cancel') cancelAdd();
    else if (act === 'rotate') rotateAt(Number(btn.dataset.i));
    else if (act === 'tone') toneAt(Number(btn.dataset.i));
    else if (act === 'recrop') recropAt(Number(btn.dataset.i));
    else if (act === 'remove') removeAt(Number(btn.dataset.i));
  });

  fileInput.addEventListener('change', () => {
    const files = [...(fileInput.files || [])];
    fileInput.value = ''; // 同じ写真をもう一度選べるようにする
    pickFiles(files);
  });

  const onVisibility = () => {
    if (document.hidden) stopCamera();
    else if (alive && mode === 'camera') startCamera();
  };
  // ページそのものが無くなるときは、本当に止める（戻ってこられる形でしまわれるときは、休ませるだけ）
  const onPageHide = (e) => stopCamera({ close: !(e && e.persisted) });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);

  // ───────── はじまり ─────────

  // OpenCV の読み込みを先に始めておく（失敗しても手で合わせられる）。準備ができたら、案内を「かざす」用に切り替える
  loadScanner().then(() => { if (alive) onLiveState(overlay.state); }).catch(() => {});
  setMode('camera');
  if (!addTo) queue.loadTray().then((saved) => {
    // 前回、撮りかけのままアプリが閉じた分があれば戻す
    if (!alive || !saved || !Array.isArray(saved.images) || !saved.images.length || tray.images.length) return;
    tray = { startedAt: saved.startedAt || null, images: saved.images.filter((im) => im && im.blob) };
    renderTray();
    if (tray.images.length) toast(`撮りかけの名刺が${tray.images.length}枚あります`, 'info');
  });

  return () => {
    alive = false;
    abort.abort();
    stopCamera();
    fx.end();
    dropAuto();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    document.documentElement.classList.remove('cap-dark');
    for (const u of urls.values()) URL.revokeObjectURL(u);
    urls.clear();
  };
}
