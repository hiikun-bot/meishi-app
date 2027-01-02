// ログインの画面（新規登録・メールの確認・パスワードを忘れたとき）と、承認待ちの画面。

import * as db from './db.js';
import { html, raw, setHtml, $, busy, store } from './util.js';
import { PASSKEY_HINT_KEY } from './ui-settings.js';

// 指紋の絵（パスキーのボタン用）
export const PASSKEY_ICON = raw('<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/><path d="M14 13.12c0 2.38 0 6.38-1 8.88"/><path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .13-5.35 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/><path d="M8.65 22c.21-.66.45-1.32.57-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/></svg>');

// 登録の途中（メールの数字待ち）で画面を閉じても、戻ってきたら続きから入れられるように覚えておく
const PENDING_KEY = 'meishi.pendingConfirm';
// パスワードの決め直しの途中（メールの数字・リンク待ち）も、同じように覚えておく
// （メールを見にほかのアプリへ行って戻ると、画面が開き直されることがあるため）
const RESET_KEY = 'meishi.pendingReset';
const PENDING_MS = 60 * 60 * 1000; // 数字が使えるのは1時間
function loadPending(key = PENDING_KEY) {
  try {
    const p = JSON.parse(localStorage.getItem(key) || 'null');
    return p && p.email && Date.now() - p.at < PENDING_MS ? p.email : null;
  } catch (e) {
    return null;
  }
}
function savePending(email, key = PENDING_KEY) {
  try {
    if (email) localStorage.setItem(key, JSON.stringify({ email, at: Date.now() }));
    else localStorage.removeItem(key);
  } catch (e) { /* 覚えられなくても先へ進める */ }
}

// 「新しいパスワードを決める」途中のしるし。
// メールの数字かリンクで本人を確かめると、その時点でログイン状態になる。決め終わる前に画面を開き直しても、
// 続きから（新しいパスワードを決める画面から）始められるように覚えておく。
const RECOVERY_KEY = 'meishi.recovery';
export function recoveryPending() {
  try {
    const at = Number(localStorage.getItem(RECOVERY_KEY) || 0);
    return at > 0 && Date.now() - at < PENDING_MS;
  } catch (e) {
    return false;
  }
}
export function markRecovery(on) {
  try {
    if (on) localStorage.setItem(RECOVERY_KEY, String(Date.now()));
    else localStorage.removeItem(RECOVERY_KEY);
  } catch (e) { /* 覚えられなくても先へ進める */ }
}

