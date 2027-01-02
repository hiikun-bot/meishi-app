// 取り込んだ名刺の人が「もう登録されている人」と重なっていないかを見つける係。
// 画面にも通信にも触らない（Node のテストからも、そのまま呼べる）。
//
// 考え方（2026-12-20 さとるさん「取り込んだひとが重複している場合、確認してから取り込んでほしい」）:
//   読み取りが終わったとき、サーバーは次のどちらかをしている。
//     (ア) メールか携帯番号が同じで、名前も食い違わない人が居た → その人に、この名刺を足した（聞かずに）
//     (イ) 居なかった → 新しい人を作った（名前が同じ人が前から居ても、別の人になる）
//   どちらも、本人に聞いてから決めたい。そこで、読み取りが終わった名刺を1枚ずつ見て、
//     (ア) 前から居る人に足された名刺 → 「この人と同じでよいか」を聞く
//     (イ) 新しくできた人に、前から居る人と同じ名前・メール・携帯番号がある → 「同じ人か」を聞く
//   を決める。続けて撮った表と裏（同じ人の、2分以内の名刺）は、聞かない。

import { orgKey, PAIR_STRONG_MS } from './pair.js';

/** この時間より前から居る人を「前から登録されている人」とみなす（新しくできた人は、名刺の行より必ずあとにできる） */
export const PERSON_BEFORE_MS = 60 * 1000;
/** 1枚の名刺につき、候補として見せる人の数 */
export const DUP_MAX_CANDIDATES = 3;

// 名前によく出る、形のちがう字（旧字体・異体字）を、ふつうの字に寄せる。「同じ人かもしれない」と聞くためだけに使う
const VARIANTS = {
  髙: '高', 﨑: '崎', 嵜: '崎', 濱: '浜', 濵: '浜', 邊: '辺', 邉: '辺', 齋: '斉', 齊: '斉', 斎: '斉', 澤: '沢', 廣: '広', 國: '国',
  嶋: '島', 嶌: '島', 櫻: '桜', 眞: '真', 惠: '恵', 德: '徳', 壽: '寿', 榮: '栄', 冨: '富', 𠮷: '吉', 渕: '淵', 條: '条', 瀧: '滝',
  龍: '竜', 萬: '万', 與: '与', 來: '来', 藏: '蔵', 寶: '宝', 關: '関', 豐: '豊', 禮: '礼', 靜: '静', 彌: '弥', 曾: '曽',
  桒: '桑', 栁: '柳', 舘: '館', 槇: '槙', 遙: '遥', 黑: '黒', 增: '増', 淸: '清', 敎: '教', 鄕: '郷',
};

/** 名前を、くらべやすい形にそろえる（空白・全角と半角・大文字と小文字・形のちがう字） */
export function nameKey(s) {
  return Array.from(String(s || '').normalize('NFKC').toLowerCase().replace(/[\s　]+/g, ''))
    .map((ch) => VARIANTS[ch] || ch).join('');
}

/** ふりがなを、くらべやすい形にそろえる（カタカナ → ひらがな・空白と中黒を取る） */
export function kanaKey(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[\s　・･]+/g, '')
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

const emailKey = (v) => String(v || '').normalize('NFKC').replace(/[\s　]+/g, '').toLowerCase();
const telDigits = (v) => String(v || '').normalize('NFKC').replace(/[^\d]/g, '').replace(/^81/, '0');
const isMobile = (v) => /^0[789]0\d{8}$/.test(telDigits(v));

// 会社やお店で、みんなが使うメールアドレス（@ の前）。名前のちがう人どうしが同じものを持っていても、同じ人とは見ない
const SHARED_LOCAL = new Set([
  'info', 'information', 'contact', 'office', 'mail', 'support', 'sales', 'admin', 'webmaster', 'inquiry', 'inquiries', 'hello',
  'post', 'soumu', 'somu', 'jimu', 'jimukyoku', 'eigyo', 'eigyou', 'koho', 'kouhou', 'saiyo', 'saiyou', 'recruit', 'pr', 'general',
  'toiawase', 'otoiawase', 'uketsuke', 'staff', 'team', 'shop', 'store', 'order', 'service', 'customer', 'cs', 'help', 'web', 'main',
]);
/** 会社やお店で、みんなが使うメールアドレスか */
export function isSharedMailbox(email) {
  const local = emailKey(email).split('@')[0].replace(/[._-]?\d+$/, '');
  return SHARED_LOCAL.has(local);
}

