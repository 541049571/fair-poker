'use strict';
// 牌局引擎：无限注德州扑克，一张桌子一个 Table 实例。
// 与公平性有关的全部逻辑在 startHand() 和 _deal() 两个函数里，洗牌本身在 public/fair.js。
const crypto = require('crypto');
const Fair = require('../public/fair.js');
const { evaluate, compare, describe } = require('./hand');

const MAX_SEATS = 11;        // 座位总数；每桌实际能坐几个人由设置里的 maxSeats 决定
const SEED_WAIT_MS = 4000;   // 等待玩家提交种子的最长时间
const RIT_VOTE_MS = 12000;  // 全下后投票是否发两次的时间
const STREET_PAUSE_MS = 900; // 一轮下注结束到发下一条街之间的停顿
const PRE_PAUSE_MS = 300;    // 提前选好的操作自动执行后停一下再轮到下一位，连续几个人提前过牌时能看清是一个个过的
const RUNOUT_STEP_MS = 4000; // 全下后每发一条街的间隔（Poker Now 实测 4 秒）
const RUNOUT2_STEP_MS = 2500; // 发两次时第二次每条街的间隔
const SEED_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SUIT = { c: '♣', d: '♦', h: '♥', s: '♠' };
const fmt = cards => cards.map(c => (c[0] === 'T' ? '10' : c[0]) + SUIT[c[1]]).join(' ');

class Table {
  constructor(id, onChange) {
    this.id = id;
    this.onChange = onChange || (() => {});
    this.isOnline = () => true;      // 由服务器注入
    this.seats = Array(MAX_SEATS).fill(null);
    this.config = { sb: 5, bb: 10, buyin: 1000000, actSecs: 30, approve: true, runTwice: 'ask', timeBank: 10, bankHands: 10, squid: false, squidAmt: 5, maxSeats: 10 };
    this.squid = { in: [], has: [] }; // 鱿鱼：这一轮参与的玩家ID、已经拿到鱿鱼的玩家ID
    this.requests = new Map();       // 等待房主批准的入座申请：玩家ID -> { name, seat, amount }
    this.owner = null;               // 房主：第一个进入房间的人
    this.ledger = new Map();         // 玩家ID -> { name, buyIn, buyOut }
    this.log = [];                   // 完整文字记录（牌局 + 聊天）
    this.running = false;
    this.handNo = 0;
    this.button = -1;
    this.hand = null;
    this.history = [];
    this.timer = null;
    this.pace = true;                // 发牌节奏停顿；自动化测试里关掉
    this.draining = false;           // 服务器准备更新：打完当前这手就不再开新的一手
    this.frozen = false;             // 存档已交给新服务器：不再接受任何操作
  }

  // ---------- 服务器更新时的存档 / 恢复 ----------
  drain() {
    this.draining = true;
    if (!this.inHand()) clearTimeout(this.timer);
    this.onChange();
  }
  freeze() { this.frozen = true; this.draining = true; clearTimeout(this.timer); this.onChange(); }
  // 更新没成功时恢复正常
  undrain() {
    if (!this.draining && !this.frozen) return;
    this.draining = this.frozen = false;
    if (this.running && !this.inHand()) this._timer(3000, () => this.startHand());
    this.onChange();
  }
  // 只保存两手牌之间的状态。万一还有一手没打完（等太久被强制交接），这手作废，筹码退回开局时的数
  snapshot() {
    const seats = this.seats.map(s => s && Object.assign({}, s));
    let handNo = this.handNo, log = this.log;
    if (this.inHand()) {
      for (const st of this.hand.start) if (seats[st.seat] && seats[st.seat].playerId === st.pid) seats[st.seat].stack = st.stack;
      log = log.concat({ id: (this.logSeq || 0) + 1, ts: Date.now(), n: handNo, kind: 'game', text: `服务器更新，第 ${handNo} 手作废，筹码已退回` });
    }
    return {
      v: 1, id: this.id, seats, config: this.config, pendingConfig: this.pendingConfig || null, owner: this.owner,
      ledger: [...this.ledger], requests: [...this.requests], log, logSeq: log.length ? log[log.length - 1].id : 0,
      running: this.running, handNo, button: this.button, history: this.history, squid: this.squid,
      voided: this.inHand() // 存档时有一手没打完：恢复后这手作废
    };
  }
  static restore(d, onChange, note) {
    const t = new Table(d.id, onChange);
    for (let i = 0; i < MAX_SEATS; i++) t.seats[i] = (d.seats && d.seats[i]) || null;
    t.config = Object.assign({}, t.config, d.config); // 旧版本存档里没有的新设置用默认值
    for (const s of t.seats) if (s && s.bank == null) s.bank = t.config.timeBank;
    t.pendingConfig = d.pendingConfig; t.owner = d.owner;
    t.ledger = new Map(d.ledger); t.requests = new Map(d.requests);
    t.log = d.log; t.logSeq = d.logSeq;
    t.running = d.running; t.handNo = d.handNo; t.button = d.button; t.history = d.history;
    if (d.squid) t.squid = d.squid;
    t._log(note || '服务器已更新，牌局继续');
    return t;
  }
  // 恢复后留一点时间让大家重连，再开下一手
  resumeAfter(ms) { if (this.running) this._timer(ms, () => this.startHand()); }

  // 停顿一下再继续（让大家看清上一步），期间没有人可以行动
  _after(ms, fn) {
    if (!this.pace) return fn();
    this.onChange();
    this._timer(ms, fn);
  }

  _timer(ms, fn) { clearTimeout(this.timer); this.timer = setTimeout(fn, ms); }
  destroy() { clearTimeout(this.timer); }
  seatOf(pid) { return this.seats.findIndex(s => s && s.playerId === pid); }
  inHand() { return !!this.hand && this.hand.phase !== 'done'; }
  _hp(seat) { return this.inHand() ? this.hand.players.find(p => p.seat === seat) : null; }
  _nm(seat) { return this.seats[seat] ? this.seats[seat].name : '座位' + (seat + 1); }

  _log(text, kind) {
    this.log.push({ id: this.logSeq = (this.logSeq || 0) + 1, ts: Date.now(), n: this.handNo, kind: kind || 'game', text });
    if (this.log.length > 5000) this.log.shift();
  }
  _hlog(text) { this._log(text); if (this.hand) this.hand.actions.push(text); }

  // ---------- 房主 ----------
  join(pid) { if (!this.owner) this.owner = pid; }
  // 房主掉线时，任何已入座的玩家可以代行管理
  isAdmin(pid) { return pid === this.owner || (!this.isOnline(this.owner) && this.seatOf(pid) >= 0); }

