// 続けて撮った「表と裏」の組を見つける係と、組織（会社）の名前をそろえる係。
// 画面にも通信にも触らない（Node のテストからも、そのまま呼べる）。
//
// 表と裏の考え方（2026-12-13 さとるさん「裏表セットで同じ人っていう形で送ったつもり…バラバラになってないでしょうか」）:
//   撮る画面で「前と同じ人にする」を押さずに取り込むと、写真1枚が1人分になる。
//   裏面には名前が無いので、読み取ると「名前なし」の人が1人できてしまう。
//   そこで、読み取りが終わったあと、次の両方に当てはまる「名前なし」の名刺を、となりの名刺の裏面としてまとめる。
//     ・すぐ前（か、すぐあと）に撮った名刺である（同じ会・2分以内）
//     ・同じ組織だと分かる（会社名が同じ〔裏のロゴで「株式会社」が省かれているのも同じとみる〕／同じ電話・住所・URL などが書いてある／
//       裏のサイトの住所が、表のメールの @ のうしろと同じ）
//   名前も会社も連絡先も読めなかった紙（写真だけの裏面など）は、40秒以内に撮った、すぐ前の名刺の裏面とみなす。
//   SNS・サイト・支店の住所だけの紙、裏のロゴが英字だけの紙、「裏面らしく文字が無い」と読み取れなかった紙、
//   表に連絡先が1つも無い名刺のすぐあとの紙も、40秒以内なら同じ（会社名が食いちがうときは、まとめない）。
//   迷うときは、まとめない（あとから手でまとめられるように、別々のまま残す）。

/** 同じ組織だと分かる裏面を探す時間（すぐ前・すぐあとの名刺との間） */
export const PAIR_STRONG_MS = 120 * 1000;
/** 何も読めなかった紙を、すぐ前の名刺の裏面とみなす時間 */
export const PAIR_WEAK_MS = 40 * 1000;

/**
 * 組織（会社）の名前を、くらべやすい形にそろえる。
 * 吸収するのは、空白・全角と半角・大文字と小文字・「㈱／（株）」などの略し方・中黒だけ。
 * 「株式会社○○」と「○○株式会社」のような、ちがう名前は同じにしない。
 */
export function orgKey(s) {
  return String(s || '')
    .normalize('NFKC') // ㈱ →(株)、全角英数 → 半角
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/\(株\)/g, '株式会社')
    .replace(/\(有\)/g, '有限会社')
    .replace(/\(同\)/g, '合同会社')
    .replace(/[・･]/g, '');
}

// 会社の種類を表すことば（名刺の裏のロゴでは、省かれることが多い）
const ORG_FORM = /株式会社|有限会社|合同会社|合資会社|合名会社|(?:一般|公益|特例)?(?:社団|財団)法人|(?:特定非営利活動|npo|社会医療|医療|社会福祉|学校|宗教)法人/g;

/**
 * 表の会社名と、裏のロゴの会社名が、会社の種類を省いただけのちがいか（「株式会社みほん」と「みほん」）。
 * どちらかに種類が書かれていないときだけ。「株式会社みほん」と「医療法人みほん」は、ちがう組織とみなす。
 * 続けて撮った表と裏を見るときだけに使う（一覧の「組織ごと」には使わない）。
 */
export function sameOrgLoose(a, b) {
  const p = orgNames(a), q = orgNames(b);
  // かっこの中どうしはくらべない（「みほん（大阪支店）」と「さくら（大阪支店）」は、ちがう会社）
  return p.main.some((x) => q.main.some((y) => sameName(x, y)) || q.inner.some((y) => sameName(x, y)))
    || p.inner.some((x) => q.main.some((y) => sameName(x, y)));
}

/** 「OFFICE MIHON（オフィスみほん）」のような、英語とカナの両方が書かれた名前を、かっこの外と中に分ける */
function orgNames(s) {
  const all = orgKey(s);
  const inner = [];
  const outer = all.replace(/\(([^()]*)\)/g, (m, t) => { if (Array.from(t).length >= 2) inner.push(t); return ''; });
  return { main: [...new Set([all, outer])].filter(Boolean), inner };
}

