const crypto = require('crypto'), http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page);
});

// 全部只存在記憶體：房間沒有人時，聊天室與畫板一起消失
const rooms = new Map();    // 房間 -> 連線集合
const boards = new Map();   // 房間 -> { list: 畫線片段, n: 座標總數 }
const owners = new Map();   // 照片 id -> 傳送者（只存 id，不存照片內容）
const MAX_NUMS = 300000;    // 每個畫板最多保存的座標數，超過會丟掉最舊的線

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 800 * 1024 });

function sendPeers(set) {
  const msg = JSON.stringify({ type: 'peers', names: [...set].map(c => c.name) });
  for (const c of set) if (c.readyState === 1) c.send(msg);
}

function cleanStroke(st) {
  if (!st || typeof st.c !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(st.c)) return null;
  if (!Array.isArray(st.p) || st.p.length < 2 || st.p.length > 200 || st.p.length % 2) return null;
  const p = st.p.map(Number);
  if (p.some(v => !Number.isFinite(v))) return null;
  return {
    c: st.c, e: st.e ? 1 : 0,
    w: Math.min(60, Math.max(1, Math.round(+st.w) || 2)),
    p: p.map(v => Math.max(0, Math.min(2000, Math.round(v))))
  };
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

  ws.name = name; ws.alive = true; ws.stamps = []; ws.dstamps = [];
  set.add(ws);
  ws.on('pong', () => { ws.alive = true; });
  sendPeers(set);
  if (board.list.length) ws.send(JSON.stringify({ type: 'sync', st: board.list })); // 新加入的人先看到目前的畫

  const send = (fn) => { for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(fn(c))); };

  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d) return;
    const now = Date.now();

    if (d.st) {                                // 塗鴉：限速 1 秒 40 次
      ws.dstamps = ws.dstamps.filter(s => now - s < 1000);
      if (ws.dstamps.length >= 40) return;
      ws.dstamps.push(now);
      const s = cleanStroke(d.st);
      if (!s) return;
      board.list.push(s); board.n += s.p.length;
      while (board.n > MAX_NUMS && board.list.length) board.n -= board.list.shift().p.length;
      for (const c of set) if (c !== ws && c.readyState === 1) c.send(JSON.stringify({ type: 'st', st: s }));
      return;
    }

    ws.stamps = ws.stamps.filter(s => now - s < 3000);
    if (ws.stamps.length >= 6) return;         // 聊天限速：3 秒最多 6 則
    ws.stamps.push(now);

    if (d.clear) {                             // 換新畫版：所有人的畫都清空
      board.list = []; board.n = 0;
      send(() => ({ type: 'clear' }));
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
      const id = crypto.randomUUID().slice(0, 8);
      owners.set(id, ws);
      send(c => ({ type: 'img', id, n: ws.name, d: d.img, me: c === ws }));
      return;
    }
    if (typeof d.t !== 'string') return;
    const text = d.t.trim().slice(0, 500);
    if (!text) return;
    send(c => ({ type: 'msg', n: ws.name, t: text, me: c === ws }));
  });

  ws.on('close', () => {
    set.delete(ws);
    for (const [id, w] of owners) if (w === ws) owners.delete(id);
    if (set.size) sendPeers(set); else { rooms.delete(room); boards.delete(room); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30000);

server.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000));
