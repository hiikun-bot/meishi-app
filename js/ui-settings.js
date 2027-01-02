// 設定。お礼メールに使う文（差出人・自己紹介・結び・署名など）、Google カレンダーをつなぐ欄、ログアウト。
// 文はサーバーの settings.data に入れる。空欄のままなら、サーバー側の「いつもの文」が使われる。

import * as db from './db.js';
import { APP_VERSION } from '../config.js';
import { cleanMapUrl, syncMapUrl } from './ui-map.js';
import { cameraOpenCount } from './camera.js';
import { getSendLog } from './queue.js';
import { html, setHtml, elFrom, $, toast, busy, confirmDialog, store, fmtShortJST, gmailSignPrefs, GMAIL_SIGN_KEY } from './util.js';

/** ホームの「パスキーを登録しませんか」の案内を、もう出さない印（'done'＝登録ずみ／'later'＝あとで） */
export const PASSKEY_HINT_KEY = 'meishi.passkeyHint';

/**
 * 設定の項目。key は settings.data の中の名前。
 * hint は「空欄のときにサーバーが使う文」で、入力欄に薄く見せる。
 */
export const SETTING_FIELDS = [
  { key: 'sender_org', label: '差出人の会社名', rows: 0, hint: '株式会社HARUKA FILM' },
  { key: 'sender_name', label: '差出人の名前', rows: 0, hint: '髙橋 聖' },
  { key: 'subject', label: 'メールの件名', rows: 0, hint: '名刺交換のお礼（株式会社HARUKA FILM 髙橋）' },
  { key: 'intro', label: '自社の紹介の文', rows: 4, hint: '弊社では、企業向けの動画制作やSNS運用の支援、AIを活用した業務効率化のお手伝いをしています。' },
  { key: 'invite', label: '相手への関心と、お誘いの文', rows: 7, hint: 'お仕事のことも、ぜひ詳しくお聞かせください。\n何かお力になれることがあれば幸いです。\n\nせっかくいただいたご縁ですので、一度ゆっくり情報交換ができたらと思っています。\nご都合のよい日時を、下記からお選びいただけます。' },
  { key: 'links', label: '日程調整とホームページのリンク（締めのあいさつの前に入る）', rows: 6, hint: '▼日程調整\nhttps://time.harukafilm.com/p/soudan\n\n▼弊社ホームページ\nhttps://harukafilm.com' },
  { key: 'closing', label: '締めのあいさつ', rows: 2, hint: 'またお話しできる日を楽しみにしています。' },
  { key: 'signature', label: '署名', rows: 7, hint: '──────────────\n株式会社HARUKA FILM\n代表　髙橋 聖（たかはし さとる）\n\nメール：takahashi@harukafilm.com\n電話：080-3105-8819\n──────────────' },
];

/**
 * 「Gmail に入れた署名を使う」のチェック欄。key は settings.data の中の名前（true / false で入れる）。
 * チェックを入れた端末では、「Gmail で開く」の本文から、文字の署名を外して渡す（Gmail の署名と2つ並ばないように）。
 */
export const GMAIL_SIGN_FIELDS = [
  { key: 'gmail_sign_web', label: 'パソコンの Gmail で開くとき' },
  { key: 'gmail_sign_app', label: 'iPhone・iPad の Gmail で開くとき' },
];

/**
 * サーバーへ保存した記録（直近8回）。うまく保存できないときに、この画面の写真を送ってもらえば、どこで止まったかが分かる。
 * 名刺の中身は出ない（出るのは、時刻・どの手順か・エラーの言葉だけ）。
 */
