const crypto = require('crypto'), http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  if (req.url.startsWith('/api/news')) return newsApi(req, res);
  if (req.url.startsWith('/api/astro')) return astroApi(req, res);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page);
});

/* ---------- 競品資料分析：今日台灣熱門新聞（Google 新聞 RSS，免金鑰） ---------- */
const NEWS_FEEDS = [
  'https://news.google.com/rss?hl=zh-TW&gl=TW&ceid=TW:zh-Hant',
  'https://news.google.com/rss/headlines/section/geo/Taiwan?hl=zh-TW&gl=TW&ceid=TW:zh-Hant',
];
const NEWS_TTL = 10 * 60 * 1000, NEWS_MAX = 30;
let newsCache = { at: 0, list: [] }, newsBusy = null, newsFail = { at: 0, msg: '' };
const unesc = t => String(t).replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
const tag = (x, n) => { const m = new RegExp('<' + n + '[^>]*>([\\s\\S]*?)</' + n + '>').exec(x); return m ? unesc(m[1]) : ''; };
function parseNews(xml) {
  const out = [];
  for (const it of xml.split('<item>').slice(1)) {
    let title = tag(it, 'title'); const link = tag(it, 'link'), src = tag(it, 'source'), ts = Date.parse(tag(it, 'pubDate'));
    if (!title || !/^https:\/\//.test(link)) continue;
    if (src && title.endsWith(' - ' + src)) title = title.slice(0, -(src.length + 3));
    const desc = unesc(tag(it, 'description')), outlets = new Set((desc.match(/<font[^>]*>([^<]*)<\/font>/g) || []).map(x => x.replace(/<[^>]+>/g, '')));
    if (src) outlets.add(src);
    out.push({ title: title.slice(0, 120), link, src: src.slice(0, 30), ts: Number.isFinite(ts) ? ts : 0, n: Math.max(1, outlets.size) });
  }
  return out;
}
async function newsLoad() {
  const base = process.env.NEWS_BASE, map = new Map(); let err = '';
  for (const f of NEWS_FEEDS) {
    try {
      const r = await fetch(base ? base + new URL(f).pathname + new URL(f).search : f, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      for (const o of parseNews(await r.text())) { const k = o.title.replace(/\s/g, ''); const old = map.get(k); if (!old || o.n > old.n) map.set(k, o); }
    } catch (e) { err = e.message; }
  }
  let list = [...map.values()];
  const recent = list.filter(o => Date.now() - o.ts < 36 * 3600 * 1000);       // 只留近 36 小時（今日）的新聞；不夠就用全部
  if (recent.length >= 8) list = recent;
  list.sort((a, b) => b.n - a.n || b.ts - a.ts);
  if (!list.length) throw new Error(err || '沒有取得新聞');
  return list.slice(0, NEWS_MAX);
}
async function newsApi(req, res) {   // 路徑沿用 /api/news（前端同一個位置）
  const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (Date.now() - newsFail.at < 30000 && !newsCache.list.length) return send(200, { ok: false, msg: newsFail.msg });
  try {
    if (Date.now() - newsCache.at > NEWS_TTL || !newsCache.list.length) {
      if (!newsBusy) newsBusy = newsLoad().then(l => { newsCache = { at: Date.now(), list: l }; }).finally(() => { newsBusy = null; });
      await newsBusy;
    }
    send(200, { ok: true, at: newsCache.at, list: newsCache.list.map(o => ({ title: o.title, link: o.link, src: o.src, ts: o.ts, n: o.n })) });
  } catch (e) { newsFail = { at: Date.now(), msg: String(e.message).slice(0, 200) }; send(200, { ok: false, msg: newsFail.msg }); }
}

// 全部只存在記憶體：房間沒有人時，聊天室、畫板、數獨一起消失
const rooms = new Map();    // 房間 -> 連線集合
const boards = new Map();   // 房間 -> 畫板 { list, n }
const sudokus = new Map();  // 房間 -> 數獨
const gms = new Map();      // 房間 -> 五子棋
const rks = new Map();      // 房間 -> 拉密
const abs = new Map();      // 房間 -> 1A2B
const bgs = new Map();      // 房間 -> 賓果
const todos = new Map();     // 房間 -> (使用者 id -> 便條紙 10 列)
/* ---------- 百科全書：一本一個通關密語，跨房間共用，存檔 ---------- */
const books = new Map();     // 密語雜湊 -> { name, entries:[{id,k,d}] }
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), BOOK_FILE = path.join(DATA_DIR, 'books.json');
try { for (const [k, b] of Object.entries(JSON.parse(fs.readFileSync(BOOK_FILE, 'utf8')))) if (b && Array.isArray(b.entries)) books.set(k, b); } catch {}
let bookTimer = null, bookSeq = Date.now() % 1e9; const bookDirty = new Set();
/* Firebase Firestore（有設定 FIREBASE_SERVICE_ACCOUNT 才啟用）：資料放在 Google 的資料庫，網站重開、重新部署都不會消失 */
let fsdb = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const admin = require('firebase-admin');
    const cred = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (cred.private_key) cred.private_key = cred.private_key.replace(/\\n/g, '\n');
    admin.initializeApp({ credential: admin.credential.cert(cred) });
    fsdb = admin.firestore();
    console.log('Firestore enabled');
  } catch (e) { console.error('Firestore init failed, using file storage:', e.message); fsdb = null; }
}
async function booksLoad() {
  if (!fsdb) return;
  try {
    const snap = await Promise.race([fsdb.collection('books').get(), new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), 10000))]);
    snap.forEach(doc => { const d = doc.data(); if (d && Array.isArray(d.entries)) books.set(doc.id, { name: String(d.name || ''), entries: d.entries }); });
    console.log('books loaded from Firestore:', snap.size);
    const ps = await Promise.race([fsdb.collection('pets').get(), new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), 10000))]);
    ps.forEach(doc => { const d = doc.data(); if (d && d.name && (d.stage || d.hens)) pets.set(doc.id, d); });
    console.log('pets loaded from Firestore:', ps.size);
    const ws0 = await Promise.race([fsdb.collection('wallets').get(), new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), 10000))]);
    ws0.forEach(doc => { const d = doc.data(); if (d && Number.isFinite(d.n)) wallets.set(doc.id, d); });
    console.log('wallets loaded from Firestore:', ws0.size);
    const fm0 = await Promise.race([fsdb.collection('farms').get(), new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), 10000))]);
    fm0.forEach(doc => { const d = doc.data(); if (d && d.players) farms.set(doc.id, d); });
    console.log('farms loaded from Firestore:', fm0.size);
  } catch (e) { console.error('Firestore load failed:', e.message); }
}
function bookSave(key) {    // 延遲 1 秒合併寫入；Firestore 失敗時至少還有檔案備份
  if (key) bookDirty.add(key);
  clearTimeout(bookTimer);
  bookTimer = setTimeout(async () => {
    const keys = [...bookDirty]; bookDirty.clear();
    if (fsdb) for (const k of keys) { const b = books.get(k); if (b) fsdb.collection('books').doc(k).set({ name: b.name, entries: b.entries }).catch(e => console.error('Firestore save failed:', e.message)); }
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(BOOK_FILE + '.tmp', JSON.stringify(Object.fromEntries(books))); fs.renameSync(BOOK_FILE + '.tmp', BOOK_FILE); }
    catch (e) { if (!fsdb) console.error('book save failed:', e.message); }
  }, 1000);
}
/* ---------- 蛋蛋錢包（以 IP 為單位累計，存 Firestore / 檔案）---------- */
const wallets = new Map(), WALLET_FILE = path.join(DATA_DIR, 'wallets.json'); let walletTimer = null; const walletDirty = new Set();
try { for (const [k, w] of Object.entries(JSON.parse(fs.readFileSync(WALLET_FILE, 'utf8')))) if (w && Number.isFinite(w.n)) wallets.set(k, w); } catch {}
function walletSave(k) {
  if (k) walletDirty.add(k);
  clearTimeout(walletTimer);
  walletTimer = setTimeout(() => {
    const keys = [...walletDirty]; walletDirty.clear();
    if (fsdb) for (const k of keys) { const w = wallets.get(k); if (w) fsdb.collection('wallets').doc(k).set(w).catch(e => console.error('Firestore wallet save failed:', e.message)); }
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(WALLET_FILE + '.tmp', JSON.stringify(Object.fromEntries(wallets))); fs.renameSync(WALLET_FILE + '.tmp', WALLET_FILE); }
    catch (e) { if (!fsdb) console.error('wallet save failed:', e.message); }
  }, 1500);
}
const walletOf = iph => (wallets.get(iph) || { n: 0 }).n;
function wlistMsg(key) {
  const p = pets.get(key); if (!p) return null;
  const ips = new Set(Object.keys(p.ipw || {}));
  for (const set of rooms.values()) for (const c of set) if (c.pkey === key) ips.add(c.iph);
  const names = {}; for (const set of rooms.values()) for (const c of set) if (c.pkey === key) names[c.iph] = c.name;
  const list = [...ips].map(i => { const w = wallets.get(i), ip = (p.ipw || {})[i]; return [names[i] || (ip && ip.n) || (w && w.name) || '', w ? w.n : 0]; }).filter(x => x[0]).sort((a, b) => b[1] - a[1]).slice(0, 30);
  return JSON.stringify({ type: 'wl', list });
}
function wlistPush() { const done = new Map(); for (const set of rooms.values()) for (const c of set) if (c.pkey && c.readyState === 1) { if (!done.has(c.pkey)) done.set(c.pkey, wlistMsg(c.pkey)); const m = done.get(c.pkey); if (m) c.send(m); } }
function walletPush(iph) { const n = walletOf(iph), m = JSON.stringify({ type: 'wallet', n }); for (const set of rooms.values()) for (const c of set) if (c.iph === iph && c.readyState === 1) c.send(m); }
function walletAdd(iph, name, d) {
  if (!wallets.has(iph) && wallets.size >= 3000) return false;
  const w = wallets.get(iph) || { n: 0, name: '', t: 0 };
  if (w.n + d < 0) return false;
  w.n += d; w.name = name; w.t = Date.now(); wallets.set(iph, w); walletSave(iph); walletPush(iph); wlistPush(); return true;
}
/* ---------- 名字後面的小標籤：瘋狂撿蛋俠（目前房間裡撿最多蛋的人）、花蛋貼的標籤 ---------- */
const tagSig = new Map(), ipIds = new Map();
function wEntry(iph, name) {
  let w = wallets.get(iph); if (!w) { if (wallets.size >= 3000) return null; w = { n: 0, name, t: Date.now() }; wallets.set(iph, w); }
  return w;
}
function tagsMsg(room, set) {                                                   // 只剩手動貼的標籤（「瘋狂撿蛋俠」已移除）
  const now = Date.now(), ids = ipIds.get(room) || new Map(), list = [];
  for (const [iph, idl] of ids) {
    const w = wallets.get(iph), lb = w && w.tag && w.tag.exp > now ? w.tag.t : '';
    if (lb) for (const id of idl) list.push([id, 0, lb]);
  }
  return JSON.stringify({ type: 'tags', list });
}
function tagsPush(room, force) {
  const set = rooms.get(room); if (!set || !set.size) return;
  const m = tagsMsg(room, set);
  if (!force && tagSig.get(room) === m) return;
  tagSig.set(room, m); for (const c of set) if (c.readyState === 1) c.send(m);
}
/* ---------- 年度成長盤點：雞園（最多 4 隻），用通關密語叫出；不會死 ---------- */
const pets = new Map(), PET_FILE = path.join(DATA_DIR, 'pets.json'); let petTimer = null; const petDirty = new Set();
try { for (const [k, p] of Object.entries(JSON.parse(fs.readFileSync(PET_FILE, 'utf8')))) if (p && p.name && (p.stage || p.hens)) pets.set(k, p); } catch {}
function petSave(key) {
  if (key) petDirty.add(key);
  clearTimeout(petTimer);
  petTimer = setTimeout(() => {
    const keys = [...petDirty]; petDirty.clear();
    if (fsdb) for (const k of keys) { const p = pets.get(k); if (p) fsdb.collection('pets').doc(k).set(p).catch(e => console.error('Firestore pet save failed:', e.message)); }
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(PET_FILE + '.tmp', JSON.stringify(Object.fromEntries(pets))); fs.renameSync(PET_FILE + '.tmp', PET_FILE); }
    catch (e) { if (!fsdb) console.error('pet save failed:', e.message); }
  }, 1000);
}
const pkey = pass => crypto.createHash('sha256').update('sheet-chat-pet:' + pass).digest('hex');
const PET_RATE = { food: 5, joy: 4, clean: 3, energy: 2.5, warmth: 6 };       // 每小時下降多少（最低 0，不會死）
const PET_ACT = {
  warm: { cd: 20, label: '幫蛋保暖' }, feed: { cd: 300, s: 'food', v: 30, label: '餵食' }, play: { cd: 180, s: 'joy', v: 25, x: { energy: -10, food: -5 }, label: '陪玩' },
  wash: { cd: 600, s: 'clean', v: 40, label: '洗澡' }, sleep: { cd: 900, s: 'energy', v: 40, label: '哄睡' },
};
const EGG_PRICE = 8, EXPAND_PRICE = 50, MYS_PRICE = 100, DECO_PRICE = 5, BG_PRICE = 50, TAG_PRICE = 10, TAG_MS = 24 * 3600000, MAX_HENS = 4, BIG_HENS = 8;                                              // 合資買一顆新蛋要幾顆蛋；一個雞園最多幾隻
const HEN_NAMES = ['小黃', '小黑', '咕咕', '布丁', '小米', '豆豆', '芝麻', '阿福', '嘎嘎', '蛋捲', '麻糬', '花生'];
const SP_NAME = { y: '黃羽雞', b: '黑羽雞', l: '獅頭雞', g: '綠殼蛋雞', p: '貴妃雞', d: '鬥雞', f: '梵天雞', c: '雞車', n: '無毛雞' };
const SELL = [4, 10, 20, 40], formOf = g => g < 20 ? 0 : g < 60 ? 1 : g < 150 ? 2 : 3, FORM_NAME = ['雛雞', '小雞', '大雞', '成雞'];
const DECO = ['hat', 'bow', 'glasses', 'beard', 'neck'];
const fairSp = (hens, opts) => {                      // 平均一點：優先抽這個雞園裡目前最少的品種
  const cnt = o => hens.filter(h => h.sp === o).length, m = Math.min(...opts.map(cnt));
  return pick(opts.filter(o => cnt(o) === m));
};
const pick = a => a[Math.floor(Math.random() * a.length)];
const newHen = (id, name, now, mys) => ({ id, name, sp: null, es: mys ? pick([3, 6]) : pick([0, 1, 2, 4, 5]), my: mys ? 1 : 0, dc: {}, stage: 'egg', warmth: 10, food: 0, joy: 0, clean: 0, energy: 0, growth: 0, born: now });
function gardenUp(p) {                                                           // 舊版（單隻）資料升級成雞園
  if (p.hens) return p;
  p.hens = [{ id: 1, name: p.name, sp: p.stage === 'egg' ? null : 'y', es: 0, stage: p.stage, warmth: p.warmth || 0, food: p.food || 0, joy: p.joy || 0, clean: p.clean || 0, energy: p.energy || 0, growth: p.growth || 0, born: p.born || Date.now() }];
  for (const k of ['stage', 'warmth', 'food', 'joy', 'clean', 'energy', 'growth', 'born']) delete p[k];
  p.pool = p.pool || { n: 0, w: {} }; p.tally = p.tally || {};
  return p;
}
function petTick(p, now) {
  const h = Math.max(0, (now - p.t) / 3600000); p.t = now;
  for (const e of p.hens) {
    if (e.stage === 'egg') e.warmth = Math.max(0, e.warmth - PET_RATE.warmth * h);
    else for (const k of ['food', 'joy', 'clean', 'energy']) e[k] = Math.max(0, e[k] - PET_RATE[k] * h);
  }
}
function petMsg(key, iph) {
  const p = gardenUp(pets.get(key)), now = Date.now(); petTick(p, now);
  p.pool = p.pool || { n: 0, w: {} }; p.pool2 = p.pool2 || { n: 0, w: {} }; p.pool3 = p.pool3 || { n: 0, w: {} }; p.tally = p.tally || {};
  const cd = {}; for (const a of Object.keys(PET_ACT)) cd[a] = Math.max(0, Math.ceil(((p.cd[iph + '|' + a] || 0) + PET_ACT[a].cd * 1000 - now) / 1000));
  const tally = {};                                   // 累計排行榜：同一個 IP 算同一個人，顯示該 IP 最近用的名字；舊資料（依名字記）照舊併入
  for (const v of Object.values(p.ipw || {})) tally[v.n] = (tally[v.n] || 0) + v.c;
  for (const [n, c] of Object.entries(p.who || {})) tally[n] = (tally[n] || 0) + c;
  const top = Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const today = Object.values(p.tally).sort((a, b) => b.c - a.c || a.t - b.t).slice(0, 5).map(v => [v.n, v.c]);
  return JSON.stringify({ type: 'pt', ok: true, key, name: p.name, max: p.max || MAX_HENS, price: EGG_PRICE, prices: { egg: EGG_PRICE, exp: EXPAND_PRICE, mys: MYS_PRICE, deco: DECO_PRICE, bg: BG_PRICE, tag: TAG_PRICE, sell: SELL },
    hens: p.hens.map(h => ({ id: h.id, name: h.name, sp: h.sp, es: h.es || 0, my: h.my ? 1 : 0, dc: h.dc || {}, bg: h.bg || '', stage: h.stage, warmth: Math.round(h.warmth), food: Math.round(h.food), joy: Math.round(h.joy), clean: Math.round(h.clean), energy: Math.round(h.energy), growth: h.growth, days: Math.floor((now - h.born) / 86400000) + 1 })),
    cd, top, today, crown: p.crown || '', wallet: walletOf(iph), wl: JSON.parse(wlistMsg(key)).list, settle: p.lastSettle || null,
    pool: { n: p.pool.n, nm: p.pool.nm || '', who: Object.values(p.pool.w).map(v => [v.n, v.c]) },
    pool2: { n: p.pool2.n, who: Object.values(p.pool2.w).map(v => [v.n, v.c]) }, pool3: { n: p.pool3.n, nm: p.pool3.nm || '', who: Object.values(p.pool3.w).map(v => [v.n, v.c]) },
    log: p.log.map(l => ({ n: l.n, a: l.a, ago: Math.max(0, Math.round((now - l.t) / 1000)) })) });
}
function petPush(key) { for (const set of rooms.values()) for (const c of set) if (c.pkey === key && c.readyState === 1) c.send(petMsg(key, c.iph)); }
/* 每天 17:30（台灣時間）結算：當天照顧最多次的人得到 1 顆蛋，並在所有正在看這個雞園的人畫面中央跳出名次 */
function petSettle() {
  const tp = new Date(Date.now() + 8 * 3600000 + Number(process.env.TEST_TIME_SHIFT || 0)), day = tp.toISOString().slice(0, 10), mins = tp.getUTCHours() * 60 + tp.getUTCMinutes();
  if (mins < 17 * 60 + 30) return;
  for (const [key, p0] of pets) {
    const p = gardenUp(p0); if (p.settled === day) continue;
    p.settled = day;
    const rank = Object.entries(p.tally || {}).sort((a, b) => b[1].c - a[1].c || a[1].t - b[1].t).slice(0, 5);
    if (rank.length) {
      const [wIph, w] = rank[0]; const okw = walletAdd(wIph, w.n, 1); if (process.env.TEST_TIME_SHIFT) console.log('settle win', wIph, okw, walletOf(wIph));
      p.lastSettle = { d: day, rank: rank.map(([, v]) => [v.n, v.c]), win: w.n }; p.crown = w.n;
      p.log.unshift({ n: w.n, a: '👑 今日照顧冠軍，得到 1 顆蛋', t: Date.now() }); p.log = p.log.slice(0, 12);
      const m = JSON.stringify({ type: 'settle', ...p.lastSettle });
      for (const set of rooms.values()) for (const c of set) if (c.pkey === key && c.readyState === 1) c.send(m);
    }
    p.tally = {}; petSave(key); petPush(key);
  }
}
setInterval(petSettle, 30000);
/* ---------- 農民曆（今日宜忌）與歷史上的今天 ---------- */
let LJ = null, OC = null;
try { LJ = require('lunar-javascript'); } catch (e) { console.log('lunar-javascript 未安裝，農民曆停用'); }
try { OC = require('opencc-js').Converter({ from: 'cn', to: 'twp' }); } catch (e) { console.log('opencc-js 未安裝，文字不轉繁體'); }
const toTw = t => { try { return OC ? OC(String(t)) : String(t); } catch { return String(t); } };
const tpNow = () => { const t = new Date(Date.now() + 8 * 3600000 + Number(process.env.TEST_TIME_SHIFT || 0)); return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), mins: t.getUTCHours() * 60 + t.getUTCMinutes(), day: t.toISOString().slice(0, 10) }; };
const almCache = new Map();
function almanacMsg() {
  const n = tpNow(); if (!LJ) return null;
  let r = almCache.get(n.day);
  if (!r) {
    try {
      const l = LJ.Solar.fromYmd(n.y, n.m, n.d).getLunar(), f = a => (a && a.length ? a : ['無']).map(toTw).join('、');
      r = JSON.stringify({ type: 'alm', day: n.day, yi: f(l.getDayYi()), ji: f(l.getDayJi()) });
    } catch (e) { return null; }
    almCache.clear(); almCache.set(n.day, r);
  }
  return r;
}
let almSent = '';
setInterval(() => { const m = almanacMsg(); if (!m) return; const day = tpNow().day; if (day === almSent) return; almSent = day; for (const set of rooms.values()) for (const c of set) if (c.readyState === 1) c.send(m); }, 30000);
const WIKI_URLS = (process.env.WIKI_URLS ? process.env.WIKI_URLS.split(',') : ['https://zh.wikipedia.org/api/rest_v1/feed/onthisday/events/{mm}/{dd}', 'https://api.wikimedia.org/feed/v1/wikipedia/zh/onthisday/events/{mm}/{dd}']);
async function historyToday() {
  const n = tpNow(), mm = String(n.m).padStart(2, '0'), dd = String(n.d).padStart(2, '0');
  for (const u of WIKI_URLS) {
    try {
      const r = await fetch(u.replace('{mm}', mm).replace('{dd}', dd), { headers: { 'User-Agent': 'sheet-chat/1.0 (friends chat room)', 'Accept': 'application/json', 'Accept-Language': 'zh-tw' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      const j = await r.json();
      const ev = (j.events || []).filter(e => e && e.text && Number.isFinite(+e.year));
      if (!ev.length) continue;
      const good = ev.filter(e => e.text.length >= 8 && e.text.length <= 70), e = pick(good.length ? good : ev);
      return '歷史上的今天（' + n.m + '月' + n.d + '日）：' + (e.year < 0 ? '西元前' + (-e.year) : e.year) + ' 年，' + toTw(e.text).replace(/[。\s]+$/, '').slice(0, 110);
    } catch (e) { /* 換下一個來源 */ }
  }
  return null;
}
/* ---------- 新聞頁頂端：今日星座運勢（聯合新聞網每日星座運勢，科技紫微網提供）＋歷史上的今天 ---------- */
const SIGNS = [['牡羊座', '♈'], ['金牛座', '♉'], ['雙子座', '♊'], ['巨蟹座', '♋'], ['獅子座', '♌'], ['處女座', '♍'], ['天秤座', '♎'], ['天蠍座', '♏'], ['射手座', '♐'], ['摩羯座', '♑'], ['水瓶座', '♒'], ['雙魚座', '♓']];
const UDN = process.env.UDN_BASE || 'https://udn.com';
const htmlText = h => String(h).replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<\s*(br|\/p|\/div|\/h\d|\/li|\/section)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/[ \t\u3000]+/g, ' ');
function parseAstro(text) {
  const names = SIGNS.map(x => x[0] === '摩羯座' ? '[摩魔]羯座' : x[0]);
  const rows = [];
  let pos = 0;
  const starts = [];
  for (let i = 0; i < 12; i++) {
    const m = new RegExp('(?:^|\\n)\\s*' + names[i] + '\\s*\\n').exec(text.slice(pos));
    if (!m) return null;
    starts.push(pos + m.index); pos += m.index + m[0].length - 1;
  }
  starts.push(text.length);
  for (let i = 0; i < 12; i++) {
    const seg = text.slice(starts[i], starts[i + 1]);
    const st = k => { const m = new RegExp('【' + k + '運([★☆]+)】').exec(seg); return m ? (m[1].match(/★/g) || []).length : 0; };
    const sh = /短評[：:]\s*([^\n]+)/.exec(seg), co = /吉時吉色[：:]\s*[^\n]*?([^\s\d:\-apm]+)\s*(?:\n|$)/.exec(seg);
    const ov = st('整體');
    if (!ov) return null;
    rows.push({ n: SIGNS[i][0], e: SIGNS[i][1], o: ov, l: st('愛情'), c: st('事業'), w: st('財富'), s: toTw((sh ? sh[1] : '').trim()).slice(0, 40) });
  }
  return rows;
}
function astroSummary(rows) {
  const avg = rows.reduce((a, r) => a + r.o, 0) / rows.length, mx = Math.max(...rows.map(r => r.o)), mn = Math.min(...rows.map(r => r.o));
  const top = rows.filter(r => r.o === mx).map(r => r.n).slice(0, 4).join('、'), low = rows.filter(r => r.o === mn).map(r => r.n).slice(0, 4).join('、');
  const tone = avg >= 3.6 ? '整體偏旺，適合推進重要的事' : avg >= 3.0 ? '整體平穩偏順，按部就班就會有成果' : avg >= 2.4 ? '整體起伏不大，凡事多確認、少衝動' : '整體偏保守，今天適合低調收斂、避開爭執';
  return '今日短評：' + tone + '（12 星座平均 ' + avg.toFixed(1) + ' 顆星）。運勢最旺：' + top + (mx === mn ? '' : '；較需留意：' + low) + '。';
}
async function astroFetch(day) {
  const get = async u => { const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; sheet-chat/1.0)', 'Accept-Language': 'zh-TW' }, signal: AbortSignal.timeout(12000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); };
  const ids = new Set();
  for (const u of [UDN + '/api/more?page=0&id=subcate7268&channelId=2&cate_id=6649&type=subcate_articles', UDN + '/search/tagging/2/' + encodeURIComponent('每日星座運勢')]) {
    try { for (const m of (await get(u)).replace(/\\+\//g, '/').matchAll(/\/news\/story\/7268\/(\d{5,9})/g)) ids.add(+m[1]); } catch (e) { /* 換下一個 */ }
  }
  for (const id of [...ids].sort((a, b) => b - a).slice(0, 8)) {
    try {
      const html = await get(UDN + '/news/story/7268/' + id);
      const text = htmlText(html);
      if (!/每日星座運勢/.test(text.slice(0, 3000) + (/<title>([^<]*)/.exec(html) || [])[1])) continue;
      if (!new RegExp(day).test(text)) continue;
      const rows = parseAstro(text.slice(text.indexOf(day)));
      if (rows) return { rows, summary: astroSummary(rows), src: UDN + '/news/story/7268/' + id };
    } catch (e) { /* 下一篇 */ }
  }
  return null;
}
const daily = { day: '', astro: null, hist: null, at: 0, busy: null };
function dailyEnsure() {
  const n = tpNow();
  if (daily.day !== n.day) { daily.day = n.day; daily.astro = null; daily.hist = null; daily.at = 0; }
  if (daily.astro && daily.hist) return Promise.resolve();
  if (daily.busy) return daily.busy;
  if (Date.now() - daily.at < 120000) return Promise.resolve();                 // 失敗後 2 分鐘內不重抓
  daily.at = Date.now();
  daily.busy = (async () => {
    const day = daily.day;
    const [a, h] = await Promise.all([daily.astro ? null : astroFetch(day).catch(() => null), daily.hist ? null : historyToday().catch(() => null)]);
    if (daily.day === day) { if (a) daily.astro = a; if (h) daily.hist = h; }
  })().finally(() => { daily.busy = null; });
  return daily.busy;
}
setInterval(() => { dailyEnsure().catch(() => {}); }, 60000);
setTimeout(() => dailyEnsure().catch(() => {}), 3000);
async function astroApi(req, res) {
  const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  await Promise.race([dailyEnsure(), new Promise(r => setTimeout(r, 25000))]).catch(() => {});
  send(200, { day: daily.day, astro: daily.astro, hist: daily.hist });
}

/* ---------- 內容農場：用「農場通關密語」開一個農場世界，同一個密語裡每個人（以名字區分）各有自己的農場 ---------- */
const farms = new Map(), FARM_FILE = path.join(DATA_DIR, 'farms.json'); let farmTimer = null; const farmDirty = new Set();
try { for (const [k, w] of Object.entries(JSON.parse(fs.readFileSync(FARM_FILE, 'utf8')))) if (w && w.players) farms.set(k, w); } catch {}
function farmSave(key) {
  if (key) farmDirty.add(key);
  clearTimeout(farmTimer);
  farmTimer = setTimeout(() => {
    const keys = [...farmDirty]; farmDirty.clear();
    if (fsdb) for (const k of keys) { const w = farms.get(k); if (w) fsdb.collection('farms').doc(k).set(w).catch(e => console.error('Firestore farm save failed:', e.message)); }
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FARM_FILE + '.tmp', JSON.stringify(Object.fromEntries(farms))); fs.renameSync(FARM_FILE + '.tmp', FARM_FILE); }
    catch (e) { if (!fsdb) console.error('farm save failed:', e.message); }
  }, 1000);
}
const fkeyOf = pass => crypto.createHash('sha256').update('sheet-chat-farm:' + pass).digest('hex');
const CROPS = { a: { e: '🥬', n: '青菜', seed: 2, m: 15, sell: 1 }, b: { e: '🥕', n: '紅蘿蔔', seed: 3, m: 60, sell: 2 }, g: { e: '🥔', n: '馬鈴薯', seed: 2, m: 90, sell: 2 },
  h: { e: '🍄', n: '香菇', seed: 5, m: 120, sell: 3 }, c: { e: '🍅', n: '番茄', seed: 4, m: 180, sell: 3 }, i: { e: '🍆', n: '茄子', seed: 6, m: 300, sell: 4 },
  d: { e: '🌽', n: '玉米', seed: 5, m: 480, sell: 4 }, j: { e: '🌻', n: '向日葵', seed: 8, m: 720, sell: 5 }, e: { e: '🍓', n: '草莓', seed: 6, m: 1440, sell: 6 },
  f: { e: '🎃', n: '南瓜', seed: 10, m: 2880, sell: 12 }, k: { e: '🍍', n: '鳳梨', seed: 12, m: 3600, sell: 14 }, l: { e: '🍉', n: '西瓜', seed: 15, m: 4320, sell: 17 } };
const FARM_YIELD = 4, FARM_EXP = [20, 40, 80], FARM_MAX = 24, FARM_CAP = 100, FS = Number(process.env.FARM_SPEED || 1);
const STEAL_AFTER = 30 * 60000 / FS, GOLD_P = Number(process.env.FARM_GOLD_P || 0.1), BUG_P = 0.02;
const gms_ = c => CROPS[c].m * 60000 / FS;
const pk_ = n => 'n:' + String(n).slice(0, 20);
function farmOf(W, name, iph) {                                               // 同一個 IP 的人（不管用什麼名字）共用同一座農場
  const k = 'i:' + iph;
  let f = W.players[k];
  if (!f) {
    const old = Object.keys(W.players).find(x => x.startsWith('n:') && W.players[x].iph === iph);   // 舊版（以名字區分）的農場，搬過來
    if (old) { f = W.players[k] = W.players[old]; delete W.players[old]; }
    else f = W.players[k] = { size: 6, plots: [], bag: {}, log: [], sold: { d: '', n: 0 }, stl: {}, ns: 0 };
  }
  f.n = String(name).slice(0, 20); f.iph = iph;
  if (!f.id) f.id = Math.random().toString(36).slice(2, 8);
  while (f.plots.length < FARM_MAX) f.plots.push(null);
  return f;
}
const flog = (f, t) => { f.log.unshift({ t, at: Date.now() }); f.log = f.log.slice(0, 10); };
function farmPlotView(pl, now, day, f, myIph) {
  if (!pl) return null;
  const gm = gms_(pl.c), end = pl.bug || now, prog = Math.min(1, Math.max(0, (end - pl.at) / gm)), ripe = prog >= 1 && !pl.bug;
  const left = ripe ? 0 : Math.max(0, pl.at + gm - end), sn = pl.sd === day ? pl.sn : 0;
  const stealable = ripe && now >= pl.at + gm + STEAL_AFTER && sn < 2 && FARM_YIELD - (pl.ls || 0) > 0 && !f.ns && f.stl[myIph] !== day;
  return { c: pl.c, p: Math.round(prog * 100), r: ripe ? 1 : 0, b: pl.bug ? 1 : 0, w: pl.wd === day ? 1 : 0, L: left, sl: stealable ? 1 : 0, y: FARM_YIELD - (pl.ls || 0) };
}
const farmOnline = (key, iph) => { for (const set of rooms.values()) for (const c of set) if (c.fkey === key && c.iph === iph && c.readyState === 1) return true; return false; };
function farmView(ws, W) {
  const f = farmOf(W, ws.name, ws.iph), now = Date.now(), day = tpNow().day, nb = [];
  for (const [k, g] of Object.entries(W.players)) {
    if (g.iph === ws.iph) continue;
    const pls = g.plots.slice(0, g.size).map(pl => farmPlotView(pl, now, day, g, ws.iph));
    nb.push({ k: g.id, n: g.n, on: farmOnline(ws.fkey, g.iph) ? 1 : 0, ripe: pls.filter(x => x && x.r).length, st: pls.filter(x => x && x.sl).length, ns: g.ns ? 1 : 0 });
  }
  nb.sort((a, b) => b.on - a.on || b.st - a.st);
  const sold = f.sold.d === day ? f.sold.n : 0;
  return JSON.stringify({ type: 'farm', world: W.name || '', size: f.size, plots: f.plots.slice(0, f.size).map(pl => farmPlotView(pl, now, day, f, '')), bag: f.bag, sold, cap: FARM_CAP,
    exp: f.size < FARM_MAX ? FARM_EXP[(f.size / 6) - 1] : 0, ns: f.ns ? 1 : 0, log: f.log.map(x => [x.t, x.at]), nb, now, crops: Object.fromEntries(Object.entries(CROPS).map(([k, v]) => [k, [v.e, v.n, v.seed, v.m, v.sell]])), yld: FARM_YIELD });
}
function farmPush(key) { const W = farms.get(key); if (!W) return; for (const set of rooms.values()) for (const c of set) if (c.fkey === key && c.readyState === 1) c.send(farmView(c, W)); }
function farmPeek(ws, W, g) {
  const now = Date.now(), day = tpNow().day;
  return JSON.stringify({ type: 'farmN', k: g.id, n: g.n, size: g.size, ns: g.ns ? 1 : 0, now, plots: g.plots.slice(0, g.size).map(pl => { const v = farmPlotView(pl, now, day, g, ws.iph); return v && { c: v.c, p: v.p, r: v.r, b: v.b, w: v.w, L: v.L, sl: v.sl }; }) });
}
setInterval(() => {                                                              // 蟲：長大中的作物偶爾長出 🐛，會停止生長（只在世界裡有人在線時發生）
  const done = new Set();
  for (const set of rooms.values()) for (const c of set) if (c.fkey && !done.has(c.fkey)) {
    done.add(c.fkey); const W = farms.get(c.fkey); if (!W) continue;
    const now = Date.now(); let ch = false;
    for (const f of Object.values(W.players)) for (let i = 0; i < f.size; i++) { const pl = f.plots[i]; if (pl && !pl.bug && now < pl.at + gms_(pl.c) && Math.random() < BUG_P) { pl.bug = now; ch = true; } }
    if (ch) { farmSave(c.fkey); farmPush(c.fkey); }
  }
}, 60000 / FS > 1000 ? 60000 / FS : 1000);

/* ---------- 隨機掉蛋：每個房間不定時在畫面某處出現一顆蛋，先點到的人拿走 ---------- */
const eggSt = new Map(); let nextEgg = 1;
const eggDelay = () => process.env.EGG_FAST ? 2000 : (15 + Math.random() * 33) * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [room, set] of rooms) {
    if (!set.size) continue;
    tagsPush(room);
    const st = eggSt.get(room) || { next: now + eggDelay(), live: new Map() }; eggSt.set(room, st);
    for (const [id, e] of st.live) if (now > e.exp) { st.live.delete(id); for (const c of set) if (c.readyState === 1) c.send(JSON.stringify({ type: 'eggGone', id })); }
    if (now >= st.next) {
      const id = nextEgg++, e = { x: +(4 + Math.random() * 90).toFixed(1), y: +(12 + Math.random() * 76).toFixed(1), exp: now + 30000 };
      st.live.set(id, e); st.next = now + eggDelay();
      for (const c of set) if (c.readyState === 1) c.send(JSON.stringify({ type: 'egg', id, x: e.x, y: e.y, ttl: 30 }));
    }
  }
}, 3000);
const bkey = pass => crypto.createHash('sha256').update('sheet-chat-book:' + pass).digest('hex');
const bookMsg = (key, extra) => { const b = books.get(key); return JSON.stringify({ type: 'bk', ok: true, key, name: b.name, list: b.entries, ...extra }); };
function bookPush(key) { for (const set of rooms.values()) for (const c of set) if (c.bkey === key && c.readyState === 1) c.send(bookMsg(key)); }
const mlog = new Map();      // 房間 -> 最近 200 則（回覆引用時用來核對原文）
const hists = new Map();    // 房間 -> 最近 10 則訊息（新加入的人可以看到）
const owners = new Map();   // 照片 id -> 傳送者（只存 id，不存照片內容）
const MAX_NUMS = 300000;
const EMOJIS = ['👍','OK', '❤️', '😂', '😮', '😢', '➕1️⃣', '💩', '閱', '幹', '好', '酷', '給過', '蛤', '超好笑'];
let nextUid = 1;
const rid = () => crypto.randomUUID().slice(0, 8);

