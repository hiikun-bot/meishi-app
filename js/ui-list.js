// 一覧。全員（最大1000人）を出して、名前・ふりがな・会社・連絡先でしぼり込む。
// しぼり込みはスマホの中だけで行う（打つたびにサーバーへ聞きに行かない）。

import * as db from './db.js';
import { html, setHtml, $, store } from './util.js';
import { groupByOrg } from './pair.js';

const SORT_KEY = 'meishi.listSort';
const SHOW_MAX = 300; // 一度に画面へ出す人数（多すぎると重くなるため）

/**
 * 検索しやすい形にそろえる：全角英数→半角、大文字→小文字、カタカナ→ひらがな、空白を取る。
 * 「ヤマダ」「やまだ」「ＹＡＭＡＤＡ」のどれで打っても当たるようにする。
 */
export function normalizeForSearch(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/[\s　]+/g, '');
}

/** 1人分の「検索される文字のかたまり」を作る */
export function buildHaystack(p) {
  const parts = [p.name, p.kana, p.roman, p.company, p.title, ...(p.companies || []), ...(p.contacts || [])];
  const base = parts.map(normalizeForSearch).join('\n');
  // 電話番号は、ハイフンなしで打っても当たるように数字だけの形も足す
  const digits = (p.contacts || []).map((v) => String(v).normalize('NFKC').replace(/[^\d]/g, '')).filter((d) => d.length >= 4).join('\n');
  return base + '\n' + digits;
}

/** しぼり込み。空白で区切った言葉が全部入っている人だけ残す */
export function filterPeople(people, query) {
  const words = String(query || '').split(/[\s　]+/).map(normalizeForSearch).filter(Boolean);
  if (!words.length) return people;
  return people.filter((p) => words.every((w) => p.hay.includes(w) || (/^[\d-]+$/.test(w) && p.hay.includes(w.replace(/-/g, '')))));
}

export function mountList(root) {
  let alive = true;
  let people = [];
  let sort = ['new', 'kana', 'org'].includes(store.get(SORT_KEY, 'new')) ? store.get(SORT_KEY, 'new') : 'new';

  setHtml(root, html`
    <div class="page list">
      <h1 class="page-title">一覧</h1>
      <div class="search-box">
        <input class="input" id="list-q" type="search" inputmode="search" enterkeyhint="search" autocomplete="off"
               autocapitalize="off" autocorrect="off" spellcheck="false"
               placeholder="名前・会社・電話・メールで探す" aria-label="名前・会社・電話・メールで探す">
      </div>
      <div class="seg seg-3" role="group" aria-label="並び順">
        <button type="button" data-sort="new">新しい順</button>
        <button type="button" data-sort="kana">あいうえお順</button>
        <button type="button" data-sort="org">組織ごと</button>
      </div>
      <p class="note" id="list-count"></p>
      <ul class="people-list" id="people-list"><li class="empty">読み込み中…</li></ul>
    </div>`);

  const page = $('.list', root);
  const input = $('#list-q', root);
  const listEl = $('#people-list', root);
  const countEl = $('#list-count', root);

  function sorted(list) {
    if (sort === 'kana') {
      const key = (p) => p.kana || p.name || '';
      return [...list].sort((a, b) => {
        const ka = key(a), kb = key(b);
        if (!ka && kb) return 1;
        if (ka && !kb) return -1;
        return ka.localeCompare(kb, 'ja');
      });
    }
    return [...list].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }

  function render() {
    for (const b of page.querySelectorAll('[data-sort]')) b.classList.toggle('on', b.dataset.sort === sort);
    const hits = sorted(filterPeople(people, input.value));
    countEl.textContent = input.value.trim()
      ? `${people.length}人のうち ${hits.length}人`
      : `${people.length}人`;
    if (!people.length) {
      setHtml(listEl, html`<li class="empty">まだ誰も登録されていません。名刺を撮ると、ここに並びます。</li>`);
      return;
    }
    if (!hits.length) {
      setHtml(listEl, html`<li class="empty">当てはまる人がいません</li>`);
      return;
    }
    const shown = hits.slice(0, SHOW_MAX);
    const more = hits.length > SHOW_MAX ? html`<li class="empty">ほかに${hits.length - SHOW_MAX}人います。言葉を足してしぼり込んでください。</li>` : '';
    const row = (p, sub) => html`
        <li>
          <a class="person-row" href="#/person/${p.id}">
            <span class="row-name">${p.name || '（名前なし）'}${p.kana ? html` <small>${p.kana}</small>` : ''}</span>
            ${sub ? html`<span class="row-sub">${sub}</span>` : ''}
          </a>
        </li>`;
    if (sort === 'org') {
      // 組織ごと: 名刺の会社名が同じ人を、自動でひとまとめにする（見出しに会社名、その下に人。人の行には肩書だけ）
      setHtml(listEl, html`
        ${groupByOrg(shown).map((g) => html`
          <li class="group-head" data-org="${g.key}"><span>${g.name || '会社名なし'}</span><small>${g.people.length}人</small></li>
          ${g.people.map((p) => row(p, g.key ? p.title : ''))}`)}
        ${more}`);
      return;
    }
    setHtml(listEl, html`
      ${shown.map((p) => row(p, [p.company, p.title].filter(Boolean).join('・')))}
      ${more}`);
  }

  let debounce = null;
  input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(render, 120);
  });
  page.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sort]');
    if (b) {
      sort = b.dataset.sort;
      store.set(SORT_KEY, sort);
      render();
      return;
    }
    if (e.target.closest('[data-act="reload"]')) load();
  });

  async function load() {
    try {
      const rows = await db.listPeopleIndex();
      if (!alive) return;
      people = rows.map((p) => ({ ...p, hay: buildHaystack(p) }));
      render();
    } catch (e) {
      if (!alive) return;
      setHtml(listEl, html`
        <li class="empty">
          <p class="msg msg-error">読み込めませんでした：${e.message}</p>
          <button type="button" class="btn" data-act="reload">もう一度読み込む</button>
        </li>`);
    }
  }

  load();
  return () => {
    alive = false;
    clearTimeout(debounce);
  };
}
