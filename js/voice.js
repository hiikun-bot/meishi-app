// 声で入れる（入力欄の右はしのマイクのボタン）。
//   ・ブラウザの「声を文字にする機能」（Web Speech API）が使えるときは、アプリの中でそのまま聞き取って欄に入れる
//   ・使えないとき（iPhone のホーム画面に置いたアプリでは、Apple が止めていることがある）は、
//     欄を選んでキーボードを出し、「キーボードのマイク」で話してもらう
// 費用はかからない。声は、文字にするために端末のしくみ（Apple や Google）へ送られる。

import { html, elFrom, store } from './util.js';

const BLOCK_KEY = 'meishi.voiceBlocked'; // 「このアプリの中では聞き取れない」と分かった端末で、次に試す時刻
const BLOCK_MS = 7 * 24 * 60 * 60 * 1000;
const NO_SPEECH_MS = 8000; // 何も聞き取れないまま、ここまで待ったら止める
const SILENCE_MS = 1800;   // 話し終わったとみなす、声のない時間
const MAX_MS = 20000;      // 1回の長さの上限（短い名前を入れるためのもの）
const SILENCE_MEMO_MS = 3500; // メモの欄: 話の途中で少し考えても止まらないように、長めに待つ
const MAX_MEMO_MS = 90000;    // メモの欄: 1回の長さの上限（1分半）
const END_WAIT_MS = 1500;  // 「止めて」と頼んでから、終わりの合図を待つ時間（合図が来ない端末のため）

const recognizer = () => window.SpeechRecognition || window.webkitSpeechRecognition || null;
const isTouch = () => (navigator.maxTouchPoints || 0) > 0;

let blockedNow = false; // この起動のあいだだけ、キーボードのマイクに切り替える
let missCount = 0;      // 続けて聞き取れなかった回数
let active = null;      // 聞き取り中のもの（同時に1つだけ）

function isBlocked() {
  if (blockedNow) return true;
  const until = store.get(BLOCK_KEY, 0);
  return typeof until === 'number' && until > Date.now();
}

/** 聞き取った文字を、名前の欄に入れる形に整える（日本語どうしの間の空白と、終わりの「。」を取る） */
export function cleanSpoken(text, max = 0) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
  t = t.replace(/[。、．，.,\s]+$/, '');
  if (max > 0 && t.length > max) t = t.slice(0, max);
  return t;
}

/** 聞き取った文字を、メモの欄に入れる形に整える（日本語どうしの間の空白を取る。「。」「、」は残す） */
export function cleanMemoSpoken(text, max = 0) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
  if (max > 0 && t.length > max) t = t.slice(0, max);
  return t;
}

const KEYBOARD_HINT = 'キーボードのマイク🎤を押して、話してください。';
const NO_VOICE_HERE = 'このブラウザでは、声での入力が使えません。文字で入れてください。';
const RETRY_WITH_KEYBOARD = 'もう一度マイクのボタンを押すとキーボードが出るので、キーボードのマイク🎤で話してください。';

/**
 * 入力欄に「声で入れる」ボタンを付ける。
 * opts.append … メモの欄（何行も入る欄）向け。今ある文字は消さずに、行を変えて、うしろに足す。「。」を残す。長く話せる。
 * 戻り値: commit()＝聞き取り中なら、そこまでの文字で確定する ／ cancel()＝聞き取りをやめて、元の文字に戻す
 */