/* ---------- 數獨 ---------- */
const shuf = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function cands(g, i) {
  const r = (i / 9) | 0, c = i % 9; let used = 0;
  for (let k = 0; k < 9; k++) { used |= 1 << g[r * 9 + k]; used |= 1 << g[k * 9 + c]; }
  const br = r - r % 3, bc = c - c % 3;
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) used |= 1 << g[(br + a) * 9 + bc + b];
  const o = []; for (let v = 1; v <= 9; v++) if (!((used >> v) & 1)) o.push(v); return o;
}
function countSol(g, limit) {
  let n = 0;
  (function rec() {
    let bi = -1, bc = null;
    for (let i = 0; i < 81; i++) {
      if (g[i]) continue;
      const c = cands(g, i);
      if (!bc || c.length < bc.length) { bi = i; bc = c; if (c.length < 2) break; }
    }
    if (bi < 0) { n++; return; }
    for (const v of bc) { g[bi] = v; rec(); g[bi] = 0; if (n >= limit) return; }
  })();
  return n;
}
function fill(g) {
  const i = g.indexOf(0); if (i < 0) return true;
  for (const v of shuf(cands(g, i))) { g[i] = v; if (fill(g)) return true; }
  g[i] = 0; return false;
}
const KEEP = { easy: 40, normal: 32, hard: 26 };
function newSudoku(level) {
  const sol = Array(81).fill(0); fill(sol);
  const g = sol.slice(), target = KEEP[level] || 40; let left = 81;
  for (const i of shuf([...Array(81).keys()])) {
    if (left <= target) break;
    const v = g[i]; g[i] = 0;
    if (countSol(g, 2) !== 1) g[i] = v; else left--;   // 確保只有唯一解
  }
  return { puz: g.join(''), sol: sol.join(''), cells: g.slice(), won: false };
}

