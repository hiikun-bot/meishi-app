// 画面の確認・テスト用の「にせサーバー」。「?mock=1」を付けて開いたときだけ使われる。
// 本物の Supabase には一切つながない。データはこのページを開いている間だけ持つ（読み込み直すと元に戻る）。
//   ?mock=1            … 利用者（owner）としてログイン済み
//   ?mock=1&as=member  … 承認待ちの人としてログイン済み
//   ?mock=1&as=guest   … ログイン前（どのメール・パスワードでも入れる。パスワードが wrong なら失敗）
// supabase-js のうち、このアプリが使う呼び方だけをまねている。
// 読み取りの依頼（read-request）の返事は、localStorage で切り替えられる:
//   meishi.mock.fail  = 1 … 断られる（混み合っているときの返事のまね）
//   meishi.mock.fired = 0 … 受け付けるが自動では始まらない（fired:false と、ひとことが返る）

const UID = '00000000-0000-4000-8000-000000000001';
const UID_MEMBER = '00000000-0000-4000-8000-000000000002';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'm-' + Math.random().toString(16).slice(2) + Date.now().toString(16));
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// ───────── 見本の名刺画像（その場で絵を描く） ─────────

function drawSampleCard({ name = '見本 太郎', company = '株式会社みほん', title = '', back = false, hue = 190 }) {
  const c = document.createElement('canvas');
  c.width = 910; c.height = 550;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = `hsl(${hue} 55% 38%)`;
  g.fillRect(0, back ? 0 : c.height - 70, c.width, back ? c.height : 70);
  g.fillStyle = back ? '#ffffff' : '#22313a';
  g.textBaseline = 'top';
  if (back) {
    g.font = 'bold 54px sans-serif';
    g.fillText(company, 60, 200);
    g.font = '30px sans-serif';
    g.fillText('（うら面の見本）', 60, 290);
  } else {
    g.font = '30px sans-serif';
    g.fillText(company, 60, 70);
    g.font = '26px sans-serif';
    g.fillText(title, 60, 170);
    g.font = 'bold 64px sans-serif';
    g.fillText(name, 60, 215);
    g.font = '26px sans-serif';
    g.fillText('TEL 090-0000-0000　mihon@example.com', 60, 360);
  }
  return c.toDataURL('image/jpeg', 0.8);
}

// ───────── 見本データ ─────────

