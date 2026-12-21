'use strict';
// 运行：npm test
const assert = require('assert');
const crypto = require('crypto');
const Fair = require('../public/fair.js');
const { evaluate, compare } = require('../lib/hand');
const { Table } = require('../lib/game');

// 1. 自带的 SHA-256 / HMAC 与 Node 内置实现逐字节一致
for (let i = 0; i < 400; i++) {
  const msg = crypto.randomBytes(i), key = crypto.randomBytes((i * 7) % 150);
  assert.strictEqual(Fair.hex(Fair.sha256(msg)), crypto.createHash('sha256').update(msg).digest('hex'));
  assert.strictEqual(Fair.hex(Fair.hmac(key, msg)), crypto.createHmac('sha256', key).update(msg).digest('hex'));
}
console.log('✓ SHA-256 / HMAC 与 Node crypto 一致');

// 2. 洗牌：确定性、是 52 张牌的排列、分布均匀
const seed = Fair.combine('ab'.repeat(32), [{ seat: 0, seed: 'x' }], 'room-1');
assert.deepStrictEqual(Fair.shuffle(seed), Fair.shuffle(seed));
assert.strictEqual(new Set(Fair.shuffle(seed)).size, 52);
assert.notDeepStrictEqual(Fair.shuffle(seed), Fair.shuffle(Fair.combine('ab'.repeat(32), [{ seat: 0, seed: 'y' }], 'room-1')));
const N = 20000, first = {};
for (let i = 0; i < N; i++) {
  const d = Fair.shuffle(crypto.randomBytes(32).toString('hex'));
  first[d[0]] = (first[d[0]] || 0) + 1;
}
let chi = 0;
for (const c of Fair.newDeck()) chi += ((first[c] || 0) - N / 52) ** 2 / (N / 52);
assert.ok(chi < 100, '卡方过大: ' + chi); // 自由度 51，p=0.0001 的临界值约 96
console.log('✓ 洗牌确定、无重复，首张牌分布卡方 = ' + chi.toFixed(1) + '（自由度 51）');

// 3. 牌型比较
const ev = s => evaluate(s.split(' '));
const order = [
  'As Ks Qs Js Ts 2d 3c', // 皇家同花顺
  '5s 4s 3s 2s As Kd Kc', // A-5 同花顺
  '9s 9d 9h 9c Kd 2c 3c', // 四条
  'Ks Kd Kh 2c 2d 2h 5c', // 葫芦（两组三条）
  'As 9s 7s 4s 2s Kd Kc', // 同花
  '5s 4d 3h 2c Ad Kd Kc', // 顺子 A-5
  'Qs Qd Qh 7c 5d 3c 2s', // 三条
  'Js Jd 8h 8c 4d 4c As', // 两对（三组对子取最大两组）
  'Ts Td Ah Kc 4d 3c 2s', // 一对
  'As Qd 9h 7c 5d 3c 2s'  // 高牌
].map(ev);
for (let i = 0; i < order.length - 1; i++) assert.ok(compare(order[i], order[i + 1]) > 0, '牌型顺序错误 @' + i);
assert.deepStrictEqual(ev('Js Jd 8h 8c 4d 4c As'), [2, 11, 8, 14]);
assert.strictEqual(compare(ev('As Kd 2c 3c 4c 9h 9d'), ev('Ah Kc 2c 3c 4c 9h 9d')), 0);
console.log('✓ 牌型比较');

// 4. 随机对局：筹码守恒，且每手牌都能用公开数据重算出相同的牌
function simulate(nPlayers, hands) {
  const t = new Table('sim' + nPlayers);
  t.pace = false;
  for (let i = 0; i < nPlayers; i++) t.sit('p' + i, 'P' + i, i * (10 / nPlayers | 0));
  const total = nPlayers * t.config.buyin;
  let played = 0;
  for (let k = 0; k < hands; k++) {
    for (let i = 0; i < nPlayers; i++) t.rebuy('p' + i);
    const chips = () => t.seats.filter(Boolean).reduce((s, x) => s + x.stack, 0);
    const before = chips();
    t.startHand();
    const h = t.hand;
    const seen = {};
    for (const seat of h.order) t.submitSeed(t.seats[seat].playerId, 'seed' + k + '_' + seat);
    assert.notStrictEqual(h.phase, 'seeding');
    h.players.forEach(p => { seen[p.seat] = p.cards.slice(); });
    let guard = 0;
    while (h.phase !== 'done') {
      assert.ok(guard++ < 500, '牌局没有结束');
      if (h.phase === 'rit') { // 全下后投票是否发两次
        const voter = h.players.find(q => !q.folded && !(q.seat in h.ritVotes));
        t.voteTwice(t.seats[voter.seat].playerId, Math.random() < 0.85);
        continue;
      }
      const p = h.players.find(q => q.seat === h.toAct), s = t.seats[p.seat];
      const toCall = h.currentBet - p.bet, r = Math.random();
      let err;
      if (r < 0.15) err = t.act(s.playerId, 'fold');
      else if (r < 0.6) err = t.act(s.playerId, toCall > 0 ? 'call' : 'check');
      else {
        const maxTo = p.bet + s.stack, minTo = Math.min(h.currentBet + h.minRaise, maxTo);
        if (maxTo <= h.currentBet) err = t.act(s.playerId, toCall > 0 ? 'call' : 'check');
        else err = t.act(s.playerId, 'raise', r < 0.7 ? maxTo : minTo + Math.floor(Math.random() * (maxTo - minTo + 1)));
      }
      assert.strictEqual(err, undefined, String(err));
    }
    assert.strictEqual(chips(), before, '筹码不守恒');
    // 用公开记录验证
    const rec = t.history[0];
    const v = Fair.verify(rec);
    assert.ok(v.commitmentOk);
    rec.order.forEach((seat, i) => assert.deepStrictEqual(v.holes[i], seen[seat]));
    assert.deepStrictEqual(v.board.slice(0, rec.board.length), rec.board);
    if (rec.board2) {
      twice++;
      assert.strictEqual(rec.board2.length, 5);
      assert.strictEqual(new Set(rec.board.concat(rec.board2, ...Object.values(seen))).size, new Set(rec.board.concat(rec.board2)).size + 2 * rec.n, '发两次的牌有重复');
      const k = rec.board.filter((c, i) => c === rec.board2[i]).length;
      assert.deepStrictEqual(Fair.secondBoard(v.deck, rec.n, k), rec.board2);
    }
    // 牌局进行中的视图不泄露服务器种子和别人的底牌
    played++;
  }
  t.destroy();
  return played;
}
let n = 0;
var twice = 0;
for (const np of [2, 3, 6, 10]) n += simulate(np, 400);
console.log('✓ 随机对局 ' + n + ' 手（其中 ' + twice + ' 手全下发两次）：筹码守恒，全部可由公开数据重算');
assert.ok(twice > 20);

