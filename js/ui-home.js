// ホーム。いまの会を選ぶ・「名刺を撮る」・保存待ち（まだサーバーへ送り終えていない名刺）の件数・最近の名刺（30件）。
// 読み取りが終わっていない名刺があるあいだは、5秒ごとに見直す（画面を見ているときだけ）。
// 3分以上動きのない名刺しか残っていないときは、見直しを30秒ごとにゆるめる。

import * as db from './db.js';
import * as queue from './queue.js';
import {
  html, setHtml, elFrom, $, toast, confirmDialog, busy, store,
  todayJST, fmtShortJST, fmtDateOnly,
} from './util.js';
import { PASSKEY_HINT_KEY } from './ui-settings.js';
import { attachVoice } from './voice.js';

const EVENT_KEY = 'meishi.eventId';
const EVENT_NAME_KEY = 'meishi.eventName';
const POLL_MS = 5000;
const POLL_SLOW_MS = 30000;
const STALE_UPLOADING_MS = 15 * 60 * 1000; // 送信が途中で止まったとみなすまで
const STALE_UPLOADED_MS = 60 * 1000;       // 読み取りが始まっていないとみなすまで
const STALE_READ_MS = 3 * 60 * 1000;       // 読み取り待ち・読み取り中のまま止まったとみなすまで

/** 状態 → 一覧に出す札（文字と色の種類） */
export function statusChip(status) {
  if (status === 'uploading' || status === 'uploaded') return { text: '保存中', kind: 'sending' };
  if (status === 'queued') return { text: '読み取り待ち', kind: 'waiting' };
  if (status === 'reading') return { text: '読み取り中', kind: 'reading' };
  if (status === 'done') return { text: '完了', kind: 'done' };
  if (status === 'error') return { text: 'エラー', kind: 'error' };
  return { text: '確認中', kind: 'sending' };
}