/** 入れてもらった数字を、半角の数字だけにする（全角で入れても通す） */
const digitsOf = (v) => String(v || '').replace(/[^0-9０-９]/g, '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));

// 開いたときに、タップなしで顔・指紋の確認を出す（2026-12-29 さとるさん「Face ID を自動で走らせるように」）。
// 出すのは、この端末で前にパスキーを登録したか、パスキーでログインしたことがあるときだけ。
// アプリを開くごとに1回だけ（iPhone は、押さずに出せるのが1回まで）。ログアウトを押した直後は出さない。
let autoFace = true;
export function stopAutoFace() { autoFace = false; }

export function mountLogin(root, ctx) {
  let pendingEmail = loadPending();
  let resetEmail = loadPending(RESET_KEY);
  // login | signup | code（登録の確認）| forgot（パスワードを忘れたとき）| resetcode（決め直しのメール待ち）
  let mode = pendingEmail ? 'code' : (resetEmail ? 'resetcode' : 'login');

  // ── メールに届いた数字を入れる画面 ──
  function renderCode(message = null, messageKind = 'error') {
    setHtml(root, html`
      <div class="login">
        <h1 class="login-title">ご縁帳</h1>
        <form class="panel login-form" novalidate>
          <h2>メールの確認</h2>
          <p class="msg msg-info">${pendingEmail} に、確認用の数字をメールで送りました。届いた数字を下に入れてください</p>
          ${message ? html`<p class="msg msg-${messageKind}" role="alert">${message}</p>` : ''}
          <label class="lbl" for="login-code">メールに届いた数字（6けた）</label>
          <input class="input" id="login-code" name="code" type="text" inputmode="numeric" pattern="[0-9]*"
                 autocomplete="one-time-code" maxlength="10" required>
          <button type="submit" class="btn btn-big btn-primary">確認して始める</button>
        </form>
        <button type="button" class="btn btn-text" data-act="resend">メールが届かないとき（もう一度送る）</button>
        <button type="button" class="btn btn-text" data-act="back">ログインの画面に戻る</button>
      </div>`);

    const form = $('form', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = digitsOf(form.code.value);
      if (code.length < 6) {
        renderCode('メールに届いた数字を、そのまま入れてください');
        return;
      }
      const done = busy($('button[type="submit"]', form), '確認中…');
      try {
        await db.verifySignupCode(pendingEmail, code);
        savePending(null);
        // 成功すると、ログイン状態の変化を app.js が受け取って画面を切り替える
      } catch (err) {
        done();
        renderCode(err.message);
      }
    });
    $('[data-act="resend"]', root).addEventListener('click', async (e) => {
      const done = busy(e.currentTarget, '送っています…');
      try {
        await db.resendSignupCode(pendingEmail);
        savePending(pendingEmail);
        renderCode('もう一度メールを送りました。新しく届いた数字を入れてください', 'ok');
      } catch (err) {
        done();
        renderCode(err.message);
      }
    });
    $('[data-act="back"]', root).addEventListener('click', () => {
      const email = pendingEmail;
      savePending(null);
      pendingEmail = null;
      mode = 'login';
      render(null, 'error', email);
    });
    $('#login-code', root).focus();
  }

  function toCode(email, message = null, kind = 'error') {
    pendingEmail = email;
    savePending(email);
    mode = 'code';
    renderCode(message, kind);
  }

  function backToLogin(email = '') {
    savePending(null, RESET_KEY);
    resetEmail = null;
    mode = 'login';
    render(null, 'error', email);
  }

  // ── パスワードを忘れたとき（メールアドレスを入れる画面） ──
  function renderForgot(message = null, messageKind = 'error', email = '') {
    setHtml(root, html`
      <div class="login">
        <h1 class="login-title">ご縁帳</h1>
        <form class="panel login-form" novalidate>
          <h2>パスワードを忘れたとき</h2>
          <p class="msg msg-info">登録したメールアドレスに、パスワードを決め直すためのメールを送ります</p>
          ${message ? html`<p class="msg msg-${messageKind}" role="alert">${message}</p>` : ''}
          <label class="lbl" for="reset-email">メールアドレス</label>
          <input class="input" id="reset-email" name="email" type="email" inputmode="email" autocomplete="username"
                 autocapitalize="off" autocorrect="off" spellcheck="false" required value="${email}">
          <button type="submit" class="btn btn-big btn-primary">メールを送る</button>
        </form>
        <button type="button" class="btn btn-text" data-act="back">ログインの画面に戻る</button>
      </div>`);

    const form = $('form', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const emailValue = form.email.value.trim();
      if (!emailValue) {
        renderForgot('メールアドレスを入れてください', 'error', emailValue);
        return;
      }
      const done = busy($('button[type="submit"]', form), '送っています…');
      try {
        await db.sendPasswordReset(emailValue);
        resetEmail = emailValue;
        savePending(emailValue, RESET_KEY);
        mode = 'resetcode';
        renderResetCode();
      } catch (err) {
        done();
        renderForgot(err.message, 'error', emailValue);
      }
    });
    $('[data-act="back"]', root).addEventListener('click', () => backToLogin(form.email.value.trim()));
    $('#reset-email', root).focus();
  }

  // ── パスワードを忘れたとき（メールを送ったあとの画面。数字を入れるか、メールのリンクを押してもらう） ──
  function renderResetCode(message = null, messageKind = 'error') {
    setHtml(root, html`
      <div class="login">
        <h1 class="login-title">ご縁帳</h1>
        <form class="panel login-form" novalidate>
          <h2>メールを確かめてください</h2>
          <p class="msg msg-info">${resetEmail} が登録されていれば、パスワードを決め直すためのメールが届きます</p>
          <p class="note">メールに数字が書いてあれば、下に入れてください。数字が無いときは、メールの中のリンクを押すと、新しいパスワードを決める画面が開きます。</p>
          ${message ? html`<p class="msg msg-${messageKind}" role="alert">${message}</p>` : ''}
          <label class="lbl" for="reset-code">メールに届いた数字</label>
          <input class="input" id="reset-code" name="code" type="text" inputmode="numeric" pattern="[0-9]*"
                 autocomplete="one-time-code" maxlength="10">
          <button type="submit" class="btn btn-big btn-primary">数字を確かめる</button>
        </form>
        <button type="button" class="btn btn-text" data-act="resend">メールが届かないとき（もう一度送る）</button>
        <button type="button" class="btn btn-text" data-act="back">ログインの画面に戻る</button>
      </div>`);

    const form = $('form', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = digitsOf(form.code.value);
      if (code.length < 6) {
        renderResetCode('メールに届いた数字を、そのまま入れてください');
        return;
      }
      const done = busy($('button[type="submit"]', form), '確認中…');
      try {
        await db.verifyResetCode(resetEmail, code);
        savePending(null, RESET_KEY);
        // 成功すると「決め直しに入った」の合図を app.js が受け取り、新しいパスワードを決める画面に切り替える
      } catch (err) {
        done();
        renderResetCode(err.message);
      }
    });
    $('[data-act="resend"]', root).addEventListener('click', async (e) => {
      const done = busy(e.currentTarget, '送っています…');
      try {
        await db.sendPasswordReset(resetEmail);
        savePending(resetEmail, RESET_KEY);
        renderResetCode('もう一度メールを送りました。新しく届いたメールを見てください', 'ok');
      } catch (err) {
        done();
        renderResetCode(err.message);
      }
    });
    $('[data-act="back"]', root).addEventListener('click', () => backToLogin(resetEmail || ''));
  }

  // ── ログイン／新規登録の画面 ──
  function render(message = null, messageKind = 'error', email = '') {
    if (mode === 'code') { renderCode(message, messageKind); return; }
    if (mode === 'forgot') { renderForgot(message, messageKind, email); return; }
    if (mode === 'resetcode') { renderResetCode(message, messageKind); return; }
    const isLogin = mode === 'login';
    setHtml(root, html`
      <div class="login">
        <h1 class="login-title">ご縁帳</h1>
        <form class="panel login-form" novalidate>
          <h2>${isLogin ? 'ログイン' : '新規登録'}</h2>
          ${message ? html`<p class="msg msg-${messageKind}" role="alert">${message}</p>` : ''}
          ${isLogin ? html`
            <div class="pk-login" hidden>
              <button type="button" class="btn btn-big btn-passkey" data-act="passkey">${PASSKEY_ICON}<span>パスキーでログイン</span></button>
              ${store.get(PASSKEY_HINT_KEY, '') === 'done' ? '' : html`
                <p class="note pk-first">顔や指紋で開くには、最初に1回だけ登録が必要です。まだの方は、下のメールアドレスとパスワードでログインして、「設定」で登録してください。</p>`}
              <p class="login-or"><span>または</span></p>
            </div>` : ''}
          <label class="lbl" for="login-email">メールアドレス</label>
          <input class="input" id="login-email" name="email" type="email" inputmode="email" autocomplete="username"
                 autocapitalize="off" autocorrect="off" spellcheck="false" required value="${email}">
          <label class="lbl" for="login-pass">パスワード${isLogin ? '' : '（6文字以上）'}</label>
          <input class="input" id="login-pass" name="password" type="password"
                 autocomplete="${isLogin ? 'current-password' : 'new-password'}" required minlength="6">
          <button type="submit" class="btn btn-big btn-primary">${isLogin ? 'ログイン' : '登録する'}</button>
        </form>
        ${isLogin ? html`<button type="button" class="btn btn-text" data-act="forgot">パスワードを忘れたとき</button>` : ''}
        <button type="button" class="btn btn-text" data-act="switch">
          ${isLogin ? 'はじめての方はこちら（新規登録）' : '登録ずみの方はこちら（ログイン）'}
        </button>
      </div>`);

    const form = $('form', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const emailValue = form.email.value.trim();
      const password = form.password.value;
      if (!emailValue || !password) {
        render('メールアドレスとパスワードを入れてください', 'error', emailValue);
        return;
      }
      const done = busy($('button[type="submit"]', form), isLogin ? 'ログイン中…' : '登録中…');
      try {
        if (isLogin) {
          await db.signIn(emailValue, password);
          savePending(null);
          savePending(null, RESET_KEY);
          // 成功すると、ログイン状態の変化を app.js が受け取って画面を切り替える
        } else {
          const res = await db.signUp(emailValue, password);
          // 登録できたら、メールに届く数字を入れる画面へ（入れ終わると、そのまま中に入れる）
          if (res.needsConfirm) toCode(emailValue);
        }
      } catch (err) {
        done();
        // 登録はしたが、メールの確認がまだの人 → 数字を入れる画面へ案内する
        if (isLogin && (err.code === 'email_not_confirmed' || /確認がまだ/.test(err.message))) {
          toCode(emailValue, 'メールの確認がまだ終わっていません。届いている数字を入れるか、下の「もう一度送る」を押してください');
          return;
        }
        render(err.message, 'error', emailValue);
      }
    });
    $('[data-act="switch"]', root).addEventListener('click', () => {
      mode = isLogin ? 'signup' : 'login';
      render(null, 'error', form.email.value.trim());
    });
    const forgotBtn = $('[data-act="forgot"]', root);
    if (forgotBtn) {
      forgotBtn.addEventListener('click', () => {
        mode = 'forgot';
        render(null, 'error', form.email.value.trim());
      });
    }

    // パスキー（顔・指紋）でのログイン。使えると分かってからボタンを出す
    const pkBox = $('.pk-login', root);
    if (pkBox) {
      const pkBtn = $('[data-act="passkey"]', pkBox);
      db.passkeyEnabled().then((on) => {
        if (!on || !pkBox.isConnected) return;
        pkBox.hidden = false;
        autoLogin();
      }).catch(() => {});
      const autoLogin = async () => {
        if (!autoFace || store.get(PASSKEY_HINT_KEY, '') !== 'done') return;
        if (document.hidden) await new Promise((r) => document.addEventListener('visibilitychange', r, { once: true }));
        if (!autoFace || !pkBtn.isConnected || pkBtn.disabled) return;
        autoFace = false;
        const label = $('span', pkBtn).textContent;
        pkBtn.disabled = true;
        $('span', pkBtn).textContent = '確認中…';
        try {
          await db.signInWithPasskey();
          savePending(null);
        } catch (err) {
          // やめた・自動では出せなかったときは、ボタンとパスワードを残すだけ（入れかけの文字を消さない）
          if (/^webauthn_(verification_failed|credential_not_found)$/.test(err.code || '')) {
            store.set(PASSKEY_HINT_KEY, 'later'); // もう使えないパスキー。次からは自動で出さない
            if (pkBtn.isConnected && !form.email.value && !form.password.value) { render(err.message, 'error'); return; }
          }
          pkBtn.disabled = false;
          $('span', pkBtn).textContent = label;
        }
      };
      pkBtn.addEventListener('click', async () => {
        if (pkBtn.disabled) return;
        autoFace = false;
        pkBtn.disabled = true;
        $('span', pkBtn).textContent = '確認中…';
        try {
          await db.signInWithPasskey();
          savePending(null);
          store.set(PASSKEY_HINT_KEY, 'done'); // この端末にパスキーがあると分かったので、登録の案内はもう出さない
          // 成功すると、ログイン状態の変化を app.js が受け取って画面を切り替える
        } catch (err) {
          const emailValue = form.email.value.trim();
          if (err.code === 'passkey_cancelled') {
            render('パスキーでのログインを取りやめました。まだ登録していないときは、メールアドレスとパスワードでログインしてから、「設定」で登録してください（次から顔や指紋で開けます）', 'info', emailValue);
          } else {
            render(err.message, 'error', emailValue);
          }
        }
      });
    }
  }

  render(ctx && ctx.takeNotice ? ctx.takeNotice() : null);
  return () => {};
}