// 5. 进行中的视图不泄露秘密
{
  const t = new Table('leak');
  t.sit('a', 'A', 0); t.sit('b', 'B', 4);
  t.startHand();
  let v = JSON.stringify(t.view('a', () => true));
  assert.ok(!v.includes(t.hand.serverSeed), '种子阶段泄露了 serverSeed');
  t.submitSeed('a', 's1'); t.submitSeed('b', 's2');
  v = t.view('a', () => true);
  assert.ok(!JSON.stringify(v).includes(t.hand.serverSeed), '牌局中泄露了 serverSeed');
  assert.strictEqual(v.hand.players.find(p => p.seat === 4).cards, null, '泄露了对手底牌');
  assert.strictEqual(v.hand.players.find(p => p.seat === 0).cards.length, 2);
  const spectator = t.view('nobody', () => true);
  assert.ok(spectator.hand.players.every(p => p.cards === null), '旁观者看到了底牌');
  t.destroy();
}
console.log('✓ 牌局进行中不泄露 serverSeed 和他人底牌');

// 6. 看未发的公共牌：只能在结束后看，且就是这副牌里原本要发的那几张
{
  const t = new Table('rabbit');
  t.pace = false;
  t.sit('a', 'A', 0); t.sit('b', 'B', 5);
  t.startHand();
  t.submitSeed('a', 's1'); t.submitSeed('b', 's2');
  t.rabbit('a');
  assert.ok(!t.hand.rabbit, '牌局进行中不能看未发的牌');
  assert.strictEqual(t.view('a').hand.rabbit, null);
  t.act(t.seats[t.hand.toAct].playerId, 'fold');
  assert.strictEqual(t.hand.phase, 'done');
  t.rabbit('nobody');
  assert.ok(!t.hand.rabbit, '旁观者不能触发');
  t.rabbit('b');
  const v = Fair.verify(t.history[0]);
  assert.deepStrictEqual(t.view('a').hand.rabbit, v.board);
  assert.deepStrictEqual(t.history[0].rabbit, v.board);
  t.destroy();
}
console.log('✓ 看未发的公共牌');

// 7. 牌局中改设置：下一手才生效
{
  const t = new Table('cfg');
  t.pace = false;
  t.join('a');
  t.sit('a', 'A', 0); t.sit('b', 'B', 5);
  t.startHand();
  t.submitSeed('a', 's1'); t.submitSeed('b', 's2');
  assert.strictEqual(t.setConfig('a', { sb: 5, bb: 10, buyin: 1000, actSecs: 60 }), undefined);
  assert.strictEqual(t.config.actSecs, 30);
  assert.ok(t.setConfig('a', { sb: 5, bb: 10, buyin: 1000, actSecs: 5 }), '不合法的设置应当被拒绝');
  t.act(t.seats[t.hand.toAct].playerId, 'fold');
  t.startHand();
  assert.strictEqual(t.config.actSecs, 60);
  t.destroy();
}
console.log('✓ 牌局中改设置下一手生效');

// 8. 牌局中补码：这手结束后到账，记账同步，且不超过带入上限
{
  const t = new Table('addon');
  t.pace = false;
  t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 2000, actSecs: 30 });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 5, 1000);
  t.startHand();
  t.submitSeed('a', 's1'); t.submitSeed('b', 's2');
  assert.strictEqual(t.rebuy('a', 500), undefined);
  assert.ok(t.rebuy('b', 5000), '超过带入上限应当拒绝');
  assert.strictEqual(t.rebuy('b', 2000), undefined);
  const sa = t.seats[0], sb = t.seats[5];
  const inPlay = () => sa.stack + sb.stack + t.hand.players.reduce((x, p) => x + (t.hand.phase === 'done' ? 0 : p.total), 0);
  assert.strictEqual(inPlay(), 2000, '这手牌进行中筹码不能变');
  t.act(t.seats[t.hand.toAct].playerId, 'fold');
  assert.strictEqual(sb.stack, 2000, '补码后封顶到带入上限');
  assert.strictEqual(t.ledger.get('a').buyIn, 1500);
  assert.strictEqual(sa.stack + sb.stack, t.ledger.get('a').buyIn + t.ledger.get('b').buyIn, '记账与筹码一致');
  assert.ok(!sa.addOn && !sb.addOn);
  t.destroy();
}
console.log('✓ 牌局中补码下一手生效');

