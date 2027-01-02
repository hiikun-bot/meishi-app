// どの画面からも使う小さな道具。
// このファイルの上半分（esc / html / 日付 / mailto / リンク / エラー文）は
// 画面（DOM）に触らないので、Node でもそのまま単体チェックできる。

// ───────── HTML の無害化（名刺の文字は信用しない） ─────────

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

/** 文字列を HTML に入れても安全な形にする */
export function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[&<>"'`]/g, (c) => ESC_MAP[c]);
}

class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

/** 「これは無害化ずみの HTML」と明示する（自分で書いた固定の HTML だけに使う） */
export const raw = (s) => new Raw(String(s));

function toHtml(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(toHtml).join('');
  if (v === false || v === null || v === undefined) return '';
  return esc(v);
}

/**
 * html`<p>${name}</p>` の形で使う。${} の中身は自動で無害化される。
 * 入れ子の html`` と raw() だけがそのまま通る。
 */
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += toHtml(vals[i]) + strings[i + 1];
  return new Raw(out);
}

// ───────── 日付（すべて日本時間） ─────────

const JST = 'Asia/Tokyo';

function partsJST(date) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: JST, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const o = {};
  for (const p of fmt.formatToParts(date)) o[p.type] = p.value;
  return o;
}

/** 日本時間の「今日」を YYYY-MM-DD で返す */
export function todayJST(now = new Date()) {
  const p = partsJST(now);
  return `${p.year}-${p.month}-${p.day}`;
}

/** 時刻つきの値（UTC で届く）を「2026年12月8日 15:22」の形に（日本時間） */
export function fmtDateTimeJST(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = partsJST(d);
  return `${p.year}年${Number(p.month)}月${Number(p.day)}日 ${p.hour}:${p.minute}`;
}

/** 時刻つきの値を「12月8日 15:22」の短い形に（日本時間） */
export function fmtShortJST(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = partsJST(d);
  return `${Number(p.month)}月${Number(p.day)}日 ${p.hour}:${p.minute}`;
}

/** 日付だけの値（YYYY-MM-DD）を「2026年12月8日」に。時差の計算はしない */
export function fmtDateOnly(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : '';
}

// ───────── メールアプリを開くリンク ─────────

/**
 * mailto: のリンクを作る。宛先・件名・本文は encodeURIComponent で安全にする。
 * 宛先の「@」と「,」だけは、メールアプリが宛先として読めるよう元の記号に戻す。
 * 改行はメールの決まりに合わせて CRLF にそろえる。
 */
export function buildMailto({ to = '', subject = '', body = '' } = {}) {
  const addr = encodeURIComponent(String(to || '').trim())
    .replace(/%40/gi, '@')
    .replace(/%2C/gi, ',');
  const crlf = (s) => String(s || '').replace(/\r\n|\r|\n/g, '\r\n');
  const q = [];
  if (subject) q.push('subject=' + encodeURIComponent(crlf(subject).replace(/\r\n/g, ' ')));
  if (body) q.push('body=' + encodeURIComponent(crlf(body)));
  return 'mailto:' + addr + (q.length ? '?' + q.join('&') : '');
}

/**
 * ブラウザの Gmail に渡せる住所の長さの上限（文字数）。
 * Gmail は、住所が 8,192 文字あたりをこえると「400」で断る（2026-12-29 に見本の文で確かめた。7,967 は通り、8,225 は断られた）。
 * 日本語は1文字が9文字ぶんになるので、本文がおよそ800字をこえると届かない。余裕を見て 7,000 にしておく。
 */
export const GMAIL_WEB_MAX = 7000;

/**
 * Gmail の「新しいメール」を、宛先・件名・本文が入った状態で開くリンクを作る。
 * 開くだけで、送らない（送るのは、Gmail の画面で本人が送信ボタンを押したとき）。
 * @param {'app'|'web'} kind  'app' = iPhone / iPad の Gmail アプリ ／ 'web' = ブラウザの Gmail（パソコン）
 * @returns {{href: string, bodyLeft: boolean}} bodyLeft が true のときは、長すぎて本文を入れていない（コピーして貼ってもらう）
 * 宛先・件名・本文はすべて encodeURIComponent にかける（宛先に「&cc=…」と書かれても、ほかの欄は足せない）。
 * 改行は LF にそろえる（Gmail は「%0A」を改行として読む）。
 */
