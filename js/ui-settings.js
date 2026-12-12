// 設定。お礼メールに使う文（差出人・自己紹介・結び・署名など）と、ログアウト。
// 文はサーバーの settings.data に入れる。空欄のままなら、サーバー側の「いつもの文」が使われる。

import * as db from './db.js';
import { APP_VERSION } from '../config.js';
import { cameraOpenCount } from './camera.js';
import { html, setHtml, elFrom, $, toast, busy, confirmDialog, store, fmtShortJST } from './util.js';

/** ホームの「パスキーを登録しませんか」の案内を、もう出さない印（'done'＝登録ずみ／'later'＝あとで） */
export const PASSKEY_HINT_KEY = 'meishi.passkeyHint';

/**
 * 設定の項目。key は settings.data の中の名前。
 * hint は「空欄のときにサーバーが使う文」で、入力欄に薄く見せる。
 */
export const SETTING_FIELDS = [
  { key: 'sender_org', label: '差出人の会社名', rows: 0, hint: '株式会社HARUKA FILM' },
  { key: 'sender_name', label: '差出人の名前', rows: 0, hint: '髙橋さとる' },
  { key: 'subject', label: 'メールの件名', rows: 0, hint: '名刺交換のお礼（株式会社HARUKA FILM 髙橋）' },
  { key: 'intro', label: '自己紹介の文', rows: 4, hint: '私は、企業のショート動画の制作と、AIを使った業務の効率化をお手伝いしています。' },
  { key: 'closing', label: '結びの文', rows: 2, hint: '今後とも、よろしくお願いいたします。' },
  { key: 'signature', label: '署名', rows: 6, hint: '（空欄のときは、氏名・会社と肩書・メール・電話・Web の5行が入ります）' },
  { key: 'opt_out', label: '連絡が不要な方への一文', rows: 3, hint: '※今後このようなご連絡が不要でしたら、お手数ですがこのメールにご返信ください。' },
];