// 13. 全下胜率：翻牌前抽样估算、翻牌后穷举，结果合理且加起来是 100
{
  const t = new Table('eq');
  t.pace = false;
  t.sit('a', 'A', 0); t.sit('b', 'B', 5);
  t.startHand();
  const h = t.hand;
  for (const seat of h.order) t.submitSeed(t.seats[seat].playerId, 'e' + seat);
  const [x, y] = h.players;
  x.cards = ['As', 'Ah']; y.cards = ['Ks', 'Kh'];
  t._equity([]);
  assert.ok(h.equity[x.seat] > 74 && h.equity[x.seat] < 90, 'AA 对 KK 翻牌前约 82%，实际 ' + h.equity[x.seat]);
  assert.ok(Math.abs(h.equity[x.seat] + h.equity[y.seat] - 100) <= 1);
  t._equity(['Kd', '7c', '2d']); // KK 中了三条：AA 只剩两张 A 加后门
  assert.ok(h.equity[x.seat] < 15 && h.equity[y.seat] > 85);
  t._equity(['Kd', '7c', '2d', '9s']); // 转牌：AA 只有 2 张 A 能赢，44 张里的 2 张
  assert.strictEqual(h.equity[x.seat], Math.round(2 / 44 * 100));
  t._equity(['Kd', '7c', '2d', '9s', 'Ad']);
  assert.deepStrictEqual([h.equity[x.seat], h.equity[y.seat]], [100, 0]);
  x.cards = ['As', 'Kd']; y.cards = ['Ah', 'Kc'];
  t._equity(['2s', '7d', '9h', 'Jc', '3c']);
  assert.deepStrictEqual([h.equity[x.seat], h.equity[y.seat]], [50, 50], '平分各算一半');
  assert.strictEqual(t.view('a').hand.equity, null, '没全下发牌时不显示胜率');
  t.destroy();
}
console.log('✓ 全下胜率');

// 12. 延时卡：轮到自己才能用，一次启用全部剩余；没用完的退回；按手数均匀回充；时间到自动启用
{
  const t = new Table('bank');
  t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 1000, timeBank: 60, bankHands: 10 });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 5, 1000);
  const play = () => { t.startHand(); for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'k' + t.handNo + seat); };
  const fold = () => { while (t.hand.phase !== 'done') t.act(t.seats[t.hand.toAct].playerId, 'fold'); };
  play();
  const actor = () => t.seats[t.hand.toAct], other = () => t.seats[t.hand.toAct === 0 ? 5 : 0];
  assert.strictEqual(actor().bank, 60);
  assert.ok(t.extend(other().playerId), '没轮到的人不能用');
  const d0 = t.hand.deadline, who = actor();
  assert.strictEqual(t.extend(who.playerId), undefined);
  assert.ok(Math.abs(t.hand.deadline - d0 - 60000) < 50, '应当延长全部 60 秒');
  assert.strictEqual(who.bank, 0);
  assert.ok(t.view('a').hand.players.find(p => p.seat === t.hand.toAct).bankOn);
  assert.ok(t.extend(who.playerId), '同一次行动不能重复启用');
  t.hand.deadline = Date.now() + 25500; // 假装已经过了一阵：只剩 25 秒多
  fold();
  assert.strictEqual(who.bank, 25, '没用完的整秒数退回');
  who.bank = 0;
  for (let k = 0; k < 5; k++) { play(); fold(); }
  assert.strictEqual(who.bank, 30, '60 秒 10 手回满：每手回充 6 秒');
  for (let k = 0; k < 8; k++) { play(); fold(); }
  assert.strictEqual(who.bank, 60, '回充不超过上限');
  // 时间到：自动启用延时卡而不是直接超时
  play();
  const w2 = actor(), seatNo = t.hand.toAct;
  t._useBank(t.hand.players.find(p => p.seat === seatNo), 0);
  assert.strictEqual(w2.bank, 0);
  assert.strictEqual(t.hand.toAct, seatNo, '启用后仍然轮到他');
  assert.ok(!w2.sitOut);
  fold();
  assert.strictEqual(t.setConfig('a', { sb: 5, bb: 10, buyin: 1000, timeBank: 0 }), undefined);
  play();
  assert.ok(t.extend(actor().playerId), '关闭后不能用');
  t.destroy();
}
console.log('✓ 延时卡');

// 11. 提前操作「过牌」：没人下注时自动过牌；有人下注就作废，等本人决定
{
  const t = new Table('pre');
  t.pace = false;
  t.sit('a', 'A', 0); t.sit('b', 'B', 3); t.sit('c', 'C', 6);
  t.startHand();
  const h = t.hand;
  for (const seat of h.order) t.submitSeed(t.seats[seat].playerId, 'p' + seat);
  while (h.phase === 'preflop') { const p = h.players.find(q => q.seat === h.toAct); t.act(t.seats[p.seat].playerId, h.currentBet > p.bet ? 'call' : 'check'); }
  const [x, y, z] = h.players.map(p => p.seat), pid = s2 => t.seats[s2].playerId;
  assert.strictEqual(h.toAct, x);
  t.setPre(pid(y), 'check'); t.setPre(pid(z), 'check');
  t.act(pid(x), 'check');
  assert.strictEqual(h.phase, 'turn', '两人都预选了过牌，应当直接到转牌');
  t.setPre(pid(y), 'check');
  t.act(pid(x), 'raise', 20);
  assert.strictEqual(h.toAct, y, '有人下注后预选的过牌作废，轮到本人');
  assert.ok(!h.players.find(p => p.seat === y).folded && !h.players.find(p => p.seat === y).pre);
  t.destroy();
}
console.log('✓ 提前操作「过牌」');