function seed() {
  const ev1 = { id: uuid(), owner_id: UID, name: '12月の交流会', held_on: new Date(Date.now() + 9 * HOUR).toISOString().slice(0, 10), place: '神戸', note: null, created_at: iso(3 * HOUR) };
  const ev2 = { id: uuid(), owner_id: UID, name: '異業種の朝会', held_on: '2026-11-20', place: '大阪', note: null, created_at: iso(18 * DAY) };

  const mk = (name, kana, roman, memo, ago) => ({ id: uuid(), owner_id: UID, name, kana, roman, memo, created_at: iso(ago), updated_at: iso(ago) });
  const p1 = mk('山田 花子', 'やまだ はなこ', 'Hanako Yamada', '動画の相談あり', 2 * HOUR);
  const p2 = mk('佐藤 <b>健</b>', 'さとう けん', 'Ken Sato', '', 18 * DAY); // わざと記号入り（無害化の確認用）
  const p3 = mk('鈴木 一郎', 'すずき いちろう', 'Ichiro Suzuki', '', 30 * MIN);

  const card = (person, ev, company, title, status, ago, extra = {}) => ({
    id: uuid(), owner_id: UID, person_id: person ? person.id : null, event_id: ev ? ev.id : null, kind: 'meishi',
    company, title, status, read_error: null, raw: null, captured_at: iso(ago), created_at: iso(ago), updated_at: iso(ago), ...extra,
  });
  const c1 = card(p1, ev1, '株式会社やまだ商店', '代表取締役', 'done', 2 * HOUR);
  const c2 = card(p2, ev2, '合同会社さとう"企画"', '営業部 <部長>', 'done', 18 * DAY);
  const c3 = card(p3, ev1, 'すずき工務店', '', 'done', 30 * MIN);
  const c4 = card(null, ev1, null, null, 'error', 20 * MIN, { read_error: '文字を読み取れませんでした（画像が暗いか、ぼやけています）' });
  const c5 = card(null, ev1, null, null, 'reading', 1 * MIN);
  // 読み取り待ちのまま10分止まっている1枚（「もう一度読み取る」の確認用）
  const c6 = card(null, ev2, null, null, 'queued', 10 * MIN);

  const images = [];
  const files = {};
  const img = (c, seq, spec) => {
    const path = `${UID}/${c.id}/${seq}.jpg`;
    files[path] = { spec };
    images.push({ id: uuid(), owner_id: UID, card_id: c.id, seq, storage_path: path, width: 910, height: 550, created_at: c.created_at });
  };
  img(c1, 1, { name: '山田 花子', company: '株式会社やまだ商店', title: '代表取締役', hue: 190 });
  img(c1, 2, { company: '株式会社やまだ商店', back: true, hue: 190 });
  img(c2, 1, { name: '佐藤 健', company: '合同会社さとう企画', title: '営業部 部長', hue: 20 });
  img(c3, 1, { name: '鈴木 一郎', company: 'すずき工務店', hue: 130 });
  img(c4, 1, { name: '（読めない）', company: '', hue: 0 });
  img(c5, 1, { name: '高橋 次郎', company: '株式会社たかはし', title: '課長', hue: 260 });
  img(c6, 1, { name: '田中 三郎', company: 'たなか製作所', hue: 300 });

  const contact = (p, c, kind, value, label = null) => ({ id: uuid(), owner_id: UID, person_id: p.id, card_id: c ? c.id : null, kind, value, label, created_at: iso(HOUR) });
  const contacts = [
    contact(p1, c1, 'tel', '090-1234-5678', '携帯'),
    contact(p1, c1, 'email', 'hanako@example.com'),
    contact(p1, c1, 'web', 'https://example.com/yamada'),
    contact(p1, c1, 'address', '兵庫県神戸市中央区1-2-3'),
    contact(p2, c2, 'email', 'ken.sato@example.jp'),
    contact(p2, c2, 'line', 'sato_ken'),
    contact(p3, c3, 'tel', '078-000-1111'),
  ];
  const enc = (p, ev, c, met_on) => ({ id: uuid(), owner_id: UID, person_id: p.id, event_id: ev ? ev.id : null, card_id: c.id, met_on, note: null, created_at: c.created_at });
  const encounters = [enc(p1, ev1, c1, ev1.held_on), enc(p2, ev2, c2, ev2.held_on), enc(p3, ev1, c3, ev1.held_on)];
  const mail = (p, c, status, to, subject, body, sentAgo = null) => ({
    id: uuid(), owner_id: UID, person_id: p.id, card_id: c.id, status, to_email: to, subject, body,
    business_line: null, evidence: null, sent_at: sentAgo === null ? null : iso(sentAgo), created_at: c.created_at, updated_at: c.created_at,
  });
  const mails = [
    mail(p1, c1, 'draft', 'hanako@example.com', '本日はありがとうございました',
      '山田 花子 様\n\n本日の交流会では、お話しできてうれしかったです。\n動画のご相談の件、あらためてご連絡します。\n\n（署名）'),
    mail(p2, c2, 'sent', 'ken.sato@example.jp', '先日はありがとうございました', '佐藤 健 様\n\n先日はありがとうございました。', 17 * DAY),
  ];

  const people = [p1, p2, p3];
  const cards = [c1, c2, c3, c4, c5, c6];

  // 「前と同じ人にする」を押さずに取り込んだあとの様子（localStorage の meishi.mock.pair が 1 のときだけ足す）。
  // 同じ組織の2人ぶん。表（名前あり）と、8秒あとに撮った裏（名前なし・同じ会社・同じ住所）が、別々の人になっている。
  let pairOn = false;
  try { pairOn = localStorage.getItem('meishi.mock.pair') === '1'; } catch (e) { /* 無視 */ }
  if (pairOn) {
    const org = '医療法人みほん会';
    const addr = '大阪府高槻市みほん町1-2-3';
    const set = (name, kana, ago, mailTo) => {
      const pf = mk(name, kana, '', '', ago);
      const pb = mk(null, null, null, '', ago);
      const front = card(pf, ev1, org, 'システム担当', 'done', ago, {
        raw: { person: { name, kana, roman: null }, company: org, title: 'システム担当', card_kind: 'meishi',
          contacts: [{ kind: 'tel', value: '072-000-1111', label: '代表' }, { kind: 'email', value: mailTo, label: null }, { kind: 'address', value: addr, label: null }] },
      });
      const back = card(pb, ev1, org, null, 'done', ago - 8000, {
        kind: 'other',
        raw: { person: { name: null, kana: null, roman: null }, company: org, title: null, card_kind: 'other',
          contacts: [{ kind: 'address', value: addr, label: '本部' }, { kind: 'address', value: '大阪府茨木市みほん台4-5-6', label: 'みほん病院' }, { kind: 'web', value: 'https://mihon-kai.example.jp', label: null }] },
      });
      people.push(pf, pb);
      cards.push(front, back);
      img(front, 1, { name, company: org, title: 'システム担当', hue: 150 });
      img(back, 1, { company: org, back: true, hue: 150 });
      contacts.push(
        contact(pf, front, 'tel', '072-000-1111', '代表'), contact(pf, front, 'email', mailTo), contact(pf, front, 'address', addr),
        contact(pb, back, 'address', addr, '本部'), contact(pb, back, 'address', '大阪府茨木市みほん台4-5-6', 'みほん病院'), contact(pb, back, 'web', 'https://mihon-kai.example.jp'),
      );
      encounters.push(enc(pf, ev1, front, ev1.held_on), enc(pb, ev1, back, ev1.held_on));
      mails.push(mail(pf, front, 'draft', mailTo, '本日はありがとうございました', `${name} 様\n\n本日はありがとうございました。`),
        mail(pb, back, 'draft', null, '本日はありがとうございました', '様\n\n本日はありがとうございました。'));
    };
    set('緑川 春子', 'みどりかわ はるこ', 50 * MIN, 'midorikawa@mihon-kai.example.jp');
    set('青木 夏男', 'あおき なつお', 48 * MIN, 'aoki@mihon-kai.example.jp');
  }

  // 「もう登録されている人」をもう一度取り込んだあとの様子（localStorage の meishi.mock.dup が 1 のときだけ足す）。
  //   (ア) 森 秋子: 10日前から居る人。3分前に撮った名刺が、メールが同じなので、この人に足されている
  //   (イ) 林 冬彦: 5日前から居る人。2分前に撮った名刺で、同じ名前（空白のちがいだけ）の別の人ができている
  let dupOn = false;
  try { dupOn = localStorage.getItem('meishi.mock.dup') === '1'; } catch (e) { /* 無視 */ }
  if (dupOn) {
    const pa = mk('森 秋子', 'もり あきこ', '', '', 10 * DAY - 30000);
    const ca0 = card(pa, ev2, '株式会社もり設計', '代表', 'done', 10 * DAY, { dup_state: 'before',
      raw: { person: { name: '森 秋子', kana: 'もり あきこ', roman: null }, company: '株式会社もり設計', title: '代表', card_kind: 'meishi',
        contacts: [{ kind: 'email', value: 'aki@mori.example.jp', label: null }, { kind: 'tel', value: '090-2222-3333', label: '携帯' }] } });
    const ca1 = card(pa, ev1, '株式会社もり設計', '代表取締役', 'done', 3 * MIN, { memo: '（見本）二度目にお会いした',
      raw: { person: { name: '森 秋子', kana: 'もり あきこ', roman: null }, company: '株式会社もり設計', title: '代表取締役', card_kind: 'meishi',
        contacts: [{ kind: 'email', value: 'Aki@mori.example.jp', label: null }, { kind: 'tel', value: '078-222-3333', label: '事務所' }] } });
    const pb = mk('林 冬彦', 'はやし ふゆひこ', '', '前から居る人のメモ', 5 * DAY - 30000);
    const cb0 = card(pb, ev2, 'はやし写真館', '', 'done', 5 * DAY, { dup_state: 'before',
      raw: { person: { name: '林 冬彦', kana: null, roman: null }, company: 'はやし写真館', title: null, card_kind: 'meishi',
        contacts: [{ kind: 'email', value: 'fuyu@old.example.jp', label: null }, { kind: 'tel', value: '06-0000-2222', label: null }] } });
    const pn = mk('林　冬彦', '', '', '', 2 * MIN);
    const cb1 = card(pn, ev1, 'はやし写真館', '店長', 'done', 2 * MIN + 30000, {
      raw: { person: { name: '林　冬彦', kana: null, roman: null }, company: 'はやし写真館', title: '店長', card_kind: 'meishi',
        contacts: [{ kind: 'email', value: 'hayashi@new.example.jp', label: null }, { kind: 'tel', value: '06-0000-2222', label: null }] } });
    people.push(pa, pb, pn);
    cards.push(ca0, ca1, cb0, cb1);
    img(ca0, 1, { name: '森 秋子', company: '株式会社もり設計', title: '代表', hue: 40 });
    img(ca1, 1, { name: '森 秋子', company: '株式会社もり設計', title: '代表取締役', hue: 60 });
    img(cb0, 1, { name: '林 冬彦', company: 'はやし写真館', hue: 220 });
    img(cb1, 1, { name: '林 冬彦', company: 'はやし写真館', title: '店長', hue: 240 });
    contacts.push(
      contact(pa, ca0, 'email', 'aki@mori.example.jp'), contact(pa, ca0, 'tel', '090-2222-3333', '携帯'),
      contact(pa, ca1, 'tel', '078-222-3333', '事務所'),
      contact(pb, cb0, 'email', 'fuyu@old.example.jp'), contact(pb, cb0, 'tel', '06-0000-2222'),
      contact(pn, cb1, 'email', 'hayashi@new.example.jp'), contact(pn, cb1, 'tel', '06-0000-2222'),
    );
    encounters.push(enc(pa, ev2, ca0, ev2.held_on), enc(pa, ev1, ca1, ev1.held_on), enc(pb, ev2, cb0, ev2.held_on), enc(pn, ev1, cb1, ev1.held_on));
    mails.push(
      mail(pa, ca0, 'sent', 'aki@mori.example.jp', '先日はありがとうございました', '森 秋子 様\n\n先日はありがとうございました。', 9 * DAY),
      mail(pa, ca1, 'draft', 'aki@mori.example.jp', '本日はありがとうございました', '森 秋子 様\n\n本日はありがとうございました。'),
      mail(pn, cb1, 'draft', 'hayashi@new.example.jp', '本日はありがとうございました', '林　冬彦 様\n\n本日はありがとうございました。'),
    );
  }

  return {
    tables: {
      profiles: [], events: [ev1, ev2], people, cards,
      card_images: images, contacts, encounters, mails,
      settings: [{ owner_id: UID, data: { intro: '動画制作とSNS運用のお手伝いをしています。', signature: '見本 太郎\nmihon@example.com', sender_name: '見本 太郎' }, updated_at: iso(DAY) }],
    },
    files,
    autoFinish: c5.id,
  };
}