/** 英字だけの名前か（日本語の名前とは、くらべられない） */
const isLatin = (s) => /[a-z]/.test(s) && !/[^\x00-\x7f]/.test(s);

/** QR やイラストだけの裏面で、読み取りが「文字が無い」と終わった名刺か。暗い・ぼけの失敗は入れない（別の人の表かもしれない） */
export function blankBack(c) {
  const e = String((c && c.read_error) || '');
  return !!c && c.status === 'error' && !c.person_id && /裏面|QR|イラスト|ロゴ(?:だけ|のみ)/.test(e) && !/暗|ぼや|ぼけ|ピント|ブレ|ぶれ/.test(e);
}

function sameName(x, y) {
  if (x === y) return true;
  const cx = x.replace(ORG_FORM, ''), cy = y.replace(ORG_FORM, '');
  return cx === cy && Array.from(cx).length >= 2 && (cx === x || cy === y);
}

// だれでも使えるメール（@ のうしろが同じでも、同じ会社とは言えない）
const FREE_MAIL = /^(gmail|googlemail|icloud|me|mac|outlook|hotmail|live|msn|aol|proton|protonmail)\.|(^|\.)yahoo\.|(^|\.)(docomo|ezweb|au|softbank|ymobile|uqmobile|rakuten)\.(ne|com|jp|co)|(^|\.)(nifty|ocn|biglobe|so-net|plala|dion)\./;

/** 連絡先から、会社のドメイン（メールの @ のうしろ・サイトの住所）を取り出す */
function domainsOf(contacts, kind) {
  const out = new Set();
  for (const c of Array.isArray(contacts) ? contacts : []) {
    if (!c || c.kind !== kind) continue;
    const v = String(c.value || '').normalize('NFKC').toLowerCase().replace(/[\s　]+/g, '');
    const d = kind === 'email' ? v.split('@')[1] || '' : v.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) && !FREE_MAIL.test(d)) out.add(d);
  }
  return out;
}

const telDigits = (v) => String(v || '').normalize('NFKC').replace(/[^\d]/g, '').replace(/^81/, '0');
const isMobile = (v) => /^0[789]0\d{8}$/.test(telDigits(v));

/** 連絡先を、くらべやすい形にそろえる（種類ごと）。くらべられないものは '' */
export function contactKey(c) {
  const kind = c && c.kind;
  let v = String((c && c.value) || '').normalize('NFKC').toLowerCase().replace(/[\s　]+/g, '');
  if (!kind || !v) return '';
  if (kind === 'tel') v = telDigits(v);
  else if (kind === 'web') v = v.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#]+$/, '');
  else if (kind === 'address') v = v.replace(/^〒/, '').replace(/[-‐‑‒–—―−ー－]/g, '-');
  return v ? `${kind}|${v}` : '';
}

const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };
const blank = (s) => !String(s || '').trim();

/**
 * まとめる組を決める。
 *   cards:      [{ id, person_id, event_id, status, company, captured_at, raw }]（順番は問わない）
 *   people:     Map(person_id → { name, memo })
 *   mails:      [{ person_id, status, created_at, updated_at }]
 *   imageCount: Map(card_id → 写真の枚数)
 *   cardCount:  Map(person_id → その人の名刺の数)
 * 戻り値: [{ front, back, why }]  why は 'company'（会社名が同じ）／'contact'（同じ連絡先がある）／'adjacent'（何も読めず、すぐ前の名刺の直後）
 * 撮った順に並べて返すので、上から順にまとめればよい。
 */
