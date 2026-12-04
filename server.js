const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const page = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page);
});

// 只存在記憶體：沒有人在房間時房間就消失，沒有任何聊天記錄被保存
const rooms = new Map();
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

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

  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d || typeof d.t !== 'string') return;
    const text = d.t.trim().slice(0, 500);
    if (!text) return;
    const now = Date.now();
    ws.stamps = ws.stamps.filter(s => now - s < 3000);
    if (ws.stamps.length >= 6) return;        // 限速：3 秒最多 6 則
    ws.stamps.push(now);
    for (const c of set) if (c.readyState === 1)
      c.send(JSON.stringify({ type: 'msg', n: ws.name, t: text, me: c === ws }));
  });

  ws.on('close', () => {
    set.delete(ws);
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
