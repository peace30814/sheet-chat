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

  const used = new Set([...set].map(c => c.ci)); let ci = 0; while (used.has(ci)) ci++;
  ws.id = nextUid++; ws.ci = ci; ws.name = name; ws.alive = true; ws.stamps = []; ws.dstamps = [];
  set.add(ws);
  ws.on('pong', () => { ws.alive = true; });
  ws.send(JSON.stringify({ type: 'hi', id: ws.id }));
  sendPeers(set);
  if (board.list.length) ws.send(JSON.stringify({ type: 'sync', st: board.list }));
  const sd0 = sudokus.get(room);
  ws.send(JSON.stringify({ type: 'sdsync', puz: sd0.puz, cells: sd0.cells, won: sd0.won, fresh: 0 }));

  const send = fn => { for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(fn(c))); };
  const others = m => { const s = JSON.stringify(m); for (const c of set) if (c !== ws && c.readyState === 1) c.send(s); };

  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d) return;
    const now = Date.now();

    // 輕量即時訊息（塗鴉、輸入中、數獨選取/填數、表情反應）：1 秒最多 40 次
    if (d.st || d.ty !== undefined || d.sel !== undefined || d.sd || d.rx) {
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
    if (typeof d.img === 'string') {           // 照片：只接受 JPEG，限制大小
      if (d.img.length > 700000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d.img)) return;
      if (now - (ws.lastImg || 0) < 1500) return;
      ws.lastImg = now;
      const id = rid();
      owners.set(id, ws);
      send(c => ({ type: 'img', id, u: ws.id, n: ws.name, d: d.img, me: c === ws }));
      return;
    }
    if (typeof d.t !== 'string') return;
    const text = d.t.trim().slice(0, 500);
    if (!text) return;
    const id = rid();
    send(c => ({ type: 'msg', id, u: ws.id, n: ws.name, t: text, me: c === ws }));
  });

  ws.on('close', () => {
    set.delete(ws);
    for (const [id, w] of owners) if (w === ws) owners.delete(id);
    if (set.size) sendPeers(set); else { rooms.delete(room); boards.delete(room); sudokus.delete(room); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30000);

server.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000));