export function planPairs({ cards = [], people = new Map(), mails = [], imageCount = new Map(), cardCount = new Map() } = {}) {
  const list = [...cards].sort((a, b) => ms(a.captured_at) - ms(b.captured_at) || String(a.id).localeCompare(String(b.id)));
  const mailsOf = new Map();
  for (const m of mails) {
    if (!mailsOf.has(m.person_id)) mailsOf.set(m.person_id, []);
    mailsOf.get(m.person_id).push(m);
  }

  const view = (c) => {
    const raw = c.raw && typeof c.raw === 'object' ? c.raw : {};
    const person = c.person_id ? people.get(c.person_id) : null;
    const keys = new Set();
    const personal = new Set(); // メールと携帯（その人だけの連絡先）
    for (const k of Array.isArray(raw.contacts) ? raw.contacts : []) {
      const key = contactKey(k);
      if (!key) continue;
      keys.add(key);
      if (k.kind === 'email' || (k.kind === 'tel' && isMobile(k.value))) personal.add(key);
    }
    const mailDomains = domainsOf(raw.contacts, 'email');
    const webDomains = domainsOf(raw.contacts, 'web');
    const ready = c.status === 'done' && !!c.person_id && !!person && (imageCount.get(c.id) || 0) > 0;
    const named = !!person && !blank(person.name);
    // 裏面としてまとめてよい名刺: 名前なし・メモなし・その人の名刺はこの1枚だけ・下書きは手つかず・「分けた」印が無い・ほかの紙をまとめていない
    const untouchedMails = (mailsOf.get(c.person_id) || []).every((m) => m.status === 'draft' && Math.abs(ms(m.updated_at) - ms(m.created_at)) < 2000);
    const backable = (blankBack(c) && (imageCount.get(c.id) || 0) > 0 && raw.no_pair !== true) || (ready && !named && blank(person.memo) && (cardCount.get(c.person_id) || 0) === 1 && untouchedMails
      && raw.no_pair !== true && !(Array.isArray(raw.merged) && raw.merged.length));
    return { c, t: ms(c.captured_at), org: orgKey(c.company), keys, personal, mailDomains, webDomains, ready, named, backable };
  };

  /** 同じ組織だと言える理由。言えなければ ''。g は「まとめる先」（表の名刺と、もうまとめた裏面を合わせたもの） */
  const strong = (g, b) => {
    // 表の側に無いメールや携帯が書いてある紙は、名前が読めなかっただけの「別の人の名刺」かもしれないので、まとめない
    for (const k of b.personal) if (!g.keys.has(k)) return '';
    if (b.org) for (const o of g.orgs) if (sameOrgLoose(o, b.org)) return 'company';
    if (!g.named) return ''; // 名前なし同士は、会社名が同じときだけ
    for (const k of b.keys) if (g.keys.has(k)) return 'contact';
    // 裏にサイトの住所だけがあり、表のメールの @ のうしろと同じ（www.example.co.jp と a@example.co.jp）
    for (const d of b.webDomains) if (g.mailDomains.has(d)) return 'contact';
    return '';
  };
  const sameEvent = (a, b) => (a.c.event_id || null) === (b.c.event_id || null);

  const views = list.map(view);
  const groups = []; // 撮った順。{ front, named, orgs, keys, t1 }
  const plan = [];
  const taken = new Map(); // 先に「すぐあとの名刺」へまとめると決めた裏面。front の id → [裏面の view]

  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    const prev = groups[groups.length - 1];
    let merged = false;

    if (v.backable && prev && v.t - prev.t1 <= PAIR_STRONG_MS && v.t >= prev.t1 && sameEvent(prev.front, v)) {
      if (!prev.front.ready) {
        // すぐ前の名刺がまだ読み取り中。終わるまで決めない（あとの名刺にまとめてしまわない）
        groups.push({ front: v, named: v.named, orgs: new Set(v.org ? [v.org] : []), keys: new Set(v.keys), mailDomains: v.mailDomains, t1: v.t });
        continue;
      }
      let why = strong(prev, v);
      if (!why && !v.org && v.keys.size === 0 && v.t - prev.t1 <= PAIR_WEAK_MS && (prev.named || prev.orgs.size > 0)) why = 'adjacent';
      // 会社名も本人の連絡先（メール・携帯）も無い紙（SNS の QR や、支店の住所だけの裏面など）と、
      // 表に名前だけがあり、連絡先がぜんぶ裏にある名刺も、すぐ前の表の裏面とみなす
      if (!why && prev.named && v.t - prev.t1 <= PAIR_WEAK_MS) {
        // 裏のロゴだけが英字の会社名（表は「株式会社みほん」・裏は「MIHON」）は、くらべられないので、書いていないのと同じに扱う
        const orgUnknown = !v.org || (isLatin(v.org) && prev.orgs.size > 0 && ![...prev.orgs].some(isLatin));
        const noOwner = orgUnknown && [...v.personal].every((k) => prev.keys.has(k));
        const bareFront = prev.keys.size === 0 && (!v.org || !prev.orgs.size || [...prev.orgs].some((o) => sameOrgLoose(o, v.org)));
        if (noOwner || (bareFront && v.keys.size > 0)) why = 'adjacent';
      }
      if (why) {
        plan.push({ front: prev.front.c.id, back: v.c.id, why });
        prev.t1 = v.t;
        if (v.org) prev.orgs.add(v.org);
        for (const k of v.keys) prev.keys.add(k);
        merged = true;
      }
    }

    // 裏を先に撮ったとき: すぐあとの名刺が、名前のある・同じ組織の名刺なら、そちらへ
    if (!merged && v.backable) {
      const next = views[i + 1];
      if (next && next.t - v.t <= PAIR_STRONG_MS && sameEvent(next, v) && next.named && next.ready) {
        const g = { named: true, orgs: new Set(next.org ? [next.org] : []), keys: next.keys, mailDomains: next.mailDomains };
        const why = strong(g, v);
        if (why) {
          plan.push({ front: next.c.id, back: v.c.id, why });
          if (!taken.has(next.c.id)) taken.set(next.c.id, []);
          taken.get(next.c.id).push(v);
          merged = true;
        }
      }
    }

    if (!merged) {
      const g = { front: v, named: v.named, orgs: new Set(v.org ? [v.org] : []), keys: new Set(v.keys), mailDomains: v.mailDomains, t1: v.t };
      for (const b of taken.get(v.c.id) || []) {
        if (b.org) g.orgs.add(b.org);
        for (const k of b.keys) g.keys.add(k);
      }
      groups.push(g);
    }
  }
  return plan;
}