/**
 * 新しいパスワードを決める画面。
 * メールの数字かリンクで本人を確かめた直後（ログイン状態）に、決め終わるまで、これだけを出す。
 */
export function mountNewPassword(root, ctx) {
  const email = (ctx.user && ctx.user.email) || '';
  // ホーム画面に置いたアプリとして開いているか（メールのリンクは、ふつう Safari のほうで開く）
  const standalone = navigator.standalone === true
    || (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);

  function renderDone() {
    setHtml(root, html`
      <div class="login">
        <div class="panel pending">
          <h1>パスワードを変えました</h1>
          <p class="msg msg-ok">次からは、新しいパスワードでログインしてください</p>
          ${standalone ? '' : html`<p class="note">ホーム画面に置いたアプリを使っているときは、そちらを開いて、新しいパスワードでログインしてください。</p>`}
          <button type="button" class="btn btn-big btn-primary" data-act="go">このままアプリを始める</button>
        </div>
      </div>`);
    $('[data-act="go"]', root).addEventListener('click', () => ctx.recoveryDone());
  }

  function render(message = null) {
    setHtml(root, html`
      <div class="login">
        <h1 class="login-title">ご縁帳</h1>
        <form class="panel login-form" novalidate>
          <h2>新しいパスワードを決める</h2>
          ${message ? html`<p class="msg msg-error" role="alert">${message}</p>` : ''}
          <label class="lbl" for="new-email">メールアドレス</label>
          <input class="input" id="new-email" name="username" type="email" autocomplete="username" value="${email}" readonly>
          <label class="lbl" for="new-pass">新しいパスワード（6文字以上）</label>
          <input class="input" id="new-pass" name="password" type="password" autocomplete="new-password" required minlength="6">
          <label class="lbl" for="new-pass2">もう一度（確認のため）</label>
          <input class="input" id="new-pass2" name="password2" type="password" autocomplete="new-password" required minlength="6">
          <button type="submit" class="btn btn-big btn-primary">このパスワードに変える</button>
        </form>
        <button type="button" class="btn btn-text" data-act="logout">やめる（ログアウトする）</button>
      </div>`);

    const form = $('form', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const password = form.password.value;
      if (password.length < 6) {
        render('パスワードは6文字以上にしてください');
        return;
      }
      if (password !== form.password2.value) {
        render('2つのパスワードが違います。同じものを入れてください');
        return;
      }
      const done = busy($('button[type="submit"]', form), '変えています…');
      try {
        await db.setNewPassword(password);
        markRecovery(false);
        savePending(null, RESET_KEY);
        renderDone();
      } catch (err) {
        done();
        render(err.message);
      }
    });
    $('[data-act="logout"]', root).addEventListener('click', () => {
      markRecovery(false);
      ctx.logout();
    });
    $('#new-pass', root).focus();
  }

  render();
  return () => {};
}

/** 承認待ち（利用者として認められるまで、これだけを出す） */
export function mountPending(root, ctx) {
  setHtml(root, html`
    <div class="login">
      <div class="panel pending">
        <h1>利用の承認待ちです</h1>
        <button type="button" class="btn btn-big" data-act="logout">ログアウト</button>
      </div>
    </div>`);
  $('[data-act="logout"]', root).addEventListener('click', () => ctx.logout());
  return () => {};
}

/** 役割を確かめられなかったとき（電波が悪いなど） */
export function mountProfileError(root, ctx, message) {
  setHtml(root, html`
    <div class="login">
      <div class="panel pending">
        <h1>読み込めませんでした</h1>
        <p class="msg msg-error">${message}</p>
        <button type="button" class="btn btn-big btn-primary" data-act="retry">もう一度試す</button>
        <button type="button" class="btn btn-big" data-act="logout">ログアウト</button>
      </div>
    </div>`);
  $('[data-act="retry"]', root).addEventListener('click', () => ctx.recheck());
  $('[data-act="logout"]', root).addEventListener('click', () => ctx.logout());
  return () => {};
}