/* ---------- 最近 10 則訊息 ---------- */
const HIST_N = 10, HIST_IMG = 4 * 1024 * 1024;
const histFind = (room, id) => (hists.get(room) || []).find(m => m.id === id);
const tdView = room => ({ type: 'tdsync', list: [...(todos.get(room) || new Map())].map(([u, r]) => ({ u, rows: r.map(x => [x.t, x.c]) })) });
function mlogPush(room, m) {
  const l = mlog.get(room) || []; mlog.set(room, l); l.push({ id: m.id, u: m.u, n: m.n, t: m.t, p: m.d ? 1 : 0, i: m.i });
  while (l.length > 200) l.shift();
}
function histPush(room, m) {
  mlogPush(room, m);
  const h = hists.get(room) || []; hists.set(room, h); h.push(m);
  while (h.length > HIST_N) h.shift();
  let bytes = 0; for (const x of h) bytes += x.d ? x.d.length : 0;
  for (const x of h) { if (bytes <= HIST_IMG) break; if (x.d) { bytes -= x.d.length; x.d = null; x.del = 1; } }   // 照片太多時，先丟最舊的照片內容
}
const histView = room => (hists.get(room) || []).map(m => ({ id: m.id, u: m.u, ci: m.ci, n: m.n, t: m.t, d: m.d, del: m.del ? 1 : 0, ts: m.ts,
  rx: Object.entries(m.rx).map(([e, o]) => [e, Object.entries(o).map(([u, n]) => [Number(u), n])]), notes: m.notes, q: m.q || null }));