  // ---------- 入座申请（需房主批准时） ----------
  requestSeat(pid, name, i, amount) {
    if (!this.config.approve || this.isAdmin(pid)) return this.sit(pid, name, i, amount);
    if (!Number.isInteger(i) || i < 0 || i >= MAX_SEATS) return '座位不存在';
    if (this.seats[i]) return '座位已被占';
    if (this.seatOf(pid) >= 0) return '你已经入座了';
    if (this.seats.filter(Boolean).length >= this.config.maxSeats) return `人数已满（上限 ${this.config.maxSeats} 人）`;
    if (amount == null) amount = Math.min(this.config.buyin, this.config.bb * 100); // 没填金额时默认 100 个大盲
    if (!Number.isInteger(amount) || amount < this.config.bb || amount > this.config.buyin) {
      return `带入需要在 ${this.config.bb} 到 ${this.config.buyin} 之间`;
    }
    const old = this.requests.get(pid);
    if (old && old.seat === i && old.amount === amount && old.name === name) return; // 重复申请不再广播
    this.requests.set(pid, { name, seat: i, amount });
    this.onChange();
  }

  cancelRequest(pid) { if (this.requests.delete(pid)) this.onChange(); }

  approve(pid, reqId, ok) {
    if (!this.isAdmin(pid)) return '只有房主可以批准入座';
    const r = this.requests.get(reqId);
    if (!r) return;
    this.requests.delete(reqId);
    if (ok) {
      const err = this.sit(reqId, r.name, r.seat, r.amount);
      if (err) { this.onChange(); return '无法入座：' + err; }
    } else {
      this._log(`房主拒绝了 ${r.name} 的入座申请`);
      this.onChange();
    }
  }

  transferOwner(pid, seat) {
    if (pid !== this.owner) return '只有房主可以转让';
    const s = this.seats[seat];
    if (!s) return '座位没有人';
    this.owner = s.playerId;
    this._log(`房主转让给 ${s.name}`);
    this.onChange();
  }

  // ---------- 入座 / 离座 / 记账 ----------
  sit(pid, name, i, amount) {
    if (!Number.isInteger(i) || i < 0 || i >= MAX_SEATS) return '座位不存在';
    if (this.seats[i]) return '座位已被占';
    if (this.seatOf(pid) >= 0) return '你已经入座了';
    if (this.seats.filter(Boolean).length >= this.config.maxSeats) return `人数已满（上限 ${this.config.maxSeats} 人）`;
    if (amount == null) amount = Math.min(this.config.buyin, this.config.bb * 100); // 没填金额时默认 100 个大盲
    if (!Number.isInteger(amount) || amount < this.config.bb || amount > this.config.buyin) {
      return `带入需要在 ${this.config.bb} 到 ${this.config.buyin} 之间`;
    }
    const l = this.ledger.get(pid) || { name, buyIn: 0, buyOut: 0 };
    l.name = name; l.buyIn += amount;
    if (this.squid.gone && this.squid.gone[pid]) delete this.squid.gone[pid]; // 离桌后又坐回来：接着用原来的鱿鱼位置
    this.ledger.set(pid, l);
    // 牌局已经开打后才入座的人先标记为等待，下一手开局时决定是否入局（见 startHand）
    const wait = this.handNo > 0 && this.seats.filter(s => s && !s.wait && s.stack > 0).length >= 2;
    this.seats[i] = { playerId: pid, name, stack: amount, leaving: false, sitOut: false, wait, bank: this.config.timeBank };
    this._log(`${name} 入座，带入 ${amount}`);
    this.onChange();
  }

  _removeSeat(i) {
    const s = this.seats[i];
    if (this.inHand()) { // 一手没打完就离座：记下带走多少，记账页要等这手结束才算他这手的输赢
      const st = this.hand.start.find(x => x.seat === i && x.pid === s.playerId);
      if (st) st.left = s.stack;
    }
    this.ledger.get(s.playerId).buyOut += s.stack;
    this._log(`${s.name} 离座，带出 ${s.stack}`);
    this.seats[i] = null;
    // 鱿鱼：离桌的人还算在这一轮里（留一个虚拟位置），记下他带走了多少，最后要赔的话从这里扣
    if (this.config.squid && this.squid.in.includes(s.playerId)) {
      const q = this.squid;
      q.gone = Object.assign({}, q.gone, { [s.playerId]: { name: s.name, left: s.stack } });
      this._log(`🦑 ${s.name} 离桌，鱿鱼这一轮还算他${q.has.includes(s.playerId) ? '（有鱿鱼）' : '（没有鱿鱼）'}`);
      if (!this.inHand()) this._squidSettle();
    }
  }

  stand(pid) {
    const i = this.seatOf(pid);
    if (i < 0) return;
    const p = this._hp(i);
    if (p) { // 这手牌还没结束：标记离开，轮到时自动弃牌，结束后清座位
      this.seats[i].leaving = true;
      if (!p.folded && this.hand.toAct === i) return this._apply(p, 'fold');
    } else {
      this._removeSeat(i);
    }
    this.onChange();
  }

  rebuy(pid, amount) {
    const i = this.seatOf(pid);
    if (i < 0) return '请先入座';
    const s = this.seats[i], p = this._hp(i);
    if (p && !p.folded) { // 这手牌还在打：先登记，这手结束时到账（到账时再按带入上限封顶）
      if (amount == null) amount = this.config.bb * 100;
      if (!Number.isInteger(amount) || amount < 1 || amount > this.config.buyin) return `最多能补充到 ${this.config.buyin}`;
      s.addOn = amount;
      this._log(`${s.name} 登记补充筹码 ${amount}，这手结束后到账`);
      return this.onChange();
    }
    const room = this.config.buyin - s.stack;
    if (room <= 0) return '筹码已达带入上限';
    if (amount == null) amount = Math.min(room, this.config.bb * 100);
    if (!Number.isInteger(amount) || amount < 1 || amount > room) return `最多还能补充 ${room}`;
    s.stack += amount;
    this.ledger.get(pid).buyIn += amount;
    this._log(`${s.name} 补充筹码 ${amount}`);
    this.onChange();
  }

  away(pid, on) {
    const i = this.seatOf(pid);
    if (i < 0) return;
    this.seats[i].sitOut = !!on;
    this.onChange();
  }

