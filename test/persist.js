'use strict';
// 数据库存档的端到端测试：用一个本地的假 Upstash，检查服务器崩溃、休眠、更新后房间都能读回来。
// 运行：node test/persist.js
const { spawn } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const DB = 3190, P1 = 3111, P2 = 3112, P3 = 3113, P4 = 3114, TOKEN = 'fake-' + crypto.randomBytes(4).toString('hex'), ROOM = 'persist1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- 假 Upstash：只实现用到的几条命令 ----------
const db = new Map();
let writes = 0, down = false;
function run([cmd, key, ...a]) {
  if (cmd === 'GET') return db.has(key) ? db.get(key) : null;
  if (cmd === 'SET') { writes++; db.set(key, a[0]); return 'OK'; }
  if (cmd === 'RPUSH') { writes++; const l = db.get(key) || []; l.push(...a); db.set(key, l); return l.length; }
  if (cmd === 'LRANGE') return (db.get(key) || []).slice();
  if (cmd === 'EXPIRE') return 1;
  throw new Error('unknown command ' + cmd);
}
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    if (down) { res.writeHead(503); return res.end('down'); }
    if (req.headers.authorization !== 'Bearer ' + TOKEN) { res.writeHead(401); return res.end('{"error":"unauthorized"}'); }
    if (req.method !== 'POST' || req.url !== '/pipeline') { res.writeHead(404); return res.end(); }
    const out = JSON.parse(body).map(c => { try { return { result: run(c) }; } catch (e) { return { error: e.message }; } });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

const procs = [];
function boot(port) {
  const env = Object.assign({}, process.env, { PORT: port, UPSTASH_REDIS_REST_URL: 'http://localhost:' + DB, UPSTASH_REDIS_REST_TOKEN: TOKEN });
  delete env.HANDOFF_KEY;
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  p.out = '';
  p.stdout.on('data', d => { p.out += d; });
  procs.push(p);
  return p;
}
const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); } throw new Error('等待超时：' + what); };
const gone = p => new Promise(r => (p.exitCode !== null || p.signalCode ? r() : p.once('exit', r)));

// 一个会自动交种子、过牌/跟注的玩家
function player(port, token, name) {
  const pl = { token, name, state: null, errors: [], closed: false };
  const ws = pl.ws = new WebSocket('ws://localhost:' + port + '/ws');
  const seeded = new Set(); let last = '';
  ws.on('open', () => ws.send(JSON.stringify({ t: 'join', room: ROOM, token, name })));
  ws.on('close', () => { pl.closed = true; });
  ws.on('error', () => {});
  ws.on('message', raw => {
    const s = JSON.parse(raw);
    if (s.t === 'error') return pl.errors.push(s.msg);
    // 服务器只在历史变了才重发，文字记录只发新增的，这里和浏览器一样合并
    if (!s.history) s.history = pl.state ? pl.state.history : [];
    s.log = (pl.state ? pl.state.log : []).concat(s.log);
    pl.state = s;
    const h = s.hand, me = s.you.seat;
    if (!h || me < 0 || s.frozen) return;
    if (h.phase === 'seeding' && h.fair.order.includes(me) && !seeded.has(h.id)) { seeded.add(h.id); ws.send(JSON.stringify({ t: 'seed', seed: 's' + me })); }
    if (h.phase === 'rit') ws.send(JSON.stringify({ t: 'rit', yes: false }));
    const key = h.id + h.phase + h.currentBet;
    if (h.toAct === me && key !== last) { last = key; const p = h.players.find(q => q.seat === me); setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'act', a: h.currentBet > p.bet ? 'call' : 'check' })), 150); }
  });
  pl.send = m => ws.send(JSON.stringify(m));
  return pl;
}
const core = s => ({ seats: s.seats.map(x => x && [x.name, x.stack, x.owner]), ledger: s.ledger.map(l => [l.name, l.buyIn, l.buyOut, l.stack, l.net]).sort(), button: s.button, hist: s.history.map(r => [r.handId, r.pot, r.serverSeed]), config: s.config });
const sum = s => s.seats.filter(Boolean).reduce((a, x) => a + x.stack, 0);
const logOf = async port => (await fetch(`http://localhost:${port}/api/logjson/${ROOM}`)).json();
const join3 = async (port, toks) => {
  const ps = [player(port, toks[0], '甲'), player(port, toks[1], '乙'), player(port, toks[2], '丙')];
  await waitFor(() => ps.every(p => p.state), 4000, '三人连上 ' + port);
  return ps;
};