/* ---------- 拉密 Rummikub ---------- */
// 牌 id：0–51、52–103 各是 4 色 × 1–13（共兩副），104、105 是鬼牌
const tInfo = id => id >= 104 ? { j: true, c: -1, n: 0 } : { j: false, c: ((id % 52) / 13) | 0, n: (id % 13) + 1 };
function rkAnalyze(ids) {                      // 一組牌是否合規（順序不拘），並算出點數
  const L = ids.length;
  if (L < 3 || L > 13) return { ok: false };
  const nj = ids.map(tInfo).filter(x => !x.j);
  if (!nj.length) return { ok: false };
  let best = null;
  if (L <= 4 && nj.every(x => x.n === nj[0].n) && new Set(nj.map(x => x.c)).size === nj.length)
    best = { ok: true, val: nj[0].n * L };     // 同數字、不同顏色
  if (nj.every(x => x.c === nj[0].c)) {        // 同顏色連號
    const ns = nj.map(x => x.n);
    if (new Set(ns).size === ns.length) {
      const m = Math.min(...ns), M = Math.max(...ns);
      if (M - m + 1 <= L) {
        const lo = Math.max(1, M - L + 1), hi = Math.min(m, 14 - L);
        if (lo <= hi) { const val = L * hi + L * (L - 1) / 2; if (!best || val > best.val) best = { ok: true, val }; }
      }
    }
  }
  return best || { ok: false };
}
const rkPts = rack => rack.reduce((a, id) => a + (id >= 104 ? 30 : tInfo(id).n), 0);
const newRk = () => ({ st: 'lobby', players: [], racks: {}, pool: [], table: [], turn: 0, melded: {}, seq: 0, passes: 0, winner: null, reason: '', pts: {} });
function rkView(g, uid) {
  return { type: 'rk', st: g.st, players: g.players.map(p => ({ id: p.id, n: p.n, cnt: (g.racks[p.id] || []).length, m: g.melded[p.id] ? 1 : 0 })),
    turn: g.st === 'play' && g.players[g.turn] ? g.players[g.turn].id : 0, table: g.table, pool: g.pool.length, seq: g.seq,
    winner: g.winner, reason: g.reason, pts: g.pts, rack: g.racks[uid] || null,
    all: (g.st === 'play' && !g.players.some(p => p.id === uid)) ? Object.fromEntries(g.players.map(p => [p.id, g.racks[p.id] || []])) : null };   // 沒加入的人（觀戰）看得到所有玩家的牌
}
function rkEnd(g, reason, wid) {
  g.st = 'over'; g.reason = reason; g.pts = {};
  for (const p of g.players) g.pts[p.id] = rkPts(g.racks[p.id] || []);
  if (wid == null) { let best = null; for (const p of g.players) if (!best || g.pts[p.id] < g.pts[best.id]) best = p; wid = best && best.id; }
  const w = g.players.find(p => p.id === wid);
  g.winner = w ? { id: w.id, n: w.n } : null;
}
function rkRemove(g, id) {                     // 玩家離開（或斷線）
  const i = g.players.findIndex(p => p.id === id);
  if (i < 0) return false;
  if (g.st === 'play') {
    const rack = g.racks[id] || [];
    delete g.racks[id]; delete g.melded[id];
    g.players.splice(i, 1);
    if (g.players.length < 2) { g.st = 'over'; g.reason = 'left'; g.winner = null; g.pts = {}; }
    else { g.pool = shuf(g.pool.concat(rack)); if (i < g.turn) g.turn--; else if (g.turn >= g.players.length) g.turn = 0; g.passes = 0; }
    g.seq++;
  } else g.players.splice(i, 1);
  return true;
}

/* ---------- 賓果（2～4 人輪流叫號；玩家的卡互相隱藏，觀戰者看得到） ---------- */
const newAb = () => ({ secret: shuf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).slice(0, 4).join(''), guesses: [], over: false, winner: '' });
const abView = g => ({ type: 'ab', over: g.over, winner: g.winner, secret: g.over ? g.secret : null, total: g.guesses.length, guesses: g.guesses.slice(-40) });
const abBroadcast = room => { const g = abs.get(room), set = rooms.get(room); if (g && set) { const m = JSON.stringify(abView(g)); for (const c of set) if (c.readyState === 1) c.send(m); } };
const newBg = () => ({ st: 'lobby', size: 5, players: [], cards: {}, calls: [], turn: 0, goal: 5, winners: [], reason: '' });
const bgCard = N => shuf(Array.from({ length: N * N }, (_, i) => i + 1));
const bgLinesOf = N => { const L = [], r = [...Array(N).keys()]; for (let i = 0; i < N; i++) { L.push(r.map(k => i * N + k)); L.push(r.map(k => k * N + i)); } L.push(r.map(k => k * N + k), r.map(k => k * N + (N - 1 - k))); return L; };
const bgLines = (g, id) => { const called = new Set(g.calls.map(c => c.n)), card = g.cards[id] || []; return bgLinesOf(g.size).filter(l => l.every(i => called.has(card[i]))).length; };
function bgView(g, uid) {
  const left = g.st === 'play' && g.players.length ? Math.max(0, Math.ceil((bgDeadline(g) - Date.now()) / 1000)) : 0;
  const mine = g.players.some(p => p.id === uid), reveal = g.st === 'over' || (!mine && g.st === 'play');
  return { type: 'bg', left, st: g.st, size: g.size, goal: g.goal, reason: g.reason, turn: g.st === 'play' ? (g.players[g.turn] || {}).id : null,
    players: g.players.map(p => ({ id: p.id, n: p.n, ci: p.ci, fill: (g.cards[p.id] || []).filter(Boolean).length, lines: g.st === 'lobby' ? 0 : bgLines(g, p.id) })),
    calls: g.calls, winners: g.winners, card: mine ? g.cards[uid] : null,
    all: reveal ? Object.fromEntries(g.players.map(p => [p.id, g.cards[p.id]])) : null };
}
const BG_TURN_MS = 20000;                                   // 每人 20 秒叫號
function bgDeadline(g) {                                    // 輪到的人或已叫的數量改變 → 重新計 20 秒
  const cur = (g.players[g.turn] || {}).id, key = cur + ':' + g.calls.length;
  if (g.dlKey !== key) { g.dlKey = key; g.dl = Date.now() + BG_TURN_MS; }
  return g.dl;
}
function bgPick(g, id) {                                    // 自動叫號：只從「自己卡上還沒叫過」的數字選，優先讓某一條線完成，其次推進最接近完成的線
  const N = g.size, card = g.cards[id] || [], called = new Set(g.calls.map(c => c.n)), lines = bgLinesOf(N);
  const cnt = lines.map(l => l.filter(i => called.has(card[i])).length);
  let best = -1, bestIdx = [];
  for (let i = 0; i < card.length; i++) {
    if (!card[i] || called.has(card[i])) continue;
    let sc = 0;
    lines.forEach((l, k) => { if (l.includes(i)) sc += cnt[k] === N - 1 ? 1000 : Math.pow(cnt[k] + 1, 3); });
    if (sc > best) { best = sc; bestIdx = [i]; } else if (sc === best) bestIdx.push(i);
  }
  if (!bestIdx.length) { const left = Array.from({ length: N * N }, (_, i) => i + 1).filter(n => !called.has(n)); return left.length ? left[Math.floor(Math.random() * left.length)] : 0; }
  return card[bestIdx[Math.floor(Math.random() * bestIdx.length)]];
}
function bgDoCall(g, uid, n, auto) {
  g.calls.push(auto ? { n, u: uid, auto: true } : { n, u: uid });
  const win = g.players.filter(p => bgLines(g, p.id) >= g.goal);       // 同一個號碼讓多人同時達標 → 一起獲勝
  if (win.length) { g.st = 'over'; g.reason = 'win'; g.winners = win.map(p => p.id); }
  else g.turn = (g.turn + 1) % g.players.length;
}
function bgBroadcast(room) { const g = bgs.get(room), set = rooms.get(room); if (g && set) for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(bgView(g, c.id))); }
setInterval(() => {
  for (const [room, g] of bgs) {
    if (g.st !== 'play' || !g.players.length) continue;
    if (Date.now() >= bgDeadline(g)) {
      const pl = g.players[g.turn], n = bgPick(g, pl.id);
      if (n) { bgDoCall(g, pl.id, n, true); bgBroadcast(room); }
    }
  }
}, 1000);
function bgRemove(g, id) {
  const i = g.players.findIndex(p => p.id === id);
  if (i < 0) return false;
  g.players.splice(i, 1); delete g.cards[id];
  if (g.st === 'play') {
    if (g.players.length < 2) { g.st = 'over'; g.reason = 'left'; g.winners = []; }
    else if (i < g.turn) g.turn--; else if (g.turn >= g.players.length) g.turn = 0;
  }
  return true;
}

/* ---------- 五子棋 / 圍棋 ---------- */
const newGm = kind => ({ kind: kind === 'go' ? 'go' : 'gomoku', n: kind === 'go' ? 13 : 15, board: Array(225).fill(0),
  b: 0, w: 0, bn: '', wn: '', turn: 1, active: false, over: false, win: null, last: -1, reason: '', winner: 0,
  caps: [0, 0, 0], passes: 0, prev: null, score: null });
const gmView = g => ({ type: 'gsync', kind: g.kind, n: g.n, board: g.board.join(''), b: g.b, w: g.w, bn: g.bn, wn: g.wn, turn: g.turn,
  active: g.active, over: g.over, win: g.win, last: g.last, reason: g.reason, winner: g.winner, caps: g.caps, passes: g.passes, score: g.score });