function sendLogHtml() {
  const rows = getSendLog().slice(-8).reverse();
  if (!rows.length) return '';
  return html`
    <div class="send-log" id="send-log">
      <p class="note version">サーバーへ保存した記録（新しい順・うまく保存できないときは、この画面の写真を送ってください）</p>
      <ul>${rows.map((r) => html`<li class="${r.ok ? 'ok' : 'ng'}">${fmtShortJST(new Date(r.at).toISOString())} ${r.ok ? '○' : '×'} ${r.step}${r.detail ? `：${r.detail}` : ''}</li>`)}</ul>
    </div>`;
}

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
      <section class="panel" id="gsign-panel">
        <h2>Gmail に入れた署名を使う</h2>
        <p class="note">Gmail に、顔写真や公式LINE の入った署名を登録してあるときに使います。チェックを入れると、「Gmail で開く」の本文から、上の「署名」を外して渡します（署名が2つ並ばないように）。下書きそのものと、「ほかのメールアプリで開く」は変わりません。</p>
        <div id="gsign-msg"></div>
        ${GMAIL_SIGN_FIELDS.map((f) => html`
          <label class="check-row" for="set-${f.key}"><input type="checkbox" id="set-${f.key}" name="${f.key}" disabled><span>${f.label}</span></label>`)}
        <p class="note">パソコンの Gmail は、開いたあとに、ペンのマーク（署名を挿入）から署名を選んでください。iPhone・iPad は、Gmail のアプリで署名が入るのを確かめてから、チェックを入れてください。</p>
      </section>
      <section class="panel" id="cal-panel">
        <h2>Google カレンダー</h2>
        <p class="note">つないでおくと、「新しい会を作る」で、その日の予定から会の名前と場所を選べます。予定を読むだけで、カレンダーには何も書きこみません。</p>
        <div id="cal-msg"></div>
        <ul class="pk-list" id="cal-list"><li class="empty note">確かめています…</li></ul>
        <div id="cal-add" hidden>
          <label class="lbl" for="cal-url">秘密のアドレス（iCal 形式の非公開 URL）を貼る</label>
          <input class="input cal-secret" id="cal-url" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="600" placeholder="https://calendar.google.com/calendar/ical/…">
          <button type="button" class="btn btn-big" data-act="cal-add">つなぐ</button>
          <p class="note">貼ったアドレスは「●●●」で隠して表示します。サーバーに暗号でしまい、画面には二度と出しません。</p>
        </div>
        <details class="cal-how">
          <summary>秘密のアドレスの取り方（パソコンで）</summary>
          <ol>
            <li>パソコンで Google カレンダー（calendar.google.com）を開く</li>
            <li>右上の歯車のマーク →「設定」を押す</li>
            <li>左の一覧の「マイカレンダーの設定」で、つなぎたいカレンダーの名前を押す</li>
            <li>下のほうの「カレンダーの統合」にある「iCal 形式の非公開 URL」を、コピーのマークでコピーする</li>
            <li>このアプリの上の欄に貼って、「つなぐ」を押す（パソコンでこのアプリを開いて貼ると、スマホにも効きます）</li>
          </ol>
          <p class="note">このアドレスを知っている人は、カレンダーの予定をぜんぶ読めます。人に送ったり、画面の写しに写したりしないでください。もれたかもしれないときは、同じ場所の「リセット」を押すと、古いアドレスは使えなくなります（そのあと、ここで外して、新しいアドレスを貼り直してください）。</p>
        </details>
      </section>
      <section class="panel" id="map-panel">
        <h2>関係性マップ</h2>
        <p class="note">Mac で動いている関係性マップの住所を入れると、下のメニューに「マップ」が出ます。空欄で保存すると消えます。</p>
        <div id="map-msg"></div>
        <input class="input" id="map-url" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="300" aria-label="関係性マップの住所" placeholder="https://（Mac の名前）.ts.net/map.html" disabled>
        <button type="button" class="btn btn-big" data-act="map-save" disabled>保存</button>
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
        ${sendLogHtml()}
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
      for (const f of GMAIL_SIGN_FIELDS) {
        const el = field(f.key);
        el.checked = data[f.key] === true;
        el.disabled = false;
      }
      store.set(GMAIL_SIGN_KEY, gmailSignPrefs(data));
      $('#map-url', page).value = typeof data.map_url === 'string' ? data.map_url : '';
      $('#map-url', page).disabled = false;
      $('[data-act="map-save"]', page).disabled = false;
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
        store.set(GMAIL_SIGN_KEY, gmailSignPrefs(await db.saveSettings(patch)));
        toast('保存しました', 'ok');
      } catch (err) {
        toast('保存できませんでした：' + err.message, 'error');
      }
      done();
    } else if (act === 'map-save') {
      const typed = $('#map-url', page).value.trim();
      const url = cleanMapUrl(typed);
      const mmsg = $('#map-msg', page);
      mmsg.innerHTML = '';
      if (typed && !url) {
        setHtml(mmsg, html`<p class="msg msg-error" role="alert">https:// で始まる住所を入れてください</p>`);
        return;
      }
      const done = busy(btn, '保存中…');
      try {
        await db.saveSettings({ map_url: url });
        await syncMapUrl();
        ctx.refreshTabs();
        toast(url ? '保存しました。下のメニューの「マップ」から開けます' : '保存しました。「マップ」を消しました', 'ok');
      } catch (err) {
        setHtml(mmsg, html`<p class="msg msg-error" role="alert">保存できませんでした：${err.message}</p>`);
      }
      done();
    } else if (act === 'retry-load') {
      load();
    } else if (act === 'logout') {
      const ok = await confirmDialog('ログアウトします。よろしいですか？（まだ送っていない名刺は、このスマホの中に残ります）', { okLabel: 'ログアウト' });
      if (ok) ctx.logout();
    } else if (act === 'reload') {
      // 新しい版が出ていないかを確かめてから、出し直す
      busy(btn, '確かめています…');
      ctx.refreshApp();
    } else if (act === 'cal-add') {
      addCalendar(btn);
    } else if (act === 'cal-del') {
      const ok = await confirmDialog(`「${btn.dataset.name}」を外します。「新しい会を作る」に、このカレンダーの予定は出なくなります。よろしいですか？`, { okLabel: '外す', danger: true });
      if (!ok) return;
      btn.disabled = true;
      try {
        renderCalendars(await db.calendar('remove', { id: btn.dataset.id }));
        toast('カレンダーを外しました', 'ok');
      } catch (err) {
        btn.disabled = false;
        toast('外せませんでした：' + err.message, 'error');
      }
    } else if (act === 'cal-retry') {
      loadCalendars();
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

  // ───────── Gmail に入れた署名を使う ─────────
  // チェックを変えたら、その場で保存する（保存できなければ、チェックを元に戻す）
  page.addEventListener('change', async (e) => {
    const box = e.target.closest('#gsign-panel input[type="checkbox"]');
    if (!box) return;
    const gmsg = $('#gsign-msg', root);
    gmsg.innerHTML = '';
    box.disabled = true;
    try {
      store.set(GMAIL_SIGN_KEY, gmailSignPrefs(await db.saveSettings({ [box.name]: box.checked })));
      toast(box.checked ? '保存しました。Gmail で開くとき、文字の署名を外します' : '保存しました。今までどおり、文字の署名を入れます', 'ok');
    } catch (err) {
      box.checked = !box.checked;
      if (alive) setHtml(gmsg, html`<p class="msg msg-error" role="alert">保存できませんでした：${err.message}</p>`);
    }
    box.disabled = false;
  });

  // ───────── Google カレンダー ─────────
  // 貼ってもらうのは、Google カレンダーの「iCal 形式の非公開 URL」。サーバーに暗号でしまい、ここには名前しか返ってこない。

  const calList = $('#cal-list', root);
  const calMsg = $('#cal-msg', root);
  const calAdd = $('#cal-add', root);
  const calUrl = $('#cal-url', root);

  function renderCalendars(st) {
    const list = (st && st.calendars) || [];
    store.set(db.CAL_ON_KEY, list.length ? '1' : '');
    calMsg.innerHTML = '';
    setHtml(calList, list.length
      ? html`${list.map((c) => html`
        <li>
          <span class="cal-name"><strong>${c.name}</strong><small>${fmtShortJST(c.added_at)} につなぎました</small>${c.problem ? html`<small class="cal-problem" role="alert">${c.problem}</small>` : ''}</span>
          <button type="button" class="btn btn-small btn-danger-outline" data-act="cal-del" data-id="${c.id}" data-name="${c.name}">外す</button>
        </li>`)}`
      : html`<li class="empty note">まだ、つないでいません。</li>`);
    calAdd.hidden = list.length >= ((st && st.max) || 5);
  }

  async function loadCalendars() {
    try {
      const st = await db.calendar('status');
      if (alive) renderCalendars(st);
    } catch (e) {
      if (!alive) return;
      calList.innerHTML = '';
      calAdd.hidden = true;
      setHtml(calMsg, html`
        <p class="msg msg-error">カレンダーの設定を読み込めませんでした：${e.message}</p>
        <button type="button" class="btn" data-act="cal-retry">もう一度読み込む</button>`);
    }
  }

  async function addCalendar(btn) {
    const url = calUrl.value.trim();
    if (!url) {
      setHtml(calMsg, html`<p class="msg msg-error" role="alert">秘密のアドレスを貼ってから、「つなぐ」を押してください</p>`);
      calUrl.focus();
      return;
    }
    const done = busy(btn, 'つないでいます…');
    try {
      const st = await db.calendar('add', { url });
      calUrl.value = ''; // うまくいっても、いかなくても、貼ったアドレスは画面に残さない
      if (alive) {
        renderCalendars(st);
        toast('カレンダーをつなぎました。「新しい会を作る」で、その日の予定を選べます', 'ok');
      }
    } catch (err) {
      calUrl.value = '';
      if (alive) setHtml(calMsg, html`<p class="msg msg-error" role="alert">${err.message}</p>`);
    }
    done();
  }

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
        <div class="modal-ov modal-ov-form" role="dialog" aria-modal="true">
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
  loadCalendars();
  loadPasskeys();
  return () => { alive = false; };
}
