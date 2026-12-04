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

/* ---------- 海龜湯 ---------- */
// q: 湯面  truth: 湯底  pts: 關鍵點（每組命中任一個詞就算猜到該點）  hints: 依序給的提示
const PUZZLES = [
  { q: '一位上班族住在大樓的 20 樓。每天下班回家，他搭電梯只會按到 12 樓，再走樓梯爬上去。只有下雨天，或是電梯裡還有其他人的時候，他才會直接搭到 20 樓。這是為什麼？',
    truth: '他的個子很矮，只搆得到 12 樓的按鈕，按不到 20 樓。下雨天他帶著雨傘，可以用傘去按；電梯裡有其他人的時候，就請對方幫忙按。',
    pts: [['矮', '身高', '個子', '個頭', '小孩', '兒童', '侏儒', '不夠高', '不高'],
          ['按鈕', '按鍵', '樓層鍵', '樓層鈕', '按不到', '搆不到', '構不到', '夠不到', '碰不到', '摸不到'],
          ['雨傘', '傘'],
          ['別人', '有人', '幫忙', '旁人', '陌生人', '乘客', '請人', '他人']],
    hints: ['這件事和他的身體條件有關', '問題出在電梯裡的某樣東西，他「碰不到」', '下雨天，他身上多了一樣隨身物品', '電梯裡有別人的時候，他多了一個「幫手」'] },
  { q: '一個男人推著他的車子來到一間旅館門口，沒多久，他就破產了。發生了什麼事？',
    truth: '他在玩大富翁（Monopoly）。他的棋子是一台小汽車，走到了別人蓋有旅館的地產，付不出高額的過路費，因此破產。',
    pts: [['大富翁', 'monopoly', '桌遊', '棋盤', '地產'],
          ['棋子', '小汽車', '汽車棋', '模型', '玩具', '遊戲'],
          ['過路費', '租金', '付不出', '付不起', '房租', '要付錢', '住宿費', '過夜費']],
    hints: ['他並不是在真實的街道上', '「車」和「旅館」都不是真的', '這是一種很多人圍著桌子玩的遊戲', '遊戲中，走到別人的地產要付錢'] },
  { q: '一個男人死在荒涼的沙漠中，手裡握著一根燒過的火柴，身上沒有任何傷口，附近也沒有其他足跡。他為什麼會死在那裡？',
    truth: '他和幾位同伴搭熱氣球飛越沙漠，氣球太重快要墜落，大家把能丟的東西都丟光了還是不夠，最後只好抽火柴決定誰要跳下去。他抽到了燒過的短火柴，只好跳下去，結果死在沙漠中。',
    pts: [['熱氣球', '氣球', '飛機', '直升機', '空中', '高空', '天上', '飛行'],
          ['太重', '超重', '過重', '重量', '減輕', '載不動', '墜落', '要掉下'],
          ['抽籤', '抽火柴', '抽到', '犧牲', '跳下', '跳出', '被迫', '抽短']],
    hints: ['他不是自己走進沙漠的', '沒有足跡，因為他是從高處來的', '他不是唯一遇到麻煩的人，還有同伴', '火柴在這裡是一種「決定方式」'] },
  { q: '一位女士對她的丈夫開了一槍，接著把他按進水裡五分鐘，最後再把他吊起來。然後，兩個人一起開心地吃了晚餐。為什麼？',
    truth: '這位女士是攝影師。她用相機「拍」了丈夫的照片（開槍），再把底片放進顯影液裡沖洗（按進水裡），最後把洗好的照片掛起來晾乾（吊起來）。',
    pts: [['攝影', '拍照', '照相', '相機', '底片', '照片'],
          ['沖洗', '顯影', '洗照片', '暗房', '藥水', '洗出', '洗相片', '泡水', '泡在水'],
          ['晾', '吊', '掛', '夾子', '曬']],
    hints: ['「開槍」並不是真的用槍', '她在做的是一種創作和記錄的工作', '被按進水裡、被吊起來的，其實不是人', '水是用來洗東西的，被洗的是「影像」'] },
  { q: '一個男人走進酒吧，向酒保要一杯水。酒保卻突然拿出一把槍指著他。男人說了聲「謝謝」，就轉身離開了。',
    truth: '男人一直在打嗝，所以想喝水止嗝。酒保發現後，改用另一個更快的方法：突然拿槍嚇他，讓他受到驚嚇、嗝就停了。男人因此道謝離開。',
    pts: [['打嗝', '嗝'],
          ['嚇', '驚嚇', '嚇到', '嚇一跳', '突然'],
          ['治', '治療', '止住', '停止', '好了', '消失', '不再']],
    hints: ['男人的身體有一個小小的狀況', '他要水是想解決那個狀況', '酒保知道一個更快的方法', '那個方法需要「突然」的感覺'] },
  { q: '一個人倒在空曠的田野裡，身邊有一個沒有被打開的包。他沒有被任何人攻擊，也沒有生病。',
    truth: '他是一名跳傘者，從飛機上跳下，但背上的降落傘包沒有打開，因此摔落在田野中。',
    pts: [['跳傘', '降落傘', '傘包', '傘'],
          ['飛機', '高空', '空中', '天上', '掉下', '墜落', '跳下', '摔'],
          ['沒打開', '沒有打開', '沒張開', '故障', '失靈', '打不開', '沒開']],
    hints: ['他是從高處來的', '那個「包」是專門為高處設計的裝備', '包沒有打開，是這件事的關鍵'] },
  { q: '一個人走進商店問老闆：「這個多少錢？」老闆說：「一個一元。」「那十二個呢？」「兩元。」「那一百四十四個呢？」「三元。」請問他在買什麼？',
    truth: '他在買門牌號碼的數字。每一個「數字」收一元：1 有 1 個數字、12 有 2 個、144 有 3 個，所以價格分別是一元、兩元、三元。',
    pts: [['門牌', '號碼', '數字', '牌號', '數目字', '阿拉伯數字'],
          ['位數', '幾位', '每個數字', '每一個數字', '按數字', '一個數字', '字數', '幾個數字', '幾個字']],
    hints: ['價錢和東西的「數量」不是成正比', '1、12、144，看看它們「寫出來」的樣子', '老闆是按「某個東西的個數」計價', '想想貼在家門口的東西'] },
  { q: '一對雙胞胎姐妹，姐姐比妹妹大了一歲。這是怎麼回事？',
    truth: '她們在跨年的午夜前後出生。姐姐在 12 月 31 日深夜出生，妹妹在幾分鐘後、新年的 1 月 1 日出生，所以兩人的出生年份不同，算起來差了一歲。',
    pts: [['跨年', '新年', '除夕', '12月31', '十二月三十一', '午夜', '零點', '半夜', '凌晨', '深夜'],
          ['不同年', '隔年', '前一年', '後一年', '兩年', '年份', '出生年', '1月1', '一月一']],
    hints: ['她們出生的時間點很特別', '兩人相差的時間不到一天', '和「年」的交界有關'] },
];
const normA = s => String(s).replace(/[\s　，。,.!！?？「」『』'"、：:；;]/g, '').toLowerCase()
  .replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
function newGz(prev) {
  const used = prev ? prev.used : new Set(), scores = prev ? prev.scores : Object.create(null);
  let pool = PUZZLES.map((_, i) => i).filter(i => !used.has(i));
  if (!pool.length) { used.clear(); pool = PUZZLES.map((_, i) => i); }
  const idx = pool[Math.floor(Math.random() * pool.length)]; used.add(idx);
  return { p: PUZZLES[idx], given: 0, rows: [], buzz: null, solved: false, used, scores };
}
const gzView = (g, fresh) => ({ type: 'gzsync', q: g.p.q, tot: g.p.pts.length, rows: g.rows,
  buzz: g.buzz ? { id: g.buzz.id, n: g.buzz.n, ms: Math.max(0, g.buzz.end - Date.now()) } : null,
  solved: g.solved, scores: g.scores, fresh: fresh ? 1 : 0 });
function gzRelease(room, id) {
  const g = gzs.get(room), set = rooms.get(room);
  if (!g || !g.buzz || g.buzz.id !== id) return;
  clearTimeout(g.buzz.timer); g.buzz = null;
  if (g.rows.length && g.rows[g.rows.length - 1].st === 'typing') g.rows.pop();
  if (set) for (const c of set) if (c.readyState === 1) c.send(JSON.stringify({ type: 'gzr' }));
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
      } else if (d.gz) {                       // 海龜湯
        const g = gzs.get(room), a = d.gz.a;
        if (a === 'buzz') {
          if (g.solved || g.buzz) return;
          const timer = setTimeout(() => gzRelease(room, ws.id), 20000);
          g.buzz = { id: ws.id, n: ws.name, end: now + 20000, timer };
          g.rows.push({ n: ws.name, a: '', st: 'typing', h: '' });
          send(() => ({ type: 'gzb', id: ws.id, n: ws.name, ms: 20000 }));
        } else if (a === 'ans') {
          if (!g.buzz || g.buzz.id !== ws.id || typeof d.gz.t !== 'string') return;
          const text = d.gz.t.trim().slice(0, 120); if (!text) return;
          clearTimeout(g.buzz.timer); g.buzz = null;
          const nt = normA(text), tot = g.p.pts.length;
          const hit = g.p.pts.filter(grp => grp.some(k => nt.includes(normA(k)))).length;
          const row = g.rows[g.rows.length - 1]; row.a = text;
          if (hit === tot) {                       // 全部關鍵點都猜到：答對，劃一槓
            row.st = 'ok'; g.solved = true;
            g.scores[ws.name] = (g.scores[ws.name] || 0) + 1;
            g.rows.push({ n: '湯底', a: g.p.truth, st: 'reveal', h: '' });
            send(() => ({ type: 'gzo', a: text, truth: g.p.truth, scores: g.scores }));
          } else {                                 // 還沒猜全：叉叉，並給下一個提示
            row.st = 'wrong'; row.hit = hit; row.tot = tot;
            row.h = g.given < g.p.hints.length ? g.p.hints[g.given++] : '';
            send(() => ({ type: 'gzw', a: text, h: row.h, hit, tot }));
          }
        } else if (a === 'reveal') {               // 放棄，公布湯底（不計分）
          if (g.solved || g.buzz) return;
          g.solved = true; g.rows.push({ n: '湯底', a: g.p.truth, st: 'reveal', h: '' });
          send(() => ({ type: 'gzv', truth: g.p.truth }));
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