function gmWin(board, i, c) {
  const x = i % 15, y = (i / 15) | 0;
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    const line = [i];
    for (const s of [1, -1]) {
      let nx = x + dx * s, ny = y + dy * s;
      while (nx >= 0 && nx < 15 && ny >= 0 && ny < 15 && board[ny * 15 + nx] === c) { line.push(ny * 15 + nx); nx += dx * s; ny += dy * s; }
    }
    if (line.length >= 5) return line;
  }
  return null;
}
// 圍棋：13x13，格子索引沿用 15 欄寬。規則：提子、禁自殺、簡單劫（不可立刻回復上一手前的盤面）、雙方連續虛手後數子（中國式，貼目 7.5）
function goNb(n, i) { const x = i % 15, y = (i / 15) | 0, o = [];
  if (x > 0) o.push(i - 1); if (x < n - 1) o.push(i + 1); if (y > 0) o.push(i - 15); if (y < n - 1) o.push(i + 15); return o; }
function goGroup(n, b, i) {
  const c = b[i], seen = new Set([i]), libs = new Set(), st = [i];
  while (st.length) { const k = st.pop();
    for (const m of goNb(n, k)) { if (b[m] === 0) libs.add(m); else if (b[m] === c && !seen.has(m)) { seen.add(m); st.push(m); } } }
  return { stones: [...seen], libs: libs.size };
}
function goPlay(g, i, c) {
  const n = g.n, x = i % 15, y = (i / 15) | 0;
  if (x >= n || y >= n || g.board[i]) return false;
  const b = g.board.slice(); b[i] = c; let caps = 0;
  for (const m of goNb(n, i)) if (b[m] === 3 - c) { const gr = goGroup(n, b, m); if (gr.libs === 0) { for (const s of gr.stones) b[s] = 0; caps += gr.stones.length; } }
  if (goGroup(n, b, i).libs === 0) return false;           // 禁自殺
  if (b.join('') === g.prev) return false;                 // 劫
  g.prev = g.board.join(''); g.board = b; g.caps[c] += caps; return true;
}
function goScore(g) {
  const n = g.n, b = g.board, s = [0, 0, 0], seen = new Set();
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * 15 + x;
    if (b[i]) { s[b[i]]++; continue; }
    if (seen.has(i)) continue;
    const reg = [i], st = [i], bord = new Set(); seen.add(i);
    while (st.length) { const k = st.pop();
      for (const m of goNb(n, k)) { if (b[m] === 0) { if (!seen.has(m)) { seen.add(m); reg.push(m); st.push(m); } } else bord.add(b[m]); } }
    if (bord.size === 1) s[[...bord][0]] += reg.length;
  }
  return { b: s[1], w: s[2] + 7.5 };
}

function cleanStroke(st) {
  if (!st || typeof st.c !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(st.c)) return null;
  if (!Array.isArray(st.p) || st.p.length < 2 || st.p.length > 200 || st.p.length % 2) return null;
  const p = st.p.map(Number);
  if (p.some(v => !Number.isFinite(v))) return null;
  return { c: st.c, e: st.e ? 1 : 0, w: Math.min(60, Math.max(1, Math.round(+st.w) || 2)),
           p: p.map(v => Math.max(0, Math.min(2000, Math.round(v)))) };
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 800 * 1024 });

function sendPeers(set) {
  const msg = JSON.stringify({ type: 'peers', peers: [...set].map(c => ({ id: c.id, n: c.name, ci: c.ci })) });
  for (const c of set) if (c.readyState === 1) c.send(msg);
}

wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const room = (q.get('room') || '').trim().slice(0, 30).toLowerCase();
  const name = (q.get('name') || '').trim().slice(0, 20);
  if (!room || !name) return ws.close(1008);
  ws.iph = crypto.createHash('sha256').update('ip:' + (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '')).digest('hex').slice(0, 16);   // 只存雜湊，不存原始 IP
  let set = rooms.get(room);
  if (!set) rooms.set(room, set = new Set());
  if (set.size >= 50) return ws.close(1013);
  let board = boards.get(room);
  if (!board) boards.set(room, board = { list: [], n: 0 });
  if (!sudokus.has(room)) sudokus.set(room, newSudoku('easy'));
  if (!gms.has(room)) gms.set(room, newGm());
  if (!rks.has(room)) rks.set(room, newRk());
  if (!bgs.has(room)) bgs.set(room, newBg());
  if (!todos.has(room)) todos.set(room, new Map());

  const used = new Set([...set].map(c => c.ci)); let ci = 0; while (used.has(ci)) ci++;
  ws.room = room;
  const offM = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(q.get('off') || ''), tzv = Number(q.get('tz'));
  if (offM && Number.isFinite(tzv) && Math.abs(tzv) <= 840) {          // 下班時間（用使用者本地時間）
    ws.off = +offM[1] * 60 + +offM[2]; ws.tz = tzv;
    const d0 = new Date(), loc = (((d0.getUTCHours() * 60 + d0.getUTCMinutes() - tzv) % 1440) + 1440) % 1440;
    ws.offDone = loc >= ws.off;                                         // 進來時已經過了就不提醒
  }
  ws.id = nextUid++; { const m0 = ipIds.get(room) || new Map(); ipIds.set(room, m0); const l0 = m0.get(ws.iph) || []; m0.set(ws.iph, l0); l0.push(ws.id); if (l0.length > 40) l0.shift(); } ws.ci = ci; ws.name = name; ws.alive = true; ws.stamps = []; ws.dstamps = [];
  set.add(ws);
  todos.get(room).set(ws.id, Array.from({ length: 10 }, () => ({ t: '', c: 0 })));
  ws.on('pong', () => { ws.alive = true; });
  ws.send(JSON.stringify({ type: 'hi', id: ws.id }));
  ws.send(JSON.stringify({ type: 'wallet', n: walletOf(ws.iph) }));
  setTimeout(() => tagsPush(room, true), 50);
  { const am = almanacMsg(); if (am) ws.send(am); }
  { const st = eggSt.get(room), now0 = Date.now(); if (st) for (const [id, e] of st.live) if (e.exp > now0) ws.send(JSON.stringify({ type: 'egg', id, x: e.x, y: e.y, ttl: Math.round((e.exp - now0) / 1000) })); }
  sendPeers(set);
  if (board.list.length) ws.send(JSON.stringify({ type: 'sync', st: board.list }));
  const sd0 = sudokus.get(room);
  ws.send(JSON.stringify({ type: 'sdsync', puz: sd0.puz, cells: sd0.cells, won: sd0.won, fresh: 0 }));
  ws.send(JSON.stringify(gmView(gms.get(room))));
  ws.send(JSON.stringify(rkView(rks.get(room), ws.id)));
  ws.send(JSON.stringify(bgView(bgs.get(room), ws.id)));
  if (!abs.has(room)) abs.set(room, newAb());
  ws.send(JSON.stringify(abView(abs.get(room))));
  ws.send(JSON.stringify(tdView(room)));
  const hv = histView(room);
  if (hv.length) ws.send(JSON.stringify({ type: 'hist', list: hv }));          // 進來前的最近 10 則訊息

  const send = fn => { for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(fn(c))); };
  const rkAll = () => { const g = rks.get(room); for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(rkView(g, c.id))); };
  const bgAll = () => { const g = bgs.get(room); for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(bgView(g, c.id))); };
  const others = m => { const s = JSON.stringify(m); for (const c of set) if (c !== ws && c.readyState === 1) c.send(s); };

  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d) return;
    const now = Date.now();

    // 輕量即時訊息（塗鴉、輸入中、數獨選取/填數、表情反應）：1 秒最多 40 次
    if (d.st || d.ty !== undefined || d.sel !== undefined || d.sd || d.rx || d.td || d.bk || d.pt || d.eg || d.sl || d.gm || d.rk || d.bg || d.ab || d.fm || d.nt || d.ntd) {
      ws.dstamps = ws.dstamps.filter(s => now - s < 1000);
      if (ws.dstamps.length >= 40) return;
      ws.dstamps.push(now);
      if (d.st) {
        const s = cleanStroke(d.st); if (!s) return;
        board.list.push(s); board.n += s.p.length;
        while (board.n > MAX_NUMS && board.list.length) board.n -= board.list.shift().p.length;
        others({ type: 'st', st: s });
      } else if (d.ty !== undefined) {
        others({ type: 'ty', id: ws.id, on: d.ty ? 1 : 0 });
      } else if (d.sel !== undefined) {
        const i = Number(d.sel);
        if (Number.isInteger(i) && i >= -1 && i <= 80) others({ type: 'sel', id: ws.id, i });
      } else if (d.sd) {
        const sd = sudokus.get(room), i = Number(d.sd.i), v = Number(d.sd.v);
        if (!sd || sd.won || !Number.isInteger(i) || i < 0 || i > 80 || !Number.isInteger(v) || v < 0 || v > 9) return;
        if (sd.puz[i] !== '0' || sd.cells[i] === v) return;
        sd.cells[i] = v;
        send(() => ({ type: 'sd', i, v, u: ws.id }));
        if (sd.cells.join('') === sd.sol) { sd.won = true; send(() => ({ type: 'sdwin', n: ws.name })); }
      } else if (d.rx) {
        const { id, e, on } = d.rx;
        if (typeof id !== 'string' || id.length > 16 || !EMOJIS.includes(e)) return;
        const hm = histFind(room, id);
        if (hm) { if (on) (hm.rx[e] || (hm.rx[e] = {}))[ws.id] = ws.name; else if (hm.rx[e]) { delete hm.rx[e][ws.id]; if (!Object.keys(hm.rx[e]).length) delete hm.rx[e]; } }
        send(() => ({ type: 'rx', id, e, u: ws.id, n: ws.name, on: on ? 1 : 0 }));
      } else if (d.bk) {                       // 百科全書
        const w = d.bk, out = o => ws.send(JSON.stringify({ type: 'bk', ...o }));
        const now = Date.now(); ws.bkFail = (ws.bkFail || []).filter(t => now - t < 60000);
        const clean = (k, t) => ({ k: String(k || '').trim().slice(0, 20), d: String(t || '').slice(0, 200) });
        if (w.a === 'create' || w.a === 'open' || w.a === 'restore') {
          const pass = String(w.pass || '').trim().slice(0, 40), key = bkey(pass);
          if (pass.length < 4) return out({ err: '通關密語至少 4 個字' });
          if (ws.bkFail.length >= 5) return out({ err: '試太多次了，請 1 分鐘後再試' });
          if (w.a === 'open') {
            if (!books.has(key)) { ws.bkFail.push(now); return out({ err: '找不到這個通關密語的百科', miss: key }); }
          } else {
            if (books.has(key)) { ws.bkFail.push(now); return out({ err: '這個通關密語已經被使用了，請換一個' }); }
            if (books.size >= 300) return out({ err: '百科數量已達上限' });
            const name = String(w.name || '').trim().slice(0, 20) || '未命名百科';
            const entries = [];
            if (w.a === 'restore' && Array.isArray(w.list)) for (const e of w.list.slice(0, 100)) { const c = clean(e && e.k, e && e.d); if (c.k) entries.push({ id: 'b' + bookSeq++, ...c }); }
            books.set(key, { name, entries }); bookSave(key);
          }
          ws.bkey = key; return ws.send(bookMsg(key));
        }
        const b = ws.bkey && books.get(ws.bkey);
        if (w.a === 'close') { ws.bkey = null; return out({ closed: true }); }
        if (!b) return out({ err: '請先開啟百科' });
        if (w.a === 'del') { const i = b.entries.findIndex(x => x.id === w.id); if (i < 0) return; b.entries.splice(i, 1); }
        else if (w.a === 'add' || w.a === 'edit') {
          const c = clean(w.k, w.d); if (!c.k) return;
          if (w.a === 'add') { if (b.entries.length >= 100) return out({ err: '這本百科已達 100 條上限' }); b.entries.push({ id: 'b' + bookSeq++, ...c }); }
          else { const o = b.entries.find(x => x.id === w.id); if (!o) return; o.k = c.k; o.d = c.d; }
        } else return;
        bookSave(ws.bkey); bookPush(ws.bkey);
      } else if (d.sl) {                       // 傳小紙條：只送給對方（不存伺服器）；g.to 是「回信」給來信者
        const g = d.sl, er = t => ws.send(JSON.stringify({ type: 'slipErr', t }));
        const text = String(g.t || '').replace(/\r/g, '').trim().slice(0, 300);
        if (!text) return;
        let tid, tip = '', tn = '';
        if (g.to) { tid = g.to | 0; }
        else {
          const mid = String(g.mid || '').slice(0, 40), hm = histFind(room, mid) || (mlog.get(room) || []).find(x => x.id === mid);
          if (!hm) return; tid = hm.u; tip = hm.i || ''; tn = hm.n;
        }
        if (ws.slAt && now - ws.slAt < 3000) return er('太快了，請稍等幾秒再傳下一張');
        if (tid === ws.id) return er('不能傳紙條給自己');
        let to = [...set].filter(c => c.readyState === 1 && c.id === tid);
        if (!to.length && tip) to = [...set].filter(c => c.readyState === 1 && c !== ws && c.iph === tip);
        if (!to.length) return er('對方目前不在房間裡，紙條送不出去');
        ws.slAt = now;
        const m = JSON.stringify({ type: 'slip', from: ws.name, fu: ws.id, ci: ws.ci, t: text, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6) });
        for (const c of to) c.send(m);
        ws.send(JSON.stringify({ type: 'slipOk', to: tn || to[0].name }));
      } else if (d.eg) {                       // 蛋蛋：撿掉落的蛋、砸蛋
        const g = d.eg, now = Date.now();
        if (g.a === 'pick') {
          const st = eggSt.get(room), e = st && st.live.get(Number(g.id));
          if (!e || now > e.exp) return ws.send(JSON.stringify({ type: 'eggGone', id: Number(g.id) }));
          st.live.delete(Number(g.id));
          const ok = walletAdd(ws.iph, ws.name, 1);
          if (ok) {
            const w0 = wallets.get(ws.iph); w0.pk = (w0.pk || 0) + 1; w0.rp = w0.rp || {};
            const r0 = w0.rp[room] || { n: 0, t: 0 }; r0.n++; r0.t = Date.now(); w0.rp[room] = r0;
            const ks = Object.keys(w0.rp); if (ks.length > 20) delete w0.rp[ks[0]];
            walletSave(ws.iph);
          }
          const m = JSON.stringify({ type: 'eggGone', id: Number(g.id), by: ws.name, ci: ws.ci });
          for (const c of set) if (c.readyState === 1) c.send(m);
          tagsPush(room);
          ws.send(JSON.stringify(ok ? { type: 'eggGot' } : { type: 'eggErr', t: '蛋蛋錢包放不下了' }));
        } else if (g.a === 'throw') {            // 送對方一顆蛋（存進他的蛋蛋錢包）
          const mid = String(g.mid || '').slice(0, 40), hm = histFind(room, mid) || (mlog.get(room) || []).find(x => x.id === mid);
          if (!hm || !hm.i) return;
          if (hm.i === ws.iph) return ws.send(JSON.stringify({ type: 'eggErr', t: '不能送蛋給自己（或同一個網路的人）' }));
          if (!walletAdd(ws.iph, ws.name, -1)) return ws.send(JSON.stringify({ type: 'eggErr', t: '蛋蛋錢包是空的，去撿一些蛋吧！' }));
          walletAdd(hm.i, hm.n, 1);
          const m = JSON.stringify({ type: 'egghit', mid, by: ws.name, to: hm.n });
          for (const c of set) if (c.readyState === 1) c.send(m);
        } else if (g.a === 'untag') {            // 任何人都能免費移除別人（或自己）的標籤
          const mid = String(g.mid || '').slice(0, 40), hm = histFind(room, mid) || (mlog.get(room) || []).find(x => x.id === mid);
          const w1 = hm && hm.i && wallets.get(hm.i);
          if (!w1 || !w1.tag || w1.tag.exp <= Date.now()) return;
          const old = w1.tag.t; delete w1.tag; walletSave(hm.i);
          const m = JSON.stringify({ type: 'egghit', mid, by: ws.name, to: hm.n, untag: old });
          for (const c of set) if (c.readyState === 1) c.send(m);
          tagsPush(room);
        } else if (g.a === 'tag') {              // 花 10 顆蛋幫對方貼標籤（24 小時）
          const mid = String(g.mid || '').slice(0, 40), hm = histFind(room, mid) || (mlog.get(room) || []).find(x => x.id === mid);
          const text = String(g.text || '').replace(/[<>"'&\s]+/g, ' ').trim().slice(0, 8);
          if (!hm || !hm.i || !text) return;
          if (!walletAdd(ws.iph, ws.name, -TAG_PRICE)) return ws.send(JSON.stringify({ type: 'eggErr', t: '蛋蛋不夠，貼標籤要 ' + TAG_PRICE + ' 顆' }));
          const w1 = wEntry(hm.i, hm.n); if (w1) { w1.tag = { t: text, by: ws.name, exp: Date.now() + TAG_MS }; walletSave(hm.i); }
          const m = JSON.stringify({ type: 'egghit', mid, by: ws.name, to: hm.n, tag: text });
          for (const c of set) if (c.readyState === 1) c.send(m);
          tagsPush(room);
        }
      } else if (d.pt) {                       // 年度成長盤點：雞園
        const w = d.pt, out = o => ws.send(JSON.stringify({ type: 'pt', ...o }));
        const now = Date.now(); ws.ptFail = (ws.ptFail || []).filter(t => now - t < 60000);
        if (w.a === 'create' || w.a === 'open') {
          const pass = String(w.pass || '').trim().slice(0, 40), key = pkey(pass);
          if (pass.length < 4) return out({ err: '通關密語至少 4 個字' });
          if (ws.ptFail.length >= 5) return out({ err: '試太多次了，請 1 分鐘後再試' });
          if (w.a === 'open') { if (!pets.has(key)) { ws.ptFail.push(now); return out({ err: '找不到這個通關密語的雞園', miss: true }); } }
          else {
            if (pets.has(key)) { ws.ptFail.push(now); return out({ err: '這個通關密語已經被使用了，請換一個' }); }
            if (pets.size >= 300) return out({ err: '雞園數量已達上限' });
            const nm0 = String(w.name || '').trim().slice(0, 12) || '小黃';
            pets.set(key, { name: nm0, t: now, hens: [newHen(1, nm0, now)], pool: { n: 0, w: {} }, tally: {}, cd: {}, who: {}, ipw: {}, log: [{ n: ws.name, a: '建立了一顆蛋', t: now }] });
            petSave(key);
          }
          ws.pkey = key; return ws.send(petMsg(key, ws.iph));
        }
        if (w.a === 'close') { ws.pkey = null; return out({ closed: true }); }
        const p0 = ws.pkey && pets.get(ws.pkey);
        if (!p0) return out({ err: '請先開啟雞園' });
        const p = gardenUp(p0); p.pool = p.pool || { n: 0, w: {} }; p.tally = p.tally || {};
        if (w.a === 'get') return ws.send(petMsg(ws.pkey, ws.iph));
        petTick(p, now);
        if (w.a === 'contrib') {                           // 大家合資：新蛋 / 擴建雞園 / 神秘盲盒蛋
          const kind = w.k === 'exp' ? 'exp' : w.k === 'mys' ? 'mys' : 'egg';
          const pk = kind === 'exp' ? 'pool2' : kind === 'mys' ? 'pool3' : 'pool', price = kind === 'exp' ? EXPAND_PRICE : kind === 'mys' ? MYS_PRICE : EGG_PRICE;
          p[pk] = p[pk] || { n: 0, w: {} };
          const cap = p.max || MAX_HENS;
          if (kind === 'exp' && cap >= BIG_HENS) return out({ err: '雞園已經擴建到 ' + BIG_HENS + ' 隻了' });
          if (kind !== 'exp' && p.hens.length >= cap) return out({ err: '這個雞園已經滿了（最多 ' + cap + ' 隻）' + (cap < BIG_HENS ? '，可以先花蛋擴建，或另外開一個新雞園' : '，請另外開一個新雞園') });
          const m = Math.min(Math.max(1, Math.floor(Number(w.n) || 1)), price - p[pk].n);
          if (m <= 0) return;
          if (!walletAdd(ws.iph, ws.name, -m)) return out({ err: '你的蛋蛋不夠' });
          if (w.nm && kind !== 'exp') p[pk].nm = String(w.nm).trim().slice(0, 12);
          p[pk].n += m; const e = p[pk].w[ws.iph] || { n: ws.name, c: 0 }; e.n = ws.name; e.c += m; p[pk].w[ws.iph] = e;
          p.log.unshift({ n: ws.name, a: '投了 ' + m + ' 顆蛋到' + (kind === 'exp' ? '擴建' : kind === 'mys' ? '盲盒' : '合資') + '基金', t: now });
          if (p[pk].n >= price) {
            if (kind === 'exp') { p.max = BIG_HENS; p.log.unshift({ n: '大家', a: '把雞園擴建到 ' + BIG_HENS + ' 隻 🏡', t: now }); }
            else {
              const id = Math.max(0, ...p.hens.map(h => h.id)) + 1, used = new Set(p.hens.map(h => h.name));
              const nm = HEN_NAMES.filter(x => !used.has(x)); const hen = newHen(id, p[pk].nm || pick(nm.length ? nm : ['小雞' + id]), now, kind === 'mys');
              p.hens.push(hen);
              p.log.unshift({ n: '大家', a: kind === 'mys' ? '買了一顆神秘盲盒蛋 ❓（取名 ' + hen.name + '）' : '合資買了一顆新蛋 🥚（取名 ' + hen.name + '）', t: now });
            }
            p[pk] = { n: 0, w: {} };
          }
          p.log = p.log.slice(0, 12); petSave(ws.pkey); return petPush(ws.pkey);
        }
        if (w.a === 'deco') {                              // 花蛋幫雞加裝飾品（再按一次就拿掉，不退蛋）
          const h = p.hens.find(x => x.id === (w.id | 0)), k = String(w.k);
          if (!h || h.stage === 'egg' || !DECO.includes(k)) return;
          h.dc = h.dc || {};
          if (h.dc[k]) { delete h.dc[k]; p.log.unshift({ n: ws.name, a: '幫 ' + h.name + ' 拿下了裝飾品', t: now }); }
          else {
            if (!walletAdd(ws.iph, ws.name, -DECO_PRICE)) return out({ err: '你的蛋蛋不夠（裝飾品 ' + DECO_PRICE + ' 顆）' });
            h.dc[k] = 1; p.log.unshift({ n: ws.name, a: '幫 ' + h.name + ' 戴上裝飾品', t: now });
          }
          p.log = p.log.slice(0, 12); petSave(ws.pkey); return petPush(ws.pkey);
        }
        if (w.a === 'sell') {                              // 賣掉一隻雞：賣得的蛋平分給房間裡所有人
          const i = p.hens.findIndex(x => x.id === (w.id | 0)), h = p.hens[i];
          if (!h || h.stage === 'egg') return;
          const f = formOf(h.growth), price = SELL[f];
          const people = new Map(); for (const c of set) if (c.readyState === 1 && !people.has(c.iph)) people.set(c.iph, c.name);
          const ips = [...people.keys()], n = ips.length, base = Math.floor(price / n);
          const lucky = new Set(ips.slice().sort(() => Math.random() - .5).slice(0, price - base * n));   // 除不盡的零頭隨機分給幾個人
          for (const ip of ips) walletAdd(ip, people.get(ip), base + (lucky.has(ip) ? 1 : 0));
          p.hens.splice(i, 1);
          p.log.unshift({ n: ws.name, a: '賣掉了 ' + h.name + '（' + FORM_NAME[f] + '），換得 ' + price + ' 顆蛋', t: now }); p.log = p.log.slice(0, 12);
          const m = JSON.stringify({ type: 'sold', by: ws.name, hen: h.name, form: FORM_NAME[f], price, n });
          for (const c of set) if (c.readyState === 1) c.send(m);
          petSave(ws.pkey); return petPush(ws.pkey);
        }
        if (w.a === 'bg') {                                // 花蛋幫這隻雞換背景（草地／海邊／純色；換回白底免費）
          const h = p.hens.find(x => x.id === (w.id | 0)), v = String(w.v || '');
          if (!h || !(v === '' || v === 'grass' || v === 'sea' || /^#[0-9a-fA-F]{6}$/.test(v))) return;
          const nv = v.toLowerCase();
          if ((h.bg || '') === nv) return;
          if (nv !== '') { if (!walletAdd(ws.iph, ws.name, -BG_PRICE)) return out({ err: '你的蛋蛋不夠（換背景 ' + BG_PRICE + ' 顆）' }); }
          h.bg = nv;
          p.log.unshift({ n: ws.name, a: nv ? '幫 ' + h.name + ' 換了新背景' : '幫 ' + h.name + ' 換回白色背景', t: now }); p.log = p.log.slice(0, 12);
          petSave(ws.pkey); return petPush(ws.pkey);
        }
        if (w.a === 'rename') {
          const h = p.hens.find(x => x.id === (w.id | 0)), nm = String(w.name || '').trim().slice(0, 12);
          if (!h || !nm) return;
          p.log.unshift({ n: ws.name, a: '把「' + h.name + '」改名為「' + nm + '」', t: now }); p.log = p.log.slice(0, 12);
          h.name = nm; petSave(ws.pkey); return petPush(ws.pkey);
        }
        const A = PET_ACT[w.a]; if (!A) return;
        const hasEgg = p.hens.some(h => h.stage === 'egg'), hasChick = p.hens.some(h => h.stage !== 'egg');
        if (w.a === 'warm' ? !hasEgg : !hasChick) return ws.send(petMsg(ws.pkey, ws.iph));
        const ck = ws.iph + '|' + w.a, left = (p.cd[ck] || 0) + A.cd * 1000 - now;
        if (left > 0) return out({ err: '再等 ' + Math.ceil(left / 1000) + ' 秒才能再' + A.label });
        for (const k of Object.keys(p.cd)) if (now - p.cd[k] > 1800000) delete p.cd[k];
        p.cd[ck] = now;
        for (const h of p.hens) {                          // 全部的雞一起照顧
          if (w.a === 'warm') { if (h.stage === 'egg') { h.warmth = Math.min(100, h.warmth + 8); h.growth += 1; } }
          else if (h.stage !== 'egg') {
            if (h[A.s] < 90) h.growth += 1;
            h[A.s] = Math.min(100, h[A.s] + A.v);
            for (const [k, v] of Object.entries(A.x || {})) h[k] = Math.max(0, Math.min(100, h[k] + v));
          }
        }
        p.ipw = p.ipw || {};
        p.ipw[ws.iph] = { n: ws.name, c: ((p.ipw[ws.iph] || {}).c || 0) + 1, t: now };
        if (Object.keys(p.ipw).length > 40) { const keep = Object.entries(p.ipw).sort((a, b) => b[1].c - a[1].c).slice(0, 30); p.ipw = Object.fromEntries(keep); }
        const tl = p.tally[ws.iph] || { n: ws.name, c: 0, t: now }; tl.n = ws.name; tl.c++; tl.t = now; p.tally[ws.iph] = tl;
        p.log.unshift({ n: ws.name, a: A.label, t: now });
        for (const h of p.hens) if (h.stage === 'egg' && h.warmth >= 100) {
          h.stage = 'chick'; h.sp = fairSp(p.hens, h.my ? ['g', 'p', 'c', 'n'] : ['y', 'b', 'l', 'd', 'f']); h.food = 70; h.joy = 70; h.clean = 80; h.energy = 80; h.growth = 0;
          p.log.unshift({ n: h.name, a: '孵化了！🐣（' + SP_NAME[h.sp] + '）', t: now });
        }
        p.log = p.log.slice(0, 12);
        petSave(ws.pkey); petPush(ws.pkey);
      } else if (d.td) {                       // 待辦便條紙：只能改自己的
        const i = Number(d.td.i), row = (todos.get(room).get(ws.id) || [])[i];
        if (!row || !Number.isInteger(i)) return;
        if (typeof d.td.t === 'string') row.t = d.td.t.slice(0, 60);
        if (d.td.c !== undefined) row.c = d.td.c ? 1 : 0;
        others({ type: 'td', u: ws.id, i, t: row.t, c: row.c });
      } else if (d.gm) {                       // 五子棋 / 圍棋
        const g = gms.get(room), a = d.gm.a, mine = g.turn === 1 ? g.b : g.w;
        if (a === 'start') {
          const b = Number(d.gm.b), w = Number(d.gm.w);
          const pb = [...set].find(c => c.id === b), pw = [...set].find(c => c.id === w);
          if (!pb || !pw || b === w) return;
          Object.assign(g, newGm(d.gm.k), { b, w, bn: pb.name, wn: pw.name, active: true });
          send(() => gmView(g));
        } else if (a === 'end') {
          Object.assign(g, newGm(g.kind)); send(() => gmView(g));
        } else if (a === 'mv') {
          const i = Number(d.gm.i);
          if (!g.active || g.over || !Number.isInteger(i) || i < 0 || i >= 225 || ws.id !== mine) return;
          if (g.kind === 'go') {
            if (!goPlay(g, i, g.turn)) return;
            g.last = i; g.passes = 0; g.turn = 3 - g.turn;
          } else {
            if (g.board[i]) return;
            g.board[i] = g.turn; g.last = i;
            const line = gmWin(g.board, i, g.turn);
            if (line) { g.over = true; g.win = line; g.reason = 'win'; g.winner = g.turn; }
            else if (!g.board.includes(0)) { g.over = true; g.reason = 'draw'; }
            else g.turn = 3 - g.turn;
          }
          send(() => gmView(g));
        } else if (a === 'pass') {
          if (g.kind !== 'go' || !g.active || g.over || ws.id !== mine) return;
          g.passes++; g.last = -1; g.prev = null;
          if (g.passes >= 2) { g.over = true; g.reason = 'score'; g.score = goScore(g); g.winner = g.score.b > g.score.w ? 1 : 2; }
          else g.turn = 3 - g.turn;
          send(() => gmView(g));
        } else if (a === 'resign') {
          if (!g.active || g.over || (ws.id !== g.b && ws.id !== g.w)) return;
          g.over = true; g.reason = 'resign'; g.winner = ws.id === g.b ? 2 : 1;
          send(() => gmView(g));
        }
      } else if (d.fm) {                       // 內容農場
        const w = d.fm, a = w.a, out = o => ws.send(JSON.stringify({ type: 'fm', ...o })), now = Date.now();
        ws.fmFail = (ws.fmFail || []).filter(t => now - t < 60000);
        if (a === 'create' || a === 'open') {
          const pass = String(w.pass || '').trim().slice(0, 40), key = fkeyOf(pass);
          if (pass.length < 4) return out({ err: '農場通關密語至少 4 個字' });
          if (ws.fmFail.length >= 5) return out({ err: '試太多次了，請 1 分鐘後再試' });
          if (a === 'open') { if (!farms.has(key)) { ws.fmFail.push(now); return out({ err: '找不到這個農場通關密語', miss: 1 }); } }
          else {
            if (farms.has(key)) { ws.fmFail.push(now); return out({ err: '這個農場通關密語已經被使用了，請換一個（如果是你們的農場，請按「開啟」）' }); }
            if (farms.size >= 300) return out({ err: '農場數量已達上限' });
            farms.set(key, { name: pass.slice(0, 1) + '…', t: now, players: {} });
          }
          ws.fkey = key; const W0 = farms.get(key); farmOf(W0, ws.name, ws.iph); farmSave(key); return farmPush(key);
        }
        if (a === 'close') { ws.fkey = null; return out({ closed: 1 }); }
        const W = ws.fkey && farms.get(ws.fkey);
        if (!W) return out({ err: '請先輸入農場通關密語', need: 1 });
        const f = farmOf(W, ws.name, ws.iph), day = tpNow().day, save = () => { farmSave(ws.fkey); farmPush(ws.fkey); };
        const tgt = () => { const g = Object.values(W.players).find(x => x.id === String(w.k)); return g && g.iph !== ws.iph ? g : null; };
        if (a === 'get') return ws.send(farmView(ws, W));
        if (a === 'peek') { const g = tgt(); if (!g) return out({ err: '找不到這位鄰居', peekGone: 1 }); return ws.send(farmPeek(ws, W, g)); }
        if (a === 'plant') {
          const cr = CROPS[w.c]; if (!cr) return;
          const idx = (w.i | 0) === -1 ? [...Array(f.size).keys()].filter(i => !f.plots[i]) : [w.i | 0];
          let n = 0;
          for (const i of idx) {
            if (!(i >= 0 && i < f.size) || f.plots[i]) continue;
            if (!walletAdd(ws.iph, ws.name, -cr.seed)) { if (!n) return out({ err: '蛋蛋不夠買種子（' + cr.n + ' ' + cr.seed + ' 顆）' }); break; }
            f.plots[i] = { c: w.c, at: now, bug: 0, wd: '', sd: '', sn: 0, ls: 0 }; n++;
          }
          if (n) { flog(f, '你種下了 ' + n + ' 格' + cr.e); save(); } return;
        }
        if (a === 'water') {
          const pl = f.plots[w.i | 0]; if (!pl || (w.i | 0) >= f.size) return;
          if (pl.wd === day) return out({ err: '這格今天澆過水了' });
          if (now >= pl.at + gms_(pl.c)) return out({ err: '已經成熟了，不用澆水' });
          pl.at -= gms_(pl.c) * 0.1; pl.wd = day; return save();
        }
        if (a === 'bug') {
          const pl = f.plots[w.i | 0]; if (!pl || !pl.bug) return;
          pl.at += now - pl.bug; pl.bug = 0; return save();
        }
        if (a === 'harvest') {
          let n = 0, g = 0; const golds = [];
          for (let i = 0; i < f.size; i++) {
            const pl = f.plots[i]; if (!pl || pl.bug || now < pl.at + gms_(pl.c)) continue;
            const y = FARM_YIELD - (pl.ls || 0), gold = Math.random() < GOLD_P, k = pl.c + (gold ? 'g' : '');
            if (y > 0) f.bag[k] = (f.bag[k] || 0) + y; n++; if (gold) { g++; golds.push(pl.c); } f.plots[i] = null;
          }
          if (!n) return out({ err: '目前沒有成熟的作物' });
          flog(f, '你收成了 ' + n + ' 格作物' + (g ? '，其中 ' + g + ' 格是 ✨金色作物' : '')); save(); return golds.length ? out({ gold: golds }) : undefined;
        }
        if (a === 'sell') {
          const keys = w.c ? [String(w.c)] : Object.keys(f.bag);
          if (f.sold.d !== day) f.sold = { d: day, n: 0 };
          let total = 0, left = false;
          for (const k of keys) {
            const cr = CROPS[k.slice(0, 1)]; if (!cr || !(k.length === 1 || k === k.slice(0, 1) + 'g') || !f.bag[k]) continue;
            const unit = cr.sell * (k.length === 2 ? 3 : 1);
            while (f.bag[k] > 0 && f.sold.n + total + unit <= FARM_CAP) { f.bag[k]--; total += unit; }
            if (f.bag[k] > 0) left = true; if (!f.bag[k]) delete f.bag[k];
          }
          if (!total) return out({ err: left ? '今天的賣出額度用完了（每天最多賺 ' + FARM_CAP + ' 顆蛋），明天再賣' : '背包是空的' });
          f.sold.n += total; walletAdd(ws.iph, ws.name, total); flog(f, '你賣出作物，賺了 ' + total + ' 顆蛋');
          if (left) out({ err: '賣出額度到上限（每天 ' + FARM_CAP + ' 顆），剩下的留著明天賣' }); return save();
        }
        if (a === 'expand') {
          if (f.size >= FARM_MAX) return; const pr = FARM_EXP[f.size / 6 - 1];
          if (!walletAdd(ws.iph, ws.name, -pr)) return out({ err: '蛋蛋不夠（擴地 ' + pr + ' 顆）' });
          f.size += 6; flog(f, '你擴建了農田，現在有 ' + f.size + ' 格'); return save();
        }
        if (a === 'ns') { f.ns = f.ns ? 0 : 1; flog(f, f.ns ? '你關閉了「被偷」，鄰居不能偷菜' : '你開啟了「被偷」'); return save(); }
        if (a === 'steal') {
          const g = tgt(); if (!g) return out({ err: '找不到這位鄰居', peekGone: 1 });
          const i = w.i | 0, pl = g.plots[i];
          if (!(i >= 0 && i < g.size) || !pl) return;
          const v = farmPlotView(pl, now, day, g, ws.iph);
          if (g.ns) return out({ err: '對方關閉了被偷' });
          if (g.stl[ws.iph] === day) return out({ err: '今天已經偷過這位鄰居了' });
          if (!v.sl) return out({ err: v.r ? '還要再等一下，要成熟 30 分鐘以上才能偷' : '還沒成熟' });
          if (pl.sd !== day) { pl.sd = day; pl.sn = 0; }
          pl.sn++; pl.ls = (pl.ls || 0) + 1; g.stl = Object.fromEntries(Object.entries(g.stl).filter(([, d]) => d === day)); g.stl[ws.iph] = day;
          f.bag[pl.c] = (f.bag[pl.c] || 0) + 1; flog(f, '你偷了 ' + g.n + ' 的一顆' + CROPS[pl.c].e);
          flog(g, ws.name + ' 偷了你一顆' + CROPS[pl.c].e); farmSave(ws.fkey);
          for (const x of set) if (x.fkey === ws.fkey && x.iph === g.iph && x.readyState === 1) x.send(JSON.stringify({ type: 'fmev', t: ws.name + ' 偷了你一顆' + CROPS[pl.c].e }));
          farmPush(ws.fkey); return ws.send(farmPeek(ws, W, g));
        }
        if (a === 'waterN') {
          const g = tgt(); if (!g) return out({ err: '找不到這位鄰居', peekGone: 1 });
          const pl = g.plots[w.i | 0];
          if (!pl || (w.i | 0) >= g.size || pl.wd === day || now >= pl.at + gms_(pl.c)) return out({ err: '這格現在不需要澆水' });
          pl.at -= gms_(pl.c) * 0.1; pl.wd = day; flog(g, ws.name + ' 幫你澆了水'); flog(f, '你幫 ' + g.n + ' 澆了水');
          farmSave(ws.fkey); farmPush(ws.fkey); return ws.send(farmPeek(ws, W, g));
        }
        if (a === 'gift') {
          const g = tgt(); if (!g) return out({ err: '找不到這位鄰居', peekGone: 1 });
          const k = String(w.c || ''); if (!CROPS[k.slice(0, 1)] || !(k.length === 1 || k.length === 2 && k[1] === 'g') || !(f.bag[k] > 0)) return;
          f.bag[k]--; if (!f.bag[k]) delete f.bag[k]; g.bag[k] = (g.bag[k] || 0) + 1;
          flog(f, '你送了 ' + g.n + ' 一顆' + CROPS[k[0]].e); flog(g, ws.name + ' 送了你一顆' + CROPS[k[0]].e);
          farmSave(ws.fkey); farmPush(ws.fkey); return out({ ok: '已送出 ' + CROPS[k[0]].e });
        }
      } else if (d.ab) {                       // 1A2B：全房間一起猜同一組數字
        const g = abs.get(room), a = d.ab.a;
        if (!g) return;
        if (a === 'guess') {
          const q = String(d.ab.g || '');
          if (g.over || !/^\d{4}$/.test(q) || new Set(q).size !== 4) return;
          let A = 0, B = 0;
          for (let i = 0; i < 4; i++) { if (q[i] === g.secret[i]) A++; else if (g.secret.includes(q[i])) B++; }
          g.guesses.push({ n: ws.name, ci: ws.ci, g: q, a: A, b: B });
          if (A === 4) { g.over = true; g.winner = ws.name; } else if (g.guesses.length >= 300) { g.over = true; }
          abBroadcast(room);
        } else if (a === 'giveup') { if (!g.over) { g.over = true; abBroadcast(room); } }
        else if (a === 'new') { if (g.over) { abs.set(room, newAb()); abBroadcast(room); } }
      } else if (d.bg) {                       // 賓果
        const g = bgs.get(room), a = d.bg.a, me = g.players.find(p => p.id === ws.id);
        if (a === 'join') {
          if (g.st !== 'lobby' || me || g.players.length >= 4) return;
          g.players.push({ id: ws.id, n: ws.name, ci: ws.ci }); g.cards[ws.id] = bgCard(g.size); bgAll();
        } else if (a === 'leave') { if (bgRemove(g, ws.id)) bgAll(); }
        else if (!me && a !== 'again') return;      // 觀戰者只能按「再玩一局」
        else if (a === 'reroll') { if (g.st !== 'lobby') return; g.cards[ws.id] = bgCard(g.size); bgAll(); }        // 隨機填滿
        else if (a === 'blank') { if (g.st !== 'lobby') return; g.cards[ws.id] = Array(g.size * g.size).fill(0); bgAll(); }          // 改成自己填：清成空白
        else if (a === 'set') {                                                                                          // 自己填：把數字 n 放進第 i 格（n=0 清掉；數字已在別格就搬過來）
          const i = Number(d.bg.i), n = Number(d.bg.n), card = g.cards[ws.id];
          if (g.st !== 'lobby' || !Number.isInteger(i) || i < 0 || i >= g.size * g.size || !Number.isInteger(n) || n < 0 || n > g.size * g.size) return;
          if (n) { const o = card.indexOf(n); if (o >= 0) card[o] = 0; }
          card[i] = n; bgAll();
        }
        else if (a === 'goal') { const n = Number(d.bg.n); if (g.st !== 'lobby' || !Number.isInteger(n) || n < 1 || n > g.size) return; g.goal = n; bgAll(); }
        else if (a === 'size') {                                                                                         // 選這局的格數（5～10），全員一樣；卡片重發成隨機
          const n = Number(d.bg.n); if (g.st !== 'lobby' || !Number.isInteger(n) || n < 5 || n > 10) return;
          g.size = n; if (g.goal > n) g.goal = n; for (const p of g.players) g.cards[p.id] = bgCard(n); bgAll();
        }
        else if (a === 'start') {
          if (g.st !== 'lobby' || g.players.length < 2) return;
          if (g.players.some(p => (g.cards[p.id] || []).includes(0))) return ws.send(JSON.stringify({ type: 'bgerr', m: '還有人在填格子！' }));
          g.st = 'play'; g.calls = []; g.winners = []; g.reason = ''; g.turn = Math.floor(Math.random() * g.players.length); bgAll();
        } else if (a === 'again') {
          if (g.st !== 'over') return;
          g.st = 'lobby'; g.calls = []; g.winners = []; g.reason = ''; for (const p of g.players) g.cards[p.id] = bgCard(g.size); bgAll();
        } else if (a === 'call') {
          const n = Number(d.bg.n);
          if (g.st !== 'play' || g.players[g.turn].id !== ws.id || !Number.isInteger(n) || n < 1 || n > g.size * g.size || g.calls.some(c => c.n === n)) return;
          bgDoCall(g, ws.id, n, false);
          bgAll();
        }
      } else if (d.rk) {                       // 拉密
        const g = rks.get(room), a = d.rk.a, mi = g.players.findIndex(p => p.id === ws.id);
        const err = m => ws.send(JSON.stringify({ type: 'rkerr', m }));
        if (a === 'join') {
          if (g.st === 'play' || mi >= 0 || g.players.length >= 4) return;
          g.players.push({ id: ws.id, n: ws.name }); rkAll();
        } else if (a === 'leave') {
          if (rkRemove(g, ws.id)) rkAll();
        } else if (a === 'deal') {             // 發牌：2～4 位玩家，每人 14 張
          if (g.st === 'play' || mi < 0 || g.players.length < 2 || g.players.length > 4) return;
          const ids = shuf([...Array(106).keys()]);
          g.racks = {}; for (const p of g.players) g.racks[p.id] = ids.splice(0, 14);
          g.pool = ids; g.table = []; g.melded = {}; g.passes = 0; g.winner = null; g.reason = ''; g.pts = {};
          g.turn = Math.floor(Math.random() * g.players.length); g.st = 'play'; g.seq++;
          rkAll();
        } else if (a === 'draw') {             // 摸一張牌，結束回合（牌堆空了就是跳過）
          if (g.st !== 'play' || mi !== g.turn) return;
          if (g.pool.length) { g.racks[ws.id].push(g.pool.pop()); g.passes = 0; } else g.passes++;
          if (g.passes >= g.players.length) rkEnd(g, 'blocked');
          else g.turn = (g.turn + 1) % g.players.length;
          g.seq++; rkAll();
        } else if (a === 'play') {             // 結束回合：送來整張桌面的新排法，由伺服器檢查
          if (g.st !== 'play' || mi !== g.turn) return;
          const tb = d.rk.t;
          if (!Array.isArray(tb) || tb.length > 60 || tb.some(x => !Array.isArray(x) || x.length > 13)) return err('資料格式錯誤');
          const rack = g.racks[ws.id], old = new Set(g.table.flat()), rackSet = new Set(rack), seen = new Set();
          for (const x of tb) for (const id of x) {
            if (!Number.isInteger(id) || id < 0 || id > 105 || seen.has(id) || !(old.has(id) || rackSet.has(id))) return err('牌的資料不一致，請按「還原」重來');
            seen.add(id);
          }
          for (const id of old) if (!seen.has(id)) return err('桌上的牌不能拿回牌架，必須全部留在桌上');
          const placed = [...seen].filter(id => !old.has(id));
          if (!placed.length) return err('請至少打出一張牌；打不出就按「摸牌」');
          const info = tb.map(rkAnalyze), bad = info.findIndex(x => !x.ok);
          if (bad >= 0) return err('第 ' + (bad + 1) + ' 組不合規則（要同色連號，或同數字不同色，至少 3 張）');
          if (!g.melded[ws.id]) {              // 第一次出牌：只能用自己的牌、且合計 30 點以上
            const left = g.table.map(x => [...x].sort((p, q) => p - q).join(',')); let pts = 0;
            for (let k = 0; k < tb.length; k++) {
              const at = left.indexOf([...tb[k]].sort((p, q) => p - q).join(','));
              if (at >= 0) { left.splice(at, 1); continue; }                   // 原封不動的舊組
              if (tb[k].some(id => old.has(id))) return err('第一次出牌不能動用桌上已有的牌');
              pts += info[k].val;
            }
            if (left.length) return err('第一次出牌不能動用桌上已有的牌');
            if (pts < 30) return err('第一次出牌要合計 30 點以上（目前 ' + pts + ' 點）');
            g.melded[ws.id] = true;
          }
          g.table = tb.map(x => x.slice());
          g.racks[ws.id] = rack.filter(id => !seen.has(id));
          g.passes = 0;
          if (!g.racks[ws.id].length) rkEnd(g, 'win', ws.id); else g.turn = (g.turn + 1) % g.players.length;
          g.seq++; rkAll();
        }
      } else if (d.nt) {                       // 新增附註
        const id = d.nt.id, text = typeof d.nt.t === 'string' ? d.nt.t.trim().slice(0, 200) : '';
        if (typeof id !== 'string' || id.length > 16 || !text) return;
        const hm = histFind(room, id); if (hm) hm.notes.push({ u: ws.id, n: ws.name, t: text });
        send(() => ({ type: 'nt', id, u: ws.id, n: ws.name, t: text }));
      } else if (d.ntd) {                      // 刪除自己的附註
        if (typeof d.ntd.id !== 'string' || d.ntd.id.length > 16) return;
        const hm = histFind(room, d.ntd.id); if (hm) hm.notes = hm.notes.filter(x => x.u !== ws.id);
        send(() => ({ type: 'ntd', id: d.ntd.id, u: ws.id }));
      }
      return;
    }

    ws.stamps = ws.stamps.filter(s => now - s < 3000);
    if (ws.stamps.length >= 6) return;         // 聊天限速：3 秒最多 6 則
    ws.stamps.push(now);

    if (d.clear) {                             // 換新畫版
      board.list = []; board.n = 0;
      send(() => ({ type: 'clear' }));
      return;
    }
    if (d.sdnew) {                             // 數獨開新遊戲
      const sd = newSudoku(String(d.sdnew)); sudokus.set(room, sd);
      send(() => ({ type: 'sdsync', puz: sd.puz, cells: sd.cells, won: false, fresh: 1 }));
      return;
    }
    if (typeof d.del === 'string') {           // 刪除自己傳的照片
      if (owners.get(d.del) === ws) {
        owners.delete(d.del);
        const hm = histFind(room, d.del); if (hm) { hm.d = null; hm.del = 1; }
        send(() => ({ type: 'del', id: d.del }));
      }
      return;
    }
    if (typeof d.t === 'string' || typeof d.img === 'string') {   // 一則訊息：文字、照片，或兩者一起
      const text = typeof d.t === 'string' ? d.t.trim().slice(0, 500) : '';
      let img = null;
      if (typeof d.img === 'string' && d.img) {
        if (d.img.length > 700000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d.img)) return;
        if (now - (ws.lastImg || 0) < 1500) return;
        ws.lastImg = now; img = d.img;
      }
      if (!text && !img) return;
      const id = rid();
      if (img) owners.set(id, ws);
      let q = null;                                             // 回覆引用：由伺服器核對原文，避免被冒名
      if (typeof d.re === 'string' && d.re.length <= 16) {
        const o = (mlog.get(room) || []).find(x => x.id === d.re);
        if (o) q = { n: o.n, t: o.t ? o.t.slice(0, 60) : (o.p ? '[照片]' : '') };
      }
      histPush(room, { id, i: ws.iph, u: ws.id, ci: ws.ci, n: ws.name, t: text, d: img, del: 0, ts: now, rx: {}, notes: [], q });
      const at = [...(rooms.get(room) || [])].filter(c => c !== ws && text.includes('@' + c.name)).map(c => c.id);   // 被 @ 提及的人
      send(c => ({ type: 'msg', id, u: ws.id, ci: ws.ci, n: ws.name, t: text, d: img, ts: now, q, at, me: c === ws }));
    }
  });

  ws.on('close', () => {
    set.delete(ws);
    if (todos.has(room)) todos.get(room).delete(ws.id);
    for (const [id, w] of owners) if (w === ws) owners.delete(id);
    const g = gms.get(room);
    if (g && g.active && !g.over && (g.b === ws.id || g.w === ws.id)) {   // 玩家離開：對局結束
      g.over = true; g.reason = 'left'; g.win = null;
      const m = JSON.stringify(gmView(g)); for (const c of set) if (c.readyState === 1) c.send(m);
    }
    const rg = rks.get(room);
    if (rg && rkRemove(rg, ws.id)) rkAll();
    const bg = bgs.get(room);
    if (bg && bgRemove(bg, ws.id)) bgAll();
    if (set.size) sendPeers(set);
    else { rooms.delete(room); boards.delete(room); sudokus.delete(room); gms.delete(room); rks.delete(room); bgs.delete(room); abs.delete(room); hists.delete(room); mlog.delete(room); eggSt.delete(room); tagSig.delete(room); ipIds.delete(room); todos.delete(room); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30000);

setInterval(() => {                         // 下班時間提醒（每 10 秒檢查一次）
  const d = new Date(), utc = d.getUTCHours() * 60 + d.getUTCMinutes();
  for (const ws of wss.clients) {
    if (ws.off == null || ws.offDone || ws.readyState !== 1) continue;
    const loc = (((utc - ws.tz) % 1440) + 1440) % 1440;
    if (loc >= ws.off) {
      ws.offDone = true;
      const set = rooms.get(ws.room), m = JSON.stringify({ type: 'off', n: ws.name });
      if (set) for (const c of set) if (c.readyState === 1) c.send(m);
    }
  }
}, 10000);

booksLoad().finally(() => server.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000)));