(async () => {
  await new Promise(r => fake.listen(DB, r));
  const toks = [0, 1, 2].map(() => crypto.randomBytes(16).toString('hex'));

  // ---- 1. 正常打牌，存档写进数据库 ----
  const s1 = boot(P1);
  await waitFor(() => s1.out.includes('已启动'), 5000, '服务器 1 启动');
  const A = player(P1, toks[0], '甲');
  await waitFor(() => A.state, 3000, '甲进房');
  assert.strictEqual(writes, 0, '空房间不应该写数据库');
  A.send({ t: 'config', sb: 5, bb: 10, buyin: 1000, actSecs: 30, approve: false, runTwice: 'no' });
  const B = player(P1, toks[1], '乙'), C = player(P1, toks[2], '丙');
  await waitFor(() => B.state && C.state, 3000, '乙丙进房');
  A.send({ t: 'sit', seat: 0, amount: 1000 }); B.send({ t: 'sit', seat: 3, amount: 800 }); C.send({ t: 'sit', seat: 7, amount: 600 });
  await waitFor(() => A.state.seats.filter(Boolean).length === 3, 3000, '三人入座');
  A.send({ t: 'chat', text: '崩溃前说的话' });
  A.send({ t: 'start' });
  await waitFor(() => A.state.handNo === 2 && A.state.hand && A.state.hand.phase === 'done', 60000, '第 2 手打完');
  const after2 = core(A.state);
  await waitFor(() => A.state.handNo === 3 && A.state.hand && ['preflop', 'flop'].includes(A.state.hand.phase), 30000, '第 3 手进行中');
  assert.ok(db.has('fp:room:' + ROOM) && db.has('fp:log:' + ROOM), '存档应该已经写入');
  console.log('✓ 打牌过程中存档自动写入数据库');

  // ---- 2. 服务器直接崩掉（来不及做任何收尾），新服务器读回存档 ----
  s1.kill('SIGKILL');
  await gone(s1);
  const s2 = boot(P2);
  await waitFor(() => s2.out.includes('已启动'), 5000, '服务器 2 启动');
  let [A2, B2, C2] = await join3(P2, toks);
  assert.deepStrictEqual(core(A2.state), after2, '应当回到第 2 手打完时的状态（第 3 手作废）');
  assert.deepStrictEqual([A2.state.you.seat, B2.state.you.seat, C2.state.you.seat], [0, 3, 7]);
  assert.ok(A2.state.you.owner, '房主身份保留');
  assert.strictEqual(sum(A2.state), 2400, '筹码总数不变');
  assert.strictEqual(A2.state.history[0].cards[0].length, 2, '历史里自己的底牌还在');
  let full = await logOf(P2);
  assert.ok(full.some(e => e.kind === 'chat' && e.text.includes('崩溃前说的话')), '聊天记录保留');
  assert.ok(full.some(e => e.text.includes('服务器重启过')), '有重启提示');
  assert.strictEqual(new Set(full.map(e => e.id)).size, full.length, '记录编号不重复');
  console.log('✓ 服务器崩溃后，座位、筹码、记账、历史、聊天、房主全部读回，没打完的那手作废');

  // 刚重启不久：牌局自动继续
  await waitFor(() => A2.state.hand && A2.state.hand.phase === 'done' && A2.state.history.length === 3, 60000, '重启后自动打完一手');
  const Fair = require('../public/fair.js');
  assert.ok(Fair.verify(A2.state.history[0]).commitmentOk);
  assert.strictEqual(sum(A2.state), 2400);
  console.log('✓ 重启后牌局自动继续，筹码守恒，发牌可验证');

  // ---- 3. 数据库暂时连不上：牌局不受影响，恢复后补写 ----
  down = true;
  A2.send({ t: 'chat', text: '数据库断开时说的话' });
  await waitFor(() => s2.out.includes('存档失败'), 30000, '存档失败被记录');
  assert.ok(!A2.errors.length, '玩家不应该看到错误');
  down = false;
  await waitFor(() => (db.get('fp:log:' + ROOM) || []).some(x => x.includes('数据库断开时说的话')), 30000, '恢复后补写');
  console.log('✓ 数据库断开期间牌局照常，恢复后自动补写');

  // ---- 4. 正常关机（休眠）：收尾时把最新状态写完；隔很久再回来不自动发牌 ----
  await waitFor(() => A2.state.hand && A2.state.hand.phase === 'done', 60000, '等到两手之间');
  A2.send({ t: 'pause' });
  await waitFor(() => !A2.state.running, 3000, '暂停');
  A2.send({ t: 'start' });
  await waitFor(() => A2.state.hand && A2.state.hand.phase === 'done' && A2.state.running, 60000, '再打完一手');
  A2.send({ t: 'chat', text: '关机前最后一句' });
  await waitFor(() => A2.state.log.some(e => e.text.includes('关机前最后一句')), 3000, '聊天送达');
  const beforeSleep = core(A2.state);
  s2.kill('SIGTERM');
  await gone(s2);
  assert.ok(db.get('fp:log:' + ROOM).some(x => x.includes('关机前最后一句')), '关机时应当把没写的记录写完');
  // 假装过了 20 分钟
  const own = db.get('fp:own:' + ROOM).split(':');
  db.set('fp:own:' + ROOM, own[0] + ':' + (Date.now() - 20 * 60e3));
  const s3 = boot(P3);
  await waitFor(() => s3.out.includes('已启动'), 5000, '服务器 3 启动');
  let [A3, B3, C3] = await join3(P3, toks);
  assert.deepStrictEqual(core(A3.state), beforeSleep);
  assert.strictEqual(A3.state.running, false, '休眠后回来不应该自动发牌');
  await sleep(1500);
  assert.ok(!A3.state.hand || A3.state.hand.phase === 'done');
  console.log('✓ 休眠前写完存档；隔很久回来记录都在，等房主点开始');

  // ---- 5. 更新时新旧并存：房间被新服务器接走后，旧服务器停手 ----
  A3.send({ t: 'chat', text: '接走前' });
  await waitFor(() => (db.get('fp:log:' + ROOM) || []).some(x => x.includes('接走前')), 10000, '写入');
  const s4 = boot(P4);
  await waitFor(() => s4.out.includes('已启动'), 5000, '服务器 4 启动');
  const D = player(P4, crypto.randomBytes(16).toString('hex'), '丁');
  await waitFor(() => D.state, 4000, '丁连上新服务器');
  assert.deepStrictEqual(core(D.state).seats, beforeSleep.seats);
  const w = writes;
  A3.send({ t: 'chat', text: '接走后在旧服务器说的' });
  await waitFor(() => A3.state.frozen, 10000, '旧服务器发现房间被接走并冻结');
  await sleep(500);
  assert.ok(!db.get('fp:log:' + ROOM).some(x => x.includes('接走后在旧服务器说的')), '旧服务器不能再写存档');
  assert.ok(db.get('fp:own:' + ROOM).startsWith(await (await fetch(`http://localhost:${P4}/api/boot`)).text()), '房间归新服务器');
  void w; void B3; void C3; void B2; void C2;
  console.log('✓ 新服务器接走房间后，旧服务器冻结且不再覆盖存档');
  console.log('全部通过');
})().catch(e => { console.error('✗', e.message); process.exitCode = 1; }).finally(() => { procs.forEach(p => p.kill('SIGKILL')); fake.close(); setTimeout(() => process.exit(), 200); });
