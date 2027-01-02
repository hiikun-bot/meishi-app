// 人の画面。名刺の画像・名前など・会社と肩書・連絡先・出会い・お礼メールの下書き。

import * as db from './db.js';
import { attachVoice } from './voice.js';
import {
  html, setHtml, elFrom, $, $$, toast, confirmDialog, busy, seqLabel, store,
  fmtDateTimeJST, fmtShortJST, fmtDateOnly, buildMailto, buildGmail, gmailKind,
  stripSignature, gmailSignPrefs, cachedGmailSign, GMAIL_SIGN_KEY,
  CONTACT_KINDS, contactKindLabel, contactHref, openLightbox,
} from './util.js';
import { nameKey } from './dup.js';

// 「Gmail で開く」を押してから、Gmail のアプリが開かなかったと見るまでの時間
const GMAIL_WAIT_MS = 2500;

// メモをもとに文面を作り直す（AI に頼む）ときの決まり
const COMPOSE_KEY = 'meishi.compose';          // 頼んだ記録（人ごと。{ job, at }）。画面を閉じて戻ってきても、続きを見られるように
const COMPOSE_KEEP_MS = 24 * 60 * 60 * 1000;   // 記録を覚えておく長さ（「前の文面に戻す」を出しておく長さ）
const COMPOSE_POLL_SEC = 4;                    // 何秒おきに、終わったかを見に行くか
const COMPOSE_SLOW_MS = 5 * 60 * 1000;         // これを過ぎたら「まだ終わっていません」と伝える（見に行くのは続ける）
const COMPOSE_STOP_MS = 20 * 60 * 1000;        // これを過ぎたら、見に行くのをやめる

