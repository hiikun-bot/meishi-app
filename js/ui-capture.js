// 「撮る」画面。カメラで撮る（または写真を選ぶ）→ 紙だけを切り取る → ためる → 終わるときに、取り込む写真をえらぶ → 保存。
// かざして枠が緑になったら、丸いボタンを押さなくても自動で撮る
// （2026-12-13 さとるさん指示。押す瞬間に手がぶれて、ピントが外れることがあったため）。
// 取り込んだ名刺は js/queue.js が順番にサーバーへ送る。
// addTo に名刺の番号を渡すと「あとから写真を足す」になる（えらんだ写真を、その名刺の続きとして送り、もう一度読み取る）。

import { html, setHtml, $, toast, seqLabel, newId, store, confirmDialog, openLightbox } from './util.js';
import { drawToCanvas, fileToCanvas, rotateJpeg90, makeThumb, cropToJpeg } from './crop.js';
import { loadScanner, detectCorners, detectLive, scannerState } from './scan.js';
import { openCropEditor } from './ui-crop.js';
import { createLiveOverlay, createScanFx, reducedMotion } from './ui-scanfx.js';
import { judgeQuad } from './focus.js';
import * as queue from './queue.js';
import { listenCommands, voiceSupported } from './voice-cmd.js';
import { cameraSupported, openCamera, restCamera, closeCamera } from './camera.js';
import { APP_VERSION } from '../config.js';

/** カメラが使えないときの案内（どの場合も「写真から選ぶ」へ誘導する） */
export function cameraErrorText(err) {
  const name = (err && err.name) || '';
  const tail = '下の「写真から選ぶ」を押すと、カメラで撮るか、撮ってある写真を選べます。';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return 'カメラがオフになっています。下のボタンを押して、「カメラへのアクセス」を聞かれたら「許可」を押してください。下の「写真から選ぶ」でも撮れます。';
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
  search: '名刺を白いわくに合わせると、自動で撮ります',
  found: 'そのまま、動かさずに…',
  edge: '名刺ぜんたいが入るように、少し離してください',
  locked: 'OK！ 下の丸いボタンを押してください', // 名刺の形でない紙（自動では撮らない）
  auto: 'OK！ 撮ります…',
  blur: 'ピントが合うのを待っています…',
  glare: '光が映り込んでいます。少し傾けてください',
  done: '撮れました。次の名刺をどうぞ', // 写真を足すとき
  back: '撮れました。裏も続けてどうぞ',
  next: '次の方の名刺をどうぞ',
  full: 'たくさん撮りました。「終わる」で取り込んでください',
  outer: '外側のふちを探しています…',
  noOuter: '外側のふちが見つかりません。少し離すか、丸いボタンで撮ってください',
};

const REARM_MS = 800;           // 撮ったあと、これだけ名刺が見えなくなったら、次の1枚を自動で撮れるようにする（同じ名刺を何回も撮らない）
const CLEAR_WAIT_MS = 3000;     // 文字が読めない写り（ぼけ・光の映り込み）のとき、よくなるのを待つ長さ。過ぎたら、そのまま撮って知らせる
const AUTO_ASPECT = [1.3, 2.1]; // 自動で撮るのは、名刺に近い形（縦横の比）の四角だけ。へんな形の四角を、勝手に保存しない
const TRAY_MAX = 60;            // ためておける写真の数
const READ_PER_HOUR = 25;       // 読み取りの上限（1時間あたりの人数。README の「上限」）