const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };
const takenAt = (c) => ms(c.captured_at) || ms(c.created_at);

/** 名刺から読み取った連絡先のうち、その人だけのもの（メールと携帯番号） */
function personalOf(list) {
  const emails = new Set();
  const mobiles = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || !c.value) continue;
    if (c.kind === 'email') { const k = emailKey(c.value); if (k) emails.add(k); }
    else if (c.kind === 'tel' && isMobile(c.value)) mobiles.add(telDigits(c.value));
  }
  return { emails, mobiles };
}

/**
 * 確かめる相手を決める。
 *   pending:  [{ id, person_id, captured_at, created_at, raw }]  読み取りが終わって、まだ確かめていない名刺
 *   cards:    [{ id, person_id, company, captured_at, created_at }]  自分の名刺ぜんぶ
 *   people:   [{ id, name, kana, created_at }]                    自分の人ぜんぶ
 *   contacts: [{ person_id, card_id, kind, value }]                メールと電話
 * 戻り値: 名刺ごとに1つ
 *   { card_id, verdict: 'clear' }  … 聞かなくてよい
 *   { card_id, verdict: 'ask', kind: 'attached' | 'separate', person_id, mates: [card_id…], candidates: [{ person_id, reasons: [...] }] }
 *     kind 'attached' … (ア) 前から居る人（person_id）に足された。candidates は、その人1人
 *     kind 'separate' … (イ) 新しくできた人（person_id）に、前から居る似た人（candidates）が居る
 *     mates           … 同じ人の、この名刺のすぐあと（2分以内）に続けて撮った名刺。この名刺と同じ扱いにする
 *     reasons         … 'email'（メールが同じ）・'mobile'（携帯番号が同じ）・'name'（名前が同じ）・'kana'（ふりがなと会社が同じ）
 */