export function mountPerson(root, ctx, personId) {
  let alive = true;
  let data = null;
  let composeState = null;   // null | { phase: 'starting'|'running'|'done'|'error', job, at, mail_id, before_body, after_body, error }
  let composeTimer = null;
  let composeChecked = false;

  setHtml(root, html`<div class="page person"><p class="empty">読み込み中…</p></div>`);
  const page = $('.person', root);

  // ───────── 表示 ─────────

  function contactRow(c) {
    const href = contactHref(c.kind, c.value);
    return html`
      <li class="contact-row" data-id="${c.id}">
        <span class="contact-kind">${contactKindLabel(c.kind)}</span>
        <span class="contact-val">
          ${href
            ? html`<a href="${href}" ${c.kind === 'tel' || c.kind === 'email' ? '' : html`target="_blank" rel="noopener noreferrer"`}>${c.value}</a>`
            : html`<span>${c.value}</span>`}
          ${c.label ? html`<small>${c.label}</small>` : ''}
        </span>
        <span class="contact-btns">
          <button type="button" class="btn btn-small" data-act="edit-contact" data-id="${c.id}">直す</button>
          <button type="button" class="btn btn-small btn-danger-outline" data-act="del-contact" data-id="${c.id}">消す</button>
        </span>
      </li>`;
  }

  /** 作り直しのボタンと、進み具合を出す場所。label は、ボタンの言葉 */
  function composeBox(label) {
    return html`
      <div class="compose-box">
        <button type="button" class="btn" data-act="compose" data-label="${label}">${label}</button>
        <p class="note">上の「メモ」に残した内容（話したこと・相手の関心）をくみ取って、AI が本文を書きます。30秒ほどかかります。相手へは送りません（この下書きが変わるだけです）。</p>
        <p class="msg msg-info compose-status" role="status" hidden></p>
        <button type="button" class="btn btn-text" data-act="compose-undo" hidden>前の文面に戻す</button>
      </div>`;
  }

  /** 作り直しで書きかわる下書き（いちばん新しい下書き）。無ければ null */
  const composeTarget = () => data.mails.find((x) => x.status === 'draft') || null;

  // 「Gmail で開く」の開き先（iPhone / iPad は Gmail アプリ、パソコンはブラウザの Gmail。Android などは '' ＝ メールアプリに任せる）
  const GMAIL = gmailKind();
  /** 送るときに押すボタンの名前（案内の文で使う） */
  const OPEN_LABEL = GMAIL ? 'Gmail で開く' : 'メールアプリで開く';

  // 「Gmail に入れた署名を使う」（設定）。オンの端末では、Gmail に渡す本文から、文字の署名を外す（署名が2つ並ばないように）。
  // 下書きそのものと、「ほかのメールアプリで開く」に渡す本文は変えない。まず端末の控えで出し、裏で設定を読み直す。
  let signPrefs = cachedGmailSign(store.get(GMAIL_SIGN_KEY, null));
  const signOff = () => !!GMAIL && signPrefs[GMAIL] === true;
  const gmailBody = (body) => (signOff() ? stripSignature(body, signPrefs.signature) : body);
  const SIGN_NOTE = GMAIL === 'web'
    ? '署名は、Gmail に入れてある署名を使います（文字の署名は外して渡します）。Gmail が開いたら、下に並んでいるペンのマーク（署名を挿入）から、署名を選んでください。'
    : '署名は、Gmail に入れてある署名を使います（文字の署名は外して渡します）。Gmail が開いたら、署名が入っているかを確かめてから送ってください。';
  async function refreshSignPrefs() {
    if (!GMAIL) return;
    try {
      const next = gmailSignPrefs(await db.getSettings());
      store.set(GMAIL_SIGN_KEY, next);
      const before = JSON.stringify(signPrefs);
      signPrefs = next;
      if (alive && JSON.stringify(signPrefs) !== before) for (const sec of $$('.mail', page)) refreshMailLink(sec);
    } catch (_) { /* 読めなければ、端末の控えのままにする */ }
  }

  function mailBlock(m) {
    const sent = m.status === 'sent';
    const target = composeTarget();
    const fields = { to: m.to_email, subject: m.subject, body: m.body };
    const mailto = buildMailto(fields);
    const g = GMAIL ? buildGmail({ ...fields, body: gmailBody(fields.body) }, GMAIL) : null;
    // 主のボタン。Gmail が使える端末では「Gmail で開く」、それ以外は今までどおり「メールアプリで開く」
    let opener = html`<a class="btn btn-primary" data-act="open-mail" href="${mailto}">メールアプリで開く</a>`;
    if (GMAIL === 'app') opener = html`<a class="btn btn-primary" data-act="open-gmail" href="${g.href}">Gmail で開く</a>`;
    if (GMAIL === 'web') opener = html`<a class="btn btn-primary" data-act="open-gmail" target="_blank" rel="noopener" href="${g.href}">Gmail で開く</a>`;
    return html`
      <section class="panel mail" data-mail="${m.id}">
        <h2>お礼メールの下書き</h2>
        ${sent ? html`<p class="msg msg-ok sent-mark">送信済み（${fmtDateTimeJST(m.sent_at)}）</p>` : ''}
        ${m.status === 'skipped' ? html`<p class="msg msg-info">このメールは「送らない」になっています</p>` : ''}
        <label class="lbl">宛先
          <input class="input" name="to" type="email" inputmode="email" autocapitalize="off" autocorrect="off" spellcheck="false" value="${m.to_email || ''}">
        </label>
        <label class="lbl">件名
          <input class="input" name="subject" value="${m.subject || ''}">
        </label>
        <label class="lbl">本文
          <textarea class="input" name="body" rows="12">${m.body || ''}</textarea>
        </label>
        ${target && target.id === m.id ? composeBox('メモをもとに、文面を作り直す') : ''}
        <div class="stack">
          <button type="button" class="btn" data-act="save-mail">下書きを保存</button>
          ${opener}
          ${sent
            ? html`<button type="button" class="btn btn-text" data-act="mark-draft">下書きに戻す</button>`
            : html`<button type="button" class="btn" data-act="mark-sent">送信済みにする</button>`}
          ${GMAIL ? html`<a class="btn btn-text" data-act="open-mail" href="${mailto}">ほかのメールアプリで開く</a>` : ''}
        </div>
        ${GMAIL ? html`
          <p class="note gmail-note">「Gmail で開く」を押すと、Gmail の新しいメールが、宛先・件名・本文の入った状態で開きます。内容と差出人を確かめて、Gmail の送信ボタンを押してください（このアプリからは送りません）。</p>
          <p class="note gmail-sign-note" ${signOff() ? '' : 'hidden'}>${SIGN_NOTE}</p>
          <p class="msg msg-info gmail-long" role="status" ${g.bodyLeft ? '' : 'hidden'}>本文が長いので、Gmail には宛先と件名だけが入ります。「Gmail で開く」を押すと本文をコピーするので、Gmail の本文の欄に貼り付けてください。</p>
          <p class="msg msg-info gmail-help" role="status" hidden>Gmail が開かないときは、Gmail のアプリが入っているか確かめてください。入っていないときは、「ほかのメールアプリで開く」が使えます。</p>` : ''}
      </section>`;
  }

  function render() {
    const { person, cards, contacts, encounters, mails } = data;
    const allImages = cards.flatMap((c) => c.images.map((im) => ({ ...im, card: c })));
    setHtml(page, html`
      <div class="page-head">
        <button type="button" class="btn btn-text back" data-act="back">‹ 戻る</button>
        <h1 class="page-title">${person.name || '（名前なし）'}</h1>
      </div>

      ${allImages.length ? html`
        <section class="img-strip" aria-label="名刺の画像">
          ${allImages.map((im) => html`
            <button type="button" class="img-btn${im.height > im.width ? ' tall' : ''}" data-act="zoom" data-path="${im.storage_path}" data-cap="${seqLabel(im.seq)}">
              <img data-path="${im.storage_path}" alt="名刺の画像（${seqLabel(im.seq)}）" decoding="async">
              <span>${seqLabel(im.seq)}</span>
            </button>`)}
        </section>
        <p class="note center">画像を押すと大きく見られます</p>` : ''}

      ${cards.flatMap((c) => (c.merged || []).map((m) => html`
        <div class="merged-note" data-front="${c.id}" data-back="${m.card_id}">
          <p class="note">${m.seqs.length ? m.seqs.map(seqLabel).join('・') : '裏面'}の写真は、続けて撮った別の写真を、${m.by === 'auto' ? '自動で' : ''}この人にまとめたものです（${fmtShortJST(m.captured_at)} に撮影）。</p>
          <button type="button" class="btn btn-small" data-act="split">別の人に分ける</button>
        </div>`))}

      ${cards.length ? html`
        <div class="stack img-add">
          ${cards.map((c) => html`
            <a class="btn" data-act-link="add-photo" href="#/capture/${c.id}">＋ ${cards.length > 1 ? `${fmtShortJST(c.captured_at || c.created_at)} の名刺に` : ''}写真を足す（裏面など）</a>`)}
          <p class="note center">足すと、全部の写真を合わせて、もう一度読み取ります</p>
        </div>` : ''}

      <section class="panel" data-block="person">
        <h2>名前など</h2>
        <label class="lbl">名前<input class="input" name="name" value="${person.name || ''}" autocomplete="off"></label>
        <label class="lbl">ふりがな<input class="input" name="kana" value="${person.kana || ''}" autocomplete="off"></label>
        <label class="lbl">ローマ字<input class="input" name="roman" value="${person.roman || ''}" autocomplete="off" autocapitalize="words"></label>
        <label class="lbl" for="person-memo">メモ（右のマイクを押して、声でも入れられます）</label>
        <textarea class="input memo-input" id="person-memo" name="memo" rows="4" maxlength="4000">${person.memo || ''}</textarea>
        <button type="button" class="btn btn-primary" data-act="save-person">名前などを保存</button>
      </section>

      <section class="panel">
        <h2>名刺（会社・肩書）</h2>
        ${cards.length ? cards.map((c) => html`
          <div class="card-edit" data-card="${c.id}">
            <p class="note">${fmtShortJST(c.captured_at || c.created_at)} に撮影${c.event ? `・${c.event.name}` : ''}</p>
            <label class="lbl">会社<input class="input" name="company" value="${c.company || ''}" autocomplete="off"></label>
            <label class="lbl">肩書<input class="input" name="title" value="${c.title || ''}" autocomplete="off"></label>
            <button type="button" class="btn" data-act="save-card">会社・肩書を保存</button>
            ${cards.length > 1 && c.status === 'done' ? html`<button type="button" class="btn btn-text" data-act="detach-card">この名刺を、別の人に分ける</button>` : ''}
          </div>`) : html`<p class="empty">名刺はありません</p>`}
      </section>

      <section class="panel" id="org-mates" hidden></section>

      <section class="panel">
        <h2>連絡先</h2>
        ${contacts.length
          ? html`<ul class="contact-list">${contacts.map(contactRow)}</ul>`
          : html`<p class="empty">連絡先はまだありません</p>`}
        <button type="button" class="btn" data-act="add-contact">＋ 連絡先を足す</button>
      </section>

      <section class="panel">
        <h2>出会い</h2>
        ${encounters.length
          ? html`<ul class="enc-list">${encounters.map((e) => html`
              <li><span class="enc-date">${fmtDateOnly(e.met_on) || '日付なし'}</span><span>${e.event ? e.event.name : '（会の指定なし）'}</span></li>`)}</ul>`
          : html`<p class="empty">記録はまだありません</p>`}
      </section>

      ${mails.length
        ? mails.slice(0, 5).map(mailBlock)
        : html`
          <section class="panel">
            <h2>お礼メールの下書き</h2>
            <p class="empty">下書きはまだありません</p>
            <button type="button" class="btn" data-act="new-mail">下書きを作る</button>
            ${composeBox('メモをもとに、下書きを作る')}
          </section>`}

      <section class="panel">
        <h2>同じ人が、2人に分かれているとき</h2>
        <p class="note">この人を、もう1人のほうにまとめます。</p>
        <button type="button" class="btn" data-act="merge-person">ほかの人とまとめる</button>
      </section>

      <button type="button" class="btn btn-danger-outline btn-big" data-act="delete-person">この人を削除</button>
    `);
    loadImages();
    const memoEl = $('#person-memo', page);
    if (memoEl) attachVoice(memoEl, { append: true });
    loadMates();
    paintCompose();
    resumeCompose();
  }

  /** 同じ組織の人（名刺の会社名が同じ人）を、あとから読みこんで出す。居なければ欄ごと出さない */
  async function loadMates() {
    const box = $('#org-mates', page);
    const companies = data.cards.map((c) => c.company).filter(Boolean);
    if (!box || !companies.length) return;
    let mates = [];
    try {
      mates = await db.listOrgMates(personId, companies);
    } catch (e) {
      return; // 出せなくても、ほかは使える
    }
    if (!alive || !mates.length || !box.isConnected) return;
    setHtml(box, html`
      <h2>同じ組織の人（${mates.length}人）</h2>
      <p class="note">名刺の会社名が同じ人を、自動でまとめています。</p>
      <ul class="people-list">
        ${mates.map((m) => html`
          <li>
            <a class="person-row" href="#/person/${m.id}">
              <span class="row-name">${m.name || '（名前なし）'}${m.kana ? html` <small>${m.kana}</small>` : ''}</span>
              ${m.title ? html`<span class="row-sub">${m.title}</span>` : ''}
            </a>
          </li>`)}
      </ul>`);
    box.hidden = false;
  }

  async function loadImages() {
    for (const img of page.querySelectorAll('img[data-path]')) {
      try {
        const url = await db.signedUrl(img.dataset.path);
        if (!alive) return;
        // 大きさの記録がない写真は、開いてから縦長かどうかを決める
        img.onload = () => { const b = img.closest('.img-btn'); if (b) b.classList.toggle('tall', img.naturalHeight > img.naturalWidth); };
        img.src = url;
      } catch (e) {
        /* 画像が出せなくても、ほかは使える */
      }
    }
  }

  async function load() {
    try {
      const bundle = await db.getPersonBundle(personId);
      if (!alive) return;
      if (!bundle) {
        setHtml(page, html`
          <p class="msg msg-error">この人は見つかりませんでした（消されたかもしれません）</p>
          <a class="btn" href="#/home">ホームへ戻る</a>`);
        return;
      }
      data = bundle;
      render();
    } catch (e) {
      if (!alive) return;
      setHtml(page, html`
        <p class="msg msg-error">読み込めませんでした：${e.message}</p>
        <button type="button" class="btn btn-primary" data-act="reload">もう一度読み込む</button>
        <a class="btn" href="#/home">ホームへ戻る</a>`);
    }
  }

  // ───────── 連絡先の入力 ─────────

  function openContactForm(existing) {
    const ov = elFrom(html`
      <div class="modal-ov modal-ov-form" role="dialog" aria-modal="true">
        <form class="modal" novalidate>
          <h2>${existing ? '連絡先を直す' : '連絡先を足す'}</h2>
          <p class="msg msg-error" hidden></p>
          <label class="lbl" for="cf-kind">種類</label>
          <select class="input" id="cf-kind" name="kind">
            ${CONTACT_KINDS.map(([k, label]) => html`<option value="${k}" ${existing && existing.kind === k ? html`selected` : ''}>${label}</option>`)}
          </select>
          <label class="lbl" for="cf-value">内容（番号・アドレスなど）</label>
          <input class="input" id="cf-value" name="value" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" value="${existing ? existing.value : ''}">
          <label class="lbl" for="cf-label">ひとこと（「携帯」「会社」など。なくてもよい）</label>
          <input class="input" id="cf-label" name="label" autocomplete="off" value="${existing && existing.label ? existing.label : ''}">
          <div class="modal-btns">
            <button type="button" class="btn" data-act="cancel">やめる</button>
            <button type="submit" class="btn btn-primary">保存</button>
          </div>
        </form>
      </div>`);
    const form = $('form', ov);
    const err = $('.msg', ov);
    ov.addEventListener('click', (e) => {
      if (e.target === ov || e.target.closest('[data-act="cancel"]')) ov.remove();
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const value = form.value.value.trim();
      if (!value) {
        err.textContent = '内容を入れてください';
        err.hidden = false;
        return;
      }
      const row = { kind: form.kind.value, value, label: form.label.value.trim() };
      const done = busy($('button[type="submit"]', form), '保存中…');
      try {
        if (existing) await db.updateContact(existing.id, row);
        else await db.addContact({ person_id: personId, ...row });
        ov.remove();
        toast('保存しました', 'ok');
        await load();
      } catch (e2) {
        done();
        err.textContent = e2.code === '23505' ? 'この人には、同じ連絡先がすでに登録されています' : e2.message;
        err.hidden = false;
      }
    });
    document.body.appendChild(ov);
  }

  // ───────── あとから、同じ人にまとめ直す ─────────

  /** まとめる相手をえらぶ窓。名前が同じ人・同じ会社の人を先に並べる */
  async function openMergePicker() {
    const all = (await db.listPeopleIndex()).filter((p) => p.id !== personId);
    if (!alive) return;
    if (!all.length) { toast('ほかに登録されている人がいません', 'info'); return; }
    const mine = nameKey(data.person.name);
    const orgs = new Set(data.cards.map((c) => nameKey(c.company)).filter(Boolean));
    const near = (p) => (mine && nameKey(p.name) === mine ? 2 : 0) + ((p.companies || []).some((c) => orgs.has(nameKey(c))) ? 1 : 0);
    all.sort((a, b) => near(b) - near(a)); // 同じ点なら、新しい順のまま
    const ov = elFrom(html`
      <div class="modal-ov modal-ov-form" role="dialog" aria-modal="true">
        <div class="modal merge-pick">
          <h2>だれとまとめますか？</h2>
          <input class="input" type="search" placeholder="名前・会社でさがす" aria-label="名前・会社でさがす" autocomplete="off">
          <ul class="people-list merge-list"></ul>
          <div class="modal-btns"><button type="button" class="btn" data-act="cancel">やめる</button></div>
        </div>
      </div>`);
    const list = $('.merge-list', ov);
    const q = $('input', ov);
    const draw = () => {
      const key = nameKey(q.value);
      const hit = all.filter((p) => !key || nameKey([p.name, p.kana, ...(p.companies || [])].join('')).includes(key)).slice(0, 50);
      setHtml(list, hit.length
        ? html`${hit.map((p) => html`
          <li><button type="button" class="person-row" data-id="${p.id}">
            <span class="row-name">${p.name || '（名前なし）'}</span>
            <span class="row-sub">${[p.company, p.title].filter(Boolean).join('・')}</span>
          </button></li>`)}`
        : html`<li class="empty">見つかりません</li>`);
    };
    draw();
    q.addEventListener('input', draw);
    ov.addEventListener('click', async (e) => {
      if (e.target === ov || e.target.closest('[data-act="cancel"]')) { ov.remove(); return; }
      const row = e.target.closest('[data-id]');
      const to = row && all.find((p) => p.id === row.dataset.id);
      if (!to) return;
      ov.remove();
      const ok = await confirmDialog(`「${data.person.name || '（名前なし）'}」の名刺・連絡先・メモを、「${to.name || '（名前なし）'}」さんにまとめます。よろしいですか？`, { okLabel: 'まとめる' });
      if (!ok || !alive) return;
      const btn = $('[data-act="merge-person"]', page);
      const done = busy(btn, 'まとめています…');
      try {
        await db.mergePeopleByHand(to.id, personId);
        toast(`「${to.name || '（名前なし）'}」さんにまとめました`, 'ok');
        if (alive) ctx.navigate('#/person/' + to.id);
      } catch (err) {
        toast('まとめられませんでした：' + err.message, 'error');
        done();
      }
    });
    document.body.appendChild(ov);
  }

  // ───────── メモをもとに、文面を作り直す ─────────
  // AI（クラウドの Claude）が、保存してあるメモを読んで、下書きの本文を書き直す。相手へは何も送らない。
  // 頼んでから書き終わるまで30秒ほど（混んでいると、もっとかかる）。そのあいだ、終わったかどうかを数秒おきに見に行く。

  function composeMarks() {
    try { return JSON.parse(localStorage.getItem(COMPOSE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function setComposeMark(mark) {
    const all = composeMarks();
    const now = Date.now();
    for (const k of Object.keys(all)) if (!all[k] || !(now - all[k].at < COMPOSE_KEEP_MS)) delete all[k];
    if (mark) all[personId] = mark;
    else delete all[personId];
    try { localStorage.setItem(COMPOSE_KEY, JSON.stringify(all)); } catch (e) { /* 覚えられなくても続ける */ }
  }

  /** いまの様子を、ボタンと、ひとことに出す */
  function paintCompose() {
    const box = $('.compose-box', page);
    if (!box) return;
    const btn = $('[data-act="compose"]', box);
    const status = $('.compose-status', box);
    const undo = $('[data-act="compose-undo"]', box);
    const st = composeState;
    const running = !!st && (st.phase === 'starting' || st.phase === 'running');
    btn.disabled = running;
    btn.textContent = running ? 'AI が書いています…' : btn.dataset.label;
    let text = '';
    if (st && st.phase === 'starting') text = 'AI に頼んでいます…';
    if (st && st.phase === 'running') {
      const sec = Math.max(0, Math.round((Date.now() - st.at) / 1000));
      text = Date.now() - st.at > COMPOSE_SLOW_MS
        ? 'まだ終わっていません。混み合っているようです。この画面を閉じても、続きは進みます（あとで開くと、できた文面が入っています）。'
        : `AI がメモを読んで、文面を書いています（${sec}秒）。ふつう30秒ほどで終わります。この画面を閉じても、続きは進みます。`;
    }
    if (st && st.phase === 'done') text = `文面を作り直しました。内容を確かめて、直したいところを直してから、「${OPEN_LABEL}」で送ってください。`;
    if (st && st.phase === 'error') text = '作り直せませんでした：' + (st.error || '理由が分かりません');
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle('msg-error', !!st && st.phase === 'error');
    status.classList.toggle('msg-info', !st || st.phase !== 'error');
    // 「前の文面に戻す」は、作り直す前の文面があって、いまの本文と違うときだけ
    const section = st && st.phase === 'done' ? page.querySelector(`.mail[data-mail="${st.mail_id}"]`) : null;
    const before = st && st.phase === 'done' ? String(st.before_body || '') : '';
    undo.hidden = !(section && before.trim() && $('[name="body"]', section).value !== before);
  }

  function stopComposeWatch() {
    clearInterval(composeTimer);
    composeTimer = null;
  }

  /**
   * サーバーから聞いた仕事の様子を、画面に映す。fresh＝いま終わったところ（本文を入れ替える）。
   * サーバーが返すのは、この人のいちばん新しい仕事。頼んだ仕事と番号が違っても（ほかの端末から頼み直した など）、新しいほうを追う
   */
  async function applyComposeJob(job, fresh) {
    if (!composeState || !job) return;
    composeState.job = job.id;
    if (job.status === 'done') {
      stopComposeWatch();
      composeState = { phase: 'done', job: job.id, at: composeState.at, mail_id: job.mail_id, before_body: job.before_body || '', after_body: job.after_body || '' };
      if (fresh) {
        const section = page.querySelector(`.mail[data-mail="${job.mail_id}"]`);
        const m = data.mails.find((x) => x.id === job.mail_id);
        if (section && m) {
          m.body = job.after_body || '';
          $('[name="body"]', section).value = m.body;
          refreshMailLink(section);
        } else {
          await load(); // 下書きが無かった人。新しくできた下書きを読みこんで出す
        }
        if (alive) toast('文面を作り直しました', 'ok');
      }
    } else if (job.status === 'error') {
      stopComposeWatch();
      composeState = { phase: 'error', error: job.error || '文面を作れませんでした' };
      setComposeMark(null);
    }
    paintCompose();
  }

  /** 終わったかどうかを、数秒おきに見に行く */
  function watchCompose() {
    stopComposeWatch();
    let tick = 0;
    let asking = false;
    composeTimer = setInterval(async () => {
      if (!alive || !composeState || composeState.phase !== 'running') { stopComposeWatch(); return; }
      tick += 1;
      paintCompose();
      if (Date.now() - composeState.at > COMPOSE_STOP_MS) {
        stopComposeWatch();
        composeState = { phase: 'error', error: '時間内に終わりませんでした。もう一度お試しください' };
        setComposeMark(null);
        paintCompose();
        return;
      }
      if (tick % COMPOSE_POLL_SEC !== 0 || asking) return;
      asking = true;
      try {
        const res = await db.compose('status', { person_id: personId });
        if (alive) await applyComposeJob(res.job, true);
      } catch (e) {
        /* 電波が切れても、次の回でまた見に行く */
      }
      asking = false;
    }, 1000);
  }

  /** この人の作り直しを頼んだ記録があれば、続きを見る（画面を閉じて戻ってきたとき） */
  async function resumeCompose() {
    if (composeChecked) return;
    composeChecked = true;
    const mark = composeMarks()[personId];
    if (!mark || !mark.job || !(Date.now() - mark.at < COMPOSE_KEEP_MS)) return;
    try {
      const res = await db.compose('status', { person_id: personId });
      if (!alive || composeState || !res.job) return;
      composeState = { phase: 'running', job: res.job.id, at: mark.at };
      if (res.job.status === 'queued' || res.job.status === 'fetched') watchCompose();
      await applyComposeJob(res.job, false);
      paintCompose();
    } catch (e) {
      /* 見られなくても、ほかは使える */
    }
  }

  async function startCompose() {
    if (composeState && (composeState.phase === 'starting' || composeState.phase === 'running')) return;
    const memoEl = $('#person-memo', page);
    const memoNow = (memoEl ? memoEl.value : data.person.memo || '').trim();
    if (!memoNow) {
      toast('先に、上の「メモ」に、話した内容を入れてください（マイクを押すと、声でも入れられます）', 'info', 6000);
      if (memoEl) {
        memoEl.scrollIntoView({ block: 'center' });
        memoEl.focus({ preventScroll: true });
      }
      return;
    }
    composeState = { phase: 'starting' };
    paintCompose();
    try {
      // AI が読むのは、サーバーに保存してあるメモ。書きかけがあれば、先に保存する（名前などは、さわらない）
      if (memoNow !== String(data.person.memo || '').trim()) {
        await db.savePersonMemo(personId, memoNow);
        data.person.memo = memoNow;
      }
      // 本文の書きかけも保存しておく（「前の文面に戻す」で、いま見えている文面に戻せるように）
      const target = composeTarget();
      const section = target ? page.querySelector(`.mail[data-mail="${target.id}"]`) : null;
      if (section) {
        const f = mailFields(section);
        await db.saveMail(target.id, f);
        Object.assign(target, f);
      }
      const res = await db.compose('request', { person_id: personId });
      if (!alive) return;
      composeState = { phase: 'running', job: res.job_id, at: Date.now() };
      setComposeMark({ job: res.job_id, at: composeState.at });
      watchCompose();
    } catch (err) {
      composeState = { phase: 'error', error: err.message };
    }
    paintCompose();
  }

  async function undoCompose(btn) {
    const st = composeState;
    if (!st || st.phase !== 'done') return;
    const section = page.querySelector(`.mail[data-mail="${st.mail_id}"]`);
    if (!section) return;
    const ok = await confirmDialog('本文を、作り直す前の文面に戻します。よろしいですか？', { okLabel: '戻す' });
    if (!ok) return;
    const done = busy(btn, '戻しています…');
    try {
      const f = { ...mailFields(section), body: st.before_body };
      await db.saveMail(st.mail_id, f);
      $('[name="body"]', section).value = st.before_body;
      const m = data.mails.find((x) => x.id === st.mail_id);
      if (m) m.body = st.before_body;
      refreshMailLink(section);
      composeState = null;
      setComposeMark(null);
      toast('前の文面に戻しました', 'ok');
    } catch (err) {
      toast('戻せませんでした：' + err.message, 'error');
    }
    done();
    paintCompose();
  }

  // ───────── 操作 ─────────

  const mailFields = (section) => ({
    to_email: $('[name="to"]', section).value.trim(),
    subject: $('[name="subject"]', section).value,
    body: $('[name="body"]', section).value,
  });

  // メールアプリに渡す本文は、画面に出ているとおり（言葉は書きかえない）
  function refreshMailLink(section) {
    const f = mailFields(section);
    const fields = { to: f.to_email, subject: f.subject, body: f.body };
    const a = $('[data-act="open-mail"]', section);
    if (a) a.href = buildMailto(fields);
    const gm = $('[data-act="open-gmail"]', section);
    if (gm) {
      const g = buildGmail({ ...fields, body: gmailBody(fields.body) }, GMAIL);
      gm.href = g.href;
      gm.dataset.bodyLeft = g.bodyLeft ? '1' : '';
      const long = $('.gmail-long', section);
      if (long) long.hidden = !g.bodyLeft;
      const sign = $('.gmail-sign-note', section);
      if (sign) sign.hidden = !signOff();
    }
  }

  /**
   * 「Gmail で開く」を押したあとの手当て（開くこと自体はリンクに任せる）。
   * ・本文が長くて Gmail に渡せなかったとき（パソコン）: 本文をコピーして、貼り付けてもらう
   * ・iPhone / iPad: 少し待っても画面が前に出たままなら、Gmail のアプリが開いていない。別の開き方を案内する
   *   （Gmail が開くと、このアプリは裏に回る。Safari の「Gmail で開きますか？」が出ている間も前に出たままなので、案内は出しっぱなしにする）
   */
  /** 出した案内が、画面の外や下のメニューの裏に隠れないよう、見えるところまで動かす */
  const showNote = (el) => { try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) { /* 古い端末では何もしない */ } };

  function afterGmail(section, btn, body) {
    if (btn.dataset.bodyLeft === '1') {
      const long = $('.gmail-long', section);
      const say = (text) => { if (long) { long.textContent = text; long.hidden = false; showNote(long); } };
      const failed = () => say('本文が長くて、Gmail に入れられませんでした。上の「本文」をコピーして、Gmail の本文の欄に貼り付けてください。');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(body)
          .then(() => say('本文が長いので、Gmail には宛先と件名だけを入れました。本文はコピーしてあります。Gmail の本文の欄に貼り付けてください。'))
          .catch(failed);
      } else failed();
      return;
    }
    if (GMAIL !== 'app') return;
    const help = $('.gmail-help', section);
    if (!help) return;
    let left = false;
    const onHide = () => { if (document.visibilityState === 'hidden') left = true; };
    document.addEventListener('visibilitychange', onHide);
    setTimeout(() => {
      document.removeEventListener('visibilitychange', onHide);
      if (!left && document.visibilityState === 'visible' && help.isConnected) { help.hidden = false; showNote(help); }
    }, GMAIL_WAIT_MS);
  }

  page.addEventListener('input', (e) => {
    const section = e.target.closest('.mail');
    if (section) {
      refreshMailLink(section);
      if (composeState && composeState.phase === 'done') paintCompose(); // 本文を直したら「前の文面に戻す」の出し方を見直す
    }
  });

  page.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;

    if (act === 'back') {
      if (history.length > 1) history.back();
      else ctx.navigate('#/home');
      return;
    }
    if (act === 'reload') { load(); return; }
    if (!data) return;

    if (act === 'zoom') {
      try {
        openLightbox(await db.signedUrl(btn.dataset.path), `名刺の画像（${btn.dataset.cap}）`);
      } catch (err) {
        toast('画像を開けませんでした：' + err.message, 'error');
      }
      return;
    }

    if (act === 'save-person') {
      const block = btn.closest('[data-block="person"]');
      const done = busy(btn, '保存中…');
      try {
        const row = {
          name: $('[name="name"]', block).value.trim(),
          kana: $('[name="kana"]', block).value.trim(),
          roman: $('[name="roman"]', block).value.trim(),
          memo: $('[name="memo"]', block).value,
        };
        await db.updatePerson(personId, row);
        Object.assign(data.person, row);
        $('.page-title', page).textContent = row.name || '（名前なし）';
        toast('保存しました', 'ok');
      } catch (err) {
        toast('保存できませんでした：' + err.message, 'error');
      }
      done();
      return;
    }

    if (act === 'save-card') {
      const block = btn.closest('[data-card]');
      const done = busy(btn, '保存中…');
      try {
        await db.updateCard(block.dataset.card, {
          company: $('[name="company"]', block).value.trim(),
          title: $('[name="title"]', block).value.trim(),
        });
        toast('保存しました', 'ok');
      } catch (err) {
        toast('保存できませんでした：' + err.message, 'error');
      }
      done();
      return;
    }

    if (act === 'add-contact') { openContactForm(null); return; }
    if (act === 'edit-contact') {
      const c = data.contacts.find((x) => x.id === btn.dataset.id);
      if (c) openContactForm(c);
      return;
    }
    if (act === 'del-contact') {
      const c = data.contacts.find((x) => x.id === btn.dataset.id);
      if (!c) return;
      const ok = await confirmDialog(`${contactKindLabel(c.kind)}「${c.value}」を消します。よろしいですか？`, { okLabel: '消す', danger: true });
      if (!ok) return;
      try {
        await db.deleteContact(c.id);
        toast('消しました', 'ok');
        await load();
      } catch (err) {
        toast('消せませんでした：' + err.message, 'error');
      }
      return;
    }

    if (act === 'compose') { startCompose(); return; }
    if (act === 'compose-undo') { undoCompose(btn); return; }

    if (act === 'new-mail') {
      const done = busy(btn, '作っています…');
      try {
        const firstMail = data.contacts.find((c) => c.kind === 'email');
        await db.createMail({ person_id: personId, to_email: firstMail ? firstMail.value : '' });
        await load();
      } catch (err) {
        toast('作れませんでした：' + err.message, 'error');
        done();
      }
      return;
    }

    const section = btn.closest('.mail');
    if (section) {
      const mailId = section.dataset.mail;
      if (act === 'open-mail' || act === 'open-gmail') {
        // リンクはそのまま開かせる（メールアプリ／Gmail が立ち上がる）。その裏で下書きも保存しておく。
        const f = mailFields(section);
        refreshMailLink(section);
        db.saveMail(mailId, f).catch(() => {});
        if (act === 'open-gmail') afterGmail(section, btn, gmailBody(f.body));
        return;
      }
      if (act === 'save-mail') {
        const done = busy(btn, '保存中…');
        try {
          await db.saveMail(mailId, mailFields(section));
          toast('下書きを保存しました', 'ok');
        } catch (err) {
          toast('保存できませんでした：' + err.message, 'error');
        }
        done();
        return;
      }
      if (act === 'mark-sent' || act === 'mark-draft') {
        const done = busy(btn, '記録中…');
        try {
          await db.saveMail(mailId, mailFields(section));
          if (act === 'mark-sent') await db.markMailSent(mailId);
          else await db.markMailDraft(mailId);
          toast(act === 'mark-sent' ? '送信済みにしました' : '下書きに戻しました', 'ok');
          await load();
        } catch (err) {
          toast('記録できませんでした：' + err.message, 'error');
          done();
        }
        return;
      }
    }

    if (act === 'merge-person') {
      const done = busy(btn, '読み込み中…');
      try {
        await openMergePicker();
      } catch (err) {
        toast('一覧を読み込めませんでした：' + err.message, 'error');
      }
      done();
      return;
    }

    if (act === 'detach-card') {
      const ok = await confirmDialog('この名刺と、この名刺で入った連絡先を、別の人として分けます。メモは、いまの人に残ります。よろしいですか？', { okLabel: '分ける' });
      if (!ok) return;
      const done = busy(btn, '分けています…');
      try {
        const id = await db.detachCards([btn.closest('[data-card]').dataset.card]);
        toast('別の人に分けました', 'ok');
        if (alive) ctx.navigate('#/person/' + id);
      } catch (err) {
        toast('分けられませんでした：' + err.message, 'error');
        done();
      }
      return;
    }

    if (act === 'split') {
      const box = btn.closest('.merged-note');
      const ok = await confirmDialog('この写真を、別の人として分けます。分けたあとは、自動ではまとめません。よろしいですか？', { okLabel: '分ける' });
      if (!ok) return;
      const done = busy(btn, '分けています…');
      try {
        await db.splitMerged(box.dataset.front, box.dataset.back);
        toast('別の人に分けました。一覧に「（名前なし）」として出ます', 'ok', 5000);
        await load();
      } catch (err) {
        toast('分けられませんでした：' + err.message, 'error');
        done();
      }
      return;
    }

    if (act === 'delete-person') {
      const name = data.person.name || 'この人';
      const ok = await confirmDialog(`「${name}」を削除します。名刺の画像・連絡先・メールの下書きも一緒に消え、元には戻せません。よろしいですか？`, { okLabel: '削除する', danger: true });
      if (!ok) return;
      const done = busy(btn, '削除しています…');
      try {
        await db.deletePerson(personId);
        toast('削除しました', 'ok');
        ctx.navigate('#/list');
      } catch (err) {
        toast('削除できませんでした：' + err.message, 'error');
        done();
      }
    }
  });

  load();
  refreshSignPrefs();
  return () => {
    alive = false;
    stopComposeWatch();
  };
}