export function buildGmail({ to = '', subject = '', body = '' } = {}, kind = 'web') {
  const lf = (s) => String(s || '').replace(/\r\n|\r/g, '\n');
  const addr = encodeURIComponent(String(to || '').trim());
  const subj = encodeURIComponent(lf(subject).replace(/\n/g, ' '));
  const text = encodeURIComponent(lf(body));
  if (kind === 'app') {
    const q = [];
    if (addr) q.push('to=' + addr);
    if (subj) q.push('subject=' + subj);
    if (text) q.push('body=' + text);
    return { href: 'googlegmail:///co' + (q.length ? '?' + q.join('&') : ''), bodyLeft: false };
  }
  const head = 'https://mail.google.com/mail/?view=cm&fs=1' + (addr ? '&to=' + addr : '') + (subj ? '&su=' + subj : '');
  const full = head + (text ? '&body=' + text : '');
  return full.length <= GMAIL_WEB_MAX ? { href: full, bodyLeft: false } : { href: head, bodyLeft: true };
}

/**
 * 「Gmail に入れた署名を使う」の設定を、settings.data から読む。
 * web = パソコン（ブラウザの Gmail）で開くとき／app = iPhone・iPad（Gmail アプリ）で開くとき、本文の文字の署名を外すか。
 * signature は、設定の「署名」（外すところを見つけるのに使う）。
 */
export function gmailSignPrefs(data) {
  const d = data || {};
  return { web: d.gmail_sign_web === true, app: d.gmail_sign_app === true, signature: typeof d.signature === 'string' ? d.signature : '' };
}
/** 上の設定の、この端末の控え（開いてすぐ使えるように。設定を読んだとき・変えたときに、gmailSignPrefs の形で書きかえる） */
export const GMAIL_SIGN_KEY = 'meishi.gmailSign';
/** 控えを読む（こわれていても、無くても、「使わない」として返す） */
export function cachedGmailSign(c) {
  const d = c || {};
  return { web: d.web === true, app: d.app === true, signature: typeof d.signature === 'string' ? d.signature : '' };
}

/** 署名を囲む線（「────」「-----」「=====」など、同じ記号だけが5つ以上ならんだ行） */
const SIGN_RULE = /^[─━‐\-—–―ー=＝_＿*＊]{5,}$/;
/** 線ではさんだ署名として見る、いちばん長い行数（これより長いかたまりは、署名とは見なさない） */
const SIGN_MAX_LINES = 14;

/**
 * 本文の最後に付いている「文字の署名」を外す。
 * Gmail に入れてある署名（顔写真や公式LINE のカード）を使うときに、署名が2つ並ばないようにするため。
 * ① 本文の終わりが、設定の署名（signature）と同じなら、そこを外す
 * ② ちがうときは、本文の終わりが「──── … ────」（線ではさんだかたまり）なら、そこを外す
 * どちらでもなければ、何も外さない（本文は一字も変えない）。署名だけの本文も、そのまま返す。
 * @param {string} body       下書きの本文
 * @param {string} signature  設定の「署名」（空なら ② だけで見る）
 */
export function stripSignature(body, signature = '') {
  const text = String(body || '').replace(/\r\n|\r/g, '\n');
  const end = text.replace(/\s+$/, '');
  const cut = (at) => {
    const head = end.slice(0, at);
    // 署名は、行の頭から始まっていること。前に本文が残ること
    if (at > 0 && !/\n[ \t\u3000]*$/.test(head)) return null;
    const kept = head.replace(/\s+$/, '');
    return kept ? kept : null;
  };
  const sig = String(signature || '').replace(/\r\n|\r/g, '\n').trim();
  if (sig && end.endsWith(sig)) {
    const kept = cut(end.length - sig.length);
    if (kept !== null) return kept;
  }
  const lines = end.split('\n');
  const last = lines.length - 1;
  if (last >= 2 && SIGN_RULE.test(lines[last].trim())) {
    for (let i = last - 1; i >= Math.max(0, last - SIGN_MAX_LINES); i--) {
      if (!SIGN_RULE.test(lines[i].trim())) continue;
      if (i === last - 1) break; // 線が2本つづくだけ（あいだが空）は、署名と見ない
      const kept = cut(lines.slice(0, i).join('\n').length + (i > 0 ? 1 : 0));
      if (kept !== null) return kept;
      break;
    }
  }
  return text;
}

// ───────── 連絡先 ─────────

export const CONTACT_KINDS = [
  ['tel', '電話'], ['email', 'メール'], ['web', 'Web'], ['line', 'LINE'],
  ['sns', 'SNS'], ['address', '住所'], ['other', 'その他'],
];

export function contactKindLabel(kind) {
  const hit = CONTACT_KINDS.find(([k]) => k === kind);
  return hit ? hit[1] : 'その他';
}

/**
 * 連絡先をタップで開けるリンクにする。開けない形なら null。
 * 作るのは tel: / mailto: / http(s): だけ（それ以外の種類のリンクは作らない）。
 */