export function mountHome(root, ctx) {
  let alive = true;
  let timer = null;
  let loading = false;
  let wantAgain = false;
  let lastSig = '';
  let events = [];
  let cards = [];
  let queueIds = new Set();
  let appendIds = new Set(); // 足した写真を、いま送っている途中の名刺
  const thumbUrls = new Map(); // card_id → 手元の小さな画像の URL
  let observer = null;

  setHtml(root, html`
    <div class="page home">
      <h1 class="page-title">ご縁帳</h1>
      <section class="panel pk-hint" id="pk-hint" hidden>
        <p><b>次から、顔や指紋で開けるようにしませんか？</b></p>
        <p class="note">パスキーを登録すると、パスワードを入れずにログインできます。</p>
        <div class="row-btns">
          <button type="button" class="btn btn-small btn-primary" data-act="pk-hint-go">顔・指紋で開けるようにする</button>
          <button type="button" class="btn btn-small" data-act="pk-hint-later">あとで</button>
        </div>
      </section>
      <section class="panel">
        <label class="lbl" for="ev-select">いまの会</label>
        <select id="ev-select" class="input"></select>
        <p class="note">ここで選んだ会が、これから撮る名刺に記録されます。</p>
      </section>
      <a class="btn btn-huge btn-primary" href="#/capture">
        <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M9 4 7.2 6H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-3.2L15 4H9Zm3 4.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Zm0 2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg>
        名刺を撮る
      </a>
      <section class="panel panel-warn" id="queue-box" hidden></section>
      <h2 class="sec-title">最近の名刺</h2>
      <div id="list-msg"></div>
      <ul class="card-list" id="card-list"><li class="empty">読み込み中…</li></ul>
    </div>`);

  const page = $('.home', root);
  const select = $('#ev-select', root);
  const queueBox = $('#queue-box', root);
  const listEl = $('#card-list', root);
  const listMsg = $('#list-msg', root);

  // ───────── パスキーの案内（まだ登録していない人に、1回だけ） ─────────

  const pkHint = $('#pk-hint', root);
  const hidePkHint = (state) => { store.set(PASSKEY_HINT_KEY, state); pkHint.hidden = true; };
  $('[data-act="pk-hint-later"]', pkHint).addEventListener('click', () => hidePkHint('later'));
  const pkGo = $('[data-act="pk-hint-go"]', pkHint);
  pkGo.addEventListener('click', async () => {
    if (pkGo.disabled) return;
    // ログインした直後（10分以内）なら、この場で顔・指紋の登録まで進める。時間がたっていれば、本人確認のある「設定」へ
    let verified = false;
    try { verified = await db.recentlyVerified(); } catch (e) { /* 確かめられなければ設定へ */ }
    if (!verified) { hidePkHint('later'); location.hash = '#/settings'; return; }
    const done = busy(pkGo, '登録中…');
    try {
      await db.registerPasskey();
      hidePkHint('done');
      toast('登録しました。次からは、顔や指紋で開けます', 'ok');
    } catch (err) {
      done();
      if (err.code === 'webauthn_credential_exists') { hidePkHint('done'); toast('この端末は、もう登録されています', 'ok'); }
      else if (err.code === 'passkey_cancelled') toast('登録を取りやめました');
      else toast(err.message, 'error');
    }
  });
  (async () => {
    // 出すかどうかは「この端末で登録したか」で決める（サーバーの件数は見ない。ほかの端末や、住所を移す前に登録した使えないパスキーも数えてしまうため）
    if (store.get(PASSKEY_HINT_KEY, '')) return;
    try {
      if (!(await db.passkeyEnabled())) return;
      if (!db.isMock && window.PublicKeyCredential && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable
        && !(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) return; // 顔・指紋の読み取りが無い端末には出さない
      if (alive) pkHint.hidden = false;
    } catch (e) { /* 案内を出せなくても困らない */ }
  })();

  // ───────── いまの会 ─────────

  function renderEvents() {
    const current = store.get(EVENT_KEY, '') || '';
    setHtml(select, html`
      <option value="">指定なし</option>
      ${events.map((ev) => html`<option value="${ev.id}">${ev.name}${ev.held_on ? `（${fmtDateOnly(ev.held_on)}）` : ''}</option>`)}
      <option value="__new">＋ 新しい会を作る…</option>`);
    const exists = current && events.some((ev) => ev.id === current);
    select.value = exists ? current : '';
    if (current && !exists) rememberEvent('');
  }

  function rememberEvent(id) {
    const ev = events.find((x) => x.id === id);
    store.set(EVENT_KEY, ev ? ev.id : '');
    store.set(EVENT_NAME_KEY, ev ? ev.name : '');
  }

  async function loadEvents() {
    try {
      events = (await db.listEvents()) || [];
      if (alive) renderEvents();
    } catch (e) {
      if (alive) {
        renderEvents();
        toast('会の一覧を読み込めませんでした：' + e.message, 'error');
      }
    }
  }

  /** 予定の時刻の書き方（終日／18:30〜20:30／前の日から続く予定は「〜1:00」） */
  function calTime(ev) {
    if (ev.all_day || (!ev.start && !ev.end)) return '終日';
    return `${ev.start || ''}〜${ev.end || ''}`;
  }

  function openNewEvent() {
    // カレンダーをつないである端末では、はじめにキーボードを出さない（その日の予定を、押してえらべるように）
    const calKnown = store.get(db.CAL_ON_KEY, '') === '1';
    const ov = elFrom(html`
      <div class="modal-ov modal-ov-form" role="dialog" aria-modal="true">
        <form class="modal" novalidate>
          <h2>新しい会を作る</h2>
          <p class="msg msg-error" hidden></p>
          <label class="lbl" for="ne-name">会の名前（必ず入れてください）</label>
          <input class="input" id="ne-name" name="name" maxlength="100" autocomplete="off" required>
          <label class="lbl" for="ne-place">場所（なくてもよい）</label>
          <input class="input" id="ne-place" name="place" maxlength="100" autocomplete="off">
          <label class="lbl" for="ne-date">日にち</label>
          <input class="input" id="ne-date" name="held_on" type="date" value="${todayJST()}">
          <div class="cal-pick" id="ne-cal" aria-live="polite" hidden></div>
          <div class="modal-btns">
            <button type="button" class="btn" data-act="cancel">やめる</button>
            <button type="submit" class="btn btn-primary">作る</button>
          </div>
        </form>
      </div>`);
    const form = $('form', ov);
    const err = $('.msg', ov);
    const calBox = $('#ne-cal', ov);
    // 会の名前と場所は、声でも入れられる（欄の右はしのマイク）
    const voices = [attachVoice($('#ne-name', ov)), attachVoice($('#ne-place', ov))];
    let open = true;
    let pressing = false; // 指やマウスを押しているあいだ
    let pressedInside = false; // 窓の中で押しはじめた
    let typingTimer = null;
    /** 窓を片づける（やめたときも、作れたときも） */
    const shut = () => {
      open = false;
      clearTimeout(calTimer);
      clearTimeout(typingTimer);
      window.removeEventListener('pointerup', pressEnd);
      window.removeEventListener('pointercancel', pressEnd);
      ov.remove();
    };
    const close = () => { voices.forEach((v) => v.cancel()); shut(); renderEvents(); };
    ov.addEventListener('pointerdown', (e) => { pressing = true; pressedInside = e.target !== ov; });
    ov.addEventListener('click', (e) => {
      // 窓の中で押しはじめて外で離したとき（文字をなぞって選んだときなど）は、閉じない
      const inside = pressedInside;
      pressedInside = false;
      if ((e.target === ov && !inside) || e.target.closest('[data-act="cancel"]')) close();
    });

    // ───── その日の Google カレンダーの予定（設定でつないであるときだけ出る） ─────
    let calEvents = [];
    let calSeq = 0;
    let calTimer = null;
    const calShow = (content) => { setHtml(calBox, content); calBox.hidden = false; };
    async function loadCal() {
      const seq = ++calSeq;
      const date = form.held_on.value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { calBox.hidden = true; return; }
      if (store.get(db.CAL_ON_KEY, '') === '1') calShow(html`<p class="cal-note">Google カレンダーの予定を読み込んでいます…</p>`);
      let res;
      try {
        res = await db.calendar('events', { date });
      } catch (e) {
        if (!open || seq !== calSeq) return;
        // つないでいない人には、何も出さない（承認待ち・回線の失敗もふくめて、会はいままでどおり手で作れる）
        if (store.get(db.CAL_ON_KEY, '') !== '1') { calBox.hidden = true; return; }
        calShow(html`
          <p class="cal-note">Google カレンダーの予定を読み込めませんでした：${e.message}</p>
          <button type="button" class="btn btn-small" data-act="cal-reload">もう一度読み込む</button>`);
        return;
      }
      if (!open || seq !== calSeq) return;
      store.set(db.CAL_ON_KEY, res.connected ? '1' : '');
      if (!res.connected) { calBox.hidden = true; return; }
      calEvents = res.events || [];
      calShow(html`
        <p class="cal-head">${calEvents.length
          ? 'この日の Google カレンダーの予定（押すと、会の名前と場所に入ります）'
          : 'この日の Google カレンダーには、予定がありません。'}</p>
        ${calEvents.length ? html`<div class="cal-list">${calEvents.map((ev, i) => html`
          <button type="button" class="cal-ev" data-act="cal-pick" data-i="${i}" aria-pressed="false">
            <span class="cal-ev-time">${calTime(ev)}</span>
            <span class="cal-ev-main"><span class="cal-ev-title">${ev.title}</span>${ev.place ? html`<span class="cal-ev-place">${ev.place}</span>` : ''}</span>
          </button>`)}</div>` : ''}
        ${res.problem ? html`<p class="cal-note">${res.problem}</p>` : ''}`);
    }
    calBox.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'cal-reload') { loadCal(); return; }
      const ev = calEvents[Number(btn.dataset.i)];
      if (!ev) return;
      voices.forEach((v) => v.cancel());
      form.name.value = String(ev.title || '').slice(0, 100);
      form.place.value = String(ev.place || '').slice(0, 100);
      err.hidden = true;
      for (const b of calBox.querySelectorAll('.cal-ev')) b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
    });
    // 日にちを変えたら、その日の予定を読み直す（iPhone の日付えらびは、回すたびに知らせが来るので、少し待ってから）
    form.held_on.addEventListener('change', () => { clearTimeout(calTimer); calTimer = setTimeout(loadCal, 400); });
    // 文字を打っているあいだは、予定の一覧をたたむ（キーボードで「やめる／作る」が隠れないように）。
    // たたむ・広げるのは、指やマウスを離してから（押している最中にボタンが動くと、ちがう所を押したことになる）
    const typingNow = () => form.classList.toggle('typing', document.activeElement === form.name || document.activeElement === form.place);
    const typing = () => {
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => { if (open && !pressing) typingNow(); }, 50);
    };
    function pressEnd() { pressing = false; if (open) typing(); }
    window.addEventListener('pointerup', pressEnd);
    window.addEventListener('pointercancel', pressEnd);
    form.addEventListener('focusin', typing);
    form.addEventListener('focusout', typing);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      voices.forEach((v) => v.commit()); // 聞き取りの途中で「作る」を押したら、そこまでの文字で進める
      const name = form.name.value.trim();
      if (!name) {
        err.textContent = '会の名前を入れてください';
        err.hidden = false;
        return;
      }
      const done = busy($('button[type="submit"]', form), '作っています…');
      try {
        const ev = await db.createEvent({
          name,
          held_on: form.held_on.value || todayJST(),
          place: form.place.value.trim(),
        });
        events = [ev, ...events];
        rememberEvent(ev.id);
        shut();
        if (alive) renderEvents();
        toast(`「${name}」を作って、いまの会にしました`, 'ok');
      } catch (e2) {
        done();
        err.textContent = e2.message;
        err.hidden = false;
      }
    });
    document.body.appendChild(ov);
    if (!calKnown) { form.name.focus(); typingNow(); }
    loadCal();
  }

  select.addEventListener('change', () => {
    if (select.value === '__new') openNewEvent();
    else rememberEvent(select.value);
  });

  // ───────── 保存待ち（まだサーバーへ送り終えていない名刺） ─────────
  // 画面では「送る」と書かない。「相手にメールを送る」と読めてしまうため（2026-12-13 さとるさん「自動で送るっていうのは、名刺をサーバーにかな？？」）

  function renderQueue(entries) {
    if (!entries.length) {
      queueBox.hidden = true;
      queueBox.innerHTML = '';
      return;
    }
    const failed = entries.filter((e) => e.last_error);
    queueBox.hidden = false;
    setHtml(queueBox, html`
      <div class="row">
        <strong class="queue-count">保存待ち ${entries.length}件</strong>
        <button type="button" class="btn btn-small" data-act="send-now">今すぐ保存する</button>
      </div>
      <p class="note">撮った名刺を、ご縁帳のサーバーへ保存します（相手にメールが送られることはありません）。電波がつながると自動で進みます。終わるまで、このアプリは消さないでください。</p>
      ${failed.length ? html`<ul class="queue-errors">${failed.map((e) => html`
        <li>
          <span>${fmtShortJST(e.captured_at)} に撮った${e.images ? e.images.length : 0}枚${e.append_to ? '（足す写真）' : ''}：保存できませんでした（${e.last_error}）</span>
          <button type="button" class="btn btn-small btn-danger-outline" data-act="drop-entry" data-id="${e.id}">消す</button>
        </li>`)}</ul>` : ''}`);
  }

  // ───────── 最近の名刺 ─────────

  const ageMs = (c) => Date.now() - new Date(c.created_at || c.captured_at || Date.now()).getTime();
  const sinceUpdateMs = (c) => Date.now() - new Date(c.updated_at || c.created_at || Date.now()).getTime();
  const isStuckUploading = (c) => c.status === 'uploading' && !queueIds.has(c.id) && ageMs(c) > STALE_UPLOADING_MS;
  /** 読み取り待ち・読み取り中のまま3分以上動いていない */
  const isStaleRead = (c) => (c.status === 'queued' || c.status === 'reading') && sinceUpdateMs(c) > STALE_READ_MS;
  const isPending = (c) => c.status !== 'done' && c.status !== 'error' && !isStuckUploading(c);

  /** 次に見直すまでの時間。見直す必要がなければ 0 */
  function pollDelay() {
    const pending = cards.filter(isPending);
    if (!pending.length) return queueIds.size ? POLL_MS : 0;
    return pending.every(isStaleRead) && !queueIds.size ? POLL_SLOW_MS : POLL_MS;
  }

  function renderCards(images, people, readErrors, readNotes) {
    if (!cards.length) {
      setHtml(listEl, html`<li class="empty">まだ名刺がありません。「名刺を撮る」から始めてください。</li>`);
      return;
    }
    setHtml(listEl, html`${cards.map((c) => {
      const chip = statusChip(c.status);
      const person = c.person_id ? people.get(c.person_id) : null;
      const imgs = images.get(c.id) || [];
      const local = thumbUrls.get(c.id);
      const path = imgs.length ? imgs[0].storage_path : '';
      const done = c.status === 'done';
      // もう人と結びついている名刺（写真を足して読み直している間）は、読み直しの途中でも名前を出して、人の画面を開ける
      const linked = !!(c.person_id && person) && c.status !== 'error';
      const name = (done || linked)
        ? ((person && person.name) || '（名前なし）')
        : (c.status === 'error' ? '読み取れませんでした' : '（読み取り前）');
      const sub = [c.company, c.title].filter(Boolean).join('・');
      const count = imgs.length ? `・${imgs.length}枚` : '';

      let extra = '';
      if (c.status === 'error') {
        extra = html`
          <p class="row-err">${c.read_error || '読み取りに失敗しました'}</p>
          <div class="row-btns">
            <button type="button" class="btn btn-small" data-act="retry" data-id="${c.id}">もう一度読み取る</button>
            <button type="button" class="btn btn-small btn-danger-outline" data-act="delete-card" data-id="${c.id}">消す</button>
          </div>`;
      } else if (c.status === 'uploaded' && !queueIds.has(c.id) && (readErrors[c.id] || ageMs(c) > STALE_UPLOADED_MS)) {
        extra = html`
          <p class="row-err">${readErrors[c.id] || '読み取りがまだ始まっていません'}</p>
          <div class="row-btns">
            <button type="button" class="btn btn-small" data-act="retry" data-id="${c.id}">もう一度読み取る</button>
          </div>`;
      } else if (c.status === 'queued' || c.status === 'reading') {
        // 読み取りの順番待ち。サーバーからのひとことがあれば小さく添える。3分以上止まっていたら、やり直せるようにする
        const note = c.status === 'queued' ? readNotes[c.id] : '';
        const stale = isStaleRead(c);
        if (note || stale) {
          extra = html`
            ${note ? html`<p class="row-note">${note}</p>` : ''}
            ${stale ? html`
              ${note ? '' : html`<p class="row-note">読み取りが止まっているようです</p>`}
              <div class="row-btns">
                <button type="button" class="btn btn-small" data-act="retry" data-id="${c.id}">もう一度読み取る</button>
              </div>` : ''}`;
        }
      } else if (done && readErrors[c.id] && !queueIds.has(c.id)) {
        // 写真は足せたが、読み直しの依頼だけ断られた
        extra = html`
          <p class="row-err">足した写真の読み取りを頼めませんでした（${readErrors[c.id]}）</p>
          <div class="row-btns">
            <button type="button" class="btn btn-small" data-act="retry" data-id="${c.id}">もう一度読み取る</button>
          </div>`;
      } else if (isStuckUploading(c)) {
        extra = html`
          <p class="row-err">送信が途中で止まりました。お手数ですが、消して撮り直してください</p>
          <div class="row-btns">
            <button type="button" class="btn btn-small btn-danger-outline" data-act="delete-card" data-id="${c.id}">消す</button>
          </div>`;
      }

      const body = html`
        <span class="thumb">${local
          ? html`<img src="${local}" alt="" loading="lazy" decoding="async">`
          : (path ? html`<img data-path="${path}" alt="" decoding="async">` : '')}</span>
        <span class="row-main">
          <span class="row-name">${name}</span>
          ${sub ? html`<span class="row-sub">${sub}</span>` : ''}
          <span class="row-meta">${fmtShortJST(c.captured_at || c.created_at)}${count}</span>
        </span>
        <span class="chip chip-${chip.kind}">${chip.text}</span>`;

      // 読み取りが終わる前でも、あとから写真（裏面など）を足せる。終わったあとは、人の画面から足す
      const canAdd = !done && !queueIds.has(c.id) && ['uploaded', 'queued', 'reading', 'error'].includes(c.status);

      return html`
        <li class="card-row" data-id="${c.id}">
          ${(done || linked) && c.person_id
            ? html`<a class="row-link" href="#/person/${c.person_id}">${body}</a>`
            : html`<div class="row-link">${body}</div>`}
          ${extra}
          ${appendIds.has(c.id) ? html`<p class="row-note">足した写真を送っています…</p>` : ''}
          ${canAdd ? html`
            <div class="row-btns">
              <a class="btn btn-small" data-act-link="add-photo" href="#/capture/${c.id}">＋ 写真を足す（裏面など）</a>
            </div>` : ''}
        </li>`;
    })}`);
    watchImages();
  }

  /** 画面に入ってきた画像だけ、表示用の URL を取りに行く（通信の節約） */
  function watchImages() {
    if (observer) observer.disconnect();
    const targets = [...listEl.querySelectorAll('img[data-path]')];
    if (!targets.length) return;
    const load = async (img) => {
      const path = img.dataset.path;
      if (!path) return;
      img.removeAttribute('data-path');
      try {
        img.src = await db.signedUrl(path);
      } catch (e) {
        /* 画像が出せなくても一覧は使える */
      }
    };
    if (!('IntersectionObserver' in window)) { targets.forEach(load); return; }
    observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) { observer.unobserve(en.target); load(en.target); }
      }
    }, { rootMargin: '300px' });
    targets.forEach((t) => observer.observe(t));
  }

  async function refresh({ fresh = false } = {}) {
    if (!alive) return;
    if (loading) { wantAgain = true; return; }
    loading = true;
    clearTimeout(timer);
    try {
      const [list, entries] = await Promise.all([
        db.listRecentCards(30),
        queue.listQueue().catch(() => []),
      ]);
      const [images, people, thumbs] = await Promise.all([
        db.imagesForCards(list || []),
        db.peopleByIds((list || []).map((c) => c.person_id), { fresh }),
        queue.getThumbs(),
      ]);
      if (!alive) return;
      cards = list || [];
      // 足す写真の送信待ちは、足す先の名刺も「送っている途中」として扱う
      queueIds = new Set(entries.flatMap((e) => [e.id, e.append_to]).filter(Boolean));
      appendIds = new Set(entries.map((e) => e.append_to).filter(Boolean));
      for (const [id, blob] of thumbs) {
        if (!thumbUrls.has(id)) thumbUrls.set(id, URL.createObjectURL(blob));
      }
      const readErrors = queue.getReadErrors();
      const readNotes = queue.getReadNotes();
      const sig = JSON.stringify([
        cards.map((c) => [c.id, c.status, c.person_id, c.company, c.title, c.read_error, isStuckUploading(c), isStaleRead(c),
          c.status === 'uploaded' && ageMs(c) > STALE_UPLOADED_MS, (images.get(c.id) || []).length, thumbUrls.has(c.id)]),
        [...people.values()].map((p) => [p.id, p.name]),
        entries.map((e) => [e.id, e.last_error, e.append_to || '']),
        readErrors,
        readNotes,
      ]);
      listMsg.innerHTML = '';
      if (sig !== lastSig) {
        lastSig = sig;
        renderQueue(entries);
        renderCards(images, people, readErrors, readNotes);
      }
      maybePair(entries);
    } catch (e) {
      if (alive) {
        setHtml(listMsg, html`<p class="msg msg-error">一覧を読み込めませんでした：${e.message}</p>`);
        if (!lastSig) setHtml(listEl, html``);
      }
    } finally {
      loading = false;
      if (alive) {
        if (wantAgain) { wantAgain = false; refresh(); }
        else schedule();
      }
    }
  }

  // ───────── 続けて撮った表と裏を、自動で同じ人にまとめる ─────────
  // 「前と同じ人にする」を押さずに取り込むと、裏面が「名前なし」の別の人になる（2026-12-13 さとるさんの画面写し）。
  // 読み取りが終わるたびに、となり同士を見てまとめる（決め方は pair.js）。
  let pairing = false;
  let lastPairSig = '';
  function maybePair(entries) {
    // 保存待ち・送っている途中の名刺があるあいだは、まだ決めない（となりの名刺がそろってから）
    if (pairing || entries.length) return;
    const sigP = cards.map((c) => `${c.id}:${c.status}`).join();
    if (sigP === lastPairSig) return;
    lastPairSig = sigP;
    if (!cards.some((c) => c.status === 'done')) return;
    pairing = true;
    db.autoPair().then((res) => {
      if (!alive || !res || !res.merged) return;
      toast(`続けて撮った表と裏を、同じ人にまとめました（${res.merged}組）`, 'ok', 5000);
      lastSig = '';
      lastPairSig = '';
      refresh({ fresh: true });
    }).catch(() => {
      /* まとめられなくても、一覧はそのまま使える。名刺の様子が変わったときか、開き直したときに、もう一度ためす */
    }).finally(() => { pairing = false; });
  }

  function schedule() {
    clearTimeout(timer);
    if (!alive || document.hidden) return;
    const delay = pollDelay();
    if (delay) timer = setTimeout(() => refresh(), delay);
  }

  // ───────── 操作 ─────────

  async function retryRead(btn) {
    const id = btn.dataset.id;
    const done = busy(btn, '頼んでいます…');
    try {
      const res = await db.readRequest(id);
      queue.clearReadError(id);
      if (res && res.fired === false && res.message) {
        // 断られたわけではない（順番待ちに入った）。サーバーのひとことを控えて、一覧に小さく出す
        queue.setReadNote(id, res.message);
        toast('読み取り待ちに入れました', 'ok');
      } else {
        queue.clearReadNote(id);
        toast('読み取りを頼みました', 'ok');
      }
    } catch (e) {
      const card = cards.find((c) => c.id === id);
      if (card && card.status === 'uploaded' && !e.isNetwork) queue.setReadError(id, e.message);
      toast('読み取りを頼めませんでした：' + e.message, 'error');
      done();
    }
    lastSig = '';
    refresh();
  }

  async function deleteCard(btn) {
    const ok = await confirmDialog('この名刺を消します。よろしいですか？', { okLabel: '消す', danger: true });
    if (!ok) return;
    const id = btn.dataset.id;
    const done = busy(btn, '消しています…');
    try {
      await db.deleteCard(id);
      queue.clearReadError(id);
      queue.clearReadNote(id);
      await queue.removeThumb(id);
      toast('消しました', 'ok');
    } catch (e) {
      toast('消せませんでした：' + e.message, 'error');
      done();
    }
    lastSig = '';
    refresh();
  }

  async function dropEntry(btn) {
    const ok = await confirmDialog('まだサーバーへ保存していないこの名刺を、スマホの中から消します。元には戻せません。よろしいですか？', { okLabel: '消す', danger: true });
    if (!ok) return;
    try {
      await queue.removeEntry(btn.dataset.id);
      await queue.removeThumb(btn.dataset.id);
    } catch (e) {
      toast('消せませんでした', 'error');
    }
  }

  page.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'retry') retryRead(btn);
    else if (act === 'delete-card') deleteCard(btn);
    else if (act === 'drop-entry') dropEntry(btn);
    else if (act === 'send-now') {
      if (navigator.onLine === false) toast('いまは電波がつながっていないようです。つながると自動で保存します', 'info');
      else toast('保存を始めました', 'info', 1500);
      queue.processQueue();
    }
  });

  let debounce = null;
  const onQueueChange = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => refresh(), 300);
  };
  const onVisibility = () => { if (!document.hidden) refresh(); };
  queue.queueEvents.addEventListener('change', onQueueChange);
  queue.queueEvents.addEventListener('progress', onQueueChange);
  queue.queueEvents.addEventListener('idle', onQueueChange);
  document.addEventListener('visibilitychange', onVisibility);

  loadEvents();
  refresh({ fresh: true });

  return () => {
    alive = false;
    clearTimeout(timer);
    clearTimeout(debounce);
    if (observer) observer.disconnect();
    queue.queueEvents.removeEventListener('change', onQueueChange);
    queue.queueEvents.removeEventListener('progress', onQueueChange);
    queue.queueEvents.removeEventListener('idle', onQueueChange);
    document.removeEventListener('visibilitychange', onVisibility);
    for (const u of thumbUrls.values()) URL.revokeObjectURL(u);
    thumbUrls.clear();
  };
}