export function findDups({ pending = [], cards = [], people = [], contacts = [] } = {}) {
  const personById = new Map(people.map((p) => [p.id, p]));
  const cardsOf = new Map(); // person_id → 名刺（撮った順）
  for (const c of cards) {
    if (!c.person_id) continue;
    if (!cardsOf.has(c.person_id)) cardsOf.set(c.person_id, []);
    cardsOf.get(c.person_id).push(c);
  }
  const before = (a, b) => takenAt(a) - takenAt(b) || String(a.id).localeCompare(String(b.id));
  for (const list of cardsOf.values()) list.sort(before);
  const contactsOf = new Map(); // person_id → 連絡先
  for (const c of contacts) {
    if (!c.person_id) continue;
    if (!contactsOf.has(c.person_id)) contactsOf.set(c.person_id, []);
    contactsOf.get(c.person_id).push(c);
  }
  const orgsOf = (pid) => new Set((cardsOf.get(pid) || []).map((c) => orgKey(c.company)).filter(Boolean));
  /** 人の並び（先にできた人が前） */
  const earlier = (a, b) => (ms(a.created_at) - ms(b.created_at) || String(a.id).localeCompare(String(b.id))) < 0;

  const out = [];
  const asked = new Set(); // もう、ほかの名刺の「続き」として数えた名刺
  for (const card of [...pending].sort(before)) {
    const me = card.person_id ? personById.get(card.person_id) : null;
    if (!me) continue; // 人がまだ決まっていない（読み取りの途中）。次の機会に見る
    if (asked.has(card.id)) { out.push({ card_id: card.id, verdict: 'clear' }); continue; }
    const mine = (cardsOf.get(me.id) || []).filter((c) => c.id !== card.id);
    const older = mine.filter((c) => before(c, card) < 0);
    const near = older.some((c) => takenAt(card) - takenAt(c) <= PAIR_STRONG_MS);
    const raw = card.raw && typeof card.raw === 'object' ? card.raw : {};
    const read = raw.person && typeof raw.person === 'object' ? raw.person : {};
    const own = personalOf(raw.contacts);

    // (ア) 前から居る人に、この名刺が足された
    const existed = ms(me.created_at) > 0 && ms(me.created_at) + PERSON_BEFORE_MS < ms(card.created_at || card.captured_at);
    if (existed) {
      // 同じ人の、すぐ前の名刺に続けて撮った紙（表と裏など）は、聞かない
      if (near) { out.push({ card_id: card.id, verdict: 'clear' }); continue; }
      const reasons = [];
      const theirs = personalOf((contactsOf.get(me.id) || []).filter((c) => c.card_id !== card.id));
      if ([...own.emails].some((e) => theirs.emails.has(e))) reasons.push('email');
      if ([...own.mobiles].some((m) => theirs.mobiles.has(m))) reasons.push('mobile');
      if (nameKey(read.name) && nameKey(read.name) === nameKey(me.name)) reasons.push('name');
      // この名刺のすぐあとに続けて撮った、同じ人の名刺（裏面など）は、この名刺と一緒に扱う
      const mates = [];
      let last = takenAt(card);
      for (const c of mine.filter((x) => before(x, card) > 0)) {
        if (takenAt(c) - last > PAIR_STRONG_MS) break;
        mates.push(c.id);
        asked.add(c.id);
        last = takenAt(c);
      }
      out.push({ card_id: card.id, verdict: 'ask', kind: 'attached', person_id: me.id, mates, candidates: [{ person_id: me.id, reasons }] });
      continue;
    }

    // この人の、2枚目よりあとの名刺（1枚目のときに、もう確かめている）
    if (older.length) { out.push({ card_id: card.id, verdict: 'clear' }); continue; }

    // (イ) この名刺で新しい人ができた。前から居る人の中に、似た人が居ないか
    const myContacts = personalOf(contactsOf.get(me.id) || []);
    const emails = new Set([...own.emails, ...myContacts.emails]);
    const mobiles = new Set([...own.mobiles, ...myContacts.mobiles]);
    const myName = nameKey(me.name);
    const myKana = kanaKey(me.kana);
    const myOrgs = orgsOf(me.id);
    const found = [];
    for (const other of people) {
      if (other.id === me.id || !earlier(other, me)) continue;
      const reasons = [];
      const theirs = personalOf(contactsOf.get(other.id) || []);
      const hisName = nameKey(other.name);
      const differ = !!myName && !!hisName && myName !== hisName;
      const sharedEmails = [...emails].filter((e) => theirs.emails.has(e));
      // 名前のちがう人どうしの「info@…」のようなアドレスは、会社のみんなのもの。同じ人とは見ない
      if (sharedEmails.length && !(differ && sharedEmails.every(isSharedMailbox))) reasons.push('email');
      if ([...mobiles].some((m) => theirs.mobiles.has(m))) reasons.push('mobile');
      if (myName && myName === hisName) reasons.push('name');
      let sameOrg = false;
      if (myOrgs.size) for (const o of orgsOf(other.id)) if (myOrgs.has(o)) sameOrg = true;
      if (!reasons.includes('name') && myKana && myKana === kanaKey(other.kana) && sameOrg) reasons.push('kana');
      if (!reasons.length) continue;
      const score = (reasons.includes('email') ? 4 : 0) + (reasons.includes('mobile') ? 4 : 0)
        + (reasons.includes('name') ? 3 : 0) + (reasons.includes('kana') ? 2 : 0) + (sameOrg ? 1 : 0);
      found.push({ person_id: other.id, reasons, score, at: ms(other.created_at) });
    }
    if (!found.length) { out.push({ card_id: card.id, verdict: 'clear' }); continue; }
    found.sort((a, b) => b.score - a.score || b.at - a.at);
    out.push({
      card_id: card.id, verdict: 'ask', kind: 'separate', person_id: me.id, mates: [],
      candidates: found.slice(0, DUP_MAX_CANDIDATES).map(({ person_id, reasons }) => ({ person_id, reasons })),
    });
  }
  return out;
}

/** 理由の符号 → 画面に出すことば */
export function reasonText(reason) {
  if (reason === 'email') return 'メールアドレスが同じ';
  if (reason === 'mobile') return '携帯番号が同じ';
  if (reason === 'name') return '名前が同じ';
  if (reason === 'kana') return 'ふりがなと会社が同じ';
  return '';
}