export function contactHref(kind, value) {
  const v = String(value || '').normalize('NFKC').trim();
  if (!v) return null;
  if (kind === 'tel') {
    const d = v.replace(/[^\d+#*]/g, '');
    return d.length >= 3 ? 'tel:' + d : null;
  }
  if (kind === 'email') {
    return /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(v)
      ? 'mailto:' + encodeURIComponent(v).replace(/%40/gi, '@')
      : null;
  }
  if (kind === 'web' || kind === 'line' || kind === 'sns') {
    if (/^https?:\/\/[^\s<>"'`]+$/i.test(v)) return v;
    if (kind === 'web' && /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(\/[^\s<>"'`]*)?$/i.test(v)) return 'https://' + v;
    return null;
  }
  return null;
}

// ───────── エラーを日本語に ─────────

const ERROR_MAP = [
  [/invalid login credentials/i, 'メールアドレスかパスワードが違います'],
  [/email not confirmed/i, 'メールの確認がまだ終わっていません。メールに届いた数字を入れてください'],
  [/token has expired or is invalid|otp.*(expired|invalid)|invalid.*otp/i, '数字が違うか、期限が切れています。もう一度メールを送り直して、新しい数字を入れてください'],
  [/user already registered|already been registered/i, 'このメールアドレスはすでに登録されています。「ログイン」からお入りください'],
  [/password should be at least (\d+)/i, (m) => `パスワードは${m[1]}文字以上にしてください`],
  [/weak.?password|password is too weak|password should contain/i, 'パスワードが簡単すぎます。もう少し長く、複雑にしてください'],
  [/unable to validate email address|invalid format|email address .* is invalid/i, 'メールアドレスの形が正しくありません'],
  [/email address .*not authorized/i, 'このメールアドレスには、まだアプリからメールを送れない設定になっています。管理者に知らせてください'],
  [/new password should be different/i, '前と同じパスワードは使えません。別のパスワードにしてください'],
  [/you can only request this after (\d+) seconds/i, (m) => `続けて送れません。あと${m[1]}秒ほど待ってから、もう一度お試しください`],
  [/rate limit|too many requests/i, '短い時間に何度も試したため、いったん止められています。しばらく待ってからお試しください'],
  [/signups? (are )?not allowed|signup is disabled|signups disabled/i, '今は新しい登録を受け付けていません'],
  [/anonymous sign-?ins are disabled|missing email or phone/i, 'メールアドレスとパスワードを入れてください'],
  [/failed to fetch|load failed|networkerror|network request failed|fetch failed|internet connection|network connection was lost|timed? ?out/i,
    '通信できませんでした。電波の状態を確かめて、もう一度お試しください'],
  [/jwt expired|invalid jwt|refresh token|session (not found|missing|expired)|not authenticated/i, 'ログインの期限が切れました。もう一度ログインしてください'],
  [/row-level security|permission denied|not authorized|unauthorized/i, 'この操作をする権限がありません'],
  [/duplicate key|already exists/i, '同じ内容がすでに登録されています'],
  [/violates foreign key/i, '関係するデータが見つからないため、保存できませんでした'],
  [/payload too large|exceeded the maximum allowed size/i, '画像が大きすぎて送れませんでした'],
];

/** Supabase などのエラーを、できるだけ日本語の文にする。当てはまらなければ元の文を返す */
export function jaError(err) {
  const msg = typeof err === 'string' ? err : (err && (err.message || err.error_description || err.error)) || '';
  const text = String(msg || '').trim();
  if (!text) return 'うまくいきませんでした。もう一度お試しください';
  for (const [re, ja] of ERROR_MAP) {
    const m = re.exec(text);
    if (m) return typeof ja === 'function' ? ja(m) : ja;
  }
  return text;
}

/** 電波・回線が原因の失敗かどうか（あとで自動でやり直してよい失敗） */
export function isNetworkError(err) {
  if (err && err.isNetwork === true) return true;
  if (err && err.isNetwork === false) return false;
  const msg = String((err && err.message) || err || '');
  return /failed to fetch|load failed|networkerror|network request failed|fetch failed|internet connection|network connection was lost|timed? ?out|aborted/i.test(msg);
}

/** 画面に出す文つきのエラー。isNetwork で「回線が原因か」を持ち運ぶ */
export class AppError extends Error {
  constructor(message, { isNetwork = false, cause = null, code = null } = {}) {
    super(message);
    this.name = 'AppError';
    this.isNetwork = isNetwork;
    this.code = code;
    if (cause) this.cause = cause;
  }
}

/** 何枚目かの呼び名（1=表、2=裏、3枚目…） */
export function seqLabel(seq) {
  if (seq === 1) return '表';
  if (seq === 2) return '裏';
  return `${seq}枚目`;
}

/** ランダムな ID（uuid）。古い環境では自前で作る */
export function newId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ───────── ここから下は画面（DOM）用 ─────────

export const $ = (sel, root = document) => root.querySelector(sel);

/**
 * 「Gmail で開く」の開き先。'app' = iPhone / iPad（Gmail アプリ）・'web' = パソコン（ブラウザの Gmail）・
 * '' = Android など（「メールアプリで開く」に任せる。Android は、メールアプリが Gmail のことが多い）。
 * iPad は Mac と名乗ることがあるので、指でさわれるかも見る。
 */
export function gmailKind() {
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return '';
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1)) return 'app';
  return 'web';
}

export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** html`` の結果を要素に入れる */
export function setHtml(el, content) {
  el.innerHTML = content instanceof Raw ? content.s : esc(content);
  return el;
}

/** html`` から要素を1つ作る */
export function elFrom(content) {
  const t = document.createElement('template');
  t.innerHTML = (content instanceof Raw ? content.s : esc(content)).trim();
  return t.content.firstElementChild;
}

let toastTimer = null;
/** 画面の下に短いお知らせを出す。kind は 'ok' | 'error' | 'info' */
export function toast(message, kind = 'info', ms = 3200) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  root.innerHTML = '';
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = message;
  root.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.remove(); }, kind === 'error' ? Math.max(ms, 5000) : ms);
}

/**
 * 写真を、画面いっぱいに大きく見る窓。写真を押すと、さらに大きくなる（指で動かせる）。もう一度押すと戻る。
 * 戻り値の関数を呼ぶと閉じる（画面を切り替えるときなどに使う）。
 */
export function openLightbox(url, caption = '') {
  const ov = elFrom(html`
    <div class="lightbox" role="dialog" aria-modal="true" aria-label="${caption}">
      <div class="lightbox-scroll"><img src="${url}" alt="${caption}"></div>
      <button type="button" class="lightbox-close" aria-label="閉じる">閉じる</button>
    </div>`);
  const img = ov.querySelector('img');
  const box = ov.querySelector('.lightbox-scroll');
  const opener = document.activeElement;
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => {
    if (!ov.isConnected) return;
    ov.remove();
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', close);
    document.documentElement.classList.remove('no-scroll');
    if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
  };
  img.addEventListener('click', (e) => {
    // 押した場所を中心に大きくする
    const r = img.getBoundingClientRect();
    const fx = r.width ? (e.clientX - r.left) / r.width : 0.5;
    const fy = r.height ? (e.clientY - r.top) / r.height : 0.5;
    const on = img.classList.toggle('zoom');
    if (on) {
      box.scrollLeft = Math.max(0, img.offsetWidth * fx - box.clientWidth / 2);
      box.scrollTop = Math.max(0, img.offsetHeight * fy - box.clientHeight / 2);
    }
  });
  ov.addEventListener('click', (e) => {
    if (e.target.closest('.lightbox-close') || e.target === ov || e.target === box) close();
  });
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', close); // 画面が切り替わったら（戻る操作など）、窓を残さない
  document.documentElement.classList.add('no-scroll');
  document.body.appendChild(ov);
  ov.querySelector('.lightbox-close').focus({ preventScroll: true });
  return close;
}

/** 「はい／やめる」を聞く小さな窓。はい=true */
export function confirmDialog(message, { okLabel = 'はい', cancelLabel = 'やめる', danger = false } = {}) {
  return new Promise((resolve) => {
    const ov = elFrom(html`
      <div class="modal-ov" role="dialog" aria-modal="true">
        <div class="modal">
          <p class="modal-msg">${message}</p>
          <div class="modal-btns">
            <button type="button" class="btn" data-act="cancel">${cancelLabel}</button>
            <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="ok">${okLabel}</button>
          </div>
        </div>
      </div>`);
    const close = (v) => { ov.remove(); resolve(v); };
    ov.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]');
      if (act) close(act.dataset.act === 'ok');
      else if (e.target === ov) close(false);
    });
    document.body.appendChild(ov);
  });
}

/** ボタンを「処理中」にして二度押しを防ぐ。戻り値の関数で元に戻す */
export function busy(btn, label) {
  if (!btn) return () => {};
  const old = btn.textContent;
  btn.disabled = true;
  if (label) btn.textContent = label;
  return () => { btn.disabled = false; btn.textContent = old; };
}

/** localStorage を安全に読む・書く（使えない環境でも落ちない） */
export const store = {
  get(key, fallback = null) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 保存できなくても続ける */ }
  },
  del(key) {
    try { localStorage.removeItem(key); } catch { /* 同上 */ }
  },
};
