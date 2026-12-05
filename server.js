'use strict';
// HTTP + WebSocket 服务器。静态文件、源码公开页、房间管理。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Table } = require('./lib/game');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const ROOM_RE = /^[a-z0-9]{4,24}$/;
const TOKEN_RE = /^[a-f0-9]{32}$/;
const MAX_ROOMS = 500;

// 对外公开的源码文件（/source 页面）
const SOURCES = [
  ['public/fair.js', '发牌算法：承诺、种子合并、洗牌、发牌规则（服务器与浏览器共用）'],
  ['lib/game.js', '牌局引擎：何时生成种子、何时公布、下注与结算'],
  ['lib/hand.js', '牌型大小比较'],
  ['server.js', '服务器：房间与网络连接'],
  ['public/client.js', '浏览器端：提交种子、自动验证每一手牌'],
  ['public/verify.html', '独立验证工具'],
  ['test/test.js', '自动化测试']
];
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const STATIC = new Set(fs.readdirSync(PUB));

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(body);
}

function sourcePage() {
  const rows = SOURCES.map(([f, d]) => `<li><a href="/source/${f}">${f}</a><span>${d}</span></li>`).join('');
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>发牌代码</title><link rel="stylesheet" href="/style.css"><body class="doc">
<h1>发牌代码与公证协议</h1>
<p>下面是这台服务器正在运行的全部代码，点击即可查看原文。</p>
<ul class="files">${rows}</ul>
<h2>每一手牌怎么保证公平</h2>
<ol>
<li><b>先承诺。</b>服务器生成随机的 <code>serverSeed</code>，立刻公布它的哈希 <code>commitment = SHA256(serverSeed)</code>。公布后服务器就无法再换种子。</li>
<li><b>玩家出种子。</b>每位玩家的浏览器看到承诺后，各自生成一个 <code>clientSeed</code> 提交（也可以自己手填）。发牌前服务器公布全部玩家种子，你的浏览器会检查自己的种子是否被原样采用。</li>
<li><b>合并并洗牌。</b>最终种子 = <code>HMAC-SHA256(serverSeed, "手牌ID|座位:种子,…")</code>，用它驱动确定性的 Fisher–Yates 洗牌。服务器不知道玩家种子就已承诺，玩家不知道 serverSeed 就已出种子，谁都无法单独决定牌序。</li>
<li><b>事后公开。</b>这手牌结束，服务器公布 <code>serverSeed</code>。你的浏览器自动重算整副牌，核对承诺、你的底牌、公共牌和摊牌的牌；任何人也可以把数据贴到<a href="/verify.html">验证工具</a>里自己算。</li>
</ol>
<h2>这套机制不能保证什么</h2>
<ul>
<li>服务器在牌局进行中知道整副牌。它证明的是“牌序没有被操纵”，不能证明“运营者没有偷看”。要防偷看，请让你们信任的人来部署，或者自己部署。</li>
<li>每手结束后整副牌可被重算，所以弃掉的牌事后也能被推算出来。</li>
<li>你无需相信这个页面展示的代码就是服务器实际运行的代码：只要你的浏览器（或你自己的脚本）验证通过，牌序就一定是按公开算法、由双方种子共同决定的。</li>
</ul>
<p><a href="/">← 返回</a></p></body></html>`;
}

const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, 'text/plain', 'bad request'); }
  if (req.method !== 'GET') return send(res, 405, 'text/plain', 'method not allowed');
  if (p === '/' || /^\/r\/[a-z0-9]{4,24}$/.test(p)) return send(res, 200, 'text/html', fs.readFileSync(path.join(PUB, 'index.html')));
  if (p.startsWith('/api/logjson/')) {
    const room = rooms.get(p.slice(13));
    if (!room) return send(res, 404, 'text/plain', 'not found');
    return send(res, 200, 'application/json', JSON.stringify(room.table.log));
  }
  if (p.startsWith('/api/log/')) {
    const room = rooms.get(p.slice(9));
    if (!room) return send(res, 404, 'text/plain', 'not found');
    return send(res, 200, 'text/plain', room.table.logText());
  }
  if (p === '/source') return send(res, 200, 'text/html', sourcePage());
  if (p.startsWith('/source/')) {
    const f = p.slice(8);
    if (!SOURCES.some(([name]) => name === f)) return send(res, 404, 'text/plain', 'not found');
    return send(res, 200, 'text/plain', fs.readFileSync(path.join(ROOT, f)));
  }
  const name = p.slice(1);
  if (STATIC.has(name)) return send(res, 200, MIME[path.extname(name)] || 'application/octet-stream', fs.readFileSync(path.join(PUB, name)));
  send(res, 404, 'text/plain', 'not found');
});

// ---------- 房间 ----------
const rooms = new Map(); // id -> { table, sockets: Set<ws>, lastActive }

function getRoom(id) {
  let room = rooms.get(id);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) return null;
    room = { sockets: new Set(), lastActive: Date.now() };
    room.table = new Table(id, () => broadcast(room));
    room.table.isOnline = pid => { for (const ws of room.sockets) if (ws.pid === pid) return true; return false; };
    rooms.set(id, room);
  }
  return room;
}

function broadcast(room) {
  room.lastActive = Date.now();
  for (const ws of room.sockets) {
    if (ws.readyState === 1) ws.send(JSON.stringify(room.table.view(ws.pid)));
  }
}

setInterval(() => { // 回收 6 小时无人的房间
  for (const [id, room] of rooms) {
    if (!room.sockets.size && Date.now() - room.lastActive > 6 * 3600e3) { room.table.destroy(); rooms.delete(id); }
  }
}, 600e3).unref();

const cleanName = n => String(n || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 16) || '玩家';

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
wss.on('connection', ws => {
  let room = null;
  let windowStart = 0, inWindow = 0;
  ws.on('message', raw => {
    // 频率限制：每个连接每秒最多处理 20 条消息，超出的直接丢弃
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; inWindow = 0; }
    if (++inWindow > 20) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    let err;
    if (m.t === 'join') {
      if (room || !ROOM_RE.test(m.room) || !TOKEN_RE.test(m.token)) return;
      room = getRoom(m.room);
      if (!room) return ws.send(JSON.stringify({ t: 'error', msg: '服务器房间已满' }));
      // 令牌只存在玩家自己的浏览器里；对外只用它的哈希当身份
      ws.pid = crypto.createHash('sha256').update(m.token).digest('hex').slice(0, 16);
      ws.name = cleanName(m.name);
      room.sockets.add(ws);
      room.table.join(ws.pid);
      return broadcast(room);
    }
    if (!room) return;
    const t = room.table;
    if (m.t === 'sit') { if (m.name) ws.name = cleanName(m.name); err = t.requestSeat(ws.pid, ws.name, m.seat, m.amount); }
    else if (m.t === 'stand') err = t.stand(ws.pid);
    else if (m.t === 'start') err = t.start(ws.pid);
    else if (m.t === 'pause') err = t.pause(ws.pid);
    else if (m.t === 'rebuy') err = t.rebuy(ws.pid, m.amount);
    else if (m.t === 'away') err = t.away(ws.pid, m.on);
    else if (m.t === 'show') err = t.show(ws.pid);
    else if (m.t === 'rabbit') err = t.rabbit(ws.pid);
    else if (m.t === 'chat') {
      const i = t.seatOf(ws.pid);
      err = t.chat(i >= 0 ? t.seats[i].name : ws.name + '(旁观)', m.text);
    }
    else if (m.t === 'setStack') err = t.setStack(ws.pid, m.seat, m.stack);
    else if (m.t === 'pre') err = t.setPre(ws.pid, m.v);
    else if (m.t === 'extend') err = t.extend(ws.pid);
    else if (m.t === 'rit') err = t.voteTwice(ws.pid, !!m.yes);
    else if (m.t === 'kick') err = t.kick(ws.pid, m.seat);
    else if (m.t === 'approve') err = t.approve(ws.pid, String(m.id), !!m.ok);
    else if (m.t === 'cancelReq') err = t.cancelRequest(ws.pid);
    else if (m.t === 'transfer') err = t.transferOwner(ws.pid, m.seat);
    else if (m.t === 'config') err = t.setConfig(ws.pid, m);
    else if (m.t === 'seed') err = t.submitSeed(ws.pid, m.seed);
    else if (m.t === 'act') err = t.act(ws.pid, m.a, m.amount);
    if (err) ws.send(JSON.stringify({ t: 'error', msg: err }));
  });
  ws.on('close', () => { if (room) { room.sockets.delete(ws); broadcast(room); } });
  ws.on('error', () => {});
});

server.listen(PORT, () => console.log('fair-poker 已启动: http://localhost:' + PORT));
