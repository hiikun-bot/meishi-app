// カメラの持ち主。「撮る」画面の外で、1回の起動に1つだけ持つ。
//
// なぜ:
//   iPhone のホーム画面に置いたアプリは、カメラの許可を、アプリを閉じたあとまで覚えない（iPhone の決まり。アプリからは変えられない）。
//   そのうえ、カメラを開く（getUserMedia を呼ぶ）たびに「カメラへのアクセスを求めています」と聞いてくることがある。
//   画面を離れるたび・ほかのアプリへ切り替えるたびにカメラを止めて開き直すと、そのたびに聞かれてしまう。
//   そこで iPhone / iPad では、開くのは原則1回だけにして、使っていない間は止めずに「休ませる」。
//
// 休ませる = 映像の流れ（トラック）を無効にする（enabled = false）。開き直さないので、聞かれない。
//   iPhone（WebKit）は、無効の間は撮影そのものを止める（画面の上の緑の点も消える）はず。※実際の iPhone では未確認
//
// iPhone / iPad 以外（Android の Chrome・パソコン）は、許可を覚えてくれるので、これまでどおり毎回きちんと止める
//   （無効にしてもカメラが動いたままになる端末があり、「カメラを使用中」の表示が残るため）。

const CONSTRAINTS = {
  audio: false,
  video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
};
// 休ませたあと、映像が流れ始めるのを待つ長さ。これを過ぎても流れなければ、開き直す
const WAKE_WAIT_MS = 2500;

let stream = null;   // 開いているカメラ
let pending = null;  // 開いている途中（同時に2回開かない）
let wanted = false;  // いま、どこかの画面がカメラを使いたがっているか
let opens = 0;       // この起動で、カメラを開いた回数（設定の画面に出す。1 のままなら、聞かれるのは起動ごとに1回）

/** その場で映せるカメラがあるか（https でない・古いブラウザでは無い） */
export function cameraSupported() {
  return !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
}

/** 開いたものを休ませて使い回す端末か（iPhone / iPad。iPad は Mac と名乗ることがあるので、指でさわれるかも見る） */
export function keepsCameraOpen() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
}

const videoTrack = (s) => (s ? s.getVideoTracks()[0] || null : null);
const isLive = (s) => { const t = videoTrack(s); return !!t && t.readyState === 'live'; };

function setEnabled(s, on) {
  if (!s) return;
  s.getVideoTracks().forEach((t) => { t.enabled = on; });
}

function stopStream(s) {
  if (!s) return;
  try { s.getTracks().forEach((t) => t.stop()); } catch (e) { /* もう止まっている */ }
}

/** 休ませていたカメラの映像が、また流れ始めるのを少し待つ。流れていれば true */
function wake(s) {
  const t = videoTrack(s);
  if (!t || t.readyState !== 'live') return Promise.resolve(false);
  if (!t.muted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok) => { clearTimeout(timer); t.removeEventListener('unmute', onUnmute); t.removeEventListener('ended', onEnded); resolve(ok); };
    const onUnmute = () => done(true);
    const onEnded = () => done(false);
    const timer = setTimeout(() => done(t.readyState === 'live' && !t.muted), WAKE_WAIT_MS);
    t.addEventListener('unmute', onUnmute);
    t.addEventListener('ended', onEnded);
  });
}

async function openNew() {
  opens += 1;
  const s = await navigator.mediaDevices.getUserMedia(CONSTRAINTS);
  stream = s;
  // 開いている間に画面を離れていたら、すぐ休ませる（または止める）
  if (!wanted) restCamera();
  return s;
}

/**
 * カメラを使う。もう開いていれば、それを起こして返す（開き直さない）。
 * 開いている途中に重ねて呼ばれても、開くのは1回だけ。
 */
export async function openCamera() {
  wanted = true;
  // 休ませていたら、まず起こす（下の「待つ」が、起きるのを待てるように）
  if (stream && isLive(stream)) setEnabled(stream, true);
  if (!pending) {
    pending = (async () => {
      if (stream && isLive(stream)) {
        if (await wake(stream)) return stream;
        // 待っている間に、使わなくなった（画面を離れた）。開き直さず、休ませたまま返す
        if (!wanted) return stream;
      }
      // 無い・切れている（iPhone が止めた）・起きない → 開き直す
      stopStream(stream);
      stream = null;
      return openNew();
    })().finally(() => { pending = null; });
  }
  const s = await pending;
  // 待っている間に「休ませる → また使う」と入れ替わっていることがあるので、いまの望みに合わせ直す
  if (wanted && s === stream && isLive(s)) setEnabled(s, true);
  return s;
}

/**
 * カメラを使い終わった（画面を離れた・アプリを裏に回した）。
 * iPhone / iPad では止めずに休ませる。ほかの端末では止める。
 */
export function restCamera() {
  wanted = false;
  if (!stream) return;
  if (keepsCameraOpen() && isLive(stream)) setEnabled(stream, false);
  else closeCamera();
}

/** カメラを本当に止める（ページが無くなるとき・ログアウトしたとき） */
export function closeCamera() {
  wanted = false;
  stopStream(stream);
  stream = null;
}

/** カメラを開いたまま持っているか（映している・休ませている・開いている途中） */
export function cameraLive() {
  return !!pending || isLive(stream);
}

/** この起動で、カメラを開いた回数 */
export function cameraOpenCount() {
  return opens;
}