  chat(name, text) {
    text = String(text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
    if (!text) return;
    this._log(`${name}: ${text}`, 'chat');
    this.onChange();
  }

  // ---------- 房主操作 ----------
  setConfig(pid, c) {
    if (!this.isAdmin(pid)) return '只有房主可以修改设置';
    const sb = Number(c.sb), bb = Number(c.bb), buyin = Number(c.buyin);
    if (![sb, bb, buyin].every(Number.isInteger) || sb < 1 || bb < sb || bb > 1e6 || buyin < bb * 10 || buyin > 1e8) {
      return '设置不合法（需要 1 ≤ 小盲 ≤ 大盲，带入上限 ≥ 10 个大盲）';
    }
    const actSecs = c.actSecs == null ? this.config.actSecs : Number(c.actSecs);
    if (!Number.isInteger(actSecs) || actSecs < 10 || actSecs > 300) return '行动时限需要在 10 到 300 秒之间';
    const approve = c.approve == null ? this.config.approve : !!c.approve;
    const runTwice = ['no', 'ask', 'always'].includes(c.runTwice) ? c.runTwice : this.config.runTwice;
    const timeBank = c.timeBank == null ? this.config.timeBank : Number(c.timeBank);
    if (!Number.isInteger(timeBank) || timeBank < 0 || timeBank > 600) return '延时卡需要在 0 到 600 秒之间（0 为关闭）';
    const bankHands = c.bankHands == null ? this.config.bankHands : Number(c.bankHands);
    if (!Number.isInteger(bankHands) || bankHands < 1 || bankHands > 200) return '延时卡回满手数需要在 1 到 200 之间';
    const squid = c.squid == null ? this.config.squid : !!c.squid;
    const squidAmt = c.squidAmt == null ? this.config.squidAmt : Number(c.squidAmt);
    if (!Number.isInteger(squidAmt) || squidAmt < 1 || squidAmt > 1e6) return '每个鱿鱼的金额需要是 1 到 1000000 的整数';
    const maxSeats = c.maxSeats == null ? this.config.maxSeats : Number(c.maxSeats);
    if (!Number.isInteger(maxSeats) || maxSeats < 2 || maxSeats > MAX_SEATS) return `人数上限需要在 2 到 ${MAX_SEATS} 之间`;
    const seated = this.seats.filter(Boolean).length;
    if (seated > maxSeats) return `现在有 ${seated} 人入座，超过了人数上限 ${maxSeats}，设置没有保存`;
    const cfg = { sb, bb, buyin, actSecs, approve, runTwice, timeBank, bankHands, squid, squidAmt, maxSeats };
    if (this.inHand()) { // 牌局进行中：先记下，下一手开始时生效
      this.pendingConfig = cfg;
      this._log('房主修改了牌桌设置，下一手开始生效');
      return this.onChange();
    }
    this._applyConfig(cfg);
    this.onChange();
  }
  _applyConfig(cfg) {
    const { sb, bb, buyin, actSecs, approve, runTwice, timeBank } = cfg;
    this.pendingConfig = null;
    if (timeBank !== this.config.timeBank) for (const s of this.seats) if (s) s.bank = timeBank; // 改了上限：所有人重置
    if (!cfg.squid || !this.config.squid) this.squid = { in: [], has: [] }; // 关掉或刚打开：从头开始
    this.config = cfg;
    this._log(`设置更新：盲注 ${sb}/${bb}，带入上限 ${buyin}，行动时限 ${actSecs} 秒，入座${approve ? '需' : '无需'}房主批准，全下发两次：${{ no: '关', ask: '询问玩家', always: '总是' }[runTwice]}，延时卡 ${timeBank ? `${timeBank} 秒（${cfg.bankHands} 手回满）` : '关'}，鱿鱼 ${cfg.squid ? `开（每个 ${cfg.squidAmt}）` : '关'}，人数上限 ${cfg.maxSeats}`);
  }

  start(pid) {
    if (!this.isAdmin(pid)) return '只有房主可以开始';
    this.running = true;
    if (!this.inHand()) this.startHand(); else this.onChange();
  }

  pause(pid) {
    if (!this.isAdmin(pid)) return '只有房主可以暂停';
    this.running = false;
    if (!this.inHand()) clearTimeout(this.timer);
    this.onChange();
  }

  // 房主给某人加 / 减筹码（delta 可正可负）。这个人正在这手牌里时先记下，这手结束时生效
  adjustStack(pid, seat, delta) {
    if (!this.isAdmin(pid)) return '只有房主可以修改筹码';
    const s = this.seats[seat];
    if (!s) return '座位没有人';
    if (!Number.isInteger(delta) || !delta || Math.abs(delta) > 1e9) return '请输入要增加或减少的筹码数，例如 500 或 -300';
    const word = (delta > 0 ? '增加 ' : '减少 ') + Math.abs(delta);
    if (this._hp(seat)) {
      s.adj = (s.adj || 0) + delta;
      this._log(`房主给 ${s.name} ${word} 筹码，这手结束后生效`);
      return this.onChange();
    }
    if (s.stack + delta < 0) return `${s.name} 只有 ${s.stack}，不够减`;
    this._setStack(s, s.stack + delta);
    this.onChange();
  }
  setStack(pid, seat, stack) {
    if (!this.isAdmin(pid)) return '只有房主可以修改筹码';
    const s = this.seats[seat];
    if (!s) return '座位没有人';
    if (!Number.isInteger(stack) || stack < 0 || stack > 1e9) return '筹码数不合法';
    if (this._hp(seat)) { // 这个人正在这手牌里：先记下，这手结束时生效
      s.setTo = stack;
      this._log(`房主把 ${s.name} 的筹码改为 ${stack}，这手结束后生效`);
      return this.onChange();
    }
    this._setStack(s, stack);
    this.onChange();
  }
  _setStack(s, stack) {
    const l = this.ledger.get(s.playerId), diff = stack - s.stack;
    if (diff > 0) l.buyIn += diff; else l.buyOut -= diff; // 差额记入带入 / 带出，净值不变
    this._log(`房主把 ${s.name} 的筹码从 ${s.stack} 改为 ${stack}`);
    s.stack = stack;
  }

  kick(pid, seat) {
    if (!this.isAdmin(pid)) return '只有房主可以请人离座';
    const s = this.seats[seat];
    if (!s) return '座位没有人';
    this._log(`房主请 ${s.name} 离座`);
    return this.stand(s.playerId);
  }

  // 牌局中登记的补码，在两手之间到账
  _applyAddOns() {
    for (const s of this.seats) {
      if (s && s.setTo != null) { const v = s.setTo; s.setTo = null; this._setStack(s, v); }
      if (s && s.adj) { const v = Math.max(0, s.stack + s.adj); s.adj = 0; this._setStack(s, v); } // 不够减就减到 0
      if (!s || !s.addOn) continue;
      const amount = Math.min(s.addOn, this.config.buyin - s.stack);
      s.addOn = 0;
      if (amount <= 0) { this._log(`${s.name} 的筹码已达带入上限，登记的补码取消`); continue; }
      s.stack += amount;
      this.ledger.get(s.playerId).buyIn += amount;
      this._log(`${s.name} 补充筹码 ${amount}`);
    }
  }

  // ---------- 公平发牌：第 1 步，承诺 ----------
  startHand() {
    clearTimeout(this.timer);
    this._applyAddOns();
    if (this.draining) return this.onChange();
    if (this.pendingConfig) this._applyConfig(this.pendingConfig);
    for (let i = 0; i < MAX_SEATS; i++) if (this.seats[i] && this.seats[i].leaving) this._removeSeat(i);
    const ready = [];
    for (let i = 0; i < MAX_SEATS; i++) {
      const s = this.seats[i];
      if (s && s.stack > 0 && !s.sitOut) ready.push(i);
    }
    let elig = ready.filter(i => !this.seats[i].wait);
    if (elig.length < 2) { ready.forEach(i => { this.seats[i].wait = false; }); elig = ready; } // 凑不够两个人就不用等了
    if (elig.length < 2) { this.running = false; this.onChange(); return; }

    this.handNo++;
    const old = this.button;
    this.button = elig.find(i => i > old) ?? elig[0];
    // 中途入座的人下一手就发牌，唯一的例外：他正好夹在庄家和小盲之间（进来就跳过了大盲），这种情况多等一手。
    // 从庄家左手起顺时针数，第一个老玩家就是小盲；排在他前面的新玩家继续等，其余新玩家这手入局
    // （紧挨在小盲后面的那位正好是大盲，照常下大盲）。下一手庄家位转到小盲，等着的人就在庄家右手边了。
    const cw = ready.filter(i => i > this.button).concat(ready.filter(i => i <= this.button));
    const sbAt = cw.findIndex(i => !this.seats[i].wait);
    cw.forEach((i, k) => { if (this.seats[i].wait && k > sbAt) { this.seats[i].wait = false; elig.push(i); } });
    elig.sort((a, b) => a - b);
    for (const i of elig) { // 延时卡回充
      const s = this.seats[i];
      // 和 Poker Now 一样按手数均匀回充：每参与一手回充 上限 ÷ 回满手数
      s.bank = Math.min(this.config.timeBank, (s.bank || 0) + this.config.timeBank / this.config.bankHands);
    }
    // 发牌顺序：庄家左手第一位开始，庄家最后
    const order = elig.filter(i => i > this.button).concat(elig.filter(i => i <= this.button));

    const serverSeed = crypto.randomBytes(32).toString('hex'); // 操作系统的密码学随机源
    this.hand = {
      id: this.id + '-' + this.handNo,
      ts: Date.now(),
      phase: 'seeding',
      order,
      serverSeed,                              // 这手牌结束前不会发给任何客户端
      commitment: Fair.commit(serverSeed),     // 立即公布
      clientSeeds: {},
      seedsFinal: null,
      players: order.map(seat => ({ seat, cards: [], bet: 0, total: 0, folded: false, allIn: false, acted: false, last: '', pre: null })),
      start: order.map(seat => ({ seat, name: this.seats[seat].name, stack: this.seats[seat].stack, pid: this.seats[seat].playerId })),
      actions: [],
      board: [], fullBoard: [], deck: null,
      currentBet: 0, minRaise: this.config.bb, toAct: -1, deadline: 0, result: null
    };
    this._hlog(`—— 第 ${this.handNo} 手开始，庄家 ${this._nm(this.button)} ——`);
    this._hlog('筹码：' + order.map(seat => `${this._nm(seat)} ${this.seats[seat].stack}`).join('，'));
    this._timer(SEED_WAIT_MS, () => this._deal());
    this.onChange();
  }

  // ---------- 公平发牌：第 2 步，收集玩家种子 ----------
  submitSeed(pid, seed) {
    const h = this.hand, seat = this.seatOf(pid);
    if (!h || h.phase !== 'seeding' || !h.order.includes(seat)) return;
    if (seat in h.clientSeeds) return;               // 每人每手只能提交一次
    if (typeof seed !== 'string' || !SEED_RE.test(seed)) return '种子只能包含字母、数字、_ 和 -，最长 64 位';
    h.clientSeeds[seat] = seed;
    if (h.order.every(s => s in h.clientSeeds)) this._deal(); else this.onChange();
  }

  // ---------- 公平发牌：第 3 步，洗牌发牌 ----------
  _deal() {
    const h = this.hand;
    if (!h || h.phase !== 'seeding') return;
    clearTimeout(this.timer);
    // 超时未提交的玩家记为 "absent"（只影响他自己的保障，不影响其他人）
    h.seedsFinal = h.order.map(seat => ({ seat, seed: h.clientSeeds[seat] || 'absent' }));
    h.deck = Fair.shuffle(Fair.combine(h.serverSeed, h.seedsFinal, h.id));
    const d = Fair.deal(h.deck, h.order.length);
    h.players.forEach((p, i) => { p.cards = d.holes[i]; });
    h.fullBoard = d.board;

    // 盲注：单挑时庄家是小盲
    const n = h.players.length;
    const sbIdx = n === 2 ? 1 : 0, bbIdx = n === 2 ? 0 : 1;
    this._pay(h.players[sbIdx], this.config.sb);
    this._pay(h.players[bbIdx], this.config.bb);
    h.players[sbIdx].last = '小盲 ' + h.players[sbIdx].bet;
    h.players[bbIdx].last = '大盲 ' + h.players[bbIdx].bet;
    this._hlog(`${this._nm(h.players[sbIdx].seat)} 下小盲 ${h.players[sbIdx].bet}`);
    this._hlog(`${this._nm(h.players[bbIdx].seat)} 下大盲 ${h.players[bbIdx].bet}`);
    h.currentBet = this.config.bb;
    h.minRaise = this.config.bb;
    h.phase = 'preflop';
    this._progress((bbIdx + 1) % n);
  }

  _pay(p, amt) {
    const s = this.seats[p.seat];
    amt = Math.min(amt, s.stack);
    s.stack -= amt; p.bet += amt; p.total += amt;
    if (s.stack === 0) p.allIn = true;
  }

  // ---------- 下注轮 ----------
  _progress(fromIdx) {
    const h = this.hand, n = h.players.length;
    if (h.players.filter(p => !p.folded).length === 1) return this._finish();
    const canAct = h.players.filter(p => !p.folded && !p.allIn);
    let next = null;
    for (let k = 0; k < n; k++) {
      const p = h.players[(fromIdx + k) % n];
      if (!p.folded && !p.allIn && (!p.acted || p.bet < h.currentBet)) { next = p; break; }
    }
    // 只剩一个人还能行动且他已经跟齐：不需要再问他
    if (next && canAct.length <= 1 && next.bet >= h.currentBet) next = null;
    if (!next) return this._nextStreet();

    h.toAct = next.seat;
    if (this.seats[next.seat].leaving) return this._auto(next);
    if (next.pre) { // 提前选好的操作：轮到时由服务器直接执行，只生效一次
      const pre = next.pre;
      next.pre = null;
      const free = next.bet >= h.currentBet;
      // 「过牌」：能过就过，有人下注了就作废，照常轮到他自己决定
      if (pre !== 'check' || free) return this._apply(next, pre === 'fold' || !free ? 'fold' : 'check', undefined, true);
    }
    next.extended = false;
    this._arm(next, this.config.actSecs * 1000);
    this.onChange();
  }

  _arm(p, ms) {
    this.hand.deadline = Date.now() + ms;
    this._timer(ms, () => {
      if (this._useBank(p, 0)) return this.onChange(); // 时间到了还有延时卡：自动启用
      this.seats[p.seat].sitOut = true; // 超时：这手自动过牌/弃牌，下一手起暂离
      this._hlog(`${this._nm(p.seat)} 超时`);
      this._auto(p);
    });
  }

  // 提前操作：还没轮到时预选「过牌/弃牌」或「弃牌」，再点一次取消
  setPre(pid, v) {
    const h = this.hand, seat = this.seatOf(pid);
    if (!this.inHand() || !['preflop', 'flop', 'turn', 'river'].includes(h.phase)) return;
    const p = h.players.find(q => q.seat === seat);
    if (!p || p.folded || p.allIn || h.toAct === seat) return;
    p.pre = ['checkfold', 'check', 'fold'].includes(v) ? v : null;
    this.onChange();
  }

  // 延时卡（time bank），做法与 Poker Now 一致：每人有一个时间储备，轮到自己时点一下启用全部剩余；
  // 行动时限用完时也会自动启用。没用完的部分退回，每参与一手牌回充一点。
  extend(pid) {
    const h = this.hand;
    if (!this.inHand() || h.toAct < 0 || this.seats[h.toAct].playerId !== pid) return '还没轮到你';
    const p = h.players.find(q => q.seat === h.toAct);
    if (p.bankUse) return '延时卡已经启用';
    if (!this._useBank(p, Math.max(0, h.deadline - Date.now()))) return this.config.timeBank ? '延时卡用完了' : '本桌没有开启延时卡';
    this.onChange();
  }
  _useBank(p, leftMs) {
    const s = this.seats[p.seat], use = Math.floor(s.bank || 0);
    if (use <= 0 || p.bankUse) return false;
    s.bank -= use;
    p.bankUse = use;
    this._arm(p, leftMs + use * 1000);
    this._hlog(`${this._nm(p.seat)} 启用延时卡 +${use} 秒`);
    return true;
  }

  // ---------- 全下发两次 ----------
  // 所有人全下且公共牌没发完时：按设置直接发两次，或让还在局里的玩家投票（全部同意才发两次）
  _maybeTwice() {
    const h = this.hand, mode = this.config.runTwice;
    const live = h.players.filter(p => !p.folded);
    if (live.length < 2 || h.board.length >= 5) return this._finish();
    if (mode === 'no') return this._runout();
    if (mode === 'always') { h.twice = true; return this._runout(); }
    h.phase = 'rit';
    h.ritVotes = {};
    this._hlog('全下，投票是否发两次');
    this._timer(RIT_VOTE_MS, () => this._ritResolve(false));
    this.onChange();
  }

  voteTwice(pid, yes) {
    const h = this.hand, seat = this.seatOf(pid);
    if (!h || h.phase !== 'rit') return;
    const live = h.players.filter(p => !p.folded);
    if (!live.some(p => p.seat === seat) || seat in h.ritVotes) return;
    h.ritVotes[seat] = !!yes;
    this._hlog(`${this._nm(seat)} ${yes ? '同意发两次' : '选择只发一次'}`);
    if (!yes) return this._ritResolve(false);
    if (live.every(p => h.ritVotes[p.seat])) return this._ritResolve(true);
    this.onChange();
  }

  _ritResolve(twice) {
    const h = this.hand;
    if (!h || h.phase !== 'rit') return;
    h.twice = twice;
    this._runout();
  }

  _auto(p) { this._apply(p, p.bet >= this.hand.currentBet ? 'check' : 'fold'); }

  _nextStreet() {
    const h = this.hand;
    // 河牌圈打完直接摊牌：保留每人最后的动作（「跟注 20」「过牌」），摊牌时还能看出谁跟到了最后
    h.players.forEach(p => { p.bet = 0; p.acted = false; if (!p.folded && !p.allIn && h.phase !== 'river') p.last = ''; });
    h.currentBet = 0;
    h.minRaise = this.config.bb;
    h.toAct = -1;
    const canAct = h.players.filter(p => !p.folded && !p.allIn).length;
    if (h.phase === 'river' || canAct <= 1) return this._maybeTwice(); // 全下后直接发完公共牌
    this._after(STREET_PAUSE_MS, () => {
      if (h.phase === 'preflop') { h.phase = 'flop'; h.board = h.fullBoard.slice(0, 3); this._hlog('翻牌：' + fmt(h.board)); }
      else if (h.phase === 'flop') { h.phase = 'turn'; h.board = h.fullBoard.slice(0, 4); this._hlog('转牌：' + fmt(h.board.slice(3))); }
      else { h.phase = 'river'; h.board = h.fullBoard.slice(0, 5); this._hlog('河牌：' + fmt(h.board.slice(4))); }
      this._progress(0);
    });
  }

  // 全下后的发牌：先亮出底牌，再一条街一条街地发完；发两次时接着发第二次
  // 全下后各人的胜率（平分按份额算）。只用已经翻开的牌：还在局里的人的底牌和已发的公共牌；
  // 弃掉的牌没人看得到，照样当作还在牌堆里。翻牌后穷举，翻牌前随机抽样估算，仅供显示
  _equity(board) {
    const h = this.hand, live = h.players.filter(p => !p.folded);
    const known = new Set(board.concat(...live.map(p => p.cards)));
    const rest = Fair.newDeck().filter(c => !known.has(c)), need = 5 - board.length;
    const share = new Map(live.map(p => [p.seat, 0]));
    let n = 0;
    const tally = extra => {
      const b = board.concat(extra);
      let best = null, win = [];
      for (const p of live) {
        const sc = evaluate(p.cards.concat(b)), c = best ? compare(sc, best) : 1;
        if (c > 0) { best = sc; win = [p.seat]; } else if (c === 0) win.push(p.seat);
      }
      for (const seat of win) share.set(seat, share.get(seat) + 1 / win.length);
      n++;
    };
    if (need === 0) tally([]);
    else if (need === 1) for (const a of rest) tally([a]);
    else if (need === 2) { for (let i = 0; i < rest.length; i++) for (let j = i + 1; j < rest.length; j++) tally([rest[i], rest[j]]); }
    else {
      for (let k = 0; k < 3000; k++) { // 抽样：每次随机取 need 张不重复的牌
        const pick = [];
        while (pick.length < need) { const c = rest[Math.floor(Math.random() * rest.length)]; if (!pick.includes(c)) pick.push(c); }
        tally(pick);
      }
    }
    h.equity = {};
    for (const [seat, v] of share) h.equity[seat] = Math.round(v / n * 100);
  }

  _runout() {
    const h = this.hand;
    h.phase = 'runout';
    h.reveal = true;
    this._equity(h.board);
    const k = h.board.length;
    const label = { 3: '翻牌：', 4: '转牌：', 5: '河牌：' };
    const steps = [];
    for (const n of [3, 4, 5]) {
      if (k < n) steps.push(() => { const from = h.board.length; h.board = h.fullBoard.slice(0, n); this._hlog(label[n] + fmt(h.board.slice(from))); this._equity(h.board); return RUNOUT_STEP_MS; });
    }
    if (h.twice) {
      h.board2 = Fair.secondBoard(h.deck, h.order.length, k);
      h.board2Show = h.board2.slice(0, k);
      // 第二次开始前，胜率回到全下那一刻的公共牌重新算
      if (k < 5) steps.push(() => { this._equity(h.board2Show); return 0; });
      for (const n of [3, 4, 5]) {
        if (k < n) steps.push(() => { const from = h.board2Show.length; h.board2Show = h.board2.slice(0, n); this._hlog('第二次 ' + label[n] + fmt(h.board2Show.slice(from))); this._equity(h.board2Show); return RUNOUT2_STEP_MS; });
      }
    }
    const run = () => {
      const step = steps.shift();
      if (!step) return this._finish();
      this._after(step(), run);
    };
    this._after(RUNOUT_STEP_MS, run);
  }

  act(pid, action, amount) {
    const h = this.hand;
    if (!this.inHand() || h.toAct < 0) return '现在不能行动';
    if (this.seats[h.toAct].playerId !== pid) return '还没轮到你';
    return this._apply(h.players.find(p => p.seat === h.toAct), action, amount);
  }

  _apply(p, action, amount, auto) {
    const h = this.hand, seat = this.seats[p.seat];
    const toCall = h.currentBet - p.bet;
    if (action === 'fold') {
      p.folded = true; p.last = '弃牌';
    } else if (action === 'check') {
      if (toCall > 0) return '有人下注，不能过牌';
      p.last = '过牌';
    } else if (action === 'call') {
      if (toCall <= 0) return '没有需要跟注的金额';
      this._pay(p, toCall);
      p.last = '跟注 ' + p.bet;
    } else if (action === 'raise') {
      const maxTo = p.bet + seat.stack;
      if (!Number.isInteger(amount) || amount <= h.currentBet || amount > maxTo) return '加注金额不合法';
      if (amount < h.currentBet + h.minRaise && amount !== maxTo) return '加注至少要到 ' + (h.currentBet + h.minRaise);
      const size = amount - h.currentBet;
      p.last = (h.currentBet ? '加注到 ' : '下注 ') + amount;
      this._pay(p, amount - p.bet);
      if (size >= h.minRaise) h.minRaise = size;
      h.currentBet = amount;
      h.players.forEach(q => { if (q !== p) q.acted = false; });
      h.aggr = { seat: p.seat, phase: h.phase }; // 最后一个下注/加注的人，摊牌时先亮牌
    } else {
      return '未知操作';
    }
    if (p.allIn) p.last += '（全下）';
    this._hlog(`${seat.name} ${p.last}`);
    if (p.bankUse) { // 延时卡没用完的秒数退回
      seat.bank = Math.min(this.config.timeBank, (seat.bank || 0) + Math.min(p.bankUse, Math.floor(Math.max(0, h.deadline - Date.now()) / 1000)));
      p.bankUse = 0;
    }
    p.acted = true;
    clearTimeout(this.timer);
    const nextIdx = (h.players.indexOf(p) + 1) % h.players.length;
    if (auto) { h.toAct = -1; return this._after(PRE_PAUSE_MS, () => this._progress(nextIdx)); } // 停顿期间没有人可以行动
    this._progress(nextIdx);
  }

  // 牌局结束后自愿亮牌
  // which = 0 / 1 只亮那一张，其余情况两张都亮。只亮一张时另一张的位置是 null，之后还可以再亮
  show(pid, which) {
    const h = this.hand, seat = this.seatOf(pid);
    if (!h || h.phase !== 'done') return;
    const p = h.players.find(q => q.seat === seat);
    if (!p || p.cards.length !== 2) return;
    const cur = h.result.shown[seat] || [null, null];
    const next = which === 0 || which === 1 ? cur.map((c, j) => (j === which ? p.cards[j] : c)) : p.cards.slice();
    const fresh = next.filter((c, j) => c && !cur[j]);
    if (!fresh.length) return;
    h.result.shown[seat] = next;
    const text = `${this._nm(seat)} ${next.includes(null) ? '亮出一张' : '亮牌'} ${fmt(fresh)}`;
    this._log(text);
    h.actions.push(text);
    this.onChange();
  }

  // 牌局提前结束后，入座的玩家可以点开看没发出来的公共牌（所有人可见，同样能用种子验证）
  rabbit(pid) {
    const h = this.hand, seat = this.seatOf(pid);
    if (!h || h.phase !== 'done' || seat < 0) return;
    if (h.rabbit || !h.fullBoard || h.board.length >= 5) return;
    h.rabbit = h.fullBoard.slice(h.board.length);
    const text = `${this._nm(seat)} 查看未发的公共牌：${fmt(h.rabbit)}`;
    this._log(text);
    h.actions.push(text);
    if (this.history[0] && this.history[0].handId === h.id) this.history[0].rabbit = h.rabbit;
    if (this.running && !this.draining) this._timer(4000, () => this.startHand()); // 多留几秒看牌
    this.onChange();
  }

  // ---------- 结算 + 公平发牌：第 4 步，公开 serverSeed ----------
  _finish() {
    const h = this.hand;
    clearTimeout(this.timer);
    h.toAct = -1;
    h.phase = 'done';
    const live = h.players.filter(p => !p.folded);

    // 退回无人跟注的部分
    const sorted = [...h.players].sort((a, b) => b.total - a.total);
    const extra = sorted[0].total - sorted[1].total;
    if (extra > 0) { sorted[0].total -= extra; this.seats[sorted[0].seat].stack += extra; }
    const pot = h.players.reduce((s, p) => s + p.total, 0);

    const won = {}, shown = {}, names = {};
    // 鱿鱼用的输赢：按没取整的份额算，平分时不会因为零头筹码分出先后。发两次时只算第一次发牌
    const sqWon = {};
    h.mucked = [];
    let runs = null; // 每次发牌各自的牌力表；发两次时有两份，底池各分一半
    if (live.length > 1) {
      // 走到摊牌时公共牌已经发完（全下的情况由 _runout 逐条街发出）
      h.board = h.fullBoard.slice();
      const boards = [h.board];
      if (h.twice) { h.board2Show = h.board2; boards.push(h.board2); }
      runs = boards.map(b => new Map(live.map(p => [p.seat, evaluate(p.cards.concat(b))])));
      // 亮牌顺序：河牌圈最后下注/加注的人先亮，没人下注就从庄家左手第一位开始。
      // 轮到的人如果比不过前面已经亮出的牌，默认盖牌不亮（之后可以自己点「亮牌」）。
      // 全下后提前翻开底牌的情况下所有人的牌本来就是公开的，不适用。
      let seq = live;
      const at = h.aggr && h.aggr.phase === 'river' ? live.findIndex(p => p.seat === h.aggr.seat) : -1;
      if (at > 0) seq = live.slice(at).concat(live.slice(0, at));
      let best = null;
      for (const p of seq) {
        const sc = runs[0].get(p.seat);
        if (h.reveal || h.twice || !best || compare(sc, best) >= 0) {
          shown[p.seat] = p.cards;
          names[p.seat] = runs.map(r => describe(r.get(p.seat))).join(' / ');
          this._hlog(`${this._nm(p.seat)} 亮牌 ${fmt(p.cards)}（${names[p.seat]}）`);
          if (!best || compare(sc, best) > 0) best = sc;
        } else h.mucked.push(p.seat);
      }
    }
    // 主池 / 边池：按投入额分层
    const levels = [...new Set(h.players.map(p => p.total).filter(t => t > 0))].sort((a, b) => a - b);
    let prev = 0, lastElig = live;
    for (const lv of levels) {
      const amt = h.players.reduce((s, p) => s + Math.max(0, Math.min(p.total, lv) - prev), 0);
      let elig = live.filter(p => p.total >= lv);
      if (!elig.length) elig = lastElig;
      lastElig = elig;
      const nRuns = runs ? runs.length : 1;
      for (let r = 0; r < nRuns; r++) {
        // 发两次时每次分这一层底池的一半，单数的那一个筹码归第一次
        const part = nRuns === 1 ? amt : (r === 0 ? amt - Math.floor(amt / 2) : Math.floor(amt / 2));
        let winners = elig;
        if (runs && elig.length > 1) {
          const sc = runs[r];
          let best = sc.get(elig[0].seat);
          for (const p of elig) if (compare(sc.get(p.seat), best) > 0) best = sc.get(p.seat);
          winners = elig.filter(p => compare(sc.get(p.seat), best) === 0);
        }
        const share = Math.floor(part / winners.length);
        let rem = part - share * winners.length; // 零头给庄家左手起的第一位赢家
        for (const p of winners) {
          const got = share + (rem > 0 ? 1 : 0);
          won[p.seat] = (won[p.seat] || 0) + got;
          if (r === 0) sqWon[p.seat] = (sqWon[p.seat] || 0) + amt / winners.length;
          if (rem > 0) rem--;
        }
      }
      prev = lv;
    }
    // 赢到筹码的人必须亮牌（例如只赢了边池）
    for (const seat of h.mucked.slice()) {
      // 摊牌比不过而盖牌：座位上保留他河牌圈的动作（如「跟注 20」），页面用 result.mucked 播盖牌动画，和弃牌区分开
      if (!won[seat]) { this._hlog(`${this._nm(seat)} 盖牌`); continue; }
      const p = h.players.find(q => q.seat === seat);
      shown[seat] = p.cards;
      names[seat] = describe(runs[0].get(seat));
      this._hlog(`${this._nm(seat)} 亮牌 ${fmt(p.cards)}（${names[seat]}）`);
      h.mucked.splice(h.mucked.indexOf(seat), 1);
    }
    for (const seat in won) {
      this.seats[seat].stack += won[seat];
      this._hlog(`${this._nm(seat)} 赢得 ${won[seat]}`);
    }
    h.result = { won, shown, names, mucked: h.mucked.slice(), board2: h.board2 || null };
    this._squid(sqWon);

    // 这手牌的记录：公平性数据任何人都能拿去用 fair.js 重算
    const holes = {};
    h.players.forEach(p => { holes[p.seat] = p.cards; });
    this.history.unshift({
      handNo: this.handNo, handId: h.id, ts: h.ts, button: this.button, pot,
      commitment: h.commitment, serverSeed: h.serverSeed,
      clientSeeds: h.seedsFinal, n: h.order.length, order: h.order,
      board: h.board.slice(), board2: h.board2 || null, shown, won, names, mucked: h.mucked.slice(),
      players: h.start, holes, actions: h.actions
    });
    if (this.history.length > 50) this.history.pop();

    for (let i = 0; i < MAX_SEATS; i++) if (this.seats[i] && this.seats[i].leaving) this._removeSeat(i);
    this._applyAddOns();
    // 两手之间的间隔，参考 Poker Now 实测：摊牌后约 6 秒，发两次约 8.5 秒；
    // 没摊牌的也是 6 秒，留出时间点「看未发的牌」
    const gap = h.twice ? 8500 : 6000;
    if (this.running && !this.draining) this._timer(gap, () => this.startHand());
    this.onChange();
  }

  // ---------- 鱿鱼（有限）----------
  // 鱿鱼总数 = 这一轮参与的人数 − 1，每人最多 1 个。一手牌里赢得最多的那个人如果还没有鱿鱼就拿 1 个
  // （平分不发）。发两次时只看第一次发牌的输赢，第二次不影响鱿鱼。只剩 1 个人没有鱿鱼时，他赔给每个有鱿鱼的人 squidAmt。
  // 参与的人 = 这一轮里发过牌的人。离桌的人不退出：留一个虚拟位置，鱿鱼照旧算，结算时从他离桌带走的筹码里扣 / 加到他的记账里。
  // 桌上的人都有鱿鱼了、没有鱿鱼的只剩离桌的人：马上结算，由离桌的人赔。
  // 结算后停一手（这手不发鱿鱼，方便不想玩的人离桌），再下一手重新开始。
  _squidNow(withHand) {
    const q = this.squid;
    if (q.rest) return { in: [], has: [], rest: true };
    const inn = q.in.concat(withHand ? this.hand.start.map(st => st.pid).filter(id => !q.in.includes(id)) : []);
    return { in: inn, has: q.has.filter(id => inn.includes(id)), gone: q.gone || {} };
  }
  _squid(won) {
    if (!this.config.squid) return;
    if (this.squid.rest) { this.squid = { in: [], has: [] }; this._hlog('🦑 鱿鱼停了一手，下一手重新开始'); return; }
    const q = this.squid = this._squidNow(true);
    const top = Math.max(0, ...Object.values(won));
    const tops = Object.keys(won).filter(seat => top > 0 && top - won[seat] < 1e-6);
    const wpid = tops.length === 1 && this.seats[tops[0]] ? this.seats[tops[0]].playerId : null;
    if (wpid && q.in.includes(wpid) && !q.has.includes(wpid)) {
      q.has.push(wpid);
      this._hlog(`🦑 ${this._nm(Number(tops[0]))} 拿到鱿鱼（已发 ${q.has.length}/${q.in.length - 1}）`);
      // 拿到鱿鱼的这一手必须亮出两张底牌（别人弃牌让他赢的也要亮）
      const wp = this.hand.players.find(p => p.seat === Number(tops[0])), sh = this.hand.result.shown;
      if (wp && wp.cards && wp.cards.length === 2 && !(sh[wp.seat] && sh[wp.seat][0] && sh[wp.seat][1])) {
        sh[wp.seat] = wp.cards.slice();
        this._hlog(`${this._nm(wp.seat)} 拿到鱿鱼，亮牌 ${fmt(wp.cards)}`);
      }
    }
    this._squidSettle();
  }
  // 只剩一个人没有鱿鱼，或者桌上的人都有了（没有的都已离桌）时结算，返回是否结算了
  _squidSettle() {
    const q = this.squid, gone = q.gone || {};
    if (q.rest || q.in.length < 2 || !q.has.length) return false;
    const none = q.in.filter(id => !q.has.includes(id));
    const seatedNone = none.filter(id => !gone[id]);
    if (none.length > 1 && seatedNone.length) return false;
    const amt = this.config.squidAmt, n = q.has.length;
    const name = id => gone[id] ? gone[id].name + '（已离桌）' : this.seats[this.seatOf(id)].name;
    const add = (id, x) => { if (gone[id]) { gone[id].left += x; this.ledger.get(id).buyOut += x; } else this.seats[this.seatOf(id)].stack += x; };
    let total = 0;
    const parts = [];
    for (const lid of none) {
      const have = gone[lid] ? gone[lid].left : this.seats[this.seatOf(lid)].stack;
      const each = Math.min(amt, Math.floor(have / n));
      for (const id of q.has) add(id, each);
      add(lid, -each * n);
      total += each;
      parts.push(`${name(lid)} 没有鱿鱼，赔给 ${q.has.map(name).join('、')} 每人 ${each}${each < amt ? '（筹码不够，有多少赔多少）' : ''}，共 ${each * n}`);
    }
    // 给页面做结算动画用（离桌的输家没有座位，loser 为 -1）
    if (this.hand && this.hand.result) this.hand.result.squid = { loser: none.length === 1 ? this.seatOf(none[0]) : -1, each: total, to: q.has.map(id => this.seatOf(id)).filter(i => i >= 0) };
    this._hlog(`🦑 鱿鱼发完：${parts.join('；')}。下一手鱿鱼停一手，方便想走的人离桌，再下一手重新开始`);
    this.squid = { in: [], has: [], rest: true };
    return true;
  }

  // ---------- 发给某个玩家的视图（只包含他有权看到的信息） ----------
  view(pid) {
    const h = this.hand, mySeat = this.seatOf(pid);
    const done = h && h.phase === 'done';
    const sq = this.config.squid ? this._squidNow(this.inHand()) : null;
    const mine = h && h.players.find(p => p.seat === mySeat);
    let myHand = '';
    if (mine && mine.cards.length === 2) {
      if (h.board.length >= 3) myHand = describe(evaluate(mine.cards.concat(h.board)));
      else if (mine.cards[0][0] === mine.cards[1][0]) myHand = '一对';
    }
    return {
      t: 'state', room: this.id, updating: this.draining,
      you: { seat: mySeat, admin: this.isAdmin(pid), owner: pid === this.owner, hand: myHand, pending: this.requests.has(pid), pre: mine && !done ? mine.pre : null },
      requests: this.isAdmin(pid) ? [...this.requests].map(([id, r]) => ({ id, name: r.name, seat: r.seat, amount: r.amount })) : [],
      config: this.config, running: this.running, handNo: this.handNo, button: this.button,
      seats: this.seats.map((s, i) => s && {
        seat: i, name: s.name, stack: s.stack, owner: s.playerId === this.owner,
        online: this.isOnline(s.playerId), sitOut: s.sitOut, leaving: s.leaving, bank: Math.floor(s.bank || 0), addOn: s.addOn || 0, setTo: s.setTo == null ? null : s.setTo, adj: s.adj || 0, wait: !!s.wait, squid: !!sq && sq.has.includes(s.playerId)
      }),
      squid: sq && Object.assign({ given: sq.has.length, total: Math.max(0, sq.in.length - 1), amt: this.config.squidAmt },
        sq.rest ? { rest: true } : {},
        sq.gone && Object.keys(sq.gone).length ? { gone: Object.entries(sq.gone).map(([id, g]) => ({ name: g.name, squid: sq.has.includes(id) })) } : {}),
      hand: h && {
        id: h.id, phase: h.phase, board: h.board,
        pot: h.players.reduce((s, p) => s + p.total, 0),
        currentBet: h.currentBet, minRaise: h.minRaise, toAct: h.toAct,
        timeLeft: h.toAct >= 0 ? Math.max(0, h.deadline - Date.now()) : 0,
        players: h.players.map(p => ({
          seat: p.seat, bet: p.bet, total: p.total, folded: p.folded, allIn: p.allIn, last: p.last, bankOn: !!p.bankUse,
          cards: (p.seat === mySeat || (h.reveal && !p.folded)) ? p.cards : (done && h.result.shown[p.seat]) || null
        })),
        fair: {
          commitment: h.commitment, order: h.order,
          seedsIn: Object.keys(h.clientSeeds).map(Number),
          clientSeeds: h.seedsFinal,
          serverSeed: done ? h.serverSeed : null
        },
        rit: h.phase === 'rit' ? { votes: h.ritVotes } : null,
        board2: h.board2Show || null,
        rabbit: h.rabbit || null,
        equity: h.phase === 'runout' ? h.equity || null : null,
        result: h.result
      },
      // 一手进行中，参与这手的人按这手开始前的筹码算，打完才更新，这样任何时候净值加起来都是 0
      ledger: [...this.ledger].map(([id, l]) => {
        const i = this.seatOf(id), st = this.inHand() ? h.start.find(x => x.pid === id) : null;
        const stack = st ? (st.left != null ? st.stack - st.left : st.stack) : i >= 0 ? this.seats[i].stack : 0;
        return { name: l.name, buyIn: l.buyIn, buyOut: l.buyOut, stack, seated: i >= 0, net: l.buyOut + stack - l.buyIn };
      }).reduce((rows, l) => { // 同名的合并成一行（同一个人换了手机 / 浏览器重新进来会有多条）
        const key = String(l.name).trim().toLowerCase(), m = rows.find(r => r.key === key);
        if (!m) rows.push(Object.assign({ key }, l));
        else { m.buyIn += l.buyIn; m.buyOut += l.buyOut; m.stack += l.stack; m.net += l.net; if (l.seated) { m.seated = true; m.name = l.name; } }
        return rows;
      }, []).map(({ key, ...l }) => l),
      log: this.log.slice(-200),
      // 历史牌局：只带上自己的底牌和已经亮出的牌
      history: this.history.map(r => {
        const cards = Object.assign({}, r.shown);
        const me = r.players.find(p => p.pid === pid);
        if (me) cards[me.seat] = r.holes[me.seat];
        return {
          handNo: r.handNo, handId: r.handId, ts: r.ts, button: r.button, pot: r.pot,
          commitment: r.commitment, serverSeed: r.serverSeed, clientSeeds: r.clientSeeds, n: r.n, order: r.order,
          board: r.board, board2: r.board2, rabbit: r.rabbit || null, won: r.won, names: r.names, mucked: r.mucked || [], cards, actions: r.actions,
          players: r.players.map(p => ({ seat: p.seat, name: p.name, stack: p.stack }))
        };
      })
    };
  }

  // 完整文字记录（供下载）
  logText() {
    return this.log.map(e => `[${new Date(e.ts).toISOString().replace('T', ' ').slice(0, 19)}] ${e.kind === 'chat' ? '(聊天) ' : ''}${e.text}`).join('\n');
  }
}

module.exports = { Table, MAX_SEATS };
