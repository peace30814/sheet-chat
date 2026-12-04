const crypto = require('crypto'), http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page);
});

// 全部只存在記憶體：房間沒有人時，聊天室、畫板、數獨一起消失
const rooms = new Map();    // 房間 -> 連線集合
const boards = new Map();   // 房間 -> 畫板 { list, n }
const sudokus = new Map();  // 房間 -> 數獨
const gms = new Map();      // 房間 -> 五子棋
const gzs = new Map();      // 房間 -> 猜詞遊戲
const owners = new Map();   // 照片 id -> 傳送者（只存 id，不存照片內容）
const MAX_NUMS = 300000;
const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🎉', '🙏', '👀'];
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

/* ---------- 猜詞 ---------- */
const WORDS = [
  ['物品', ['雨傘'], ['下雨天出門常帶著', '撐開時像一朵蘑菇', '有傘骨和傘面']],
  ['物品', ['吹風機'], ['洗完頭常用它', '會吹出熱風', '有插頭和握把']],
  ['物品', ['保溫杯'], ['可以讓飲料維持溫度', '常見於辦公桌', '不鏽鋼材質居多']],
  ['物品', ['滑鼠'], ['電腦的好夥伴', '有左右鍵和滾輪', '名字跟一種小動物一樣']],
  ['物品', ['訂書機', '釘書機'], ['辦公室文具', '把紙張固定在一起', '按下去會發出喀嚓聲']],
  ['物品', ['行李箱'], ['出國旅行必備', '有輪子可以拖著走', '裡面裝衣服和日用品']],
  ['物品', ['悠遊卡'], ['搭捷運和公車會用到', '感應一下就能扣款', '可以在便利商店儲值']],
  ['物品', ['電風扇'], ['夏天很需要它', '有葉片會轉動', '可以吹出涼風']],
  ['地名', ['台北', '台北市', '臺北', '臺北市'], ['台灣的首都', '有一棟很高的101大樓', '夜市和捷運很有名']],
  ['地名', ['日月潭'], ['台灣最大的湖泊', '位在南投', '湖的形狀像日和月']],
  ['地名', ['阿里山'], ['有知名的小火車', '可以看日出和雲海', '位在嘉義']],
  ['地名', ['高雄', '高雄市'], ['台灣南部的大城市', '有港口和駁二特區', '愛河流經這裡']],
  ['地名', ['九份'], ['位在新北瑞芳', '山城老街，階梯很多', '以前因為採金而繁榮']],
  ['地名', ['墾丁'], ['位在台灣最南端', '有海灘和國家公園', '夏天很多人去玩水']],
  ['地名', ['東京'], ['日本的首都', '有晴空塔和東京鐵塔', '澀谷十字路口很有名']],
  ['地名', ['巴黎'], ['法國的首都', '有鐵塔和羅浮宮', '被稱為浪漫之都']],
  ['地名', ['首爾'], ['韓國的首都', '漢江流經這座城市', '明洞是熱門逛街區']],
  ['地名', ['紐約'], ['美國最大的城市', '有自由女神像', '時代廣場很熱鬧']],
  ['動物', ['黑熊', '台灣黑熊', '臺灣黑熊'], ['台灣的保育類動物', '胸前有一個白色V字', '住在山林裡']],
  ['動物', ['企鵝'], ['住在很冷的地方', '不會飛但很會游泳', '走路搖搖擺擺']],
  ['動物', ['長頸鹿'], ['脖子很長', '愛吃樹葉', '住在非洲草原']],
  ['動物', ['無尾熊'], ['住在澳洲', '整天都在睡覺', '主要吃尤加利葉']],
  ['動物', ['水豚', '水豚君', '卡皮巴拉'], ['以淡定出名', '喜歡泡在水裡', '是世界上最大的囓齒動物']],
  ['食物', ['珍珠奶茶', '珍奶', '波霸奶茶'], ['台灣發明的飲料', '要用粗吸管喝', '裡面有Q彈的小圓球']],
  ['食物', ['滷肉飯', '魯肉飯'], ['台灣經典小吃', '肉燥淋在白飯上', '常配一顆滷蛋']],
  ['食物', ['小籠包'], ['蒸籠裡的點心', '皮薄，一咬會流出湯汁', '鼎泰豐很有名']],
  ['食物', ['臭豆腐'], ['夜市經典', '聞起來和吃起來不太一樣', '常配泡菜']],
  ['食物', ['鳳梨酥'], ['常當伴手禮', '外皮酥，內餡酸甜', '形狀是小方塊']],
  ['食物', ['蚵仔煎'], ['夜市小吃', '主要食材是海鮮', '淋上甜辣醬']],
  ['職場', ['會議室'], ['開會時要預約它', '有投影機和白板', '常常訂不到']],
  ['職場', ['加班'], ['下班後還在工作', '常常讓人想早點回家', '薪水可能有加成']],
  ['職場', ['影印機'], ['辦公室共用設備', '常常卡紙', '按一下能複製文件']],
  ['職場', ['年終獎金', '年終'], ['農曆年前大家最期待', '通常是額外的薪水', '辛苦一整年的回報']],
  ['職場', ['便當'], ['中午很多人吃', '盒子裡有飯和菜', '可以外帶或自己帶']],
];
const normA = s => String(s).replace(/[\s\u3000，。,.!！?？「」『』'"]/g, '').toLowerCase()
  .replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
function newGz(prev) {
  const used = prev ? prev.used : new Set();
  let pool = WORDS.map((_, i) => i).filter(i => !used.has(i));
  if (!pool.length) { used.clear(); pool = WORDS.map((_, i) => i); }
  const idx = pool[Math.floor(Math.random() * pool.length)]; used.add(idx);
  const [cat, ans, hints] = WORDS[idx];
  return { cat, ans, hints: hints.concat(['第一個字是「' + [...ans[0]][0] + '」']), given: 0, rows: [], buzz: null, solved: false, used };
}
const gzView = (g, fresh) => ({ type: 'gzsync', cat: g.cat, len: [...g.ans[0]].length, rows: g.rows,
  buzz: g.buzz ? { id: g.buzz.id, n: g.buzz.n, ms: Math.max(0, g.buzz.end - Date.now()) } : null,
  solved: g.solved, fresh: fresh ? 1 : 0 });
function gzRelease(room, id) {
  const g = gzs.get(room), set = rooms.get(room);
  if (!g || !g.buzz || g.buzz.id !== id) return;
  clearTimeout(g.buzz.timer); g.buzz = null;
  if (g.rows.length && g.rows[g.rows.length - 1].st === 'typing') g.rows.pop();
  if (set) for (const c of set) if (c.readyState === 1) c.send(JSON.stringify({ type: 'gzr' }));
}

/* ---------- 五子棋 ---------- */
const newGm = () => ({ board: Array(225).fill(0), b: 0, w: 0, bn: '', wn: '', turn: 1, active: false, over: false, win: null, last: -1, reason: '' });
const gmView = g => ({ type: 'gsync', board: g.board.join(''), b: g.b, w: g.w, bn: g.bn, wn: g.wn, turn: g.turn,
  active: g.active, over: g.over, win: g.win, last: g.last, reason: g.reason });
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
  let set = rooms.get(room);
  if (!set) rooms.set(room, set = new Set());
  if (set.size >= 50) return ws.close(1013);
  let board = boards.get(room);
  if (!board) boards.set(room, board = { list: [], n: 0 });
  if (!sudokus.has(room)) sudokus.set(room, newSudoku('easy'));
  if (!gms.has(room)) gms.set(room, newGm());
  if (!gzs.has(room)) gzs.set(room, newGz(null));

  const used = new Set([...set].map(c => c.ci)); let ci = 0; while (used.has(ci)) ci++;
  ws.room = room;
  const offM = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(q.get('off') || ''), tzv = Number(q.get('tz'));
  if (offM && Number.isFinite(tzv) && Math.abs(tzv) <= 840) {          // 下班時間（用使用者本地時間）
    ws.off = +offM[1] * 60 + +offM[2]; ws.tz = tzv;
    const d0 = new Date(), loc = (((d0.getUTCHours() * 60 + d0.getUTCMinutes() - tzv) % 1440) + 1440) % 1440;
    ws.offDone = loc >= ws.off;                                         // 進來時已經過了就不提醒
  }
  ws.id = nextUid++; ws.ci = ci; ws.name = name; ws.alive = true; ws.stamps = []; ws.dstamps = [];
  set.add(ws);
  ws.on('pong', () => { ws.alive = true; });
  ws.send(JSON.stringify({ type: 'hi', id: ws.id }));
  sendPeers(set);
  if (board.list.length) ws.send(JSON.stringify({ type: 'sync', st: board.list }));
  const sd0 = sudokus.get(room);
  ws.send(JSON.stringify({ type: 'sdsync', puz: sd0.puz, cells: sd0.cells, won: sd0.won, fresh: 0 }));
  ws.send(JSON.stringify(gmView(gms.get(room))));
  ws.send(JSON.stringify(gzView(gzs.get(room), 0)));

  const send = fn => { for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(fn(c))); };
  const others = m => { const s = JSON.stringify(m); for (const c of set) if (c !== ws && c.readyState === 1) c.send(s); };

  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d) return;
    const now = Date.now();

    // 輕量即時訊息（塗鴉、輸入中、數獨選取/填數、表情反應）：1 秒最多 40 次
    if (d.st || d.ty !== undefined || d.sel !== undefined || d.sd || d.rx || d.gm || d.gz || d.nt || d.ntd) {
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
        send(() => ({ type: 'rx', id, e, u: ws.id, n: ws.name, on: on ? 1 : 0 }));
      } else if (d.gm) {                       // 五子棋
        const g = gms.get(room), a = d.gm.a;
        if (a === 'start') {
          const b = Number(d.gm.b), w = Number(d.gm.w);
          const pb = [...set].find(c => c.id === b), pw = [...set].find(c => c.id === w);
          if (!pb || !pw || b === w) return;
          Object.assign(g, newGm(), { b, w, bn: pb.name, wn: pw.name, active: true });
          send(() => gmView(g));
        } else if (a === 'end') {
          Object.assign(g, newGm()); send(() => gmView(g));
        } else if (a === 'mv') {
          const i = Number(d.gm.i);
          if (!g.active || g.over || !Number.isInteger(i) || i < 0 || i >= 225 || g.board[i]) return;
          if (ws.id !== (g.turn === 1 ? g.b : g.w)) return;
          g.board[i] = g.turn; g.last = i;
          const line = gmWin(g.board, i, g.turn);
          if (line) { g.over = true; g.win = line; g.reason = 'win'; }
          else if (!g.board.includes(0)) { g.over = true; g.reason = 'draw'; }
          else g.turn = g.turn === 1 ? 2 : 1;
          send(() => gmView(g));
        }
      } else if (d.gz) {                       // 猜詞
        const g = gzs.get(room), a = d.gz.a;
        if (a === 'buzz') {
          if (g.solved || g.buzz) return;
          const timer = setTimeout(() => gzRelease(room, ws.id), 20000);
          g.buzz = { id: ws.id, n: ws.name, end: now + 20000, timer };
          g.rows.push({ n: ws.name, a: '', st: 'typing', h: '' });
          send(() => ({ type: 'gzb', id: ws.id, n: ws.name, ms: 20000 }));
        } else if (a === 'ans') {
          if (!g.buzz || g.buzz.id !== ws.id || typeof d.gz.t !== 'string') return;
          const text = d.gz.t.trim().slice(0, 30); if (!text) return;
          clearTimeout(g.buzz.timer); g.buzz = null;
          const row = g.rows[g.rows.length - 1]; row.a = text;
          if (g.ans.some(x => normA(x) === normA(text))) {
            row.st = 'ok'; g.solved = true; send(() => ({ type: 'gzo', a: text }));
          } else {
            row.st = 'wrong'; row.h = g.given < g.hints.length ? g.hints[g.given++] : '';
            send(() => ({ type: 'gzw', a: text, h: row.h }));
          }
        } else if (a === 'next') {
          if (!g.solved) return;
          const ng = newGz(g); gzs.set(room, ng); send(() => gzView(ng, 1));
        }
      } else if (d.nt) {                       // 新增附註
        const id = d.nt.id, text = typeof d.nt.t === 'string' ? d.nt.t.trim().slice(0, 200) : '';
        if (typeof id !== 'string' || id.length > 16 || !text) return;
        send(() => ({ type: 'nt', id, u: ws.id, n: ws.name, t: text }));
      } else if (d.ntd) {                      // 刪除自己的附註
        if (typeof d.ntd.id !== 'string' || d.ntd.id.length > 16) return;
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
      if (owners.get(d.del) === ws) { owners.delete(d.del); send(() => ({ type: 'del', id: d.del })); }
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
      send(c => ({ type: 'msg', id, u: ws.id, n: ws.name, t: text, d: img, me: c === ws }));
    }
  });

  ws.on('close', () => {
    set.delete(ws);
    for (const [id, w] of owners) if (w === ws) owners.delete(id);
    const g = gms.get(room);
    if (g && g.active && !g.over && (g.b === ws.id || g.w === ws.id)) {   // 玩家離開：對局結束
      g.over = true; g.reason = 'left'; g.win = null;
      const m = JSON.stringify(gmView(g)); for (const c of set) if (c.readyState === 1) c.send(m);
    }
    gzRelease(room, ws.id);
    if (set.size) sendPeers(set);
    else {
      const z = gzs.get(room); if (z && z.buzz) clearTimeout(z.buzz.timer);
      rooms.delete(room); boards.delete(room); sudokus.delete(room); gms.delete(room); gzs.delete(room);
    }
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

server.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000));