const OUTER_GAIN = 1.15;        // 「外側」の指示のあと、いまの枠よりこれだけ大きい四角が見つかるまで、自動では撮らない
let voiceWanted = false;        // 声の指示を使うか（この起動のあいだだけ覚える。次に開いたときは、押すまでマイクを使わない）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function mountCapture(root, ctx, opts = {}) {
  const addTo = (opts && opts.addTo) || null; // 写真を足す先の名刺（ふつうに撮るときは null）
  let alive = true;
  let stream = null;
  let startSeq = 0; // カメラを開く呼び出しの通し番号（途中で画面を離れた・戻った分を見分ける）
  let mode = 'camera'; // camera | review
  let shooting = false;
  let saving = false;
  // ためた写真。images: [{ blob, width, height, alt, enhanced, sel, join, at }]
  //   sel＝取り込む（✓）。false の写真は、取り込むときに捨てる／join＝前の写真と同じ人（裏面など）／at＝撮った時刻
  let tray = { v: 2, startedAt: null, images: [] };
  let armed = true;   // 緑になったら自動で撮ってよいか（撮った直後は false。同じ名刺を何回も撮らないため）
  let goneSince = 0;  // 名刺が見えなくなった時刻（armed を戻すために使う）
  let unclearSince = 0; // 緑なのに、文字が読めない写りになった時刻（0＝読める）
  let unclearWhy = '';  // 'blur'（ぼけ）・'glare'（光の映り込み）
  let lastDet = null; // かざしている間の、直近の検出
  let liveState = 'search';
  let lastAuto = null; // 自動で切り取った直近の1枚 { source, corners, blob }（「切り取りを直す」用に、元の写真を1枚だけ持っておく）
  let liveBusy = false;
  // 「次の方」を押すまでにカメラで撮った紙は、同じ人（表と裏）にする（2026-12-29 さとるさん「名刺単位で切り替えるように」）
  // 「外側」の指示（声の「外」か、画面のボタン）。1枚撮るか、もう一度押すまで続く
  let outer = false;
  let refused = 0;    // 指示を受けたときの枠の大きさ（中の写真などを取り違えた枠。これと同じくらいの枠では、自動で撮らない）
  let lostAt = 0;     // 指示のあと、名刺が見えなくなった時刻
  let again = false;  // 撮ったばかりの名刺が、まだ映っているうちの指示か（撮り直し）
  let ears = null;    // 声の聞き取り
  let newPerson = true;  // 次に撮る紙が、新しい人の1枚目か
  let shotJoin = false;  // いま撮っている紙を、前の写真と同じ人にするか
  const urls = new Map(); // Blob → 表示用の URL
  const abort = new AbortController();

  setHtml(root, html`
    <div class="cap" data-mode="camera">
      <div class="cap-cam">
        <div class="cap-view">
          <video class="cap-video" playsinline muted autoplay></video>
          <canvas class="cap-overlay"></canvas>
          <p class="cap-guide">${GUIDE_DEFAULT}</p>
          <span class="cap-ver" aria-hidden="true"></span>
          <button type="button" class="cap-cmd cap-outer" data-act="outer" aria-pressed="false">外側</button>
          <button type="button" class="cap-cmd cap-voice" data-act="voice" aria-pressed="false" hidden>声：切</button>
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
          <div class="cap-side">
            ${addTo ? '' : html`<button type="button" class="btn btn-primary cap-nextp" data-act="person" disabled><span>次の方</span><small></small></button>`}
            <button type="button" class="btn btn-dark" data-act="end">終わる</button>
          </div>
        </div>
      </div>
      <div class="cap-review page" hidden>
        <h1 class="page-title">${addTo ? 'この名刺に足す写真' : '取り込む名刺をえらぶ'}</h1>
        <div class="rev-grid"></div>
        <p class="note rev-sum" role="status"></p>
        <p class="note rev-limit" hidden>読み取りは1時間に${READ_PER_HOUR}人分までです。それより多い分は、ホームに「読み取りが混み合っています」と出ます。時間をおいて「もう一度読み取る」を押してください。</p>
        <div class="stack rev-bar">
          <button type="button" class="btn btn-big btn-primary" data-act="next">${addTo ? '足して保存する' : 'えらんだ分を取り込む'}</button>
          <button type="button" class="btn btn-big" data-act="more">もっと撮る</button>
        </div>
        <div class="stack rev-quit">
          ${addTo
            ? html`<button type="button" class="btn btn-small btn-text" data-act="cancel">やめる</button>`
            : html`<button type="button" class="btn btn-small btn-text" data-act="discard">取り込まずにやめる</button>`}
        </div>
        <details class="rev-help">
          <summary>使い方</summary>
          <p class="note">左上の ✓ を押すと、付け外しできます。写真を押すと、大きく見られます。</p>
          ${addTo
            ? html`<p class="note">保存すると、足した写真も合わせて、もう一度読み取ります。</p>`
            : html`<p class="note">表と裏など、同じ人の紙は「前と同じ人にする」で1人分にまとまります。ちがう人が一緒になったときは「別の人に分ける」を押してください。</p>`}
          <p class="note">「切取」は切り取りの直し（最後に撮った1枚だけ）、「回す」は向きを変えるボタンです。</p>
          <p class="note rev-tone" hidden>「補正」は、明るさ・影・色かぶりを自動で整える機能です。色が付いているあいだは入っています。押すと、整える前に戻せます。</p>
          <label class="check-row rev-finger"><input type="checkbox" class="cap-finger"><span>撮ったあと、写り込んだ指を自動で消す</span></label>
          <p class="note">白い紙の名刺だけです。「指消」を押すと、写真ごとに元へ戻せます。指の下にかくれた文字は、戻りません。</p>
        </details>
      </div>
    </div>`);

  const wrap = $('.cap', root);
  let video = $('.cap-video', root);
  let videoUsed = false; // いまの <video> に、もう映像をつないだことがあるか
  // 枠や演出の係には、「いまの <video>」の大きさだけを渡す（<video> を取り替えても、そのまま使えるように）
  const videoSize = { get videoWidth() { return video.videoWidth; }, get videoHeight() { return video.videoHeight; } };
  const verBox = $('.cap-ver', root);
  const showVer = () => { verBox.textContent = `版 ${String(APP_VERSION).split('（')[0]}${video.videoWidth ? `・${video.videoWidth}×${video.videoHeight}` : ''}`; };
  showVer();
  const msg = $('.cap-msg', root);
  const guide = $('.cap-guide', root);
  const busyBox = $('.cap-busy', root);
  const view = $('.cap-view', root);
  const shutter = $('.cap-shutter', root);
  const flash = $('.cap-flash', root);
  const outerBtn = $('.cap-outer', root);
  const voiceBtn = $('.cap-voice', root);
  const countBtn = $('.cap-count', root);
  const personBtn = $('.cap-nextp', root); // 写真を足すときは無い
  const fileInput = $('.cap-file', root);
  const camBox = $('.cap-cam', root);
  const reviewBox = $('.cap-review', root);
  const grid = $('.rev-grid', root);
  const toneNote = $('.rev-tone', root);
  const sumNote = $('.rev-sum', root);
  const limitNote = $('.rev-limit', root);
  const nextBtn = $('[data-act="next"]', reviewBox);

  const eventName = store.get('meishi.eventName', '');
  $('.cap-event', root).textContent = addTo ? '写真を足しています' : (eventName ? `会：${eventName}` : '会：指定なし');

  // ためた写真をスマホに残すのは、ふつうに撮るときだけ（写真を足す分は、撮りかけの名刺と混ぜない）
  const keepTray = () => (addTo ? Promise.resolve() : queue.saveTray(tray));
  let closeZoom = () => {}; // 大きく見る窓を閉じる（出していなければ、何もしない）
  const isSel = (im) => im.sel !== false;
  const fingerOn = () => store.get('meishi.finger', '1') !== '0'; // 撮ったあと、指を自動で消すか（端末ごと）
  const trayFull = () => tray.images.length >= TRAY_MAX;

  /**
   * ✓ の付いた写真を「1人分」ごとに分ける。戻り値: [[写真の番号, …], …]
   * join の付いた写真は、1つ前の写真と同じ人。写真を足すときは、ぜんぶで1人分。
   * ✓ を外した写真も人の区切りには数える（2人目の表を外しても、裏が1人目にまざらないように）。
   */
  function people() {
    const list = [];
    let g = null;
    tray.images.forEach((im, i) => {
      if (!g || !(addTo || im.join)) { g = []; list.push(g); }
      if (isSel(im)) g.push(i);
    });
    return list.filter((x) => x.length);
  }
  /** i 番目の写真が、前の写真と同じ人にまとまっているか */
  const joined = (ppl, i) => ppl.some((g) => g.indexOf(i) > 0);

  // ───────── かざしている間の枠 ─────────

  /** 自動で撮ってよい形か（名刺に近い縦横の比の四角だけ） */
  const autoShape = (det) => !!det && det.aspect != null && det.aspect >= AUTO_ASPECT[0] && det.aspect <= AUTO_ASPECT[1];

  function showGuide() {
    const st = liveState;
    let key = st;
    if (st === 'found' || st === 'locked') {
      if (trayFull()) key = 'full';
      else if (outer && armed && st === 'found') key = 'outer';
      else if (outer && armed && refused) key = 'noOuter';
      else if (!armed) key = addTo ? 'done' : (newPerson ? 'next' : 'back'); // 撮ったばかりの名刺が、まだ映っている
      else if (st === 'locked') key = autoShape(lastDet) ? (unclearWhy || 'auto') : 'locked';
    }
    const text = scannerState() === 'ready' ? GUIDE[key] : GUIDE_DEFAULT;
    if (guide.textContent !== text) guide.textContent = text;
    guide.classList.toggle('ok', st === 'locked' && !/^(blur|glare|noOuter|outer)$/.test(key));
    shutter.classList.toggle('ready', st === 'locked');
  }

  function onLiveState(st) {
    liveState = st;
    wrap.dataset.live = st;
    showGuide();
  }

  /**
   * いまの映像が、文字の読める写りか。読めないあいだは撮らずに待つ（CLEAR_WAIT_MS まで）。
   * 待ってもよくならないときは、撮れないままにしないで撮る（unclearWhy が残るので、撮ったあとに知らせる）。
   */
  function clearEnough() {
    let res;
    try {
      res = judgeQuad(video, overlay.quad);
    } catch (e) {
      return true; // 見きわめられないときは、今までどおり撮る
    }
    unclearWhy = res.why;
    if (res.ok) { unclearSince = 0; return true; }
    const now = performance.now();
    if (!unclearSince) unclearSince = now;
    return now - unclearSince >= CLEAR_WAIT_MS;
  }

  const areaOf = (q) => Math.abs(q.reduce((sum, p, i) => { const n = q[(i + 1) % 4]; return sum + p.x * n.y - n.x * p.y; }, 0)) / 2;

  /** 「外側」の指示を入れる・切る */
  function setOuter(on) {
    outer = on;
    refused = 0;
    again = false;
    if (on) {
      if (lastDet) refused = areaOf(lastDet.corners);
      // 撮ったばかりの名刺がまだ映っているうちの指示は、「いまのは違う。外側で撮り直して」という意味
      if (!armed && lastDet) again = true;
      armed = true; goneSince = 0; unclearSince = 0; unclearWhy = '';
    }
    outerBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    showGuide();
  }

  function onVoice(cmd) {
    if (!alive || mode !== 'camera' || shooting || saving) return;
    if (cmd === 'outer') setOuter(true);
    else if (outer) setOuter(false);
    try { if (navigator.vibrate) navigator.vibrate(20); } catch (e) { /* 震えなくてもよい */ }
  }

  function showVoice() {
    voiceBtn.hidden = !voiceSupported();
    voiceBtn.setAttribute('aria-pressed', ears ? 'true' : 'false');
    voiceBtn.textContent = ears ? '声：入' : '声：切';
  }

  function startEars() {
    if (ears || !voiceWanted || !alive || mode !== 'camera' || document.hidden) return;
    let failed = false;
    const e = listenCommands({
      onCommand: onVoice,
      onFail: (why) => {
        failed = true;
        ears = null;
        voiceWanted = false;
        if (!alive) return;
        showVoice();
        toast(why === 'not-allowed' || why === 'audio-capture'
          ? 'マイクが使えませんでした。画面の「外側」を押してください'
          : 'この端末では、声の指示が使えませんでした。画面の「外側」を押してください', 'info', 5000);
      },
    });
    if (!failed) ears = e;
    // 聞き取りを始めたせいで、カメラの映像が止まる端末のため（撮るほうを優先する）
    setTimeout(() => {
      const t = stream && stream.getVideoTracks()[0];
      if (!alive || ears !== e || !t || !t.muted) return;
      voiceWanted = false;
      stopEars();
      toast('声を聞いている間、カメラが止まってしまうので、声を切りました。画面の「外側」を押してください', 'info', 5000);
    }, 3000);
    showVoice();
  }

  function stopEars() {
    if (ears) ears.stop();
    ears = null;
    showVoice();
  }

  function toggleVoice() {
    voiceWanted = !ears;
    if (!voiceWanted) { stopEars(); return; }
    startEars();
    if (ears) toast('「外」と言うと、外側のふちに合わせます。「内側」で元に戻ります', 'info', 4000);
  }

  /** 撮ったあと、名刺がしばらく見えなくなったら、次の1枚を自動で撮れるようにする */
  function rearm(det) {
    if (armed) return;
    if (det) { goneSince = 0; return; }
    const now = performance.now();
    if (!goneSince) goneSince = now;
    else if (now - goneSince >= REARM_MS) { armed = true; goneSince = 0; }
  }

  const overlay = createLiveOverlay({ view, video: videoSize, canvas: $('.cap-overlay', root), onState: onLiveState });

  // ───────── 映像の大きさ ─────────
  // iPhone で、映像が枠のまんなかに小さく（約56%）映ることがあった（2026-12-13）。
  // iOS 27 の Safari の不具合と見ている（WebKit の不具合 330932。1度映像をつないだ <video> に、もう1度つなぐと、
  // 横長の絵を枠に収めてから90度回すので、小さく映る。直した版がいつ配られるかは、まだ分からない）。そこで、
  //   1) 映像をつなぎ直すとき（アプリを裏から戻した・iPhone がカメラを切った）は、<video> を新しいものに取り替える（freshVideo）
  //   2) 映像の枠の大きさを、アプリが自分で決める（映像の縦横の比から計算して、ぴったりの大きさの箱にする）
  //   3) 映像が流れ始めたとき・大きさが変わったとき・数秒ごとに、箱の大きさを1px だけ動かして、すぐ戻す（念のため）
  // ※ 実際の iPhone では、まだ確かめていない
  function fitVideo() {
    const vw = video.videoWidth, vh = video.videoHeight;
    const cw = view.clientWidth, ch = view.clientHeight;
    if (!vw || !vh || !cw || !ch) { video.style.cssText = ''; return false; }
    const k = Math.min(cw / vw, ch / vh); // かざしている間の枠（ui-scanfx.js の mapping）と同じ計算
    const w = vw * k, h = vh * k;
    video.style.position = 'absolute';
    video.style.left = `${((cw - w) / 2).toFixed(2)}px`;
    video.style.top = `${((ch - h) / 2).toFixed(2)}px`;
    video.style.width = `${w.toFixed(2)}px`;
    video.style.height = `${h.toFixed(2)}px`;
    video.style.objectFit = 'contain';
    return true;
  }
  function nudgeVideo() {
    if (!alive || !fitVideo()) return;
    video.style.height = `${(parseFloat(video.style.height) - 1).toFixed(2)}px`;
    requestAnimationFrame(() => { if (alive) fitVideo(); });
  }
  const onVideoEvent = () => { showVer(); nudgeVideo(); };
  function bindVideo() {
    for (const type of ['loadedmetadata', 'loadeddata', 'resize', 'playing']) video.addEventListener(type, onVideoEvent, { signal: abort.signal });
  }
  bindVideo();
  /** <video> を、まだ映像をつないだことのない新しいものに取り替える（上の 1）） */
  function freshVideo() {
    const next = document.createElement('video');
    next.className = video.className;
    for (const name of ['playsinline', 'muted', 'autoplay']) next.setAttribute(name, '');
    next.playsInline = true;
    next.muted = true;
    next.autoplay = true;
    try { video.pause(); } catch (e) { /* 無視 */ }
    video.srcObject = null;
    video.replaceWith(next);
    video = next;
    videoUsed = false;
    bindVideo();
  }
  window.addEventListener('resize', nudgeVideo, { signal: abort.signal });
  window.addEventListener('orientationchange', nudgeVideo, { signal: abort.signal });
  const nudgeTimer = setInterval(() => { if (stream && mode === 'camera' && !document.hidden) nudgeVideo(); }, 2500);
  abort.signal.addEventListener('abort', () => clearInterval(nudgeTimer));
  const fx = createScanFx({ view, video: videoSize, layer: $('.scan-layer', root) });

  /** カメラが映っている間、紙を探し続ける（1回終わったら次、の順番。重ならない） */
  async function liveLoop() {
    if (liveBusy) return;
    liveBusy = true;
    try {
      while (alive && mode === 'camera' && stream && !shooting && !document.hidden) {
        const t0 = performance.now();
        const asked = outer;
        const det = await detectLive(video, { outer });
        if (asked !== outer) continue; // 探している間に「外側」の指示が変わった。前の探し方の結果は使わない
        if (!alive || mode !== 'camera' || !stream || shooting) break;
        if (scannerState() === 'ready') {
          lastDet = det;
          overlay.feed(det);
          rearm(det);
          if (det) lostAt = 0; else if (!lostAt) lostAt = performance.now();
          if (refused && !det && performance.now() - lostAt >= REARM_MS) refused = 0; // その名刺は、もう映っていない
          if (refused && det && areaOf(det.corners) >= refused * OUTER_GAIN) refused = 0; // 外側が見つかった
          // 緑になった瞬間に、自動で撮る（丸いボタンを押すと手がぶれるため）
          const go = armed && !refused && overlay.locked && autoShape(det) && !saving && !trayFull() && clearEnough();
          if (!overlay.locked) { unclearSince = 0; unclearWhy = ''; }
          showGuide();
          if (go) {
            shoot({ auto: true });
            if (shooting) break; // 撮り終わったら、shoot が探すのをやり直す
          }
        }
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

  /** err を渡すと、もう一度カメラを開くボタンも出す（iPhone は、押した直後なら、許可をもう一度聞けることがある） */
  function showMsg(text, err = null) {
    msg.textContent = text;
    if (err) {
      const denied = /^(NotAllowedError|SecurityError|PermissionDeniedError)$/.test(err.name || '');
      const box = document.createElement('div');
      box.className = 'cap-msg-in';
      const p = document.createElement('p');
      p.textContent = denied && retried
        ? '許可を聞かれないときは、このアプリを一度閉じて（下から上へはらって、アプリを上へとばす）開き直し、「許可」を押してください。それでも出ないときは、iPhone の「設定」→「アプリ」→「Safari」→「カメラ」を「許可」にしてください。お急ぎのときは、下の「写真から選ぶ」でも撮れます。'
        : text;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary';
      b.dataset.act = 'cam-retry';
      b.textContent = denied ? 'カメラをオンにする' : 'もう一度カメラを開く';
      box.append(p, b);
      msg.replaceChildren(box);
    }
    msg.hidden = false;
    guide.hidden = true;
    stopLive();
  }

  let retried = false; // 「カメラをオンにする」を押したあとか（それでも開けなければ、くわしい直し方を出す）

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
      if (videoUsed) freshVideo(); // つなぎ直すときは、新しい <video> に（小さく映る不具合を避ける）
      videoUsed = true;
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
      retried = false;
      guide.hidden = false;
      startLive();
      nudgeVideo();
      setTimeout(nudgeVideo, 400);
      setTimeout(nudgeVideo, 1200);
    } catch (e) {
      if (mine !== startSeq || !alive) return;
      showMsg(cameraErrorText(e), e || {});
    }
  }

  /** カメラを使い終わる。iPhone では止めずに休ませる（次に開くとき、許可を聞かれない）。close: true なら本当に止める */
  function stopCamera({ close = false } = {}) {
    startSeq += 1; // 開いている途中の呼び出しがあれば、無かったことにする
    stopLive();
    stream = null;
    try { video.pause(); } catch (e) { /* 無視 */ }
    video.srcObject = null;
    video.style.cssText = '';
    if (close) closeCamera();
    else restCamera();
  }

  // ───────── ためた写真（取り込む名刺をえらぶ画面） ─────────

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
    countBtn.textContent = n ? `${addTo ? '足す写真' : '撮った名刺'}：${n}枚（見る）` : '';
    const ppl = people();
    const cap = new Map(); // 写真の番号 → 見出し（「2人目・裏」など）
    ppl.forEach((g, k) => g.forEach((i, j) => {
      cap.set(i, addTo ? `足す${j + 1}枚目` : (g.length > 1 ? `${k + 1}人目・${seqLabel(j + 1)}` : `${k + 1}人目`));
    }));
    const first = ppl.length ? ppl[0][0] : -1; // ✓ の付いた最初の写真（これより前に「同じ人」は無い）
    // 続きの2枚（表と裏）は、1つの枠に横に並べて見せる
    const side = new Map();
    for (const g of ppl) {
      for (let k = 0; k + 1 < g.length; k += 2) {
        if (g[k + 1] === g[k] + 1) { side.set(g[k], 'pair-l'); side.set(g[k + 1], 'pair-r'); }
      }
    }
    if (personBtn) {
      const last = ppl[ppl.length - 1];
      personBtn.disabled = newPerson || !last;
      $('small', personBtn).textContent = newPerson || !last ? `${ppl.length + 1}人目を撮る` : `いま${ppl.length}人目・${last.length}枚`;
    }
    setHtml(grid, n
      ? html`${tray.images.map((im, i) => {
          const on = isSel(im);
          return html`
          <figure class="rev-item ${on ? 'on' : 'off'}${side.has(i) ? ` ${side.get(i)}` : ''}">
            <div class="rev-photo">
              <button type="button" class="rev-zoom" data-act="zoom" data-i="${i}" aria-label="${i + 1}枚目の写真を、大きく見る">
                <img src="${urlOf(im.blob)}" alt="">
                <span class="rev-zoom-mark" aria-hidden="true">拡大</span>
              </button>
              <button type="button" class="rev-pick" data-act="pick" data-i="${i}" aria-pressed="${on ? 'true' : 'false'}"
                aria-label="${i + 1}枚目の写真。${on ? '取り込みます。押すと外します' : '取り込みません。押すと取り込みます'}">
                <span class="rev-check" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>
              </button>
            </div>
            <figcaption>${on ? cap.get(i) : (addTo ? '足さない' : '取り込まない')}</figcaption>
            <div class="rev-btns">
              ${!addTo && on && i !== first
                ? html`<button type="button" class="btn btn-small" data-act="join" data-i="${i}">${joined(ppl, i) ? '別の人に分ける' : '前と同じ人にする'}</button>`
                : ''}
              <div class="rev-tools">
              ${lastAuto && lastAuto.blob === im.blob
                ? html`<button type="button" class="btn btn-small" data-act="recrop" data-i="${i}" aria-label="切り取りを直す">切取</button>`
                : ''}
              ${im.alt
                ? html`<button type="button" class="btn btn-small" data-act="tone" data-i="${i}" aria-pressed="${im.enhanced ? 'true' : 'false'}" aria-label="${im.enhanced ? '補正を外す' : '補正する'}">補正</button>`
                : ''}
              ${im.fing && im.enhanced
                ? html`<button type="button" class="btn btn-small" data-act="finger" data-i="${i}" aria-pressed="${im.erased ? 'true' : 'false'}" aria-label="${im.erased ? '消した指を戻す' : '指を消す'}">指消</button>`
                : ''}
              <button type="button" class="btn btn-small" data-act="rotate" data-i="${i}" aria-label="向きを回す">回す</button>
              </div>
            </div>
          </figure>`;
        })}`
      : html`<p class="empty">まだ1枚もありません。「もっと撮る」から撮ってください。</p>`);
    const shots = ppl.reduce((sum, g) => sum + g.length, 0);
    const off = n - shots;
    nextBtn.disabled = shots === 0;
    nextBtn.textContent = addTo
      ? (shots ? `えらんだ${shots}枚を足して保存する` : '足して保存する')
      : (shots ? `えらんだ${ppl.length}人分を取り込む` : 'えらんだ分を取り込む');
    sumNote.hidden = n === 0;
    sumNote.textContent = (addTo ? `✓ ${shots}枚を足します。` : `✓ ${shots}枚（${ppl.length}人分）を取り込みます。`)
      + (off ? `✓ を外した${off}枚は、保存するときに捨てます。` : '');
    limitNote.hidden = !!addTo || ppl.length <= READ_PER_HOUR;
    toneNote.hidden = !tray.images.some((im) => im.alt);
  }

  /**
   * 切り取りの結果を、ためておく形にする。
   * blob＝いま使うほう／alt＝もう片方（整える前か後）／enhanced＝いま使っているのが「整えたほう」か。
   * fing＝指が写っていたときの、もう片方（指を消す前か後）／erased＝いま使っているのが「指を消したほう」か。
   * 整えなかった画像（色つきの紙など）は alt が無く、「補正を外す」のボタンも出ない。
   */
  const pack = (res) => {
    const erase = !!res.clean && fingerOn();
    return {
      blob: erase ? res.clean : res.blob, width: res.width, height: res.height, alt: res.plain || null, enhanced: !!res.plain,
      fing: res.clean ? (erase ? res.blob : res.clean) : null, erased: erase,
    };
  };
  /** 写真を入れ替えるとき（切り取り直し・回す・補正の切り替え）に、✓ などの印を引き継ぐ */
  const carry = (im, next) => ({ ...next, sel: isSel(im), join: !!im.join, at: im.at || null });
  /** 切り取った1枚を、ためた写真の最後に足す（はじめは ✓ つき。カメラで続けて撮った紙は、「次の方」を押すまで同じ人） */
  function addShot(res) {
    const at = new Date().toISOString();
    if (!tray.images.length) tray.startedAt = at;
    tray.images.push({ ...pack(res), sel: true, join: shotJoin && !addTo && tray.images.length > 0, at });
  }

  function setMode(next) {
    closeZoom();
    mode = next;
    wrap.dataset.mode = next;
    camBox.hidden = next !== 'camera';
    reviewBox.hidden = next !== 'review';
    document.documentElement.classList.toggle('cap-dark', next === 'camera');
    renderTray();
    if (next === 'camera') {
      if (stream) startLive();
      else startCamera();
      startEars();
    } else {
      stopEars();
      if (outer) setOuter(false);
      stopLive();
      window.scrollTo(0, 0);
    }
  }

  /** 撮った（選んだ）1枚を、切り取りの画面に通して、ためた写真に足す。足したら true */
  async function handleSource(source, { fromCamera, counter = '' }) {
    busyBox.hidden = false;
    let det;
    try {
      det = await detectCorners(source, { waitMs: 4000, outer: fromCamera && outer });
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
    addShot(res);
    await keepTray();
    return true;
  }

  /**
   * 緑の枠が出ているときに撮った1枚を、そのまま自動で切り取る（スキャンの演出つき）。
   * 戻り値: true＝ためた写真に足した／false＝やめた／'manual'＝自動では切り取れなかった
   */
  async function autoScan(source, liveQuad) {
    const k = source.width / video.videoWidth; // 撮った1枚は、縮めて持つことがある
    fx.begin(source, liveQuad);
    try {
      // かざしている間の枠は少し前のコマのものなので、撮った1枚でもう一度きちんと探す（その間、光の線が走る）
      const [det] = await Promise.all([
        detectCorners(source, { waitMs: 1500, outer }),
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
      addShot(out);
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

  /**
   * 1枚撮る。auto＝緑になった瞬間に自動で撮るとき（丸いボタンを押したときは false）。
   * 撮ったあとも、カメラの画面のまま続ける（取り込む写真は、終わるときにまとめてえらぶ）。
   */
  async function shoot({ auto = false } = {}) {
    if (shooting || saving) return;
    if (!stream || !video.videoWidth) {
      if (!auto) toast('カメラの準備ができていません。少し待つか、「写真から選ぶ」を使ってください', 'info');
      return;
    }
    if (trayFull()) {
      if (!auto) toast(`ためておけるのは${TRAY_MAX}枚までです。「終わる」を押して、取り込んでください`, 'info');
      return;
    }
    shooting = true;
    const wasNew = newPerson;
    shotJoin = !wasNew;
    newPerson = false; // 撮っている途中で「次の方」が押されたら、true に戻る（この1枚は、前の人のまま）
    let added = false;
    try {
      flash.classList.remove('on');
      void flash.offsetWidth; // アニメーションをやり直すためのおまじない
      flash.classList.add('on');
      const source = drawToCanvas(video, video.videoWidth, video.videoHeight);
      const liveQuad = overlay.locked ? overlay.quad : null;
      stopLive();
      if (liveQuad) {
        added = await autoScan(source, liveQuad);
        if (added === 'manual') {
          if (auto) {
            // 自動で撮ったときは、手で合わせる画面を勝手に開かない
            source.width = 1; source.height = 1;
            added = false;
            armed = false; goneSince = 0; // 同じ所で、失敗をくり返さない
            toast('自動では切り取れませんでした。下の丸いボタンで撮ってください', 'info');
          } else {
            added = await handleSource(source, { fromCamera: true });
            if (added && alive) toast(`撮れました（${tray.images.length}枚目）`, 'ok');
          }
        }
      } else if (!auto) {
        added = await handleSource(source, { fromCamera: true });
        if (added && alive) toast(`撮れました（${tray.images.length}枚目）`, 'ok');
      } else {
        source.width = 1; source.height = 1;
      }
      if (added && alive) {
        if (auto && unclearWhy) {
          toast(unclearWhy === 'blur' ? '撮りましたが、ぼけているかもしれません。「撮った名刺」で確かめてください' : '撮りましたが、光が映り込んでいるかもしれません。「撮った名刺」で確かめてください', 'info', 5000);
        } else if (shotJoin && people().slice(-1)[0]?.length === 3) {
          toast('同じ人の3枚目です。ちがう人なら、終わるときに「別の人に分ける」で直せます', 'info', 5000);
        }
        if (outer) {
          if (again) toast('外側で撮り直しました。前の1枚がいらないときは、終わるときに ✓ を外してください', 'info', 5000);
          setOuter(false);
        }
        unclearSince = 0; unclearWhy = '';
        armed = false; goneSince = 0; // この名刺が見えなくなるまで、自動では撮らない
        renderTray();
      }
    } catch (e) {
      if (auto) { armed = false; goneSince = 0; }
      toast('撮れませんでした。もう一度お試しください', 'error');
    } finally {
      if (added !== true && wasNew) newPerson = true;
      shotJoin = false;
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
      tray.images[i] = carry(im, pack(res));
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
        if (trayFull()) {
          toast(`ためておけるのは${TRAY_MAX}枚までです。いちど取り込んでから、残りを選んでください`, 'info');
          break;
        }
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
    if (added) newPerson = true; // 選んだ写真は、1枚が1人分
    if (alive && (added || tray.images.length)) setMode('review');
    else startLive();
  }

  /** ためた写真をぜんぶ手放す */
  function clearShots() {
    for (const im of tray.images) dropUrl(im.blob);
    dropAuto();
    tray = { v: 2, startedAt: null, images: [] };
  }

  /** ✓ の付いた写真を、1人分ずつ「未送信」に入れて、ホームへ戻る。✓ を外した写真は捨てる */
  async function importSelected() {
    if (saving) return;
    const ppl = people();
    if (!ppl.length) return;
    saving = true;
    const done = new Set(); // 「未送信」に入れ終わった写真（途中で失敗しても、同じ名刺を2回入れないため）
    try {
      if (addTo) {
        // 送信ずみの名刺の続きとして送る（番号は送るときに、今ある最後の次を付ける）
        await queue.enqueueAppend({
          id: newId(),
          append_to: addTo,
          uid: ctx.user.id,
          captured_at: new Date().toISOString(),
          images: ppl[0].map((i) => { const im = tray.images[i]; return { key: newId(), blob: im.blob, width: im.width, height: im.height }; }),
        });
      } else {
        const eventId = store.get('meishi.eventId', '') || null;
        for (const g of ppl) {
          const id = newId();
          const images = g.map((i, k) => { const im = tray.images[i]; return { seq: k + 1, blob: im.blob, width: im.width, height: im.height }; });
          await queue.enqueueCard({
            id,
            uid: ctx.user.id,
            event_id: eventId,
            captured_at: tray.images[g[0]].at || tray.startedAt || new Date().toISOString(),
            images,
          });
          g.forEach((i) => done.add(i));
          try {
            await queue.putThumb(id, await makeThumb(images[0].blob));
          } catch (e) {
            /* 小さな画像は作れなくてもよい */
          }
        }
      }
      clearShots();
      if (!addTo) await queue.clearTray();
      queue.processQueue();
      toast(addTo ? '写真を足しました。もう一度読み取ります' : `${ppl.length}人分を取り込みました`, 'ok');
      stopCamera();
      ctx.navigate('#/home');
    } catch (e) {
      if (done.size) {
        // 入れ終わった分は、ためた写真から外しておく
        tray.images = tray.images.filter((im, i) => {
          if (!done.has(i)) return true;
          if (lastAuto && lastAuto.blob === im.blob) dropAuto();
          dropUrl(im.blob);
          return false;
        });
        await keepTray();
        renderTray();
        queue.processQueue();
      }
      toast('保存できませんでした：' + ((e && e.message) || ''), 'error');
    } finally {
      saving = false;
    }
  }

  /** 「次の方」。ここから撮る紙は、新しい人の名刺にする */
  function nextPerson() {
    if (saving || addTo || !tray.images.length) return;
    newPerson = true;
    renderTray();
    showGuide();
  }

  /** カメラの画面の「終わる」。撮った写真があれば、取り込む写真をえらぶ画面へ。なければ、そのままホームへ */
  function endCamera() {
    if (saving) return;
    if (tray.images.length) { newPerson = true; setMode('review'); return; }
    stopCamera();
    ctx.navigate('#/home');
  }

  /** 取り込まずにやめる（ためた写真は、ぜんぶ捨てる） */
  async function discardAll() {
    if (saving) return;
    if (tray.images.length) {
      const ok = await confirmDialog(`撮った写真（${tray.images.length}枚）を、取り込まずにすべて捨てます。よろしいですか？`, { okLabel: '捨ててやめる', cancelLabel: '戻る', danger: true });
      if (!ok || !alive) return;
    }
    clearShots();
    await queue.clearTray();
    stopCamera();
    ctx.navigate('#/home');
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
      const fing = im.fing ? (await rotateJpeg90(im.fing)).blob : null;
      if (lastAuto && lastAuto.blob === im.blob) dropAuto(); // 回したあとは、元の写真からの切り取り直しはできない
      dropUrl(im.blob);
      tray.images[i] = carry(im, { blob: r.blob, width: r.width, height: r.height, alt, enhanced: !!im.enhanced, fing, erased: !!im.erased });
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
    tray.images[i] = carry(im, { blob: im.alt, width: im.width, height: im.height, alt: im.blob, enhanced: !im.enhanced, fing: im.fing || null, erased: !!im.erased });
    await keepTray();
    renderTray();
  }

  /** 写り込んだ指を消す／元に戻す。消す前と後の画像を入れ替えるだけ */
  async function fingerAt(i) {
    const im = tray.images[i];
    if (!im || !im.fing || !im.enhanced || saving) return;
    if (lastAuto && lastAuto.blob === im.blob) lastAuto.blob = im.fing;
    dropUrl(im.blob);
    tray.images[i] = { ...im, blob: im.fing, fing: im.blob, erased: !im.erased };
    await keepTray();
    renderTray();
  }

  /** 写真を、画面いっぱいに大きく見る（2026-12-13 さとるさん「取り込む名刺タップすると拡大してみれるようにしたい」） */
  function zoomAt(i) {
    const im = tray.images[i];
    if (!im) return;
    closeZoom();
    closeZoom = openLightbox(urlOf(im.blob), `${i + 1}枚目の写真`);
  }

  /** ✓ を付け外しする（外した写真は、保存するときに捨てる） */
  async function pickAt(i) {
    const im = tray.images[i];
    if (!im || saving) return;
    im.sel = !isSel(im);
    renderTray();
    await keepTray();
  }

  /** 前の写真と同じ人にする（裏面など）／別の人に分ける */
  async function joinAt(i) {
    const im = tray.images[i];
    if (!im || saving || addTo) return;
    if (joined(people(), i)) {
      im.join = false;
    } else {
      // あいだの ✓ を外した写真も合わせて、すぐ前の ✓ の付いた写真の人につなぐ
      for (let k = i; k > 0; k--) {
        tray.images[k].join = true;
        if (isSel(tray.images[k - 1])) break;
      }
    }
    renderTray();
    await keepTray();
  }

  // ───────── 操作 ─────────

  // 注意: 操作は root ではなく、この画面のいちばん外の要素に付ける（画面を切り替えたら一緒に消えるように）
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'shoot') shoot();
    else if (act === 'end') endCamera();
    else if (act === 'person') nextPerson();
    else if (act === 'outer') { if (!shooting && !saving) setOuter(!outer); }
    else if (act === 'voice') toggleVoice();
    else if (act === 'review') setMode('review');
    else if (act === 'more') setMode('camera');
    else if (act === 'next') importSelected();
    else if (act === 'cancel') cancelAdd();
    else if (act === 'discard') discardAll();
    else if (act === 'pick') pickAt(Number(btn.dataset.i));
    else if (act === 'zoom') zoomAt(Number(btn.dataset.i));
    else if (act === 'cam-retry') { retried = true; btn.disabled = true; startCamera(); }
    else if (act === 'join') joinAt(Number(btn.dataset.i));
    else if (act === 'rotate') rotateAt(Number(btn.dataset.i));
    else if (act === 'tone') toneAt(Number(btn.dataset.i));
    else if (act === 'finger') fingerAt(Number(btn.dataset.i));
    else if (act === 'recrop') recropAt(Number(btn.dataset.i));
  });

  const fingerBox = $('.cap-finger', root);
  fingerBox.checked = fingerOn();
  fingerBox.addEventListener('change', () => store.set('meishi.finger', fingerBox.checked ? '1' : '0'));

  fileInput.addEventListener('change', () => {
    const files = [...(fileInput.files || [])];
    fileInput.value = ''; // 同じ写真をもう一度選べるようにする
    pickFiles(files);
  });

  const onVisibility = () => {
    if (document.hidden) { stopCamera(); stopEars(); }
    else if (alive && mode === 'camera') { startCamera(); startEars(); }
  };
  // ページそのものが無くなるときは、本当に止める（戻ってこられる形でしまわれるときは、休ませるだけ）
  const onPageHide = (e) => stopCamera({ close: !(e && e.persisted) });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);

  // ───────── はじまり ─────────

  // OpenCV の読み込みを先に始めておく（失敗しても手で合わせられる）。準備ができたら、案内を「かざす」用に切り替える
  loadScanner().then(() => { if (alive) onLiveState(overlay.state); }).catch(() => {});
  showVoice();
  setMode('camera');
  if (!addTo) queue.loadTray().then((saved) => {
    // 前回、撮りかけのままアプリが閉じた分があれば戻す
    if (!alive || !saved || !Array.isArray(saved.images) || !saved.images.length || tray.images.length) return;
    const images = saved.images.filter((im) => im && im.blob);
    // 版0.1.20 までの撮りかけは「1人分の束」だったので、2枚目からは「前と同じ人」にしておく
    if (saved.v !== 2) images.forEach((im, i) => { im.sel = true; im.join = i > 0; });
    tray = { v: 2, startedAt: saved.startedAt || null, images };
    renderTray();
    if (tray.images.length) toast(`撮りかけの名刺が${tray.images.length}枚あります`, 'info');
  });

  return () => {
    alive = false;
    abort.abort();
    closeZoom();
    stopEars();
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