export function attachVoice(input, opts = {}) {
  const append = !!opts.append;
  const wrap = document.createElement('div');
  wrap.className = 'voice-wrap';
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  const btn = elFrom(html`
    <button type="button" class="voice-btn" aria-label="声で入れる" aria-pressed="false">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14.6a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5.6a3 3 0 0 0 3 3Z" fill="currentColor"/><path d="M6.4 11.6a5.6 5.6 0 0 0 11.2 0M12 17.2v3.3M8.6 20.5h6.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
    </button>`);
  wrap.appendChild(btn);
  const note = elFrom(html`<p class="voice-note" aria-live="polite" hidden></p>`);
  wrap.after(note);

  let session = null;

  const say = (text, kind = '') => {
    note.textContent = text;
    note.hidden = !text;
    note.dataset.kind = kind;
  };
  const setListening = (on) => {
    wrap.classList.toggle('listening', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '聞き取りを止める' : '声で入れる');
  };

  /** アプリの中で聞き取れないとき: 欄を選んでキーボードを出す（押した操作の中で呼ぶこと。あとからだと iPhone はキーボードを出さない） */
  function useKeyboard() {
    input.focus();
    say(isTouch() ? KEYBOARD_HINT : NO_VOICE_HERE, 'hint');
  }

  function start(Rec) {
    if (active) active.cancel();
    let rec;
    try { rec = new Rec(); } catch (e) { blockedNow = true; useKeyboard(); return; }

    const before = input.value;
    const beforeHolder = input.placeholder;
    const max = input.maxLength > 0 ? input.maxLength : 0;
    // メモの欄: 今ある文字のうしろに、行を変えて足す
    const head = append && before.trim() ? before.replace(/\s+$/, '') + '\n' : '';
    const clean = (t) => (append ? cleanMemoSpoken(t, max ? Math.max(0, max - head.length) : 0) : cleanSpoken(t, max));
    let heard = '';
    let started = false;
    let errorCode = '';
    let done = false;
    let quietTimer = null;
    let maxTimer = null;
    let endTimer = null;

    const watch = (ms) => { clearTimeout(quietTimer); quietTimer = setTimeout(() => s.finish(), ms); };

    function settle(mode) {
      if (done) return;
      done = true;
      clearTimeout(quietTimer); clearTimeout(maxTimer); clearTimeout(endTimer);
      rec.onstart = rec.onaudiostart = rec.onresult = rec.onerror = rec.onend = null;
      if (mode !== 'end') { try { rec.abort(); } catch (e) { /* もう止まっている */ } }
      session = null;
      if (active === s) active = null;
      setListening(false);
      input.readOnly = false;
      input.placeholder = beforeHolder;

      const text = clean(heard);
      if (mode === 'cancel') { input.value = before; say(''); return; }
      if (text) {
        missCount = 0;
        input.value = head + text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        say('');
        return;
      }
      input.value = before;
      if (mode === 'commit') { say(''); return; }

      // ここから下は、何も聞き取れずに終わったとき
      if (errorCode === 'service-not-allowed' || errorCode === 'language-not-supported' || !started) {
        // この端末・この開き方では、アプリの中で聞き取れない。しばらくはキーボードのマイクに切り替える
        store.set(BLOCK_KEY, Date.now() + BLOCK_MS);
        blockedNow = true;
        say(isTouch() ? 'このアプリの中では、声の聞き取りが使えませんでした。' + RETRY_WITH_KEYBOARD : NO_VOICE_HERE, 'error');
        return;
      }
      if (errorCode === 'not-allowed' || errorCode === 'audio-capture') {
        blockedNow = true;
        say(isTouch() ? 'マイクが使えませんでした。' + RETRY_WITH_KEYBOARD : 'マイクが使えませんでした。ブラウザの設定で、マイクを許可してください。', 'error');
        return;
      }
      if (errorCode === 'network') {
        say('電波がつながらず、声を文字にできませんでした。電波のよい所で、もう一度マイクを押してください。', 'error');
        return;
      }
      missCount += 1;
      if (missCount >= 2 && isTouch()) {
        blockedNow = true;
        say('声が聞き取れませんでした。' + RETRY_WITH_KEYBOARD, 'error');
        return;
      }
      say('声が聞き取れませんでした。もう一度マイクを押して、話してください。', 'error');
    }

    const s = {
      /** 聞き取りを止めて、そこまでの文字を入れる（終わりの合図を待つ） */
      finish() {
        if (done) return;
        clearTimeout(quietTimer);
        try { rec.stop(); } catch (e) { /* もう止まっている */ }
        clearTimeout(endTimer);
        endTimer = setTimeout(() => settle('end'), END_WAIT_MS);
      },
      commit() { settle('commit'); },
      cancel() { settle('cancel'); },
    };

    rec.lang = 'ja-JP';
    rec.interimResults = true;
    rec.continuous = append; // メモは、息つぎで止めない
    rec.maxAlternatives = 1;
    rec.onstart = () => { started = true; };
    rec.onaudiostart = () => { started = true; };
    rec.onresult = (ev) => {
      started = true;
      let t = '';
      for (let i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript;
      heard = t;
      const shown = clean(t);
      if (shown) input.value = head + shown;
      watch(append ? SILENCE_MEMO_MS : SILENCE_MS);
    };
    rec.onerror = (ev) => {
      errorCode = (ev && ev.error) || 'unknown';
      // 終わりの合図（onend）が来ない端末があるので、ここでも締める
      clearTimeout(endTimer);
      endTimer = setTimeout(() => settle('end'), 300);
    };
    rec.onend = () => settle('end');

    try { rec.start(); } catch (e) { done = true; blockedNow = true; useKeyboard(); return; }

    session = s;
    active = s;
    input.blur();
    input.readOnly = true; // 聞いている間は、キーボードが出ないようにする
    input.placeholder = '聞いています…';
    setListening(true);
    say(append ? '聞いています… 話し終わったら、もう一度マイクを押してください（しばらく黙っても止まります）。' : '聞いています… 話し終わると、自動で止まります。', 'listening');
    watch(NO_SPEECH_MS);
    maxTimer = setTimeout(() => s.finish(), append ? MAX_MEMO_MS : MAX_MS);
  }

  btn.addEventListener('click', () => {
    if (session) { session.finish(); return; }
    const Rec = recognizer();
    if (!Rec || isBlocked()) { useKeyboard(); return; }
    start(Rec);
  });
  // 手で打ち始めたら、案内は消す
  input.addEventListener('input', (e) => { if (!session && e.isTrusted) say(''); });

  return {
    commit() { if (session) session.commit(); },
    cancel() { if (session) session.cancel(); },
  };
}
