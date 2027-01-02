// 撮る画面で、声の指示（「外」「内」）を聞き続ける。
//   ・ブラウザの「声を文字にする機能」（Web Speech API）を使う。費用はかからない。声は、文字にするために Apple や Google へ送られる
//   ・iPhone のホーム画面に置いたアプリでは、Apple が止めていることがある。そのときは onFail で知らせる（画面の「外側」ボタンを使ってもらう）
//   ・端末は、しばらく黙ると聞き取りを終えるので、そのたびに始め直す
// 聞き取った言葉は、指示かどうかを見るだけで、どこにも残さない。

const recognizer = () => window.SpeechRecognition || window.webkitSpeechRecognition || null;

const START_WAIT_MS = 5000; // 始まった合図が来ないとき、使えないとみなすまでの時間（許可を聞いている間は待つ）
const SHORT_MS = 1200;      // これより短く終わった回が続いたら、使えないとみなす
const SHORT_MAX = 5;
const REPEAT_MS = 1500;     // 同じ指示を、続けて2回受け取らない間

export const voiceSupported = () => !!recognizer();

/** 聞き取った文字から、最後の指示を読む。戻り値: 'outer'（外）／'inner'（内）／'' */
export function readCommand(text) {
  const t = String(text || '').normalize('NFKC').replace(/\s+/g, '')
    .replace(/以外|海外|意外|案外|例外|郊外|外国|外出|外注|外部|外食/g, '、'); // ふだんの会話の言葉では動かさない
  const last = (re) => { let at = -1; for (const m of t.matchAll(re)) at = m.index; return at; };
  const o = last(/外|そと|ソト|アウト/g), i = last(/内側|内が|^内$|うちがわ|ウチガワ|^うち$|インサイド/g);
  if (o < 0 && i < 0) return '';
  return o > i ? 'outer' : 'inner';
}

/** 聞き取りを始める。onCommand(指示)・onFail(理由)。戻り値: { stop() } */
export function listenCommands({ onCommand, onFail }) {
  const Rec = recognizer();
  let rec = null, stopped = false, startedAt = 0, shorts = 0, timer = null, watch = null;
  let lastCmd = '', lastAt = 0;

  const drop = () => {
    clearTimeout(timer); clearTimeout(watch);
    if (!rec) return;
    rec.onstart = rec.onaudiostart = rec.onresult = rec.onerror = rec.onend = null;
    try { rec.abort(); } catch (e) { /* もう止まっている */ }
    rec = null;
  };
  const fail = (why) => { if (stopped) return; stopped = true; drop(); onFail(why); };

  function start() {
    if (stopped) return;
    drop();
    try { rec = new Rec(); } catch (e) { fail('unsupported'); return; }
    let live = false, code = '';
    const used = new Map(); // 何番目の言葉で、どの指示を出したか（途中の結果が、何度も届くため）
    startedAt = performance.now();
    rec.lang = 'ja-JP';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 3; // 「外」は短いので、2番目・3番目の候補も見る
    const on = () => { live = true; clearTimeout(watch); };
    rec.onstart = on;
    rec.onaudiostart = on;
    rec.onresult = (ev) => {
      on(); shorts = 0;
      for (let i = ev.resultIndex || 0; i < ev.results.length; i++) {
        let cmd = '';
        for (let k = 0; k < ev.results[i].length && !cmd; k++) cmd = readCommand(ev.results[i][k].transcript);
        if (!cmd || used.get(i) === cmd) continue;
        used.set(i, cmd);
        const now = performance.now();
        if (cmd === lastCmd && now - lastAt < REPEAT_MS) continue;
        lastCmd = cmd; lastAt = now;
        onCommand(cmd);
        if (stopped) return;
      }
    };
    rec.onerror = (ev) => { code = (ev && ev.error) || 'unknown'; if (/^(not-allowed|service-not-allowed|audio-capture|language-not-supported)$/.test(code)) fail(code); };
    rec.onend = () => {
      if (stopped) return;
      shorts = performance.now() - startedAt < SHORT_MS ? shorts + 1 : 0;
      if (shorts >= SHORT_MAX) { fail(code || 'ended'); return; }
      timer = setTimeout(start, 250 + shorts * 400);
    };
    watch = setTimeout(() => { if (!live) fail('no-start'); }, START_WAIT_MS);
    try { rec.start(); } catch (e) { fail('unsupported'); }
  }

  if (!Rec) { stopped = true; onFail('unsupported'); } else start();
  return { stop() { stopped = true; drop(); } };
}