// 主キーと「かぶってはいけない組み合わせ」
const PK = { settings: 'owner_id' };
const pkOf = (table) => PK[table] || 'id';

function uniqueViolation(table, rows, row, selfIndex = -1) {
  if (table === 'card_images') {
    // 同じ名刺の中で、同じ番号は使えない
    const hit = rows.some((r, i) => i !== selfIndex && r.card_id === row.card_id && r.seq === row.seq);
    return hit ? { code: '23505', message: 'duplicate key value violates unique constraint "card_images_card_id_seq_key"' } : null;
  }
  if (table !== 'contacts') return null;
  const key = (r) => `${r.person_id}|${r.kind}|${String(r.value || '').toLowerCase()}`;
  const hit = rows.some((r, i) => i !== selfIndex && key(r) === key(row));
  return hit ? { code: '23505', message: 'duplicate key value violates unique constraint "contacts_person_kind_value_key"' } : null;
}

// ───────── 問い合わせのまね ─────────

class Query {
  constructor(state, table) {
    this.state = state;
    this.table = table;
    this.op = 'select';
    this.filters = [];
    this.orders = [];
    this.max = null;
    this.rng = null;
    this.one = null; // 'single' | 'maybe'
    this.payload = null;
    this.opts = {};
  }

  select() { return this; }
  insert(rows) { this.op = 'insert'; this.payload = rows; return this; }
  upsert(rows, opts = {}) { this.op = 'upsert'; this.payload = rows; this.opts = opts; return this; }
  update(patch) { this.op = 'update'; this.payload = patch; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(col, v) { this.filters.push((r) => r[col] === v); return this; }
  neq(col, v) { this.filters.push((r) => r[col] !== v); return this; }
  in(col, list) { this.filters.push((r) => list.includes(r[col])); return this; }
  is(col, v) { this.filters.push((r) => (r[col] === undefined ? null : r[col]) === v); return this; }
  order(col, { ascending = true } = {}) { this.orders.push([col, ascending]); return this; }
  limit(n) { this.max = n; return this; }
  range(from, to) { this.rng = [from, to]; return this; }
  single() { this.one = 'single'; return this; }
  maybeSingle() { this.one = 'maybe'; return this; }
  then(resolve, reject) { return this.exec().then(resolve, reject); }

  async exec() {
    await sleep(40 + Math.random() * 80);
    const rows = this.state.tables[this.table];
    if (!rows) return { data: null, error: { message: `relation "${this.table}" does not exist`, code: '42P01' } };
    const match = (r) => this.filters.every((f) => f(r));
    const pk = pkOf(this.table);
    const now = iso();
    let result = [];

    if (this.op === 'insert' || this.op === 'upsert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];
      const keyCols = this.op === 'upsert' ? String(this.opts.onConflict || pk).split(',').map((s) => s.trim()) : null;
      for (const input of list) {
        const row = { owner_id: UID, created_at: now, updated_at: now, ...input };
        if (this.table === 'profiles') { delete row.owner_id; if (!row.role) row.role = this.state.role; }
        if (row[pk] === undefined && pk === 'id') row.id = uuid();
        let idx = -1;
        if (keyCols) idx = rows.findIndex((r) => keyCols.every((k) => r[k] === row[k]));
        else idx = rows.findIndex((r) => r[pk] === row[pk]);
        if (idx >= 0) {
          if (this.op === 'insert') return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          if (this.opts.ignoreDuplicates) continue;
          const merged = { ...rows[idx], ...input, updated_at: now };
          const dup = uniqueViolation(this.table, rows, merged, idx);
          if (dup) return { data: null, error: dup };
          rows[idx] = merged;
          result.push(merged);
        } else {
          const dup = uniqueViolation(this.table, rows, row);
          if (dup) return { data: null, error: dup };
          rows.push(row);
          result.push(row);
        }
      }
    } else if (this.op === 'update') {
      for (let i = 0; i < rows.length; i++) {
        if (!match(rows[i])) continue;
        const merged = { ...rows[i], ...this.payload };
        const dup = uniqueViolation(this.table, rows, merged, i);
        if (dup) return { data: null, error: dup };
        rows[i] = merged;
        result.push(merged);
      }
    } else if (this.op === 'delete') {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (match(rows[i])) result.push(rows.splice(i, 1)[0]);
      }
    } else {
      result = rows.filter(match);
      for (const [col, asc] of [...this.orders].reverse()) {
        result = [...result].sort((a, b) => {
          const x = a[col], y = b[col];
          if (x === y) return 0;
          if (x === null || x === undefined) return 1;
          if (y === null || y === undefined) return -1;
          return (x < y ? -1 : 1) * (asc ? 1 : -1);
        });
      }
      if (this.rng) result = result.slice(this.rng[0], this.rng[1] + 1);
      if (this.max !== null) result = result.slice(0, this.max);
    }

    const copy = result.map((r) => JSON.parse(JSON.stringify(r)));
    if (this.one === 'single') {
      if (copy.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
      return { data: copy[0], error: null };
    }
    if (this.one === 'maybe') {
      if (copy.length > 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
      return { data: copy[0] || null, error: null };
    }
    return { data: copy, error: null };
  }
}

// ───────── 入口 ─────────

export function createMockClient() {
  const as = new URLSearchParams(location.search).get('as') || 'owner';
  const state = { ...seed(), role: as === 'member' ? 'member' : 'owner' };
  const listeners = new Set();
  const makeSession = (email) => ({
    access_token: 'mock-token',
    // 承認待ちの人は、利用者とは別の番号にする（本物と同じ。利用者の番号の控えが、承認待ちの人に効かないように）
    user: { id: as === 'member' ? UID_MEMBER : UID, email: email || 'mihon@example.com', identities: [{}] },
  });
  let session = as === 'guest' ? null : makeSession();
  const mockPasskeys = []; // 見本モードで登録したパスキー
  const emit = (event) => { for (const cb of listeners) setTimeout(() => cb(event, session), 0); };

  // パスワードを決め直すメールのリンクから戻ってきたつもり（住所の # に type=recovery が付いている）。
  // 本物と同じく、ログイン状態にして、# を消して、「決め直しに入った」の合図を出す
  if (/(^|[#&])type=recovery(&|$)/.test(location.hash) && /access_token=/.test(location.hash)) {
    session = makeSession();
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* 無視 */ }
    setTimeout(() => emit('PASSWORD_RECOVERY'), 0);
  }

  const table = (name) => state.tables[name];
  const findCard = (id) => table('cards').find((c) => c.id === id);
  let readCount = 0;

  /** AI が読み終えたときにサーバーがすることのまね */
  function finishRead(cardId) {
    const card = findCard(cardId);
    if (!card) return;
    const now = iso();
    if (card.person_id) {
      // もう人と結びついている名刺の読み直し（写真を足した・やり直した）。人は増やさず、本人が直した内容も変えない
      Object.assign(card, { status: 'done', read_error: null, updated_at: now });
      return;
    }
    readCount += 1;
    const person = {
      id: uuid(), owner_id: UID, name: `高橋 次郎${readCount > 1 ? readCount : ''}`, kana: `たかはし じろう${readCount > 1 ? readCount : ''}`, roman: 'Jiro Takahashi',
      memo: '', created_at: now, updated_at: now,
    };
    table('people').push(person);
    Object.assign(card, { status: 'done', person_id: person.id, company: '株式会社たかはし', title: '課長', read_error: null, updated_at: now });
    table('contacts').push(
      { id: uuid(), owner_id: UID, person_id: person.id, card_id: card.id, kind: 'email', value: `jiro${readCount}@example.com`, label: null, created_at: now },
      // 携帯番号は1人ずつ変える（同じ番号だと「もう登録されている人かもしれません」と聞かれてしまう）
      { id: uuid(), owner_id: UID, person_id: person.id, card_id: card.id, kind: 'tel', value: `080-1111-${2221 + readCount}`, label: null, created_at: now },
    );
    const ev = card.event_id ? table('events').find((e) => e.id === card.event_id) : null;
    table('encounters').push({
      id: uuid(), owner_id: UID, person_id: person.id, event_id: card.event_id, card_id: card.id,
      met_on: ev ? ev.held_on : now.slice(0, 10), note: null, created_at: now,
    });
    table('mails').push({
      id: uuid(), owner_id: UID, person_id: person.id, card_id: card.id, status: 'draft', to_email: `jiro${readCount}@example.com`,
      subject: '名刺交換のお礼', body: `${person.name} 様\n\n本日はありがとうございました。\n今後ともよろしくお願いいたします。`,
      business_line: null, evidence: null, sent_at: null, created_at: now, updated_at: now,
    });
  }

  function startRead(cardId, delay = 2500) {
    const card = findCard(cardId);
    if (!card) return;
    card.status = 'queued';
    card.read_error = null;
    card.updated_at = iso();
    setTimeout(() => { const c = findCard(cardId); if (c && c.status === 'queued') { c.status = 'reading'; c.updated_at = iso(); } }, delay);
    setTimeout(() => finishRead(cardId), delay * 2.4);
  }

  // 見本の「読み取り中」の1枚は、しばらくすると読み終わる（自動更新の確認用）
  setTimeout(() => finishRead(state.autoFinish), 8000);

  const urlFor = (path) => {
    const f = state.files[path];
    if (!f) return null;
    if (!f.url) f.url = f.blob ? URL.createObjectURL(f.blob) : drawSampleCard(f.spec || {});
    return f.url;
  };

  return {
    __mock: {
      state,
      /** 読み取りの依頼のまね。localStorage の meishi.mock.fail が 1 なら断る */
      async readRequest(cardId) {
        await sleep(150);
        let failFlag = false, notFired = false;
        try {
          failFlag = localStorage.getItem('meishi.mock.fail') === '1';
          notFired = localStorage.getItem('meishi.mock.fired') === '0';
        } catch (e) { /* 無視 */ }
        if (failFlag) {
          const err = new Error('読み取りが混み合っています。1時間ほどあけてから、もう一度お試しください');
          err.isNetwork = false;
          throw err;
        }
        const card = findCard(cardId);
        if (!card) {
          const err = new Error('名刺が見つかりません');
          err.isNetwork = false;
          throw err;
        }
        if (notFired) {
          // 受け付けたが、まだ自動では始まらない（本物のサーバーの今の動きと同じ）
          Object.assign(card, { status: 'queued', read_error: null, updated_at: iso() });
          return { ok: true, job_id: uuid(), fired: false, message: 'AIの自動起動は、まだ設定されていません' };
        }
        startRead(cardId);
        return { ok: true, job_id: uuid(), fired: true, message: null };
      },
      /**
       * Google カレンダーの係のまね。
       *   localStorage の meishi.mock.cal が 1 なら、はじめから「見本のカレンダー」をつないである
       *   meishi.mock.calFail が 1 なら、予定を読むときに回線の失敗をまねる
       *   毎月1日は、予定が1つもない日
       */
      async calendar(action, payload) {
        await sleep(action === 'events' ? 350 : 200);
        if (!state.cal) {
          let on = false;
          try { on = localStorage.getItem('meishi.mock.cal') === '1'; } catch (e) { /* 無視 */ }
          state.cal = on ? [{ id: uuid(), name: '見本のカレンダー', added_at: iso(), problem: null }] : [];
        }
        const refuse = (message) => { const err = new Error(message); err.isNetwork = false; throw err; };
        const status = () => ({ ok: true, connected: state.cal.length > 0, max: 5, calendars: state.cal.map((c) => ({ ...c })) });
        if (action === 'status') return status();
        if (action === 'add') {
          const url = String((payload && payload.url) || '').trim();
          if (!/^https:\/\/calendar\.google\.com\/calendar\/ical\/[^/]+\/(private-[0-9A-Za-z]{8,}|public)\/basic\.ics$/.test(url)) {
            refuse('Google カレンダーの「iCal 形式の非公開 URL」を貼ってください（https://calendar.google.com/calendar/ical/ で始まり、basic.ics で終わるアドレスです）');
          }
          if (state.cal.length >= 5) refuse('つなげるカレンダーは、5つまでです');
          state.cal.push({ id: uuid(), name: state.cal.length ? `見本のカレンダー${state.cal.length + 1}` : '見本のカレンダー', added_at: iso(), problem: null });
          return status();
        }
        if (action === 'remove') {
          state.cal = state.cal.filter((c) => c.id !== (payload && payload.id));
          return status();
        }
        if (action === 'events') {
          let fail = false;
          try { fail = localStorage.getItem('meishi.mock.calFail') === '1'; } catch (e) { /* 無視 */ }
          if (fail) { const err = new Error('Failed to fetch'); err.isNetwork = true; throw err; }
          if (!state.cal.length) return { ok: true, connected: false, events: [], problem: null };
          const date = String((payload && payload.date) || '');
          if (/-01$/.test(date)) return { ok: true, connected: true, events: [], problem: null };
          const day = Number(date.slice(8, 10)) || 0;
          const cal = state.cal[0].name;
          return {
            ok: true,
            connected: true,
            problem: null,
            events: [
              { title: '朝の勉強会', place: null, all_day: false, start: '7:00', end: '8:00', calendar: cal },
              { title: `異業種交流会（${day}日の部）`, place: '梅田スカイビル 36階, 日本、〒531-6023 大阪府大阪市北区大淀中１丁目１−８８', all_day: false, start: '18:30', end: '20:30', calendar: cal },
              { title: '展示会', place: 'インテックス大阪', all_day: true, start: null, end: null, calendar: cal },
            ],
          };
        }
        refuse('not found');
        return null;
      },
      /**
       * 文面を作り直す係のまね（本物は、クラウドの AI が30秒ほどで書く。ここでは2秒ほど）。
       *   meishi.mock.composeFail = 1 … 書いている途中で失敗する
       *   meishi.mock.composeBusy = 1 … 混み合っていて断られる
       */
      async compose(action, payload) {
        await sleep(150);
        const refuse = (message, code) => { const err = new Error(message); err.isNetwork = false; err.code = code; throw err; };
        const flag = (k) => { try { return localStorage.getItem(k) === '1'; } catch (e) { return false; } };
        const personId = payload && payload.person_id;
        const person = table('people').find((p) => p.id === personId);
        if (!person) refuse('その人が見つかりません', 404);
        state.compose = state.compose || [];
        const latest = () => state.compose.filter((j) => j.person_id === personId).slice(-1)[0] || null;
        if (action === 'status') {
          const j = latest();
          if (!j) return { ok: true, job: null };
          const done = j.status === 'done';
          return {
            ok: true,
            job: {
              id: j.id, status: j.status, error: j.error, mail_id: j.mail_id, created_at: j.created_at, finished_at: j.finished_at,
              before_subject: done ? j.before_subject : null, before_body: done ? j.before_body : null, after_body: done ? j.after_body : null,
            },
          };
        }
        if (action === 'request') {
          const memo = [person.memo, ...table('cards').filter((c) => c.person_id === personId).map((c) => c.memo)]
            .map((t) => String(t || '').trim()).filter(Boolean).join('\n');
          if (!memo) refuse('メモがありません。先にメモを入れて、保存してください', 400);
          if (flag('meishi.mock.composeBusy')) refuse('AIが混み合っています。1時間ほどあけてから、もう一度お試しください', 429);
          const running = latest();
          if (running && (running.status === 'queued' || running.status === 'fetched')) return { ok: true, job_id: running.id, fired: true, reused: true };
          let mail = table('mails').filter((m) => m.person_id === personId && m.status === 'draft')
            .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
          if (!mail) {
            const em = table('contacts').find((c) => c.person_id === personId && c.kind === 'email');
            mail = {
              id: uuid(), owner_id: UID, person_id: personId, card_id: null, status: 'draft', to_email: em ? em.value : null,
              subject: '名刺交換のお礼', body: '', business_line: null, evidence: null, sent_at: null, created_at: iso(), updated_at: iso(),
            };
            table('mails').push(mail);
          }
          const job = {
            id: uuid(), person_id: personId, mail_id: mail.id, status: 'queued', error: null, memo,
            before_subject: mail.subject || '', before_body: mail.body || '', after_body: null, created_at: iso(), finished_at: null,
          };
          state.compose.push(job);
          const fail = flag('meishi.mock.composeFail');
          setTimeout(() => { if (job.status === 'queued') job.status = 'fetched'; }, 600);
          setTimeout(() => {
            const m = table('mails').find((x) => x.id === job.mail_id);
            if (fail) { Object.assign(job, { status: 'error', error: '文面を作れませんでした', finished_at: iso() }); return; }
            if (!m || m.status !== 'draft') {
              Object.assign(job, { status: 'error', error: '下書きが見つかりませんでした(送信済みにしたか、消されています)', finished_at: iso() });
              return;
            }
            const body = [
              `${person.name || 'ご担当者'} 様`, '',
              '株式会社みほんの見本です。', 'お会いできて、うれしかったです。', '名刺交換もありがとうございました。', '',
              `（見本）メモ「${memo.split('\n')[0]}」のお話ができて、うれしかったです。`,
              'せっかくいただいたご縁ですので、一度ゆっくり情報交換ができたらと思っています。',
              'ご都合のよい日時を、下記からお選びいただけます。', '',
              '▼日程調整', 'https://example.com/booking', '', '▼弊社ホームページ', 'https://example.com', '',
              'またお話しできる日を楽しみにしています。', '', '（署名）',
            ].join('\n');
            Object.assign(m, { body, updated_at: iso() });
            Object.assign(job, { status: 'done', after_body: body, finished_at: iso() });
          }, 1800);
          return { ok: true, job_id: job.id, fired: true };
        }
        refuse('not found', 404);
        return null;
      },
    },
    auth: {
      async getSession() { await sleep(30); return { data: { session }, error: null }; },
      onAuthStateChange(cb) {
        listeners.add(cb);
        return { data: { subscription: { unsubscribe: () => listeners.delete(cb) } } };
      },
      async signInWithPassword({ email, password }) {
        await sleep(200);
        if (!email || !password) return { data: { session: null }, error: { message: 'missing email or phone' } };
        if (password === 'wrong') return { data: { session: null }, error: { message: 'Invalid login credentials' } };
        session = makeSession(email);
        emit('SIGNED_IN');
        return { data: { session }, error: null };
      },
      async signUp({ email, password }) {
        await sleep(200);
        if (String(password || '').length < 6) return { data: {}, error: { message: 'Password should be at least 6 characters.' } };
        if (email === 'used@example.com') return { data: { user: { identities: [] }, session: null }, error: null };
        return { data: { user: { id: uuid(), email, identities: [{}] }, session: null }, error: null };
      },
      async verifyOtp({ email, token, type }) {
        await sleep(200);
        if (!/^\d{6,10}$/.test(String(token || '')) || token === '000000') {
          return { data: { session: null }, error: { message: 'Token has expired or is invalid' } };
        }
        session = makeSession(email);
        emit(type === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN');
        return { data: { session }, error: null };
      },
      // パスワードを忘れたとき。limit@… は「続けて送れない」、blocked@… は「送れない設定」を試せる
      async resetPasswordForEmail(email) {
        await sleep(200);
        if (email === 'limit@example.com') return { data: null, error: { message: 'For security purposes, you can only request this after 42 seconds.' } };
        if (email === 'blocked@example.com') return { data: null, error: { message: 'Email address "blocked@example.com" cannot be used as it is not authorized' } };
        return { data: {}, error: null };
      },
      // 新しいパスワードを決める。samesame は「前と同じ」を試せる
      async updateUser({ password }) {
        await sleep(200);
        if (!session) return { data: { user: null }, error: { message: 'Auth session missing!' } };
        if (String(password || '').length < 6) return { data: { user: null }, error: { message: 'Password should be at least 6 characters.' } };
        if (password === 'samesame') return { data: { user: null }, error: { message: 'New password should be different from the old password.' } };
        emit('USER_UPDATED');
        return { data: { user: session.user }, error: null };
      },
      async resend() { await sleep(200); return { data: {}, error: null }; },
      // パスキーのまね。開くときに ?pk=cancel を付けると「取りやめ」、?pk=none だと「未登録」を試せる
      async signInWithPasskey() {
        await sleep(300);
        const pk = new URLSearchParams(location.search).get('pk');
        if (pk === 'cancel') return { data: null, error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', message: 'cancelled', cause: { name: 'NotAllowedError' } } };
        if (pk === 'none') return { data: null, error: { code: 'webauthn_credential_not_found', message: 'credential not found' } };
        session = makeSession();
        emit('SIGNED_IN');
        return { data: { session, user: session.user }, error: null };
      },
      async registerPasskey() {
        await sleep(300);
        const pk = new URLSearchParams(location.search).get('pk');
        if (pk === 'cancel') return { data: null, error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', message: 'cancelled', cause: { name: 'NotAllowedError' } } };
        const item = { id: uuid(), friendly_name: 'iCloud Keychain', created_at: iso() };
        mockPasskeys.push(item);
        return { data: item, error: null };
      },
      passkey: {
        async list() { await sleep(80); return { data: mockPasskeys.map((p) => ({ ...p })), error: null }; },
        async delete({ passkeyId }) {
          await sleep(120);
          const i = mockPasskeys.findIndex((p) => p.id === passkeyId);
          if (i >= 0) mockPasskeys.splice(i, 1);
          return { data: null, error: null };
        },
      },
      async signOut() { session = null; emit('SIGNED_OUT'); return { error: null }; },
    },
    from(name) { return new Query(state, name); },
    storage: {
      from() {
        return {
          async upload(path, body) {
            await sleep(120 + Math.random() * 150);
            // 確かめ用: window.__mockUploadFail に文を入れると、その文で通信の失敗をまねる（関数なら、path を渡して決める）
            const failWith = typeof window.__mockUploadFail === 'function' ? window.__mockUploadFail(path) : window.__mockUploadFail;
            if (failWith) return { data: null, error: { name: 'StorageUnknownError', message: String(failWith) } };
            const blob = body instanceof Blob ? body : new Blob([body], { type: 'image/jpeg' });
            state.files[path] = { blob };
            (window.__mockUploads = window.__mockUploads || []).push({ path, kind: body instanceof Blob ? 'blob' : (body instanceof ArrayBuffer ? 'arraybuffer' : typeof body), bytes: blob.size });
            return { data: { path }, error: null };
          },
          async createSignedUrl(path) {
            await sleep(20);
            const url = urlFor(path);
            return url ? { data: { signedUrl: url }, error: null } : { data: null, error: { message: 'Object not found' } };
          },
          async remove(paths) {
            for (const p of paths) delete state.files[p];
            return { data: [], error: null };
          },
        };
      },
    },
  };
}
