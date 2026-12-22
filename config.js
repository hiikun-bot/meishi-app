// ご縁帳の接続先の設定。
// ここにあるキーは「公開用キー」（誰に見られてもよい前提のもの）で、
// 実際のデータは Supabase 側の行ごとの権限（RLS）で守られている。

export const SUPABASE_URL = 'https://mbbjpjvnmlethzusfmpc.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_fnNXRi28-rifYwB3b9fZEA_3cRLNW1o';
export const FUNCTIONS_BASE = SUPABASE_URL + '/functions/v1/meishi';
export const CALENDAR_FN = SUPABASE_URL + '/functions/v1/meishi-calendar'; // Google カレンダー用の受け渡し口
export const COMPOSE_FN = SUPABASE_URL + '/functions/v1/meishi-compose'; // メモをもとに、お礼メールの下書きを作り直す受け渡し口
export const BUCKET = 'cards';

// 画面の「設定」に出す版の番号。sw.js の CACHE_VERSION も一緒に上げること。
export const APP_VERSION = '0.1.31（2026-12-22）';
