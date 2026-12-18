'use strict';
// 不停局更新的端到端测试：起一个「旧」服务器打几手牌，再起一个「新」服务器接手，
// 检查座位、筹码、记账、历史、聊天都原样过来，并且牌局能继续。运行：node test/handoff.js
const { spawn } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const WebSocket = require('ws');

const OLD = 3101, NEW = 3102, KEY = 'test-key-' + crypto.randomBytes(4).toString('hex'), ROOM = 'handoff1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = [];
function boot(port, extra) {
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: Object.assign({}, process.env, { PORT: port, HANDOFF_KEY: KEY }, extra), stdio: ['ignore', 'pipe', 'inherit'] });
  p.out = '';
  p.stdout.on('data', d => { p.out += d; });
  procs.push(p);
  return p;
}
const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); } throw new Error('等待超时：' + what); };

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
    if (h.toAct === me && key !== last) { last = key; const p = h.players.find(q => q.seat === me); setTimeout(() => ws.send(JSON.stringify({ t: 'act', a: h.currentBet > p.bet ? 'call' : 'check' })), 150); }
  });
  pl.send = m => ws.send(JSON.stringify(m));
  return pl;
}
const core = s => ({ seats: s.seats.map(x => x && [x.name, x.stack, x.owner]), ledger: s.ledger.map(l => [l.name, l.buyIn, l.buyOut, l.stack, l.net]).sort(), handNo: s.handNo, button: s.button, hist: s.history.map(r => [r.handId, r.pot, r.serverSeed]), config: s.config, running: s.running });

(async () => {
  const oldP = boot(OLD);
  await waitFor(() => oldP.out.includes('已启动'), 5000, '旧服务器启动');
  const toks = [0, 1, 2].map(() => crypto.randomBytes(16).toString('hex'));
  const A = player(OLD, toks[0], '甲');
  await waitFor(() => A.state, 3000, '甲进房');
  A.send({ t: 'config', sb: 5, bb: 10, buyin: 1000, actSecs: 30, approve: false, runTwice: 'no' });
  const B = player(OLD, toks[1], '乙'), C = player(OLD, toks[2], '丙');
  await waitFor(() => B.state && C.state, 3000, '乙丙进房');
  A.send({ t: 'sit', seat: 0, amount: 1000 }); B.send({ t: 'sit', seat: 3, amount: 800 }); C.send({ t: 'sit', seat: 7, amount: 600 });
  await waitFor(() => A.state.seats.filter(Boolean).length === 3, 3000, '三人入座');
  A.send({ t: 'chat', text: '更新前说的话' });
  A.send({ t: 'start' });
  // 打完第 1 手，等第 2 手打到一半再启动新服务器
  await waitFor(() => A.state.handNo === 2 && A.state.hand && ['preflop', 'flop'].includes(A.state.hand.phase), 40000, '第 2 手进行中');
  assert.strictEqual((await fetch(`http://localhost:${OLD}/api/handoff?step=take&force=1`, { headers: { 'x-handoff-key': 'wrong' } })).status, 404, '密钥不对必须拒绝');
  assert.ok(!A.state.updating);
  console.log('✓ 旧服务器打到第 2 手中途，密钥错误的请求被拒绝');

  const newP = boot(NEW, { HANDOFF_URL: 'http://localhost:' + OLD });
  await waitFor(() => A.state.updating, 5000, '旧服务器进入更新状态');
  assert.ok(A.state.hand.phase !== 'done' || A.state.handNo === 2, '当前这手应当继续打完');
  await waitFor(() => newP.out.includes('已接手 1 个房间'), 60000, '新服务器接手');
  await waitFor(() => A.state.frozen, 3000, '旧服务器冻结');
  const before = core(A.state);
  assert.strictEqual(before.handNo, 2, '更新期间不应该开新的一手');
  assert.strictEqual(before.hist.length, 2, '第 2 手应当正常打完并记入历史');
  A.send({ t: 'chat', text: '冻结后发的' });
  await waitFor(() => A.errors.length, 3000, '冻结后操作被拒绝');
  const b1 = await (await fetch(`http://localhost:${OLD}/api/boot`)).text(), b2 = await (await fetch(`http://localhost:${NEW}/api/boot`)).text();
  assert.notStrictEqual(b1, b2);
  console.log('✓ 这手打完后旧服务器冻结，新服务器接手');

  // 用同样的令牌连到新服务器：一切原样
  const A2 = player(NEW, toks[0], '甲'), B2 = player(NEW, toks[1], '乙'), C2 = player(NEW, toks[2], '丙');
  await waitFor(() => A2.state && B2.state && C2.state, 3000, '重连');
  assert.deepStrictEqual(core(A2.state), before);
  assert.deepStrictEqual([A2.state.you.seat, B2.state.you.seat, C2.state.you.seat], [0, 3, 7]);
  assert.ok(A2.state.you.owner, '房主身份保留');
  const full = await (await fetch(`http://localhost:${NEW}/api/logjson/${ROOM}`)).json();
  assert.ok(full.some(e => e.kind === 'chat' && e.text.includes('更新前说的话')), '聊天记录保留');
  assert.ok(!full.some(e => e.text.includes('冻结后发的')));
  assert.strictEqual(new Set(full.map(e => e.id)).size, full.length, '记录编号不重复');
  assert.strictEqual(A2.state.history[0].cards[0].length, 2, '历史里自己的底牌还在');
  console.log('✓ 重连后座位、筹码、记账、历史、聊天、房主全部一致');

  // 牌局自动继续，并且新的一手可验证
  await waitFor(() => A2.state.handNo === 3 && A2.state.hand && A2.state.hand.phase === 'done', 45000, '第 3 手在新服务器上打完');
  const Fair = require('../public/fair.js');
  const r = A2.state.history[0];
  assert.ok(Fair.verify(r).commitmentOk);
  const sum = s => s.seats.filter(Boolean).reduce((a, x) => a + x.stack, 0);
  assert.strictEqual(sum(A2.state), 2400, '筹码总数不变');
  console.log('✓ 新服务器上自动开出第 3 手并打完，筹码守恒，发牌可验证');
  console.log('全部通过');
})().catch(e => { console.error('✗', e.message); process.exitCode = 1; }).finally(() => { procs.forEach(p => p.kill()); setTimeout(() => process.exit(), 200); });