// 10. 中途入座：下一手就发牌；只有夹在庄家和小盲之间的人多等一手（不能跳过大盲）
{
  const t = new Table('wait');
  t.pace = false;
  const play = () => { // 开一手，所有人弃牌到结束
    t.startHand();
    const h = t.hand;
    for (const seat of h.order) t.submitSeed(t.seats[seat].playerId, 'w' + t.handNo + seat);
    const info = { button: t.button, order: h.order.slice() };
    while (h.phase !== 'done') t.act(t.seats[h.toAct].playerId, 'fold');
    return info;
  };
  t.sit('a', 'A', 0); t.sit('b', 'B', 3); t.sit('c', 'C', 6);
  assert.ok(!t.seats[0].wait && !t.seats[6].wait, '开局前入座的人不用等');
  assert.strictEqual(play().button, 0);
  t.sit('d', 'D', 8); t.sit('e', 'E', 1);
  assert.ok(t.seats[8].wait && t.seats[1].wait);
  assert.ok(t.view('d').seats[8].wait);
  let r = play(); // 庄家到 3，小盲 6：8 号和 1 号都在小盲后面，这手就入局，8 号正好是大盲
  assert.strictEqual(r.button, 3);
  assert.deepStrictEqual(r.order, [6, 8, 0, 1, 3]);
  assert.ok(!t.seats[8].wait && !t.seats[1].wait);
  t.sit('f', 'F', 7); t.sit('g', 'G', 4);
  r = play(); // 庄家到 6，小盲 8：7 号夹在庄家和小盲之间要等；4 号直接入局
  assert.strictEqual(r.button, 6);
  assert.deepStrictEqual(r.order, [8, 0, 1, 3, 4, 6]);
  assert.ok(t.seats[7].wait);
  r = play(); // 庄家到 8：7 号在庄家右手边入局
  assert.strictEqual(r.button, 8);
  assert.deepStrictEqual(r.order, [0, 1, 3, 4, 6, 7, 8]);
  // 单挑时进来第三个人：只能从大盲位入局
  const v = new Table('wait3'); v.pace = false;
  v.sit('a', 'A', 0); v.sit('b', 'B', 5);
  const play2 = () => { v.startHand(); for (const seat of v.hand.order) v.submitSeed(v.seats[seat].playerId, 'y' + v.handNo + seat); const o = { button: v.button, order: v.hand.order.slice() }; while (v.hand.phase !== 'done') v.act(v.seats[v.hand.toAct].playerId, 'fold'); return o; };
  assert.strictEqual(play2().button, 0);
  v.sit('c', 'C', 7); // 下一手庄家 5、另一位 0：7 号夹在中间，等一手
  r = play2(); assert.strictEqual(r.button, 5); assert.deepStrictEqual(r.order, [0, 5]);
  r = play2(); assert.strictEqual(r.button, 0); assert.deepStrictEqual(r.order, [5, 7, 0]);
  v.destroy();
  t.destroy();
  // 只剩一个人能打时，等待的人直接入局
  const u = new Table('wait2');
  u.pace = false;
  u.sit('a', 'A', 0); u.sit('b', 'B', 3);
  u.startHand(); for (const seat of u.hand.order) u.submitSeed(u.seats[seat].playerId, 'x' + seat);
  u.act(u.seats[u.hand.toAct].playerId, 'fold');
  u.stand('b'); u.sit('c', 'C', 5);
  u.startHand();
  assert.strictEqual(u.hand.order.length, 2);
  u.destroy();
}
console.log('✓ 中途入座下一手入局，夹在庄家和小盲之间多等一手');

