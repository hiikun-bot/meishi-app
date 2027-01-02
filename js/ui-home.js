// ホーム。いまの会を選ぶ・「名刺を撮る」・保存待ち（まだサーバーへ送り終えていない名刺）の件数・最近の名刺（30件）。
// 読み取りが終わっていない名刺があるあいだは、5秒ごとに見直す（画面を見ているときだけ）。
// 3分以上動きのない名刺しか残っていないときは、見直しを30秒ごとにゆるめる。

import { APP_VERSION } from '../config.js';
import * as db from './db.js';
import * as queue from './queue.js';
import {
  html, raw, setHtml, elFrom, $, toast, confirmDialog, busy, store,
  todayJST, fmtShortJST, fmtDateOnly,
} from './util.js';
import { PASSKEY_HINT_KEY } from './ui-settings.js';
import { attachVoice } from './voice.js';
import { reasonText } from './dup.js';

const EVENT_KEY = 'meishi.eventId';
const EVENT_NAME_KEY = 'meishi.eventName';
const POLL_MS = 5000;
const POLL_SLOW_MS = 30000;
const STALE_UPLOADING_MS = 15 * 60 * 1000; // 送信が途中で止まったとみなすまで
const STALE_UPLOADED_MS = 60 * 1000;       // 読み取りが始まっていないとみなすまで
const STALE_READ_MS = 3 * 60 * 1000;       // 読み取り待ち・読み取り中のまま止まったとみなすまで
const MEMO_BTN_MS = 24 * 60 * 60 * 1000;   // 撮ってからこの間は、一覧の行に「声でメモ」を出す（それより前の人は、人の画面のメモの欄で）
const MIC_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 14.6a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5.6a3 3 0 0 0 3 3Z" fill="currentColor"/><path d="M6.4 11.6a5.6 5.6 0 0 0 11.2 0M12 17.2v3.3M8.6 20.5h6.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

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
  let waiting = [];          // まだサーバーへ保存できていない名刺（保存待ち）
  let peopleMap = new Map();  // 一覧に出ている人（id → { name, memo }）
  let queueIds = new Set();
  let appendIds = new Set(); // 足した写真を、いま送っている途中の名刺
  const thumbUrls = new Map(); // card_id → 手元の小さな画像の URL
  let observer = null;

  setHtml(root, html`
    <div class="page home">
      <div class="home-head">
        <h1 class="page-title">ご縁帳</h1>
        <span class="home-ver">版 ${String(APP_VERSION).split('（')[0]}</span>
      </div>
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
      <section class="panel dup-box" id="dup-box" hidden></section>
      <h2 class="sec-title">最近の名刺</h2>
      <div id="list-msg"></div>
      <ul class="card-list" id="card-list"><li class="empty">読み込み中…</li></ul>
    </div>`);

  const page = $('.home', root);
  const select = $('#ev-select', root);
  const queueBox = $('#queue-box', root);
  const dupBox = $('#dup-box', root);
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

  /** 行の下に出す、メモ（あれば2行まで）と「声でメモ」のボタン */
  function memoBlock(id, text, showBtn) {
    const memo = String(text || '').trim();
    if (!memo && !showBtn) return '';
    return html`
      <div class="row-memo">
        ${memo ? html`<p class="memo-text">${memo}</p>` : ''}
        <button type="button" class="btn btn-small memo-btn" data-act="memo" data-id="${id}">${raw(MIC_SVG)}<span>${memo ? 'メモを直す' : '声でメモ'}</span></button>
      </div>`;
  }

  function renderCards(images, people, readErrors, readNotes) {
    if (!cards.length && !waiting.length) {
      setHtml(listEl, html`<li class="empty">まだ名刺がありません。「名刺を撮る」から始めてください。</li>`);
      return;
    }
    const pendingMemos = queue.getPendingMemos();
    // まだサーバーへ保存できていない名刺（電波が無いときなど）も、行として出す。メモは、この時点から残せる
    const waitingRows = waiting.slice().reverse().map((e) => {
      const local = thumbUrls.get(e.id);
      const n = (e.images || []).length;
      return html`
        <li class="card-row" data-id="${e.id}" data-waiting="1">
          <div class="row-link">
            <span class="thumb">${local ? html`<img src="${local}" alt="" loading="lazy" decoding="async">` : ''}</span>
            <span class="row-main">
              <span class="row-name">（保存待ち）</span>
              <span class="row-meta">${fmtShortJST(e.captured_at)}${n ? `・${n}枚` : ''}</span>
            </span>
            <span class="chip chip-sending">保存待ち</span>
          </div>
          ${memoBlock(e.id, pendingMemos[e.id] ? pendingMemos[e.id].text : '', true)}
        </li>`;
    });
    setHtml(listEl, html`${waitingRows}${cards.map((c) => {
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
        <span class="thumb${imgs.length && imgs[0].height > imgs[0].width ? ' tall' : ''}">${local
          ? html`<img src="${local}" alt="" loading="lazy" decoding="async">`
          : (path ? html`<img data-path="${path}" alt="" decoding="async">` : '')}</span>
        <span class="row-main">
          <span class="row-name">${name}</span>
          ${sub ? html`<span class="row-sub">${sub}</span>` : ''}
          <span class="row-meta">${fmtShortJST(c.captured_at || c.created_at)}${count}</span>
        </span>
        <span class="chip chip-${chip.kind}">${chip.text}</span>`;

      // メモ: まだ書けていない分（この端末に置いてある）があれば、それを出す。無ければ、人のメモと、名刺に残っているメモ
      const memo = pendingMemos[c.id] ? pendingMemos[c.id].text : db.joinMemo(person && person.memo, c.memo);
      const recent = Date.now() - new Date(c.captured_at || c.created_at || 0).getTime() < MEMO_BTN_MS;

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
          ${memoBlock(c.id, memo, recent || !done)}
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
      // この端末に置いてあるメモがあれば、先にサーバーへ書く（まだ書けない分は、そのまま残る）
      if (Object.keys(queue.getPendingMemos()).length && navigator.onLine !== false) await queue.flushMemos().catch(() => 0);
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
      peopleMap = people;
      const listed = new Set(cards.map((c) => c.id));
      waiting = entries.filter((e) => !e.append_to && !listed.has(e.id));
      // 足す写真の送信待ちは、足す先の名刺も「送っている途中」として扱う
      queueIds = new Set(entries.flatMap((e) => [e.id, e.append_to]).filter(Boolean));
      appendIds = new Set(entries.map((e) => e.append_to).filter(Boolean));
      for (const [id, blob] of thumbs) {
        if (!thumbUrls.has(id)) thumbUrls.set(id, URL.createObjectURL(blob));
      }
      const readErrors = queue.getReadErrors();
      const readNotes = queue.getReadNotes();
      const sig = JSON.stringify([
        cards.map((c) => [c.id, c.status, c.person_id, c.company, c.title, c.read_error, c.memo || '', isStuckUploading(c), isStaleRead(c),
          c.status === 'uploaded' && ageMs(c) > STALE_UPLOADED_MS, (images.get(c.id) || []).length, thumbUrls.has(c.id)]),
        [...people.values()].map((p) => [p.id, p.name, p.memo || '']),
        entries.map((e) => [e.id, e.last_error, e.append_to || '']),
        waiting.map((e) => [e.id, (e.images || []).length]),
        queue.getPendingMemos(),
        readErrors,
        readNotes,
      ]);
      listMsg.innerHTML = '';
      if (sig !== lastSig) {
        lastSig = sig;
        renderQueue(entries);
        renderCards(images, people, readErrors, readNotes);
      }
      queueBusy = entries.length > 0;
      maybePair(entries);
      maybeDup();
      maybeSettleMemos();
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
    }).finally(() => { pairing = false; if (alive) { maybeDup(); maybeSettleMemos(); } }); // まとめ終わってから、重なりを確かめて、メモを人へ移す
  }

  // ───────── 取り込んだ人が、もう登録されていないかを確かめる ─────────
  // 2026-12-20 さとるさん「取り込んだひとが重複している場合、確認してから取り込んでほしい」。
  // 読み取りが終わるたびに見て、重なっていそうな名刺があれば、上の箱で「まとめる／別の人／取り込まない」をえらんでもらう（決め方は dup.js）。
  let dupChecking = false;
  let lastDupSig = '';
  let dupAsks = [];
  const dupSig = () => cards.map((c) => `${c.id}:${c.status}:${c.person_id || ''}:${c.dup_state || ''}`).join();
  function maybeDup() {
    // 表と裏をまとめ終わってから見る（裏面だけの「名前なし」の人を、相手にしないように）
    if (dupChecking || pairing || queueBusy) return;
    const sigD = dupSig();
    if (sigD === lastDupSig) return;
    lastDupSig = sigD;
    dupChecking = true;
    db.checkDups().then((res) => {
      if (!alive || !res) return;
      // 「重なりなし」の印が付いた名刺は、手もとの写しにも付けておく（メモを人へ移せるようになる）
      const cleared = new Set(res.cleared);
      for (const c of cards) if (cleared.has(c.id)) c.dup_state = 'clear';
      lastDupSig = dupSig();
      dupAsks = res.asks;
      renderDups();
    }).catch(() => {
      lastDupSig = ''; // 確かめられなかった。次に一覧を見直すときに、もう一度ためす
    }).finally(() => { dupChecking = false; if (alive) maybeSettleMemos(); });
  }

  function renderDups() {
    if (!dupAsks.length) {
      dupBox.hidden = true;
      dupBox.innerHTML = '';
      return;
    }
    const thumb = (path) => html`<span class="thumb">${path ? html`<img data-path="${path}" alt="" decoding="async">` : ''}</span>`;
    dupBox.hidden = false;
    setHtml(dupBox, html`
      <strong class="dup-title">もう登録されている人かもしれません（${dupAsks.length}件）</strong>
      <p class="note">同じ人にまとめるか、別の人にするかを、えらんでください。</p>
      ${dupAsks.map((a) => {
        const sub = [a.card.company, a.card.title].filter(Boolean).join('・');
        const many = a.candidates.length > 1;
        return html`
        <div class="dup-item" data-card="${a.card.id}">
          <p class="dup-label">いま取り込んだ名刺${a.card.ids.length > 1 ? `（${a.card.ids.length}枚）` : ''}</p>
          <div class="dup-row">
            ${thumb(a.card.path)}
            <span class="row-main">
              <span class="row-name">${a.card.name || '（名前なし）'}</span>
              ${sub ? html`<span class="row-sub">${sub}</span>` : ''}
              <span class="row-meta">${fmtShortJST(a.card.captured_at)} に撮影</span>
            </span>
          </div>
          <p class="dup-label">登録ずみの人</p>
          ${a.candidates.map((k) => {
            const ksub = [k.company, k.title].filter(Boolean).join('・');
            const mail = k.mail === 'sent' ? `お礼メール：送信済み${k.sent_at ? `（${fmtShortJST(k.sent_at).split(' ')[0]}）` : ''}` : (k.mail === 'draft' ? 'お礼メール：下書きあり' : 'お礼メール：まだ');
            const why = k.reasons.map(reasonText).filter(Boolean).join('・');
            return html`
            <div class="dup-cand">
              <a class="dup-row" href="#/person/${k.id}">
                ${thumb(k.path)}
                <span class="row-main">
                  <span class="row-name">${k.name || '（名前なし）'}</span>
                  ${ksub ? html`<span class="row-sub">${ksub}</span>` : ''}
                  <span class="row-meta">${fmtShortJST(k.created_at).split(' ')[0]}に登録・${mail}</span>
                  ${why ? html`<span class="dup-why">${why}</span>` : ''}
                </span>
              </a>
              <button type="button" class="btn btn-primary" data-act="dup-same" data-card="${a.card.id}" data-person="${k.id}">${many ? 'この人にまとめる' : '同じ人にまとめる'}</button>
            </div>`;
          })}
          <p class="note dup-note">${a.kind === 'attached' ? 'いまは、この人の名刺として仮に入れてあります。' : 'いまは、別の人として仮に入れてあります。'}</p>
          <div class="row-btns">
            <button type="button" class="btn btn-small" data-act="dup-other" data-card="${a.card.id}">別の人として登録する</button>
            <button type="button" class="btn btn-small btn-danger-outline" data-act="dup-drop" data-card="${a.card.id}">この名刺は取り込まない</button>
          </div>
        </div>`;
      })}`);
    for (const img of dupBox.querySelectorAll('img[data-path]')) {
      const path = img.dataset.path;
      img.removeAttribute('data-path');
      db.signedUrl(path).then((url) => { img.src = url; }).catch(() => { /* 写真が出せなくても、えらべる */ });
    }
  }

  async function answerDup(btn, action) {
    const ask = dupAsks.find((a) => a.card.id === btn.dataset.card);
    if (!ask) return;
    const cand = ask.candidates.find((k) => k.id === btn.dataset.person) || ask.candidates[0];
    const who = (cand && cand.name) || '登録ずみの人';
    const mine = ask.card.name || 'いま取り込んだ名刺の人';
    const memoNote = ask.card.has_memo ? 'この名刺に残したメモも消えます。' : '';
    let ok = true;
    if (action === 'same' && ask.kind === 'separate') {
      ok = await confirmDialog(`「${mine}」の名刺・連絡先・メモを、登録ずみの「${who}」さんにまとめます。よろしいですか？`, { okLabel: 'まとめる' });
    } else if (action === 'other' && ask.kind === 'attached') {
      ok = await confirmDialog(`この名刺を「${who}」さんから外して、別の人として登録します。よろしいですか？`, { okLabel: '別の人にする' });
    } else if (action === 'drop') {
      ok = await confirmDialog(`いま取り込んだこの名刺を消します。${memoNote}登録ずみの「${who}」さんは、そのまま残ります。よろしいですか？`, { okLabel: '消す', danger: true });
    }
    if (!ok) return;
    const done = busy(btn, action === 'drop' ? '消しています…' : (action === 'same' ? 'まとめています…' : '登録しています…'));
    try {
      await db.answerDup(ask, action, cand ? cand.id : null);
      if (action === 'drop') { for (const id of ask.card.ids) { queue.clearReadError(id); queue.clearReadNote(id); await queue.removeThumb(id); } }
      toast(action === 'same' ? `「${who}」さんにまとめました` : (action === 'other' ? '別の人として登録しました' : '取り込まずに消しました'), 'ok');
    } catch (e) {
      toast('できませんでした：' + e.message, 'error');
      done();
    }
    dupAsks = dupAsks.filter((a) => a !== ask);
    renderDups();
    lastSig = '';
    lastDupSig = '';
    refresh({ fresh: true });
  }

  // ───────── メモ（取り込んだ直後に、声で残す） ─────────
  // 読み取りが終わる前に残したメモは、名刺に置いてある。読み取りが終わって名前のある人に結びついたら、その人のメモへ移す。
  let settling = false;
  let queueBusy = false; // 保存待ち・送っている途中の名刺がある
  function maybeSettleMemos() {
    // 表と裏をまとめている途中は待つ（裏面に残したメモを、表の人へ連れていってから移す）
    // 重なりを確かめている途中・聞いている途中の名刺も待つ（答えが「別の人」なら、メモはその人のものなので）
    if (settling || pairing || queueBusy || dupChecking) return;
    const ready = cards.some((c) => {
      const p = c.person_id ? peopleMap.get(c.person_id) : null;
      return c.status === 'done' && c.dup_state && (c.memo || '').trim() && p && (p.name || '').trim();
    });
    if (!ready) return;
    settling = true;
    db.settleCardMemos().then((n) => {
      if (!alive || !n) return;
      lastSig = '';
      refresh({ fresh: true });
    }).catch(() => { /* 移せなくても、メモは名刺に残っている。次に開いたときに、もう一度ためす */ })
      .finally(() => { settling = false; });
  }

  function openMemo(cardId) {
    const local = cards.find((c) => c.id === cardId) || null;
    const target = (card, person) => {
      const toPerson = !!(card && card.status === 'done' && person && (person.name || '').trim());
      const pend = queue.getPendingMemos()[cardId];
      return {
        personId: toPerson ? person.id : null,
        who: toPerson ? person.name : '',
        text: pend ? pend.text : (toPerson ? db.joinMemo(person.memo, card.memo) : ((card && card.memo) || '')),
      };
    };
    let cur = target(local, local && local.person_id ? peopleMap.get(local.person_id) : null);
    const ov = elFrom(html`
      <div class="modal-ov modal-ov-form" role="dialog" aria-modal="true">
        <form class="modal" novalidate>
          <h2 id="memo-title">メモ${cur.who ? `（${cur.who} さん）` : ''}</h2>
          <label class="lbl" for="memo-text">右のマイクを押して、声で入れられます</label>
          <textarea class="input memo-input" id="memo-text" name="memo" rows="4" maxlength="4000" placeholder="例：動画編集に興味あり。来月あたりに打ち合わせしたい">${cur.text}</textarea>
          <div class="modal-btns">
            <button type="button" class="btn" data-act="cancel">やめる</button>
            <button type="submit" class="btn btn-primary">保存する</button>
          </div>
        </form>
      </div>`);
    const form = $('form', ov);
    const ta = $('#memo-text', ov);
    const voice = attachVoice(ta, { append: true });
    let open = true;
    let pressedInside = false;
    const shut = () => { open = false; ov.remove(); };
    ov.addEventListener('pointerdown', (e) => { pressedInside = e.target !== ov; });
    ov.addEventListener('click', (e) => {
      const inside = pressedInside;
      pressedInside = false;
      if ((e.target === ov && !inside) || e.target.closest('[data-act="cancel"]')) { voice.cancel(); shut(); }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      voice.commit();
      queue.setPendingMemo(cardId, { text: ta.value.trim(), person_id: cur.personId });
      shut();
      if (navigator.onLine !== false) { try { await queue.flushMemos(); } catch (e2) { /* あとで自動で書く */ } }
      toast(queue.getPendingMemos()[cardId]
        ? 'メモをこの端末に置きました。サーバーへは、つながったときに自動で保存します'
        : 'メモを保存しました', 'ok');
      lastSig = '';
      if (alive) refresh({ fresh: true });
    });
    document.body.appendChild(ov);
    // サーバーの今の中身を読み直す（ほかの端末で書いた分・読み取りが終わって人が決まった分）。もう打ちはじめていたら、さわらない
    if (local) {
      const first = ta.value;
      db.getMemoState(cardId).then((st) => {
        if (!open || !st || ta.value !== first) return;
        cur = target(st.card, st.person);
        ta.value = cur.text;
        $('#memo-title', ov).textContent = `メモ${cur.who ? `（${cur.who} さん）` : ''}`;
      }).catch(() => { /* 電波が無ければ、手もとの写しのままで書ける */ });
    }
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

  // 小さな画像が縦長なら、縦長の枠にする（保存待ち・同じ人かもの欄も。load は上へ伝わらないので capture で受ける）
  page.addEventListener('load', (e) => {
    const box = e.target.closest && e.target.closest('.thumb');
    if (box) box.classList.toggle('tall', e.target.naturalHeight > e.target.naturalWidth);
  }, true);
  page.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'retry') retryRead(btn);
    else if (act === 'delete-card') deleteCard(btn);
    else if (act === 'drop-entry') dropEntry(btn);
    else if (act === 'memo') openMemo(btn.dataset.id);
    else if (act === 'dup-same') answerDup(btn, 'same');
    else if (act === 'dup-other') answerDup(btn, 'other');
    else if (act === 'dup-drop') answerDup(btn, 'drop');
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
