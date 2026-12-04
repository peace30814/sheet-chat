const crypto = require('crypto'), http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page);
});

// 只存在記憶體：沒有人在房間時房間就消失，沒有任何聊天記錄被保存
const rooms = new Map();
const owners = new Map(); // 照片 id -> 傳送者（只存 id，不存照片內容）
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 800 * 1024 });

function sendPeers(set) {
  const msg = JSON.stringify({ type: 'peers', names: [...set].map(c => c.name) });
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

  ws.name = name; ws.alive = true; ws.stamps = [];
  set.add(ws);
  ws.on('pong', () => { ws.alive = true; });
  sendPeers(set);

  const send = (fn) => { for (const c of set) if (c.readyState === 1) c.send(JSON.stringify(fn(c))); };

  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d) return;
    const now = Date.now();
    ws.stamps = ws.stamps.filter(s => now - s < 3000);
    if (ws.stamps.length >= 6) return;        // 限速：3 秒最多 6 則
    ws.stamps.push(now);

    if (typeof d.del === 'string') {          // 刪除自己傳的照片（所有人畫面都消失）
      if (owners.get(d.del) === ws) { owners.delete(d.del); send(() => ({ type: 'del', id: d.del })); }
      return;
    }
    if (typeof d.img === 'string') {          // 照片：只接受 JPEG，限制大小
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
    if (set.size) sendPeers(set); else rooms.delete(room);
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30000);

server.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000));
