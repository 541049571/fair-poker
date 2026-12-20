'use strict';
// HTTP + WebSocket 服务器。静态文件、源码公开页、房间管理。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { Table } = require('./lib/game');
const store = require('./lib/store');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const ROOM_RE = /^[a-z0-9]{4,24}$/;
const TOKEN_RE = /^[a-f0-9]{32}$/;
const MAX_ROOMS = 500;
// 不停局更新：新版本启动时用这个密钥向旧版本要存档。没配密钥就不启用
const HANDOFF_KEY = process.env.HANDOFF_KEY || '';
const HANDOFF_URL = (process.env.HANDOFF_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const BOOT = crypto.randomBytes(6).toString('hex'); // 这个进程的编号，客户端用它判断服务器是否已经换成新的

// 对外公开的源码文件（/source 页面）
const SOURCES = [
  ['public/fair.js', '发牌算法：承诺、种子合并、洗牌、发牌规则（服务器与浏览器共用）'],
  ['lib/game.js', '牌局引擎：何时生成种子、何时公布、下注与结算'],
  ['lib/hand.js', '牌型大小比较'],
  ['server.js', '服务器：房间与网络连接'],
  ['lib/store.js', '房间存档：写到数据库，重启后读回'],
  ['public/client.js', '浏览器端：提交种子、自动验证每一手牌'],
  ['public/verify.html', '独立验证工具'],
  ['test/test.js', '自动化测试']
];
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const STATIC = new Set(fs.readdirSync(PUB));

function send(res, code, type, body) {
  const h = { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  // 省流量：浏览器支持就压缩后再发（文本能压到原来的三分之一左右）
  if (Buffer.byteLength(body) > 1024 && /\bgzip\b/.test(String(res.req.headers['accept-encoding'] || ''))) {
    body = zlib.gzipSync(body);
    h['Content-Encoding'] = 'gzip';
  }
  res.writeHead(code, h);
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
  if (p === '/api/boot') return send(res, 200, 'text/plain', BOOT);
  if (p === '/api/handoff') return handoff(req, res);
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

function getRoom(id, saved, note) {
  let room = rooms.get(id);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) return null;
    room = { sockets: new Set(), lastActive: Date.now(), savedLog: 0, savedState: '' };
    room.table = saved ? Table.restore(saved, () => broadcast(room), note) : new Table(id, () => broadcast(room));
    room.table.draining = handing !== 'no';
    room.table.frozen = handing === 'frozen';
    room.table.isOnline = pid => { for (const ws of room.sockets) if (ws.pid === pid) return true; return false; };
    rooms.set(id, room);
  }
  return room;
}

function broadcast(room) {
  room.lastActive = Date.now();
  markDirty(room);
  for (const ws of room.sockets) {
    if (ws.readyState === 1) ws.send(JSON.stringify(slim(ws, Object.assign(room.table.view(ws.pid), { boot: BOOT, frozen: room.table.frozen }))));
  }
}

// 省流量：文字记录和历史牌局占了一条消息的绝大部分，却很少变化。
// 每个连接只在第一次收到全部，之后记录只发新增的几条，历史没变就不带。浏览器端按同样的约定合并。
function slim(ws, v) {
  const sent = ws.logSent || 0;
  if (v.log.length) ws.logSent = Math.max(sent, v.log[v.log.length - 1].id);
  v.log = v.log.filter(e => e.id > sent);
  const hist = JSON.stringify(v.history);
  if (hist === ws.histSent) delete v.history; else ws.histSent = hist;
  return v;
}

setInterval(() => { // 回收 6 小时无人的房间
  for (const [id, room] of rooms) {
    if (!room.sockets.size && Date.now() - room.lastActive > 6 * 3600e3) { room.table.destroy(); rooms.delete(id); }
  }
}, 600e3).unref();

// ---------- 存档到数据库：休眠、重启、更新都不丢 ----------
// 牌桌一有变化就记为待存：两手之间 2 秒后写入，一手进行中最多 15 秒写一次。
// 存的永远是「两手之间」的状态；写入时有一手没打完的话，恢复后这手作废、筹码退回这手开始前。
function markDirty(room) {
  if (!store.enabled || room.saveTimer || room.lost) return;
  room.saveTimer = setTimeout(() => { room.saveTimer = null; flush(room); }, room.table.inHand() ? 15000 : 2000);
  room.saveTimer.unref();
}
async function flush(room) {
  const t = room.table;
  if (!store.enabled || room.lost || t.frozen || room.saving) return;
  if (!t.ledger.size && !t.log.length) return; // 没人坐过也没人说过话的空房间不存
  room.saving = true;
  try {
    const own = await store.owner(t.id);
    if (own && own !== BOOT && room.claimed) { // 新版本的服务器已经把这个房间接走了：这边停手，让大家连到新的去
      room.lost = true;
      t.freeze();
      return;
    }
    const d = t.snapshot();
    const lines = t.log.filter(e => e.id > room.savedLog);
    delete d.log; delete d.logSeq; // 文字记录单独存
    const state = JSON.stringify(d);
    if (state === room.savedState && !lines.length && room.claimed) return;
    await store.save(t.id, BOOT, state === room.savedState ? null : state, lines);
    room.claimed = true;
    room.savedState = state;
    if (lines.length) room.savedLog = lines[lines.length - 1].id;
  } catch (e) {
    console.log('存档失败（' + t.id + '）：' + e.message);
    setTimeout(() => markDirty(room), 8000).unref(); // 过一会儿再试
  } finally { room.saving = false; }
}
// 有人进一个内存里没有的房间：先看数据库里有没有存档
const loading = new Map(); // 房间号 -> 正在读存档的 Promise
function openRoom(id) {
  if (rooms.has(id) || !store.enabled) return Promise.resolve(getRoom(id));
  if (!loading.has(id)) {
    loading.set(id, (async () => {
      let d = null;
      try { d = await store.load(id, BOOT); } catch (e) { console.log('读存档失败（' + id + '）：' + e.message); }
      loading.delete(id);
      if (rooms.has(id) || !d) return getRoom(id);
      const voided = d.voided, last = d.log.length ? d.log[d.log.length - 1].id : 0;
      d.logSeq = last;
      if (Date.now() - d.savedAt > 3 * 60e3) d.running = false; // 隔了很久才回来（休眠过）：不自动发牌，等房主点开始
      const room = getRoom(id, d, voided ? `服务器重启过，第 ${d.handNo} 手作废，筹码已退回，记录都还在` : '服务器重启过，记录都还在');
      if (room) { room.savedLog = last; room.claimed = true; room.table.resumeAfter(15000); markDirty(room); }
      return room;
    })());
  }
  return loading.get(id);
}

// ---------- 不停局更新：旧进程交出存档 ----------
// begin：所有牌桌打完当前这手后不再开新的；take：冻结并交出全部存档。
// 新进程如果没能接手（更新失败），旧进程几分钟后自动恢复正常。
let handing = 'no', handTimer = null; // 'no' | 'draining' | 'frozen'
function handBack(ms) {
  clearTimeout(handTimer);
  handTimer = setTimeout(() => { handing = 'no'; for (const r of rooms.values()) r.table.undrain(); }, ms);
  handTimer.unref();
}
function handoff(req, res) {
  const key = String(req.headers['x-handoff-key'] || '');
  const a = crypto.createHash('sha256').update(key).digest(), b = crypto.createHash('sha256').update(HANDOFF_KEY).digest();
  if (!HANDOFF_KEY || !crypto.timingSafeEqual(a, b)) return send(res, 404, 'text/plain', 'not found');
  const q = new URL(req.url, 'http://x').searchParams;
  const idle = () => [...rooms.values()].every(r => !r.table.inHand());
  if (q.get('step') === 'begin') {
    if (handing === 'no') { handing = 'draining'; for (const r of rooms.values()) r.table.drain(); }
    if (handing === 'draining') handBack(12 * 60e3);
    return send(res, 200, 'application/json', JSON.stringify({ idle: idle(), rooms: rooms.size }));
  }
  if (q.get('step') === 'take') {
    if (!idle() && q.get('force') !== '1') return send(res, 409, 'text/plain', 'busy');
    const data = [...rooms.values()].map(r => Object.assign(r.table.snapshot(), { savedLog: r.savedLog }));
    handing = 'frozen';
    for (const r of rooms.values()) r.table.freeze();
    handBack(4 * 60e3);
    return send(res, 200, 'application/json', JSON.stringify({ rooms: data }));
  }
  send(res, 400, 'text/plain', 'bad step');
}

// ---------- 不停局更新：新进程启动时接手 ----------
async function takeOver() {
  if (!HANDOFF_KEY || !HANDOFF_URL) return;
  const call = async (qs, ms) => {
    const r = await fetch(HANDOFF_URL + '/api/handoff?' + qs, { headers: { 'x-handoff-key': HANDOFF_KEY }, signal: AbortSignal.timeout(ms) });
    return r;
  };
  try {
    let r = await call('step=begin', 6000);
    if (!r.ok) return console.log('没有可接手的旧进程（' + r.status + '），全新启动');
    let st = await r.json();
    const until = Date.now() + 8 * 60e3; // 最多等 8 分钟让正在打的那手结束
    while (!st.idle && Date.now() < until) {
      await new Promise(f => setTimeout(f, 1500));
      st = await (await call('step=begin', 6000)).json();
    }
    r = await call('step=take' + (st.idle ? '' : '&force=1'), 20000);
    if (r.status === 409) r = await call('step=take&force=1', 20000); // 刚好又开了一手
    if (!r.ok) return console.log('接手失败（' + r.status + '），全新启动');
    const data = await r.json();
    for (const d of data.rooms) {
      const room = getRoom(d.id, d);
      if (!room) continue;
      room.savedLog = d.savedLog || 0; // 旧进程已经存过的文字记录不再重复写
      room.table.resumeAfter(10000);
      markDirty(room);
    }
    console.log('已接手 ' + data.rooms.length + ' 个房间');
  } catch (e) { console.log('没有可接手的旧进程（' + e.message + '），全新启动'); }
}

const cleanName = n => String(n || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 16) || '玩家';

const wss = new WebSocketServer({
  server, path: '/ws', maxPayload: 4096,
  // 超过 1 KB 的消息压缩后再发；每条消息单独压缩，不为每个连接常驻压缩用的内存
  perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true }
});
wss.on('connection', ws => {
  let room = null, joining = false;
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
      if (room || joining || !ROOM_RE.test(m.room) || !TOKEN_RE.test(m.token)) return;
      joining = true;
      return openRoom(m.room).then(r => { // 内存里没有这个房间时会先去读存档
        if (ws.readyState !== 1) return;
        if (!r) return ws.send(JSON.stringify({ t: 'error', msg: '服务器房间已满' }));
        room = r;
        // 令牌只存在玩家自己的浏览器里；对外只用它的哈希当身份
        ws.pid = crypto.createHash('sha256').update(m.token).digest('hex').slice(0, 16);
        ws.name = cleanName(m.name);
        room.sockets.add(ws);
        room.table.join(ws.pid);
        broadcast(room);
      });
    }
    if (!room) return;
    const t = room.table;
    if (t.frozen) return ws.send(JSON.stringify({ t: 'error', msg: '服务器正在更新，马上恢复，记录都会保留' }));
    if (m.t === 'sit') { if (m.name) ws.name = cleanName(m.name); err = t.requestSeat(ws.pid, ws.name, m.seat, m.amount); }
    else if (m.t === 'stand') err = t.stand(ws.pid);
    else if (m.t === 'start') err = t.start(ws.pid);
    else if (m.t === 'pause') err = t.pause(ws.pid);
    else if (m.t === 'rebuy') err = t.rebuy(ws.pid, m.amount);
    else if (m.t === 'away') err = t.away(ws.pid, m.on);
    else if (m.t === 'show') err = t.show(ws.pid, m.i);
    else if (m.t === 'rabbit') err = t.rabbit(ws.pid);
    else if (m.t === 'chat') {
      const i = t.seatOf(ws.pid);
      err = t.chat(i >= 0 ? t.seats[i].name : ws.name + '(旁观)', m.text);
    }
    else if (m.t === 'setStack') err = t.setStack(ws.pid, m.seat, m.stack);
    else if (m.t === 'adjStack') err = t.adjustStack(ws.pid, m.seat, m.delta);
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

// 被要求退出（休眠、更新）时把还没写的存档写完再走
process.on('SIGTERM', () => {
  setTimeout(() => process.exit(0), 6000).unref();
  Promise.all([...rooms.values()].map(r => flush(r))).then(() => process.exit(0));
});
takeOver().then(() => server.listen(PORT, () => console.log('fair-poker 已启动: http://localhost:' + PORT)));