// 9. 摊牌：比不过前面已亮出的牌就默认盖牌；赢家一定亮牌；盖掉的牌别人看不到，自己可以再点亮
{
  let mucks = 0;
  for (let k = 0; k < 300; k++) {
    const t = new Table('muck' + k);
    t.pace = false;
    t.sit('a', 'A', 0); t.sit('b', 'B', 3); t.sit('c', 'C', 6);
    t.startHand();
    const h = t.hand;
    for (const seat of h.order) t.submitSeed(t.seats[seat].playerId, 'm' + k + seat);
    let bettor = -1;
    while (h.phase !== 'done') { // 一路过牌到河牌；一半的牌局里河牌圈最后一位下注、其他人跟注
      const p = h.players.find(q => q.seat === h.toAct), pid = t.seats[p.seat].playerId;
      if (h.phase === 'river' && k % 2 && bettor < 0 && h.players.filter(q => q.acted).length === 2) { bettor = p.seat; assert.strictEqual(t.act(pid, 'raise', 20), undefined); }
      else assert.strictEqual(t.act(pid, h.currentBet > p.bet ? 'call' : 'check'), undefined);
    }
    const res = h.result, sc = seat => evaluate(h.players.find(p => p.seat === seat).cards.concat(h.board));
    const live = h.players.map(p => p.seat);
    const first = bettor >= 0 ? bettor : live[0];
    assert.ok(res.shown[first], '第一个亮牌的人必须亮');
    for (const seat in res.won) assert.ok(res.shown[seat], '赢家必须亮牌');
    const top = Object.keys(res.shown).map(Number).reduce((b, s2) => compare(sc(s2), b) > 0 ? sc(s2) : b, sc(first));
    for (const seat of h.mucked) {
      mucks++;
      assert.ok(!res.shown[seat] && !res.names[seat]);
      assert.ok(compare(sc(seat), top) < 0, '盖牌的人不可能是最大的');
      const v = t.view(t.seats[live.find(x => x !== seat)].playerId);
      assert.ok(v.hand.result.mucked.includes(seat) && v.history[0].mucked.includes(seat), '比牌输盖牌要让别人知道');
      assert.ok(/^(过牌|跟注 \d+)$/.test(h.players.find(p => p.seat === seat).last), '盖牌的人座位上保留河牌圈的动作: ' + JSON.stringify(h.players.find(p => p.seat === seat).last));
      const other = t.seats[live.find(x => x !== seat)].playerId;
      assert.strictEqual(t.view(other).hand.players.find(p => p.seat === seat).cards, null, '盖掉的牌泄露给了别人');
      assert.strictEqual(t.view(other).history[0].cards[seat], undefined);
      assert.strictEqual(t.view(t.seats[seat].playerId).hand.players.find(p => p.seat === seat).cards.length, 2);
    }
    if (h.mucked.length) { const seat = h.mucked[0]; t.show(t.seats[seat].playerId); assert.ok(h.result.shown[seat], '盖牌后可以自己亮'); }
    t.destroy();
  }
  assert.ok(mucks > 50);
  console.log('✓ 摊牌时输的人默认盖牌（300 手里盖了 ' + mucks + ' 次）');
}
// 14. 记账：一手进行中记账页不变、净值合计始终为 0，打完才更新；中途离座也一样
{
  const t = new Table('ledger');
  t.pace = false;
  t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 1000, approve: false });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 4, 1000); t.sit('c', 'C', 7, 1000);
  const net = () => t.view('a').ledger.map(l => [l.name, l.net]).sort();
  const total = () => t.view('a').ledger.reduce((x, l) => x + l.net, 0);
  let moved = 0;
  for (let n = 0; n < 60; n++) {
    t.startHand();
    for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'L' + n + seat);
    const before = net();
    let left = false;
    for (let k = 0; t.inHand() && k < 200; k++) {
      assert.deepStrictEqual(net(), before, '一手进行中记账不应该变');
      assert.strictEqual(total(), 0);
      const h = t.hand;
      if (h.phase === 'rit') { for (const p of h.players) t.voteTwice(t.seats[p.seat].playerId, false); continue; }
      if (h.toAct < 0) break;
      const pid = t.seats[h.toAct].playerId, p = h.players.find(q => q.seat === h.toAct);
      if (n % 7 === 3 && !left && k === 2) { left = true; t.stand(pid); continue; } // 中途离座
      const r = (n * 31 + k * 17) % 10;
      if (r < 2 && p.stack > h.currentBet - p.bet) t.act(pid, 'raise', Math.min(p.bet + p.stack, h.currentBet + h.minRaise));
      else t.act(pid, h.currentBet > p.bet ? 'call' : 'check');
    }
    assert.ok(!t.inHand(), '这手应当打完');
    assert.strictEqual(total(), 0, '打完后净值合计为 0');
    if (JSON.stringify(net()) !== JSON.stringify(before)) moved++;
    for (const [pid, name, seat] of [['a', 'A', 0], ['b', 'B', 4], ['c', 'C', 7]]) { // 离座或输光的人重新坐下 / 补码
      if (t.seatOf(pid) < 0) t.sit(pid, name, seat, 1000);
      else if (t.seats[t.seatOf(pid)].stack === 0) t.rebuy(pid, 1000);
    }
    assert.strictEqual(total(), 0);
  }
  assert.ok(moved > 30, '打完一手后记账应当更新');
  t.destroy();
}
console.log('✓ 记账：一手进行中不变，净值合计始终为 0');
// 15. 房主在一手进行中改筹码：先记下，这手结束后生效，记账净值不变
{
  const t = new Table('setstack');
  t.pace = false;
  t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 5, 1000);
  t.startHand();
  for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'S' + seat);
  assert.strictEqual(t.setStack('b', 5, 5000), '只有房主可以修改筹码');
  assert.ok(!t.setStack('a', 5, 5000), '牌局中改筹码应当被接受');
  assert.strictEqual(t.view('a').seats[5].setTo, 5000);
  assert.ok(t.seats[5].stack <= 1000, '这手没打完不能动筹码');
  while (t.inHand()) t.act(t.seats[t.hand.toAct].playerId, 'fold');
  assert.strictEqual(t.seats[5].stack, 5000, '这手结束后生效');
  assert.strictEqual(t.view('a').seats[5].setTo, null);
  const led = t.view('a').ledger;
  assert.strictEqual(led.reduce((x, l) => x + l.net, 0), 0, '改筹码不影响净值合计');
  assert.ok(Math.abs(led.find(l => l.name === 'B').net) <= 10, '净值只反映这手的盲注输赢');
  assert.ok(!t.setStack('a', 0, 300)); // 两手之间立即生效
  assert.strictEqual(t.seats[0].stack, 300);
  t.destroy();
}
console.log('✓ 牌局中房主改筹码，这手结束后生效');
// 16. 房主按增减量改筹码：两手之间立即生效；牌局中先记下、可累加，这手结束后生效；不够减时减到 0
{
  const t = new Table('adj');
  t.pace = false;
  t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 5, 1000);
  assert.ok(!t.adjustStack('a', 5, 500)); assert.strictEqual(t.seats[5].stack, 1500);
  assert.ok(!t.adjustStack('a', 5, -300)); assert.strictEqual(t.seats[5].stack, 1200);
  assert.ok(t.adjustStack('a', 5, -5000), '两手之间不够减要拒绝');
  assert.ok(t.adjustStack('a', 5, 0)); assert.ok(t.adjustStack('a', 5, 1.5)); assert.ok(t.adjustStack('b', 5, 100));
  t.startHand();
  for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'J' + seat);
  const before = t.seats[5].stack;
  assert.ok(!t.adjustStack('a', 5, 2000)); assert.ok(!t.adjustStack('a', 5, -500));
  assert.strictEqual(t.view('a').seats[5].adj, 1500);
  assert.strictEqual(t.seats[5].stack, before, '这手没打完不能动筹码');
  assert.ok(!t.adjustStack('a', 0, -99999));
  while (t.inHand()) t.act(t.seats[t.hand.toAct].playerId, 'fold');
  assert.ok(Math.abs(t.seats[5].stack - (1200 + 1500)) <= 10, '这手结束后按增减量生效');
  assert.strictEqual(t.seats[0].stack, 0, '不够减就减到 0');
  assert.strictEqual(t.view('a').seats[5].adj, 0);
  assert.strictEqual(t.view('a').ledger.reduce((x, l) => x + l.net, 0), 0);
  t.destroy();
}
console.log('✓ 房主按增减量改筹码');
// 17. 有限鱿鱼：每人最多 1 个，只剩一个人没有时赔给其他每人，然后重新开始；筹码守恒
{
  const t = new Table('squid');
  t.pace = false;
  t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false, squid: true, squidAmt: 7 });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 3, 1000); t.sit('c', 'C', 6, 1000);
  const foldHand = () => {
    t.startHand();
    for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'Q' + seat);
    while (t.inHand()) t.act(t.seats[t.hand.toAct].playerId, 'fold');
    return Number(Object.keys(t.hand.result.won)[0]);
  };
  const sum = () => t.seats.filter(Boolean).reduce((x, q) => x + q.stack, 0);
  const w1 = foldHand();
  assert.deepStrictEqual(t.view('a').squid, { given: 1, total: 2, amt: 7 });
  { // 拿到鱿鱼的这一手强制亮牌：别人弃牌让他赢的，其他人也能看到他的两张底牌
    const other = ['a', 'b', 'c'].find(id => t.seatOf(id) !== w1);
    const seen = t.view(other).hand.players.find(p => p.seat === w1).cards;
    assert.deepStrictEqual(seen, t.hand.players.find(p => p.seat === w1).cards);
    assert.deepStrictEqual(t.view(other).history[0].cards[w1], seen);
    assert.ok(t.log.some(e => e.text.includes('拿到鱿鱼，亮牌')));
  }
  assert.ok(t.view('a').seats[w1].squid);
  const before = t.seats.map(q => q && q.stack);
  // 第二手：同一个人不会再拿；大盲位轮转，赢家换人，发完后结算
  t.startHand();
  for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'R' + seat);
  const start = {}; t.hand.start.forEach(st => { start[st.seat] = st.stack; });
  while (t.inHand()) t.act(t.seats[t.hand.toAct].playerId, 'fold');
  const w2 = Number(Object.keys(t.hand.result.won)[0]);
  assert.notStrictEqual(w1, w2);
  const loser = [0, 3, 6].find(i => i !== w1 && i !== w2);
  assert.ok(t.log.some(e => e.text.includes('鱿鱼发完') && e.text.includes(t.seats[loser].name)), '应当结算');
  assert.deepStrictEqual(t.view('a').squid, { given: 0, total: 0, amt: 7, rest: true }, '结算后停一手');
  assert.strictEqual(sum(), 3000);
  assert.strictEqual(t.view('a').ledger.reduce((x, l) => x + l.net, 0), 0);
  // 输家这手是小盲或庄：弃牌损失 ≤ 5，再加赔 2×7
  const lost = start[loser] - t.seats[loser].stack;
  assert.ok(lost === 14 || lost === 19, '输家赔 2 个鱿鱼：' + lost);
  // 停的这一手：赢了也不发鱿鱼；再下一手重新开始
  foldHand();
  assert.deepStrictEqual(t.view('a').squid, { given: 0, total: 0, amt: 7 }, '停一手后重新开始');
  assert.ok(!t.view('a').seats.some(q => q && q.squid));
  assert.ok(t.log.some(e => e.text.includes('鱿鱼停了一手')));
  // 存档 / 恢复带着鱿鱼进度
  foldHand();
  const r = Table.restore(JSON.parse(JSON.stringify(t.snapshot())));
  assert.strictEqual(r.view('a').squid.given, 1);
  // 关掉后清空
  r.setConfig('a', { sb: 5, bb: 10, buyin: 100000, squid: false });
  assert.strictEqual(r.view('a').squid, null);
  assert.ok(!r.view('a').seats.some(q => q && q.squid));
  // 筹码不够赔：有多少赔多少
  const u = new Table('squid2'); u.pace = false; u.join('a');
  u.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false, squid: true, squidAmt: 5000 });
  u.sit('a', 'A', 0, 1000); u.sit('b', 'B', 5, 1000);
  u.startHand();
  for (const seat of u.hand.order) u.submitSeed(u.seats[seat].playerId, 'S' + seat);
  while (u.inHand()) u.act(u.seats[u.hand.toAct].playerId, 'fold');
  assert.deepStrictEqual(u.seats.filter(Boolean).map(q => q.stack).sort((x, y) => x - y), [0, 2000]);
  t.destroy(); r.destroy(); u.destroy();
}
console.log('✓ 有限鱿鱼');
// 18. 记账：同名的合并成一行
{
  const t = new Table('merge'); t.pace = false; t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'Bob', 3, 1000);
  t.stand('b'); t.sit('b2', ' bob', 5, 500); // 同一个人换了设备重新进来
  const led = t.view('a').ledger;
  assert.strictEqual(led.length, 2);
  const bob = led.find(l => l.name.trim().toLowerCase() === 'bob');
  assert.deepStrictEqual([bob.buyIn, bob.buyOut, bob.stack, bob.net, bob.seated], [1500, 1000, 500, 0, true]);
  assert.strictEqual(led.reduce((x, l) => x + l.net, 0), 0);
  t.destroy();
}
console.log('✓ 记账同名合并');
// 19. 亮牌：可以只亮一张，别人只看到亮出的那张；之后还能再亮另一张
{
  const t = new Table('show1'); t.pace = false;
  t.sit('a', 'A', 0); t.sit('b', 'B', 5);
  t.startHand(); for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'v' + seat);
  const h = t.hand, folder = h.toAct, fpid = t.seats[folder].playerId, other = fpid === 'a' ? 'b' : 'a';
  const real = h.players.find(p => p.seat === folder).cards.slice();
  t.act(fpid, 'fold');
  const seen = () => t.view(other).hand.players.find(p => p.seat === folder).cards;
  assert.strictEqual(seen(), null);
  t.show(fpid, 1);
  assert.deepStrictEqual(seen(), [null, real[1]]);
  assert.deepStrictEqual(t.view(fpid).hand.players.find(p => p.seat === folder).cards, real, '自己始终看到两张');
  assert.deepStrictEqual(t.view(other).history[0].cards[folder], [null, real[1]]);
  const n = t.log.length; t.show(fpid, 1); assert.strictEqual(t.log.length, n, '同一张不重复亮');
  t.show(fpid, 0);
  assert.deepStrictEqual(seen(), real);
  t.destroy();
}
console.log('✓ 只亮一张牌');
// 20. 鱿鱼 + 发两次：只看第一次发牌谁赢；第一次平分就不发
{
  let gave = 0, none = 0, split2 = 0;
  for (let k = 0; k < 200 && (gave < 8 || split2 < 1); k++) {
    const t = new Table('sq2' + k); t.pace = false; t.join('a');
    t.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false, runTwice: 'always', squid: true, squidAmt: 5 });
    t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 3, 1000); t.sit('c', 'C', 6, 1000);
    t.startHand(); for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'q' + k + seat);
    const h = t.hand;
    let first = true;
    while (h.toAct >= 0 && ['preflop', 'flop', 'turn', 'river'].includes(h.phase)) { // 第一个人全下，第二个人跟，第三个人弃
      const p = h.players.find(q => q.seat === h.toAct), pid = t.seats[p.seat].playerId;
      if (first) { first = false; t.act(pid, 'raise', p.bet + t.seats[p.seat].stack); }
      else if (h.players.filter(q => q.allIn).length < 2) t.act(pid, 'call');
      else t.act(pid, 'fold');
    }
    assert.strictEqual(h.phase, 'done'); assert.ok(h.twice, '应当发了两次');
    const live = h.players.filter(p => !p.folded);
    const c1 = compare(evaluate(live[0].cards.concat(h.board)), evaluate(live[1].cards.concat(h.board)));
    const c2 = compare(evaluate(live[0].cards.concat(h.board2)), evaluate(live[1].cards.concat(h.board2)));
    const holders = t.view('a').seats.filter(q => q && q.squid).map(q => q.seat);
    if (c1 === 0) { none++; assert.deepStrictEqual(holders, [], '第一次平分不发鱿鱼'); }
    else { gave++; assert.deepStrictEqual(holders, [(c1 > 0 ? live[0] : live[1]).seat], '鱿鱼给第一次的赢家'); if (c1 * c2 < 0) split2++; }
    assert.strictEqual(t.seats.filter(Boolean).reduce((x, q) => x + q.stack, 0), 3000);
    t.destroy();
  }
  assert.ok(gave >= 8 && split2 >= 1, `样本不够：${gave} / ${split2}`);
}
// 21. 鱿鱼：平分底池时不因为零头筹码分出先后
{
  const t = new Table('sq3'); t.pace = false; t.join('a');
  t.setConfig('a', { sb: 5, bb: 10, buyin: 100000, approve: false, squid: true, squidAmt: 5 });
  t.sit('a', 'A', 0, 1000); t.sit('b', 'B', 3, 1000); t.sit('c', 'C', 6, 1000);
  const fake = () => { t.hand = { phase: 'done', actions: [], players: [], result: { shown: {} }, start: [0, 3, 6].map(i => ({ seat: i, pid: t.seats[i].playerId })) }; };
  fake(); t._squid({ 0: 12.5, 3: 12.5 });
  assert.deepStrictEqual(t.squid.has, [], '平分不发');
  fake(); t._squid({ 0: 13, 3: 12 });
  assert.deepStrictEqual(t.squid.has, ['a']);
  t.hand = null; t.destroy();
}
console.log('✓ 发两次时鱿鱼看第一次');
// 22. 人数上限：最多 11 人；满了不能再坐；入座人数超过上限时设置保存不了
{
  const t = new Table('cap'); t.pace = false; t.join('p0');
  assert.strictEqual(t.config.maxSeats, 10);
  const base = { sb: 5, bb: 10, buyin: 100000, approve: false };
  for (let i = 0; i < 10; i++) assert.ok(!t.sit('p' + i, 'P' + i, i, 1000));
  assert.ok(/人数已满/.test(t.sit('p10', 'P10', 10, 1000)), '上限 10 时第 11 个人坐不下');
  assert.ok(t.setConfig('p0', Object.assign({ maxSeats: 12 }, base)), '上限不能超过 11');
  assert.ok(!t.setConfig('p0', Object.assign({ maxSeats: 11 }, base)));
  assert.ok(!t.sit('p10', 'P10', 10, 1000));
  assert.strictEqual(t.view('p0').seats.filter(Boolean).length, 11);
  const err = t.setConfig('p0', Object.assign({ maxSeats: 9, sb: 10, bb: 20 }, base, { sb: 10, bb: 20 }));
  assert.ok(/超过了人数上限/.test(err), '11 人在座时不能把上限改成 9');
  assert.strictEqual(t.config.bb, 10, '保存失败时其他设置也不变');
  t.stand('p10'); t.stand('p9');
  assert.ok(!t.setConfig('p0', Object.assign({ maxSeats: 9 }, base)));
  assert.ok(/人数已满/.test(t.sit('p9', 'P9', 9, 1000)));
  // 11 人打一手：筹码守恒
  assert.ok(!t.setConfig('p0', Object.assign({ maxSeats: 11 }, base)));
  t.sit('p9', 'P9', 9, 1000); t.sit('p10', 'P10', 10, 1000);
  t.startHand(); assert.strictEqual(t.hand.order.length, 11);
  for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'c' + seat);
  while (t.inHand()) { const p = t.hand.players.find(q => q.seat === t.hand.toAct); t.act(t.seats[p.seat].playerId, t.hand.currentBet > p.bet ? 'call' : 'check'); }
  assert.strictEqual(t.seats.filter(Boolean).reduce((x, q) => x + q.stack, 0), 11000);
  t.destroy();
}
console.log('✓ 人数上限和 11 人桌');
// 23. 鱿鱼：离桌的人留一个虚拟位置，照旧算；桌上的人都有了就由离桌的人赔
{
  const mk = () => {
    const t = new Table('sq4'); t.pace = false; t.join('p0');
    t.setConfig('p0', { sb: 5, bb: 10, buyin: 100000, approve: false, squid: true, squidAmt: 5 });
    for (let i = 0; i < 8; i++) t.sit('p' + i, 'P' + i, i, 1000);
    t.squid = { in: [0, 1, 2, 3, 4, 5, 6, 7].map(i => 'p' + i), has: [0, 1, 2, 3, 4, 5].map(i => 'p' + i) };
    return t;
  };
  const net = t => t.view('p0').ledger.reduce((x, l) => x + l.net, 0);
  const play = (t, tag) => { // 打一手：大家跟注 / 过牌到底
    t.startHand(); for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, tag + seat);
    while (t.inHand()) { const p = t.hand.players.find(q => q.seat === t.hand.toAct); t.act(t.seats[p.seat].playerId, t.hand.currentBet > p.bet ? 'call' : 'check'); }
  };
  // a) 没鱿鱼的 P7 离桌：还剩 P6 在桌上没有，不结算，总数仍是 7
  let t = mk();
  t.stand('p7');
  assert.deepStrictEqual(t.view('p0').squid, { given: 6, total: 7, amt: 5, gone: [{ name: 'P7', squid: false }] });
  assert.strictEqual(t.seats[6].stack, 1000);
  // P6 拿到最后一个：桌上的人都有了，离桌的 P7 赔给 7 个人每人 5，从他的记账里扣
  t.hand = { phase: 'done', actions: [], players: [], result: { shown: {} }, start: [0, 1, 2, 3, 4, 5, 6].map(i => ({ seat: i, pid: 'p' + i })) };
  t._squid({ 6: 100 });
  t.hand = null;
  for (let i = 0; i < 7; i++) assert.strictEqual(t.seats[i].stack, 1005);
  assert.strictEqual(t.ledger.get('p7').buyOut, 1000 - 35);
  assert.strictEqual(net(t), 0);
  assert.ok(t.log.some(e => e.text.includes('P7（已离桌） 没有鱿鱼，赔给')));
  assert.deepStrictEqual(t.view('p0').squid, { given: 0, total: 0, amt: 5, rest: true });
  t.destroy();
  // b) 没鱿鱼的 P6、P7 都离桌：桌上的人都有了，马上结算，两个人各赔 6 个人每人 5
  t = mk(); t.stand('p7'); t.stand('p6');
  for (let i = 0; i < 6; i++) assert.strictEqual(t.seats[i].stack, 1010);
  assert.strictEqual(t.ledger.get('p6').buyOut, 970); assert.strictEqual(t.ledger.get('p7').buyOut, 970);
  assert.strictEqual(net(t), 0);
  t.destroy();
  // c) 有鱿鱼的 P0 离桌：他的鱿鱼还算；最后 P7 输了，也赔给离桌的 P0（加到他的记账里）
  t = mk(); t.stand('p0');
  assert.deepStrictEqual(t.view('p1').squid, { given: 6, total: 7, amt: 5, gone: [{ name: 'P0', squid: true }] });
  t.hand = { phase: 'done', actions: [], players: [], result: { shown: {} }, start: [1, 2, 3, 4, 5, 6, 7].map(i => ({ seat: i, pid: 'p' + i })) };
  t._squid({ 6: 100 });
  assert.deepStrictEqual(t.hand.result.squid, { loser: 7, each: 5, to: [1, 2, 3, 4, 5, 6] });
  t.hand = null;
  assert.strictEqual(t.seats[7].stack, 1000 - 35);
  assert.strictEqual(t.ledger.get('p0').buyOut, 1005);
  assert.strictEqual(net(t), 0);
  t.destroy();
  // d) 牌局中 P6、P7 都离桌：这手打完时结算；下一手停，再下一手重新开始
  t = mk(); t.startHand();
  for (const seat of t.hand.order) t.submitSeed(t.seats[seat].playerId, 'c' + seat);
  t.stand('p7'); t.stand('p6');
  while (t.inHand()) { const p = t.hand.players.find(q => q.seat === t.hand.toAct); t.act(t.seats[p.seat].playerId, t.hand.currentBet > p.bet ? 'call' : 'check'); }
  assert.strictEqual(t.seats[7], null);
  assert.ok(t.log.some(e => e.text.includes('鱿鱼发完') && e.text.includes('P7（已离桌）') && e.text.includes('P6（已离桌）')));
  assert.strictEqual(net(t), 0);
  assert.ok(t.view('p0').squid.rest);
  play(t, 'd'); // 停的这一手
  assert.ok(!t.view('p0').seats.some(q => q && q.squid), '停的这一手不发');
  assert.ok(!t.view('p0').squid.rest);
  play(t, 'e'); // 重新开始
  assert.ok(t.view('p0').squid.total === 5);
  t.destroy();
  // e) 离桌后又坐回来：接着用原来的位置
  t = mk(); t.stand('p7'); t.sit('p7', 'P7', 7, 500);
  assert.deepStrictEqual(t.view('p0').squid, { given: 6, total: 7, amt: 5 });
  t.destroy();
}
console.log('✓ 离桌后鱿鱼留虚拟位置、结算后停一手');
console.log('全部通过');