/**
 * 人の一覧を、組織ごとにまとめる（一覧の「組織ごと」用）。
 *   people: [{ id, name, kana, company, created_at, … }]（company は、その人のいちばん新しい名刺の会社名）
 * 戻り値: [{ key, name, people: [...] }]
 *   ・2人以上いる組織を先に（人数の多い順 → 新しい人のいる順）、そのあと1人だけの組織（新しい順）、最後に「会社名なし」。
 *   ・組織の中は、ふりがな（無ければ名前）の順。
 */
export function groupByOrg(people = []) {
  const map = new Map();
  for (const p of people) {
    const key = orgKey(p.company);
    if (!map.has(key)) map.set(key, { key, names: new Map(), people: [], newest: '' });
    const g = map.get(key);
    g.people.push(p);
    if (p.company) g.names.set(p.company, (g.names.get(p.company) || 0) + 1);
    if (String(p.created_at || '') > g.newest) g.newest = String(p.created_at || '');
  }
  const kana = (p) => p.kana || p.name || '';
  const out = [];
  for (const g of map.values()) {
    // 見出しは、いちばん多く書かれている書き方
    const name = [...g.names.entries()].sort((a, b) => b[1] - a[1])[0];
    g.people.sort((a, b) => {
      const ka = kana(a), kb = kana(b);
      if (!ka && kb) return 1;
      if (ka && !kb) return -1;
      return ka.localeCompare(kb, 'ja');
    });
    out.push({ key: g.key, name: name ? name[0] : '', people: g.people, newest: g.newest });
  }
  const rank = (g) => (!g.key ? 2 : g.people.length >= 2 ? 0 : 1);
  out.sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 0 ? b.people.length - a.people.length : 0)
    || b.newest.localeCompare(a.newest));
  return out.map(({ key, name, people: ps }) => ({ key, name, people: ps }));
}
