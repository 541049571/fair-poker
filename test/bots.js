'use strict';
// 一个人试玩用的机器人：node test/bots.js <房间号> [数量] [服务器地址]
// 机器人只会过牌 / 跟注，偶尔弃牌。
const WebSocket = require('ws');
const crypto = require('crypto');
const [room, count = '2', base = 'ws://localhost:3000'] = process.argv.slice(2);
if (!room) { console.error('用法: node test/bots.js <房间号> [数量] [ws://地址]'); process.exit(1); }

for (let i = 0; i < Number(count); i++) {
  const ws = new WebSocket(base + '/ws');
  const seeded = new Set();
  let lastAct = '';
  ws.on('open', () => ws.send(JSON.stringify({ t: 'join', room, token: crypto.randomBytes(16).toString('hex'), name: '机器人' + (i + 1) })));
  ws.on('message', raw => {
    const s = JSON.parse(raw);
    if (s.t !== 'state') return;
    const me = s.you.seat;
    if (me < 0) {
      if (s.you.pending) return;
      const free = s.seats.map((x, k) => (x ? -1 : k)).filter(k => k >= 0);
      if (free.length) ws.send(JSON.stringify({ t: 'sit', seat: free[(i * 3 + 2) % free.length] }));
      return;
    }
    const h = s.hand;
    if (s.seats[me].stack === 0 && (!h || h.phase === 'done')) ws.send(JSON.stringify({ t: 'rebuy' }));
    if (!h) return;
    if (h.phase === 'seeding' && h.fair.order.includes(me) && !seeded.has(h.id)) {
      seeded.add(h.id);
      ws.send(JSON.stringify({ t: 'seed', seed: crypto.randomBytes(16).toString('hex') }));
    }
    const key = h.id + h.phase + h.currentBet;
    if (h.toAct === me && key !== lastAct) {
      lastAct = key;
      const p = h.players.find(q => q.seat === me);
      const toCall = h.currentBet - p.bet;
      const a = toCall === 0 ? 'check' : (toCall > s.config.bb * 8 && Math.random() < 0.5 ? 'fold' : 'call');
      setTimeout(() => ws.send(JSON.stringify({ t: 'act', a })), 900);
    }
  });
}