export function mountSettings(root, ctx) {
  let alive = true;

  setHtml(root, html`
    <div class="page settings">
      <h1 class="page-title">設定</h1>
      <section class="panel" id="set-form">
        <h2>お礼メールに使う文</h2>
        <p class="note">空欄のままにすると、薄い字で見えている「いつもの文」が使われます。次に読み取る名刺の下書きから反映されます。</p>
        <div id="set-msg"></div>
        ${SETTING_FIELDS.map((f) => html`
          <label class="lbl" for="set-${f.key}">${f.label}</label>
          ${f.rows
            ? html`<textarea class="input" id="set-${f.key}" name="${f.key}" rows="${f.rows}" placeholder="${f.hint}" disabled></textarea>`
            : html`<input class="input" id="set-${f.key}" name="${f.key}" autocomplete="off" placeholder="${f.hint}" disabled>`}`)}
        <button type="button" class="btn btn-big btn-primary" data-act="save" disabled>保存</button>
      </section>
      <section class="panel">
        <h2>ログイン中のメールアドレス</h2>
        <p class="account-mail">${(ctx.user && ctx.user.email) || '（不明）'}</p>
        <button type="button" class="btn btn-big" data-act="logout">ログアウト</button>
      </section>
      <section class="panel" id="pk-panel" hidden>
        <h2>パスキー（顔・指紋でログイン）</h2>
        <p class="note">登録しておくと、次からはパスワードを入れずに、顔や指紋で開けます。</p>
        <div id="pk-msg"></div>
        <ul class="pk-list" id="pk-list"></ul>
        <button type="button" class="btn btn-big" data-act="pk-add">この端末のパスキーを登録する</button>
      </section>
      <section class="panel">
        <button type="button" class="btn" data-act="reload">アプリを読み込み直す</button>
        <p class="note version">ご縁帳 版 ${APP_VERSION}${db.isMock ? '・見本データで表示中' : ''}</p>
        <p class="note version" id="cam-opens">カメラを開いた回数（今回の起動）：${cameraOpenCount()}回</p>
      </section>
    </div>`);

  const page = $('.settings', root);
  const msg = $('#set-msg', root);
  const field = (key) => $(`[name="${key}"]`, page);

  async function load() {
    try {
      const data = await db.getSettings();
      if (!alive) return;
      for (const f of SETTING_FIELDS) {
        const el = field(f.key);
        el.value = typeof data[f.key] === 'string' ? data[f.key] : '';
        el.disabled = false;
      }
      $('[data-act="save"]', page).disabled = false;
      msg.innerHTML = '';
    } catch (e) {
      if (!alive) return;
      setHtml(msg, html`
        <p class="msg msg-error">設定を読み込めませんでした：${e.message}</p>
        <button type="button" class="btn" data-act="retry-load">もう一度読み込む</button>`);
    }
  }

  page.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'save') {
      const done = busy(btn, '保存中…');
      try {
        const patch = {};
        for (const f of SETTING_FIELDS) patch[f.key] = field(f.key).value.trim();
        await db.saveSettings(patch);
        toast('保存しました', 'ok');
      } catch (err) {
        toast('保存できませんでした：' + err.message, 'error');
      }
      done();
    } else if (act === 'retry-load') {
      load();
    } else if (act === 'logout') {
      const ok = await confirmDialog('ログアウトします。よろしいですか？（まだ送っていない名刺は、このスマホの中に残ります）', { okLabel: 'ログアウト' });
      if (ok) ctx.logout();
    } else if (act === 'reload') {
      location.reload();
    } else if (act === 'pk-add') {
      addPasskey(btn);
    } else if (act === 'pk-del') {
      const ok = await confirmDialog('このパスキーを消します。消したあとは、このパスキーではログインできなくなります。よろしいですか？', { okLabel: '消す', danger: true });
      if (!ok) return;
      btn.disabled = true;
      try {
        await db.deletePasskey(btn.dataset.id);
        toast('パスキーを消しました', 'ok');
      } catch (err) {
        toast('消せませんでした：' + err.message, 'error');
      }
      loadPasskeys();
    }
  });

  // ───────── パスキー ─────────

  const pkPanel = $('#pk-panel', root);
  const pkList = $('#pk-list', root);
  const pkMsg = $('#pk-msg', root);

  /** 鍵の保存先の名前を、日本語にして見せる（知らない名前はそのまま出す） */
  const pkName = (p) => {
    const n = (p && p.friendly_name) || '';
    if (/icloud/i.test(n)) return 'iCloud キーチェーン（iPhone・Mac）';
    if (/google password manager/i.test(n)) return 'Google パスワードマネージャー';
    if (/windows hello/i.test(n)) return 'Windows Hello';
    if (!n || /^passkey$/i.test(n)) return 'パスキー'; // 保存先が分からないときの名前
    return n;
  };

  async function loadPasskeys() {
    try {
      const on = await db.passkeyEnabled();
      if (!alive || !on) return;
      pkPanel.hidden = false;
      const items = await db.listPasskeys();
      if (!alive) return;
      pkMsg.innerHTML = '';
      setHtml(pkList, items.length
        ? html`${items.map((p) => html`
            <li>
              <div class="pk-item">
                <b>${pkName(p)}</b>
                <small>${fmtShortJST(p.created_at)} に登録${p.last_used_at ? `・最後に使ったのは ${fmtShortJST(p.last_used_at)}` : ''}</small>
              </div>
              <button type="button" class="btn btn-small btn-danger-outline" data-act="pk-del" data-id="${p.id}">消す</button>
            </li>`)}`
        : html`<li class="empty">まだ登録されていません</li>`);
      // 「この端末で登録ずみ」の印は、ここで登録できたときと、パスキーでログインできたときだけ付ける（一覧の件数では付けない）
      if (!items.length && store.get(PASSKEY_HINT_KEY, '') === 'done') store.set(PASSKEY_HINT_KEY, 'later'); // 全部消したら、ログイン画面の「最初に登録が必要」の説明を戻す
    } catch (e) {
      if (!alive) return;
      setHtml(pkMsg, html`<p class="msg msg-error">パスキーの一覧を読み込めませんでした：${e.message}</p>`);
    }
  }

  /** 登録の前の本人確認（パスワードをもう一度入れてもらう小さな窓）。確かめられたら true */
  function askPassword() {
    return new Promise((resolve) => {
      const ov = elFrom(html`
        <div class="modal-ov" role="dialog" aria-modal="true">
          <form class="modal" novalidate>
            <h2>本人確認</h2>
            <p class="modal-msg">パスキーを登録する前に、パスワードをもう一度入れてください。</p>
            <div class="pk-pass-msg"></div>
            <label class="lbl" for="pk-pass">パスワード</label>
            <input class="input" id="pk-pass" name="password" type="password" autocomplete="current-password" required>
            <div class="modal-btns">
              <button type="button" class="btn" data-act="cancel">やめる</button>
              <button type="submit" class="btn btn-primary">確認する</button>
            </div>
          </form>
        </div>`);
      const form = $('form', ov);
      const close = (v) => { ov.remove(); resolve(v); };
      ov.addEventListener('click', (e) => {
        if (e.target === ov || e.target.closest('[data-act="cancel"]')) close(false);
      });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const done = busy($('button[type="submit"]', form), '確認中…');
        try {
          await db.verifyPassword(form.password.value);
          close(true);
        } catch (err) {
          done();
          setHtml($('.pk-pass-msg', form), html`<p class="msg msg-error" role="alert">${err.message}</p>`);
        }
      });
      document.body.appendChild(ov);
      form.password.focus();
    });
  }

  async function addPasskey(btn) {
    pkMsg.innerHTML = '';
    let verified = false;
    try {
      verified = await db.recentlyVerified();
    } catch (e) { /* 確かめられなければ、パスワードを聞く */ }
    if (!verified) {
      if (!(await askPassword())) return;
      // 顔・指紋の確認は「ボタンを押した直後」でないと出せない端末があるので、もう一度押してもらう
      const go = await confirmDialog('本人確認ができました。続けて、この端末のパスキーを登録します。', { okLabel: '登録する' });
      if (!go || !alive) return;
    }
    const done = busy(btn, '登録中…');
    try {
      await db.registerPasskey();
      store.set(PASSKEY_HINT_KEY, 'done');
      toast('パスキーを登録しました。次からは、顔や指紋で開けます', 'ok');
      await loadPasskeys();
    } catch (err) {
      if (err.code === 'passkey_cancelled') toast('登録を取りやめました');
      else if (alive) setHtml(pkMsg, html`<p class="msg msg-error" role="alert">${err.message}</p>`);
    }
    done();
  }

  load();
  loadPasskeys();
  return () => { alive = false; };
}
