'use strict';
/* 浏览器端。与公平性有关的部分集中在 fairStep()：提交种子、核对种子被采用、结束后重算验证。 */
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const randHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
const store = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }
};

const roomMatch = location.pathname.match(/^\/r\/([a-z0-9]{4,24})$/);
if (!roomMatch) initLobby(); else initTable(roomMatch[1]);

function initLobby() {
  $('#lobby').hidden = false;
  $('#lobbyName').value = store.get('fp_name') || '';
  $('#create').onclick = () => {
    store.set('fp_name', $('#lobbyName').value.trim());
    location.href = '/r/' + Array.from(crypto.getRandomValues(new Uint8Array(8)), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
  };
}

function initTable(roomId) {
  $('#app').hidden = false;
  $('#logDl').href = '/api/log/' + roomId;
  // 身份令牌：每个标签页一个玩家。第一个标签页沿用保存的身份（关掉重开还是同一个人），
  // 同一浏览器里再开的标签页如果发现身份已被占用，就生成一个新的。
  let token = null;
  const validTok = t => /^[a-f0-9]{32}$/.test(t || '');
  const sess = { get: k => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} } };
  function resolveToken(cb) {
    const bc = window.BroadcastChannel ? new BroadcastChannel('fp_' + roomId) : null;
    const done = t => {
      token = t; sess.set('fp_token_' + roomId, t);
      if (bc) bc.onmessage = e => { if (e.data && e.data.q === token) bc.postMessage({ a: token }); };
      cb();
    };
    const mine = sess.get('fp_token_' + roomId);
    if (validTok(mine)) return done(mine);
    const saved = store.get('fp_token');
    if (!validTok(saved)) { const t = randHex(16); store.set('fp_token', t); return done(t); }
    if (!bc) return done(saved);
    let taken = false;
    bc.onmessage = e => { if (e.data && e.data.a === saved) taken = true; };
    bc.postMessage({ q: saved });
    setTimeout(() => done(taken ? randHex(16) : saved), 250);
  }
  let ws, S = null, toastTimer, sitSeat = -1;
  let barKey = '', logKey = '', histKey = '', logFilter = 'all', seenChatTs = Date.now(), wasMyTurn = false, prevMyTurn = false;
  const fair = {}; // 手牌ID -> 本地记录（第一次看到的承诺、我提交的种子、我看到的牌、验证结果）

  const sendMsg = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
  }
  let audio;
  // 浏览器要求先有一次点击/触摸才允许出声：第一次点页面时就把声音通道准备好，之后切到别的标签页也能响
  function unlockAudio() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
    } catch {}
  }
  for (const ev of ['pointerdown', 'keydown', 'touchend']) document.addEventListener(ev, unlockAudio, true);

  // 轮到自己：提示音（设置里开了震动的再加震动）；页面不在前台时再闪标签页标题、弹系统通知，过一会儿还没操作再响一次
  const TITLE = document.title;
  let titleTimer = null, remindTimer = null, turnNote = null;
  function stopTurnAlert() {
    clearInterval(titleTimer); clearTimeout(remindTimer); titleTimer = remindTimer = null;
    document.title = TITLE;
    if (turnNote) { try { turnNote.close(); } catch {} turnNote = null; }
  }
  function turnAlert() {
    stopTurnAlert();
    sfx('turn');
    vibe([200, 100, 200]);
    if (!document.hidden) return;
    let on = false;
    titleTimer = setInterval(() => { on = !on; document.title = on ? '🔔 轮到你了！' : TITLE; }, 1000);
    if (store.get('fp_notify') === 'on' && window.Notification && Notification.permission === 'granted') {
      try {
        turnNote = new Notification('轮到你了', { body: '公证扑克：该你行动了', tag: 'fp-turn', renotify: true, requireInteraction: true });
        turnNote.onclick = () => { window.focus(); turnNote.close(); };
      } catch {}
    }
    remindTimer = setTimeout(() => { if (document.hidden && wasMyTurn) sfx('turn'); }, 8000);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearInterval(titleTimer); titleTimer = null; document.title = TITLE; } });

  // 简单音效：全部用浏览器现场合成，不加载任何音频文件。notes 是 [频率, 开始秒, 时长, 波形, 音量]
  const SFX = {
    check: [[190, 0, 0.05, 'sine', 0.25], [170, 0.11, 0.06, 'sine', 0.25]],             // 敲两下桌子
    chip: [[1900, 0, 0.03, 'triangle', 0.12], [2500, 0.045, 0.03, 'triangle', 0.1], [2100, 0.09, 0.04, 'triangle', 0.08]], // 筹码
    fold: [[320, 0, 0.12, 'sine', 0.08, 140]],                                         // 轻轻滑下去
    card: [[900, 0, 0.035, 'triangle', 0.1, 300]],                                     // 发一张牌
    win: [[523, 0, 0.12, 'sine', 0.12], [659, 0.11, 0.12, 'sine', 0.12], [784, 0.22, 0.22, 'sine', 0.12]], // 赢了
    allin: [[220, 0, 0.18, 'sawtooth', 0.06], [330, 0.12, 0.25, 'sawtooth', 0.06]],     // 全下
    tick: [[1000, 0, 0.04, 'square', 0.05]],                                           // 时间快到了
    turn: [[784, 0, 0.16, 'sine', 0.3], [1047, 0.17, 0.16, 'sine', 0.3], [1319, 0.34, 0.3, 'sine', 0.3]] // 轮到你了：比别的音效响、上扬三声
  };
  function sfx(name, at) {
    if (store.get('fp_sound') === 'off' || !SFX[name]) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const t0 = audio.currentTime + (at || 0);
      for (const [f, start, dur, type, vol, slideTo] of SFX[name]) {
        const o = audio.createOscillator(), g = audio.createGain();
        o.type = type;
        o.frequency.setValueAtTime(f, t0 + start);
        if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + start + dur);
        g.gain.setValueAtTime(vol, t0 + start);
        g.gain.exponentialRampToValueAtTime(0.001, t0 + start + dur);
        o.connect(g); g.connect(audio.destination);
        o.start(t0 + start); o.stop(t0 + start + dur + 0.02);
      }
    } catch {}
  }
  // 根据新出现的牌局记录决定放什么声音
  function sfxFor(text) {
    if (/翻牌：/.test(text)) { sfx('card'); sfx('card', 0.12); sfx('card', 0.24); }
    else if (/转牌：|河牌：/.test(text)) sfx('card');
    else if (/ 赢得 /.test(text)) sfx('win');
    else if (/^全下，/.test(text)) sfx('allin');
    else if (/ 过牌$/.test(text)) sfx('check');
    else if (/ (跟注|下注|加注到) \d+/.test(text) || /下(小|大)盲/.test(text)) sfx('chip');
    else if (/ (弃牌|盖牌)$/.test(text)) sfx('fold');
  }

  // 服务器更新：旧服务器冻结后，轮询到新服务器已上线就立刻断开重连过去
  let updTimer = null;
  function watchUpdate() {
    if (!S.frozen) { clearInterval(updTimer); updTimer = null; return; }
    if (updTimer) return;
    const boot = S.boot;
    updTimer = setInterval(() => {
      fetch('/api/boot', { cache: 'no-store' }).then(r => r.ok ? r.text() : boot).then(b => {
        if (b === boot) return;
        clearInterval(updTimer); updTimer = null;
        try { ws.close(); } catch {}
      }).catch(() => {});
    }, 2000);
  }

  function connect() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onopen = () => sendMsg({ t: 'join', room: roomId, token, name: store.get('fp_name') || '' });
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.t === 'error') return toast(m.msg);
      if (m.t === 'state') {
        if (!m.history) m.history = S ? S.history : []; // 历史没变时服务器不重发，沿用上一份
        S = m; fairStep(); render(); watchUpdate();
      }
    };
    ws.onclose = () => { clearInterval(updTimer); updTimer = null; $('#msg').textContent = '连接断开，正在重连…'; setTimeout(connect, 1500); };
  }

  // ---------- 公证：浏览器这一侧 ----------
  function fairStep() {
    const h = S.hand;
    if (!h) return;
    const me = S.you.seat;
    const rec = fair[h.id] || (fair[h.id] = { commitment: h.fair.commitment, problems: [] });
    const flag = p => { if (!rec.problems.includes(p)) rec.problems.push(p); };

    // 承诺一旦公布就不能变
    if (h.fair.commitment !== rec.commitment) flag('服务器中途更换了承诺');

    // 看到承诺之后才提交自己的种子
    if (h.phase === 'seeding' && h.fair.order.includes(me) && !rec.mySeed) {
      const custom = $('#mySeed').value.trim();
      rec.mySeed = /^[A-Za-z0-9_-]{1,64}$/.test(custom) ? custom : randHex(16);
      sendMsg({ t: 'seed', seed: rec.mySeed });
    }
    // 发牌前服务器公布全部种子：确认我的种子被原样采用
    if (h.fair.clientSeeds && rec.mySeed && !rec.seedChecked) {
      rec.seedChecked = true;
      const mine = h.fair.clientSeeds.find(c => c.seat === me);
      if (!mine || mine.seed !== rec.mySeed) {
        if (mine && mine.seed === 'absent') rec.note = '你的种子提交超时，这手牌没有包含你的随机性';
        else flag('服务器公布的种子与你提交的不一致');
      }
    }
    // 记下牌局中实际看到的牌
    const mp = h.players.find(p => p.seat === me);
    if (mp && mp.cards && mp.cards.length === 2) rec.myCards = mp.cards;

    // 结束后：服务器公开 serverSeed，重算整副牌
    if (h.phase === 'done' && h.fair.serverSeed) {
      try {
        const v = Fair.verify({ commitment: rec.commitment, serverSeed: h.fair.serverSeed, clientSeeds: h.fair.clientSeeds, handId: h.id, n: h.fair.order.length });
        if (!v.commitmentOk) flag('服务器种子与开局承诺的哈希不符');
        const idx = h.fair.order.indexOf(me);
        if (rec.myCards && idx >= 0 && v.holes[idx].join() !== rec.myCards.join()) flag('你的底牌与重算结果不符');
        if (h.board.join() !== v.board.slice(0, h.board.length).join()) flag('公共牌与重算结果不符');
        if (h.rabbit && h.rabbit.join() !== v.board.slice(h.board.length).join()) flag('未发的公共牌与重算结果不符');
        for (const seat in h.result.shown) {
          const real = v.holes[h.fair.order.indexOf(Number(seat))];
          if (h.result.shown[seat].some((c, j) => c && c !== real[j])) flag('亮出的牌与重算结果不符');
        }
        const b2 = h.result.board2;
        if (b2) { // 发两次：第二次的公共牌同样必须来自这副牌的固定位置
          const k = h.board.filter((c, i) => c === b2[i]).length;
          if (Fair.secondBoard(v.deck, h.fair.order.length, k).join() !== b2.join()) flag('第二次的公共牌与重算结果不符');
        }
      } catch (e) { flag('验证数据格式错误：' + e.message); }
      rec.verified = rec.problems.length === 0;
    }
    if (rec.problems.length && !rec.alerted) { rec.alerted = true; toast('⚠ 公证异常：' + rec.problems[0]); }
  }

  // ---------- 渲染 ----------
  const SUIT = { c: '♣', d: '♦', h: '♥', s: '♠' };
  // 发牌动画：每张牌第一次出现（或由牌背翻成牌面）时滑入，同一批新牌依次错开
  let seenHand = null, seen = new Set(), dealN = 0;
  const cardHtml = (c, key, extra) => {
    let cls = extra || '', st = '';
    if (typeof key === 'string') {
      const k = key + (c ? 'f' : 'b');
      if (!seen.has(k)) { seen.add(k); cls = ' deal'; st = ` style="animation-delay:${dealN++ * 120}ms"`; }
    }
    return c
      ? `<span class="card${cls} s${c[1]} ${c[1] === 'h' || c[1] === 'd' ? 'red' : ''}"${st}>${c[0] === 'T' ? '10' : c[0]}<i>${SUIT[c[1]]}</i></span>`
      : `<span class="card back${cls}"${st}></span>`;
  };
  // 10 个座位在桌边的位置（百分比），0 号位在正下方，顺时针。
  // 两侧的座位避开公共牌所在的那一行；BET 是各座位下注筹码的位置，同样避开公共牌
  // 11 人桌的座位和下注位置：人数上限设为 11、或 11 号位有人时才用，否则还是 10 人桌的布局
  const POS11 = [[50, 88], [25, 86], [12, 67], [12, 42], [16, 20], [36, 10], [64, 10], [84, 20], [88, 42], [88, 67], [75, 86]];
  const BET11 = [[50, 71], [36, 73], [24, 65], [22, 40], [27, 29], [39, 26], [61, 26], [73, 29], [78, 40], [76, 65], [64, 73]];
  const POS = [[50, 88], [22, 84], [10, 64], [10, 34], [24, 13], [50, 10], [76, 13], [90, 34], [90, 64], [78, 84]];
  const BET = [[50, 71], [35, 72], [24, 67.5], [24, 40], [33, 26], [50, 27], [67, 26], [76, 40], [76, 67.5], [65, 72]];
  const PHASE = { seeding: '交换种子中…', preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌', rit: '全下！是否发两次？', runout: '全下，发牌中…', done: '' };
  const hhmm = ts => new Date(ts).toTimeString().slice(0, 5);

  function render() {
    const h = S.hand, me = S.you.seat, seated = me >= 0;
    if ((h && h.id) !== seenHand) { seenHand = h && h.id; seen = new Set(); }
    dealN = 0;
    $('#blinds').textContent = `盲注 ${S.config.sb}/${S.config.bb} · 第 ${S.handNo} 手`;

    // 座位：自己始终显示在正下方
    const shift = seated ? me : 0;
    let html = '';
    const NSEATS = S.config.maxSeats > 10 || S.seats[10] ? 11 : 10;
    const POSN = NSEATS === 11 ? POS11 : POS, BETN = NSEATS === 11 ? BET11 : BET;
    const full = S.seats.filter(Boolean).length >= (S.config.maxSeats || 10); // 人满了就不再显示「坐下」
    for (let i = 0; i < NSEATS; i++) {
      const k = (i - shift + NSEATS) % NSEATS;
      const s = S.seats[i], pos = POSN[k];
      const p = h && h.players.find(q => q.seat === i);
      const style = `--x:${pos[0]}%;--y:${pos[1]}%`; // 实际位置在样式表里算：窄屏、矮屏时不让座位超出牌桌区域
      if (!s) {
        html += `<div class="seat empty" style="${style}">${seated || full ? '' : `<button data-sit="${i}">坐下</button>`}</div>`;
        continue;
      }
      const turn = h && h.toAct === i;
      const done = h && h.phase === 'done';
      const won = done && h.result.won[i];
      let cards = '';
      if (p && h.phase !== 'seeding' && (p.cards || !p.folded)) {
        // 自己的牌：已经亮给别人的那几张加上金色描边和「已亮」角标
        const mineShown = i === me && done ? h.result.shown[i] || [] : [];
        // 摊牌比不过的人：牌背朝下推进牌堆（主流扑克软件的 muck 动画），只在第一次出现时播放
        const muck = done && h.result.mucked && h.result.mucked.includes(i) && !h.result.shown[i];
        const muckFirst = muck && !seen.has('mk' + h.id + i);
        if (muck) seen.add('mk' + h.id + i);
        cards = `<div class="cards ${p.folded && !(done && h.result.shown[i]) ? 'folded' : ''}${muck ? ' mucked' + (muckFirst ? ' go' : '') : ''}">${p.cards ? p.cards.map((c, j) => cardHtml(c, 's' + i + j, mineShown[j] ? ' shownCard' : '')).join('') : cardHtml(null, 's' + i + '0') + cardHtml(null, 's' + i + '1')}</div>`;
      }
      let tag = '';
      const eq = h && h.equity && h.equity[i] != null ? `<b class="eq">${h.equity[i]}%</b>` : '';
      if (won) tag = `<div class="tag win">+${won}${h.result.names[i] ? ' ' + h.result.names[i] : ''}</div>`;
      else if (done && p && h.result.names[i]) tag = `<div class="tag">${h.result.names[i]}</div>`;
      else if (p && p.last) tag = `<div class="tag ${p.folded ? '' : 'act'}">${esc(p.last)}</div>`;
      else if (s.wait) tag = '<div class="tag">下一手入局</div>';
      else if (s.setTo != null) tag = `<div class="tag">下手改为 ${s.setTo}</div>`;
      else if (s.adj) tag = `<div class="tag">下手 ${s.adj > 0 ? '+' : '−'}${Math.abs(s.adj)}</div>`;
      else if (s.addOn) tag = `<div class="tag">下手 +${s.addOn}</div>`;
      else if (s.sitOut) tag = '<div class="tag">暂离</div>';
      else if (!s.online) tag = '<div class="tag">掉线</div>';
      else if (i === me && S.you.hand && !done) tag = `<div class="tag">${S.you.hand}</div>`;
      // 鱿鱼结算：输家头上跳出扣掉的数并抖一下，其他人跳出加的数；第一次出现时播动画，之后保持显示到下一手
      let sq = '', sqLose = false;
      const sr = done && h.result.squid;
      if (sr && sr.each > 0 && (sr.loser === i || sr.to.includes(i))) {
        sqLose = sr.loser === i;
        const first = !seen.has('sq' + i);
        seen.add('sq' + i);
        sq = `<b class="sqFx ${sqLose ? 'lose' : 'gain'}${first ? ' pop' : ''}">🦑 ${sqLose ? '−' + sr.each * sr.to.length : '+' + sr.each}</b>`;
        if (first && sqLose && i === me) buzz();
        sqLose = sqLose && first;
      }
      html += `<div class="seat ${sqLose ? 'sqShake ' : ''}${turn ? 'turn' : ''} ${turn && p && p.bankOn ? 'bank' : ''} ${i === me ? 'me' : ''} ${won ? 'winner' : ''} ${p && p.folded ? 'out' : ''}" style="${style}">
        ${sq}${cards}
        ${S.button === i && h ? '<b class="dealer">D</b>' : ''}${eq}${s.squid ? '<b class="squid" title="已有鱿鱼">🦑</b>' : ''}
        <div class="plate">
          <div class="name">${s.owner ? '★ ' : ''}${esc(s.name)}</div><div class="stack">${s.stack}</div>
          ${turn ? `<div class="clock"><i style="animation-duration:${h.timeLeft}ms"></i></div>` : ''}
        </div>
        ${tag}
      </div>`;
      if (p && p.bet > 0 && !done) {
        html += `<div class="chip" style="left:${BETN[k][0]}%;top:${BETN[k][1]}%">${p.bet}</div>`;
      }
    }
    $('#seats').innerHTML = html;

    const b2 = h && h.board2;
    $('#board').innerHTML = !h ? '' : b2
      ? `<div class="brow"><em>第一次</em>${h.board.map((c, j) => cardHtml(c, 'b' + j)).join('')}</div><div class="brow"><em>第二次</em>${b2.map((c, j) => (c === h.board[j] ? '<span class="card ghost"></span>' : cardHtml(c, 'c' + j))).join('')}</div>`
      : `<div class="brow">${h.board.map((c, j) => cardHtml(c, 'b' + j)).join('')}${h.rabbit ? `<span class="rabbit">${h.rabbit.map((c, j) => cardHtml(c, 'r' + j)).join('')}</span>` : ''}</div>`;
    $('#board').classList.toggle('twice', !!b2);
    $('#awayTop').hidden = $('#standTop').hidden = !seated;
    if (seated) $('#awayTop').textContent = S.seats[me].sitOut ? '我回来了' : '暂离';
    mergeLog();
    // 底池只算前几轮已经收进去的；本轮各人面前的下注单独显示在座位旁，这里另给一个合计
    const inRound = h && h.phase !== 'done' ? h.players.reduce((x, p) => x + p.bet, 0) : 0;
    $('#pot').innerHTML = h && h.pot ? `底池 ${h.pot - inRound}${inRound ? `<small>加本轮下注共 ${h.pot}</small>` : ''}` : '';
    let msg = '';
    const nSeated = S.seats.filter(Boolean).length;
    if (!h || h.phase === 'done') {
      if (!S.running) msg = nSeated < 2 ? '等待至少两位玩家入座' : '等待房主开始';
      else msg = '下一手即将开始';
      if (S.updating) msg = '服务器更新中，约一分钟后自动继续，记录都会保留';
    } else msg = PHASE[h.phase];
    if (S.updating && h && h.phase !== 'done') msg += ' · 这手打完后服务器更新';
    $('#msg').textContent = msg;
    const own = S.seats.find(x => x && x.owner);
    $('#owner').innerHTML = `房主：${own ? esc(own.name) : '未入座'}<b>盲注 ${S.config.sb} / ${S.config.bb}</b>`;
    $('#squidInfo').textContent = !S.squid ? '' : S.squid.rest ? '🦑 鱿鱼停一手，下一手重新开始'
      : `🦑 鱿鱼 ${S.squid.total ? `已发 ${S.squid.given}/${S.squid.total}` : '新一轮'} · 每个 ${S.squid.amt}${S.squid.gone ? ` · 已离桌：${S.squid.gone.map(g => g.name + (g.squid ? '🦑' : '')).join('、')}` : ''}`;

    const myTurn = !!h && h.toAct === me;
    if (myTurn && !wasMyTurn) setDock(false); // 轮到自己时自动收起聊天，露出操作按钮
    wasMyTurn = myTurn;
    if (myTurn && !prevMyTurn) turnAlert();
    else if (!myTurn && prevMyTurn) stopTurnAlert();
    prevMyTurn = myTurn;

    $('#reqs').innerHTML = S.requests.map(r =>
      `<div class="req"><span><b>${esc(r.name)}</b> 申请坐 ${r.seat + 1} 号位，带入 ${r.amount}</span><button data-ok="${esc(r.id)}" class="primary">同意</button><button data-no="${esc(r.id)}">拒绝</button></div>`).join('');
    renderBar();
    renderFair();
    renderLog();
    renderLedger();
    renderHist();
    renderMenu();
  }

  function renderBar() {
    const h = S.hand, me = S.you.seat, bar = $('#bar');
    const seat = me >= 0 ? S.seats[me] : null;
    const shown = h && h.result ? JSON.stringify(h.result.shown) : 0;
    const key = JSON.stringify([me, S.running, S.you.admin, S.you.pending, S.you.pre, h && [h.id, h.phase, h.toAct, h.currentBet, shown, !!h.rabbit, h.rit && Object.keys(h.rit.votes).length], seat && [seat.stack, seat.sitOut, seat.bank], S.seats.filter(Boolean).length]);
    if (key === barKey) return; // 避免重绘打断正在拖动的滑杆
    barKey = key;
    const idle = !h || h.phase === 'done';
    if (!seat) {
      bar.innerHTML = S.you.pending
        ? '<div class="acts idle"><span class="dim">已申请入座，等待房主批准…</span><button data-m="cancelReq">取消申请</button></div>'
        : '<span class="dim">点击空位坐下；点左上角「邀请」把链接发给朋友</span>';
      bar.onclick = e => { const b = e.target.closest('button'); if (b) sendMsg({ t: 'cancelReq' }); };
      return;
    }

    if (h && h.phase === 'rit') {
      const p = h.players.find(q => q.seat === me);
      const can = p && !p.folded && !(me in h.rit.votes);
      bar.innerHTML = can
        ? '<div class="acts"><button data-rit="1" class="primary">发两次</button><button data-rit="0">只发一次</button></div><span class="dim">所有还在局里的人都同意才会发两次</span>'
        : '<span class="dim">等待玩家决定是否发两次…</span>';
      bar.onclick = e => { const b = e.target.closest('[data-rit]'); if (b) sendMsg({ t: 'rit', yes: b.dataset.rit === '1' }); };
      return;
    }
    if (h && h.toAct === me) {
      const p = h.players.find(q => q.seat === me);
      const toCall = Math.min(h.currentBet - p.bet, seat.stack);
      const maxTo = p.bet + seat.stack;
      const minTo = Math.min(h.currentBet + h.minRaise, maxTo);
      const canRaise = maxTo > h.currentBet;
      const verb = h.currentBet ? '加注' : '下注';
      // 底池比例：总底池（之前几轮 + 本轮所有人已经下的注）直接乘比例，不够最小加注额时取最小加注
      // 满池：先跟注，再加「跟注后的底池」那么多（标准的满池加注）
      const potTo = f => Math.max(minTo, Math.min(maxTo, Math.round(f >= 1 ? h.currentBet + h.pot + toCall : h.pot * f)));
      const setTo = v => {
        v = Math.max(minTo, Math.min(maxTo, Math.round(Number(v) || minTo)));
        $('#raiseRange').value = v; $('#raiseNum').value = v;
        $('#raiseVal').textContent = v + (v >= maxTo ? '（全下）' : '');
        $('#raisePct').textContent = h.pot > 0 ? `${verb}到 ${v}，相当于 ${Math.round(v / h.pot * 100)}% 底池` : '';
      };
      // 第一层：三个主按钮，彼此分开；这一层没有任何能直接全下的按钮
      // 常用加注额直接放在第一层：点一下只是带着这个数进入金额面板，还要再点「确认」才会下注
      const clampTo = v => Math.max(minTo, Math.min(maxTo, Math.round(v)));
      const bb = S.config.bb;
      let quick = h.phase === 'preflop' && h.currentBet <= bb
        ? [['2倍大盲', clampTo(bb * 2)], ['3倍', clampTo(bb * 3)], ['4倍', clampTo(bb * 4)]]
        : [['½池', potTo(0.5)], ['¾池', potTo(0.75)], ['满池', potTo(1)]];
      quick = quick.filter((q, i) => quick.findIndex(x => x[1] === q[1]) === i);
      // 主按钮固定四格（跟注 / 加注 / 过牌 / 弃牌），位置永远不变，用不了的那格变灰，和 Poker Now 一样
      const bankBtn = !S.config.timeBank ? '' : p.bankOn
        ? '<button class="bankBtn on" disabled>延时卡已启用</button>'
        : `<button data-a="extend" class="bankBtn" ${seat.bank > 0 ? '' : 'disabled'}>启用延时卡（${seat.bank} 秒）</button>`;
      const main = () => {
        bar.innerHTML = `<div class="turnLine"><b class="yourTurn">● 轮到你了</b>${bankBtn}</div>
        ${canRaise ? `<div class="quick"><span>${verb}</span>${quick.map(q => `<button data-q="${q[1]}">${q[0]}<i>${q[1]}</i></button>`).join('')}</div>` : ''}
        <div class="acts four">
          <button data-a="call" class="go" ${toCall > 0 ? '' : 'disabled'}>跟注${toCall > 0 ? ' ' + toCall : ''}${toCall > 0 && toCall >= seat.stack ? '<i>全下</i>' : ''}</button>
          <button data-a="open" class="go" ${canRaise ? '' : 'disabled'}>${verb}</button>
          <button data-a="check" class="go" ${toCall > 0 ? 'disabled' : ''}>过牌</button>
          <button data-a="fold" class="no">弃牌</button>
        </div>`;
      };
      // 第二层：选金额。滑杆和快捷档位只改数字，点「确认」才下注
      const panel = () => {
        bar.innerHTML = `<div class="potInfo">底池共 ${h.pot}${toCall ? ` · 跟注需 ${toCall}` : ''} · 你还有 ${seat.stack} · <b id="raisePct"></b></div>
        <div class="sizer">
          <button data-to="${minTo}">最小</button><button data-to="${potTo(0.5)}">½池</button><button data-to="${potTo(0.75)}">¾池</button><button data-to="${potTo(1)}">满池</button>
          <span class="grow"></span><button data-to="${maxTo}" class="danger">全下</button>
        </div>
        <div class="sizer">
          <button data-step="-1" class="pm">−</button>
          <input id="raiseNum" type="number" inputmode="numeric" min="${minTo}" max="${maxTo}" value="${minTo}">
          <button data-step="1" class="pm">+</button>
          <input id="raiseRange" type="range" min="${minTo}" max="${maxTo}" value="${minTo}" step="1">
        </div>
        <div class="acts main">
          <button data-a="back">返回</button>
          <button data-a="raise" class="raise">确认${verb}到 <b id="raiseVal">${minTo}</b></button>
        </div>`;
        setTo(minTo);
        $('#raiseRange').oninput = e => setTo(e.target.value);
        $('#raiseNum').onchange = e => setTo(e.target.value);
      };
      main();
      // 按钮刚出现的一瞬间不响应，防止手指正好按在原来「提前操作」的位置上
      const armAt = Date.now() + 400;
      bar.classList.add('arming');
      setTimeout(() => bar.classList.remove('arming'), 400);
      let sent = false;
      const fire = (b, msg) => { // 点下去立刻有反馈：按钮变成「已选」，其余变灰，等服务器确认
        sent = true;
        buzz();
        bar.querySelectorAll('button').forEach(x => { x.disabled = true; });
        b.classList.add('sent');
        sendMsg(msg);
        setTimeout(() => { if (barKey === key) { barKey = ''; if (S) renderBar(); } }, 2500); // 没收到回应就恢复
      };
      bar.onclick = async e => {
        const b = e.target.closest('button');
        if (!b || sent || Date.now() < armAt) return;
        const a = b.dataset.a;
        if (b.dataset.to) return setTo(b.dataset.to);
        if (b.dataset.step) return setTo(Number($('#raiseNum').value) + Number(b.dataset.step) * S.config.bb);
        if (b.dataset.q) { panel(); return setTo(b.dataset.q); }
        if (a === 'open') return panel();
        if (a === 'back') return main();
        if (a === 'extend') { b.disabled = true; buzz(); return sendMsg({ t: 'extend' }); }
        if (a === 'fold') {
          if (toCall === 0 && !(await ask('现在可以免费过牌，确定要做一次没必要的弃牌吗？', '确认弃牌', 'fp_skipFold'))) return;
          return fire(b, { t: 'act', a: 'fold' });
        }
        if (a === 'call') {
          if (toCall >= seat.stack && !(await ask(`跟注需要全下 ${toCall}，确定吗？`, `全下 ${toCall}`))) return;
          return fire(b, { t: 'act', a: 'call' });
        }
        if (a === 'check') return fire(b, { t: 'act', a: 'check' });
        if (a === 'raise') {
          const amount = Number($('#raiseNum').value);
          if (amount >= maxTo) { if (!(await ask(`确定全下 ${amount} 吗？`, `全下 ${amount}`))) return; }
          else if (amount - p.bet > seat.stack / 2 && !(await ask(`${verb}到 ${amount}，超过你剩余筹码的一半，确定吗？`, `${verb}到 ${amount}`))) return;
          return fire(b, { t: 'act', a: 'raise', amount });
        }
      };
      return;
    }
    // 还没轮到自己：可以预选操作，轮到时服务器自动执行（切到别的应用也生效）
    const mp = h && h.players.find(q => q.seat === me);
    if (mp && !mp.folded && !mp.allIn && ['preflop', 'flop', 'turn', 'river'].includes(h.phase)) {
      const pre = S.you.pre;
      const who = h.toAct >= 0 && S.seats[h.toAct] ? '等待 ' + esc(S.seats[h.toAct].name) + ' 行动 · ' : '';
      const tick = v => (pre === v ? '☑ ' : '');
      bar.innerHTML = `<div class="turnLine"><span class="dim">${who}可提前选好，轮到你时自动执行</span></div>
      <div class="acts four pre">
        <button data-pre="checkfold" class="${pre === 'checkfold' ? 'on' : ''}">${tick('checkfold')}过牌/弃牌</button>
        <button disabled>加注</button>
        <button data-pre="check" class="go ${pre === 'check' ? 'on' : ''}">${tick('check')}过牌</button>
        <button data-pre="fold" class="no ${pre === 'fold' ? 'on' : ''}">${tick('fold')}弃牌</button>
      </div>`;
      bar.onclick = async e => {
        const b = e.target.closest('[data-pre]');
        if (!b) return;
        const v = S.you.pre === b.dataset.pre ? null : b.dataset.pre;
        // 只是提醒：目前没人下注时提前选弃牌，问一句，玩家仍然可以坚持弃
        if (v === 'fold' && mp.bet >= h.currentBet && !(await ask('目前没有人下注，轮到你时可能可以免费过牌。仍要提前选弃牌吗？', '仍然弃牌'))) return;
        buzz();
        sendMsg({ t: 'pre', v });
      };
      return;
    }
    let btns = '';
    const inThis = h && h.players.some(q => q.seat === me);
    if (seat.sitOut) btns += '<button data-m="back" class="primary">我回来了</button>';
    if (seat.stack === 0 && (idle || !inThis)) btns += '<button data-m="rebuy" class="primary">补充筹码</button>';
    if (h && h.phase === 'done' && inThis) { // 亮牌：两张都亮，或者只亮其中一张（亮过的不再出现）
      const mp = h.players.find(q => q.seat === me), sh = h.result.shown[me] || [null, null];
      // 和 Poker Now 一样：底部摆出自己的两张手牌，点哪张就把哪张亮给所有人；亮过的描金边、不能再点
      if (mp && mp.cards && mp.cards.length === 2) {
        btns += `<div class="showRow"><span class="dim">${sh[0] && sh[1] ? '两张都已亮出' : '点牌亮给大家'}</span>${mp.cards.map((c, j) =>
          `<button class="showBtn${sh[j] ? ' on' : ''}" data-m="show" data-i="${j}" ${sh[j] ? 'disabled' : ''}>${cardHtml(c)}<em>${sh[j] ? '已亮' : '点击亮牌'}</em></button>`).join('')}</div>`;
      }
    }
    if (h && h.phase === 'done' && h.board.length < 5 && !h.rabbit) btns += '<button data-m="rabbit">看未发的牌</button>';
    if (!S.running && idle && S.you.admin) btns += '<button data-m="start" class="primary">开始发牌</button>';
    const waiting = h && h.toAct >= 0 && S.seats[h.toAct] ? '等待 ' + esc(S.seats[h.toAct].name) + ' 行动' : '';
    bar.innerHTML = `<div class="acts idle">${btns || `<span class="dim">${waiting || '&nbsp;'}</span>`}</div>`;
    bar.onclick = e => {
      const b = e.target.closest('button');
      if (!b || !b.dataset.m) return;
      if (b.dataset.m === 'back') sendMsg({ t: 'away', on: false });
      else if (b.dataset.m === 'rebuy') askRebuy();
      else if (b.dataset.m === 'show') { buzz(); sendMsg(b.dataset.i ? { t: 'show', i: Number(b.dataset.i) } : { t: 'show' }); }
      else sendMsg({ t: b.dataset.m });
    };
  }

  function buzz() { vibe(12); }
  // 震动默认关：只有在设置里打开「震动」的人才会震
  function vibe(pattern) { try { if (store.get('fp_vibe') === 'on' && navigator.vibrate) navigator.vibrate(pattern); } catch {} }

  // 完整记录：服务器连上时推最近 200 条，之后只推新增的；进房间时再拉一次全量，按 id 合并，聊天历史就不会被牌局记录挤掉
  let allLog = [], lastLogId = 0, logFetched = false, dockKey = '', chatSeenId = 0, peekTimer = null;
  // 窄屏上聊天栏默认收起，只在点了「聊天」后盖在底部；宽屏上一直显示在左下角
  const dockOpen = () => $('#dock').classList.contains('open') || matchMedia('(min-width: 1150px)').matches;
  const setDock = on => {
    $('#dock').classList.toggle('open', on);
    if (on) {
      $('#chatFab').classList.remove('dot'); $('#chatPeek').classList.remove('new');
      const c = allLog.filter(e => e.kind === 'chat'); if (c.length) chatSeenId = c[c.length - 1].id;
      $('#dockLog').scrollTop = $('#dockLog').scrollHeight;
    }
  };
  function mergeLog() {
    if (!logFetched) {
      logFetched = true;
      fetch('/api/logjson/' + roomId).then(r => r.json()).then(full => {
        const have = new Set(full.map(e => e.id));
        allLog = full.concat(allLog.filter(e => !have.has(e.id)));
        logKey = dockKey = '';
        if (S) render();
      }).catch(() => {});
    }
    const first = lastLogId === 0; // 刚进房间时的那一批旧记录不出声
    for (const e of S.log) if (e.id > lastLogId) { allLog.push(e); lastLogId = e.id; if (!first && e.kind === 'game') sfxFor(e.text); }
    const chats = allLog.filter(e => e.kind === 'chat');
    const key = chats.length + ':' + (chats.length ? chats[chats.length - 1].id : 0);
    if (key === dockKey) return;
    // 聊天栏收起时只留一行：最新一条聊天；来新消息时这一行高亮几秒，聊天按钮上亮红点
    const newest = chats[chats.length - 1];
    $('#chatPeek').textContent = newest ? newest.text : '点这里聊天';
    if (newest && dockKey && logFetched && newest.id > chatSeenId && !dockOpen()) {
      $('#chatPeek').classList.add('new');
      clearTimeout(peekTimer); peekTimer = setTimeout(() => $('#chatPeek').classList.remove('new'), 5000);
      $('#chatFab').classList.add('dot');
    } else if (newest) chatSeenId = Math.max(chatSeenId, newest.id);
    dockKey = key;
    const d = $('#dockLog');
    const stick = d.scrollHeight - d.scrollTop - d.clientHeight < 40;
    d.innerHTML = chats.map(e => `<div class="chat"><time>${hhmm(e.ts)}</time> ${esc(e.text)}</div>`).join('') || '<div class="dim">聊天记录会显示在这里，可以往上翻</div>';
    if (stick) d.scrollTop = d.scrollHeight;
  }

  // 二次确认弹窗：取消在左、确认在右，两个按钮分开
  function ask(msg, okText, skipKey) {
    if (skipKey && sessionStorage.getItem(skipKey)) return Promise.resolve(true); // 勾过「不再提示」
    return new Promise(resolve => {
      const d = $('#confirmDlg');
      $('#confirmMsg').textContent = msg;
      $('#confirmOk').textContent = okText;
      $('#confirmSkipWrap').hidden = !skipKey;
      $('#confirmSkip').checked = false;
      d.onclose = () => {
        const ok = d.returnValue === 'ok';
        if (ok && skipKey && $('#confirmSkip').checked) sessionStorage.setItem(skipKey, '1');
        resolve(ok);
      };
      d.returnValue = 'cancel';
      d.showModal();
    });
  }

  function askRebuy() {
    const seat = S.seats[S.you.seat];
    if (!seat) return;
    const h = S.hand, mp = h && h.phase !== 'done' && h.players.find(q => q.seat === S.you.seat);
    const playing = mp && !mp.folded; // 还在这手牌里：登记后这手结束时到账
    const room = S.config.buyin - seat.stack;
    if (room <= 0 && !playing) return toast('筹码已达带入上限');
    const v = prompt(playing ? `补充多少筹码？这手结束后到账（带入上限 ${S.config.buyin}）` : `补充多少筹码？（最多 ${room}）`, Math.min(playing ? S.config.buyin : room, S.config.bb * 100));
    if (v === null) return;
    sendMsg({ t: 'rebuy', amount: Number(v) });
    if (playing) toast('已登记，这手结束后到账');
  }

  function verifyLink(r) {
    return '/verify.html#' + encodeURIComponent(JSON.stringify({ handId: r.handId, commitment: r.commitment, serverSeed: r.serverSeed, clientSeeds: r.clientSeeds, n: r.n }));
  }
  const fairState = id => {
    const loc = fair[id];
    return !loc ? '' : loc.problems.length ? '<span class="bad">⚠ 发牌异常</span>' : loc.verified ? '<span class="ok">✓ 发牌已验证</span>' : '';
  };

  function renderFair() {
    const h = S.hand, badge = $('#fairBtn');
    const cur = h && fair[h.id];
    const anyBad = Object.values(fair).some(r => r.problems.length);
    const nOk = Object.values(fair).filter(r => r.verified).length;
    badge.className = 'badge ' + (anyBad ? 'bad' : nOk ? 'ok' : '');
    badge.textContent = anyBad ? '⚠ 公证异常' : nOk ? `✓ 公证 ${nOk}` : '公证';

    let now = '';
    if (h) {
      now += `<h3>当前这手 ${esc(h.id)}</h3><dl>
        <dt>服务器承诺（SHA-256）</dt><dd class="mono">${esc(h.fair.commitment)}</dd>
        <dt>玩家种子</dt><dd class="mono">${h.fair.clientSeeds ? h.fair.clientSeeds.map(c => `座位${c.seat + 1}: ${esc(c.seed)}`).join('<br>') : `收集中（${h.fair.seedsIn.length}/${h.fair.order.length}）`}</dd>
        <dt>服务器种子</dt><dd class="mono">${h.fair.serverSeed ? esc(h.fair.serverSeed) : '这手牌结束后公开'}</dd></dl>`;
      if (cur && cur.problems.length) now += `<p class="bad">⚠ ${cur.problems.map(esc).join('；')}</p>`;
      else if (cur && cur.verified) now += '<p class="ok">✓ 已在你的浏览器里重算整副牌，承诺、底牌、公共牌全部吻合。</p>';
      if (cur && cur.note) now += `<p class="dim">${esc(cur.note)}</p>`;
      now += '<p class="hint">之前每一手的验证结果在「历史」里。</p>';
    }
    $('#fairNow').innerHTML = now;
  }

  function renderLog() {
    const open = !$('#logPanel').hidden;
    const last = allLog[allLog.length - 1];
    const unread = allLog.some(e => e.kind === 'chat' && e.ts > seenChatTs);
    if (open && last) seenChatTs = last.ts;
    $('#logBtn').classList.toggle('dot', unread && !open);
    const key = logFilter + allLog.length + (last ? last.id : 0);
    if (!open || key === logKey) return;
    logKey = key;
    const list = $('#logList');
    const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    list.innerHTML = allLog.filter(e => logFilter === 'all' || e.kind === logFilter).map(e =>
      `<div class="logRow ${e.kind} ${e.text.startsWith('——') ? 'sep' : ''}"><time>${hhmm(e.ts)}</time><span>${esc(e.text)}</span></div>`).join('') || '<p class="dim">还没有记录</p>';
    if (stick) list.scrollTop = list.scrollHeight;
  }

  function renderLedger() {
    if ($('#ledgerPanel').hidden) return;
    const rows = S.ledger.slice().sort((a, b) => b.net - a.net).map(l =>
      `<tr><td>${esc(l.name)}${l.seated ? '' : ' <span class="dim">(已离座)</span>'}</td><td>${l.buyIn}</td><td>${l.buyOut}</td><td>${l.stack}</td><td class="${l.net >= 0 ? 'ok' : 'bad'}">${l.net > 0 ? '+' : ''}${l.net}</td></tr>`).join('');
    $('#ledger').innerHTML = rows
      ? `<table><tr><th>玩家</th><th>带入</th><th>带出</th><th>筹码</th><th>净值</th></tr>${rows}</table>` +
        `<p class="hint">${S.hand && S.hand.phase !== 'done' ? '这手还没打完，显示的是这手开始前的数，打完后更新。' : ''}净值合计：${S.ledger.reduce((a, l) => a + l.net, 0)}</p>`
      : '<p class="dim">还没有人入座</p>';
  }

  function renderHist() {
    if ($('#histPanel').hidden) return;
    const key = JSON.stringify(S.history.map(r => [r.handId, r.cards, fairState(r.handId)]));
    if (key === histKey) return; // 不重绘，保持已展开的条目
    histKey = key;
    $('#hist').innerHTML = S.history.map(r => {
      const nameOf = seat => { const p = r.players.find(q => q.seat === seat); return p ? p.name : '座位' + (seat + 1); };
      const winners = Object.keys(r.won).map(s => `${esc(nameOf(Number(s)))} +${r.won[s]}`).join('，');
      const players = r.players.map(p =>
        `<div class="hp"><span>${esc(p.name)} <span class="dim">${p.stack}</span>${r.button === p.seat ? ' <b class="dmark">D</b>' : ''}</span><span>${r.cards[p.seat] ? r.cards[p.seat].map(c => cardHtml(c)).join('') : (r.mucked && r.mucked.includes(p.seat) ? '<span class="dim">盖牌</span>' : '<span class="dim">未亮牌</span>')}${r.names[p.seat] ? ' ' + r.names[p.seat] : ''}</span></div>`).join('');
      return `<details><summary><b>第 ${r.handNo} 手</b> <span class="dim">${hhmm(r.ts)}</span> 底池 ${r.pot} · ${winners}</summary>
        <div class="hboard">${r.board.length ? r.board.map(c => cardHtml(c)).join('') : '<span class="dim">未发公共牌</span>'}</div>
        ${r.rabbit ? `<div class="hboard"><span class="dim">未发的牌 </span>${r.rabbit.map(c => cardHtml(c)).join('')}</div>` : ''}
        ${r.board2 ? `<div class="hboard"><span class="dim">第二次 </span>${r.board2.filter((c, j) => c !== r.board[j]).map(c => cardHtml(c)).join('')} <span class="dim">（前 ${r.board2.filter((c, j) => c === r.board[j]).length} 张是全下前已发出的，两次共用）</span></div>` : ''}
        ${players}
        <div class="hacts">${r.actions.map(a => `<div>${esc(a)}</div>`).join('')}</div>
        <div class="hfair">${fairState(r.handId)} <a href="${verifyLink(r)}" target="_blank">独立验证这手的发牌</a></div>
      </details>`;
    }).join('') || '<p class="dim">还没有打完的牌</p>';
  }

  function renderMenu() {
    if ($('#menuPanel').hidden) return;
    const me = S.you.seat, seat = me >= 0 ? S.seats[me] : null;
    $('#awayBtn').hidden = $('#rebuyBtn').hidden = $('#standBtn').hidden = !seat;
    if (seat) $('#awayBtn').textContent = seat.sitOut ? '我回来了' : '下一手起暂离';
    $('#soundBtn').textContent = '提示音：' + (store.get('fp_sound') === 'off' ? '关' : '开');
    $('#vibeBtn').hidden = !navigator.vibrate;
    $('#vibeBtn').textContent = '震动：' + (store.get('fp_vibe') === 'on' ? '开' : '关');
    $('#notifyBtn').hidden = !window.Notification;
    $('#notifyBtn').textContent = '切出去时弹通知：' + (store.get('fp_notify') === 'on' && window.Notification && Notification.permission === 'granted' ? '开' : '关');
    $('#colorBtn').textContent = '四色牌：' + (store.get('fp_four') === 'on' ? '开' : '关');
    $('#adminNote').textContent = S.you.owner ? '（你是房主）' : S.you.admin ? '（房主不在，你可以代管）' : '（只有房主能修改）';
    $('#adminBox').hidden = !S.you.admin;
    for (const id of ['#cfgSb', '#cfgBb', '#cfgBuyin', '#cfgSecs', '#cfgBank', '#cfgBankHands', '#cfgApprove', '#cfgTwice', '#cfgSquid', '#cfgSquidAmt', '#cfgMax']) $(id).disabled = !S.you.admin;
    if (!$('#menuPanel').dataset.filled) {
      $('#menuPanel').dataset.filled = '1';
      $('#cfgSb').value = S.config.sb; $('#cfgBb').value = S.config.bb; $('#cfgBuyin').value = S.config.buyin;
      $('#cfgSecs').value = S.config.actSecs; $('#cfgBank').value = S.config.timeBank; $('#cfgBankHands').value = S.config.bankHands; $('#cfgApprove').checked = S.config.approve; $('#cfgTwice').value = S.config.runTwice;
      $('#cfgSquid').checked = !!S.config.squid; $('#cfgSquidAmt').value = S.config.squidAmt || 5; $('#cfgMax').value = S.config.maxSeats || 10;
    }
    $('#runBtn').textContent = S.running ? '这手结束后暂停' : '开始发牌';
    $('#adminSeats').innerHTML = S.seats.filter(Boolean).map(s =>
      `<div class="histRow"><span>${esc(s.name)} <span class="dim">${s.stack}</span></span><span><button data-stack="${s.seat}">改筹码</button> <button data-kick="${s.seat}">请离</button>${S.you.owner && !s.owner ? ` <button data-own="${s.seat}">设为房主</button>` : ''}</span></div>`).join('');
  }

  // ---------- 事件 ----------
  $('#seats').onclick = e => {
    const b = e.target.closest('[data-sit]');
    if (!b) return;
    if (S.squid && S.squid.given > 0 && !confirm(`鱿鱼游戏进行中：这一轮已发 ${S.squid.given}/${S.squid.total} 个，每个 ${S.squid.amt}。\n现在入座会从你发到牌的那一手起加入这一轮（鱿鱼总数加 1）。如果最后只剩你没有鱿鱼，要赔给每个有鱿鱼的人 ${S.squid.amt}。\n\n仍然入座？`)) return;
    sitSeat = Number(b.dataset.sit);
    $('#sitName').value = store.get('fp_name') || '';
    const a = $('#sitAmount');
    a.min = S.config.bb; a.max = S.config.buyin; a.value = Math.min(S.config.buyin, S.config.bb * 100);
    $('#sitDlg').showModal();
  };
  $('#sitDlg').onclose = () => {
    if ($('#sitDlg').returnValue !== 'ok') return;
    const name = $('#sitName').value.trim().slice(0, 16);
    store.set('fp_name', name);
    sendMsg({ t: 'sit', seat: sitSeat, name, amount: Number($('#sitAmount').value) });
  };
  $('#copy').onclick = () => {
    const done = () => toast('邀请链接已复制');
    if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(done, () => prompt('复制这个链接', location.href));
    else prompt('复制这个链接', location.href);
  };
  document.querySelectorAll('[data-panel]').forEach(b => {
    b.onclick = () => {
      const target = $('#' + b.dataset.panel), wasHidden = target.hidden;
      document.querySelectorAll('.panel').forEach(p => { p.hidden = true; });
      target.hidden = !wasHidden;
      delete $('#menuPanel').dataset.filled;
      logKey = histKey = '';
      if (S) render();
      if (b.dataset.panel === 'logPanel' && wasHidden) $('#logList').scrollTop = $('#logList').scrollHeight;
    };
  });
  document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => { b.closest('.panel').hidden = true; }; });
  document.querySelectorAll('[data-logf]').forEach(b => {
    b.onclick = () => {
      logFilter = b.dataset.logf;
      document.querySelectorAll('[data-logf]').forEach(x => x.classList.toggle('on', x === b));
      renderLog();
    };
  });
  $('#chatForm').onsubmit = e => {
    e.preventDefault();
    const v = $('#chatIn').value.trim();
    if (v) sendMsg({ t: 'chat', text: v });
    $('#chatIn').value = '';
  };
  $('#mySeed').value = store.get('fp_seed') || '';
  $('#mySeed').onchange = e => store.set('fp_seed', e.target.value.trim());
  $('#awayBtn').onclick = $('#awayTop').onclick = () => sendMsg({ t: 'away', on: !S.seats[S.you.seat].sitOut });
  $('#chatFab').onclick = () => setDock(!$('#dock').classList.contains('open'));
  $('#chatPeek').onclick = () => setDock(true);
  $('#dockClose').onclick = () => setDock(false);
  $('#dockForm').onsubmit = e => {
    e.preventDefault();
    const v = $('#dockIn').value.trim();
    if (v) sendMsg({ t: 'chat', text: v });
    $('#dockIn').value = '';
  };
  $('#rebuyBtn').onclick = askRebuy;
  // 折叠屏识别：屏幕短边 ÷ 长边在 0.6～0.72 之间、短边小于 600 的手机（普通手机 ≤ 0.57，iPad 短边 ≥ 744）。
  // 地址后面加 ?duo=1 / ?duo=0 可以手动打开 / 关闭，方便排查
  {
    const a = Math.min(screen.width, screen.height), b = Math.max(screen.width, screen.height);
    const q = new URLSearchParams(location.search).get('duo');
    if (q === '1' || q === '0') store.set('fp_duo', q);
    const forced = store.get('fp_duo');
    document.documentElement.classList.toggle('duo', forced === '1' || (forced !== '0' && a / b > 0.6 && a / b < 0.72 && a < 600));
  }
  const applyFour = () => document.body.classList.toggle('four', store.get('fp_four') === 'on');
  applyFour();
  $('#colorBtn').onclick = () => { store.set('fp_four', store.get('fp_four') === 'on' ? 'off' : 'on'); applyFour(); renderMenu(); };
  $('#soundBtn').onclick = () => { store.set('fp_sound', store.get('fp_sound') === 'off' ? 'on' : 'off'); renderMenu(); if (store.get('fp_sound') !== 'off') sfx('turn'); };
  $('#vibeBtn').onclick = () => { store.set('fp_vibe', store.get('fp_vibe') === 'on' ? 'off' : 'on'); renderMenu(); vibe(60); };
  $('#notifyBtn').onclick = async () => {
    const on = store.get('fp_notify') === 'on' && Notification.permission === 'granted';
    if (on) { store.set('fp_notify', 'off'); return renderMenu(); }
    let perm = Notification.permission;
    if (perm === 'default') { try { perm = await Notification.requestPermission(); } catch {} }
    if (perm === 'granted') { store.set('fp_notify', 'on'); toast('已开启：切到别的页面时，轮到你会弹系统通知'); }
    else toast('浏览器没有允许通知，请在地址栏左边的网站设置里打开「通知」');
    renderMenu();
  };
  $('#standBtn').onclick = $('#standTop').onclick = () => { if (confirm('离开座位？桌上筹码会记为带出。')) sendMsg({ t: 'stand' }); };
  $('#cfgSave').onclick = () => { sendMsg({ t: 'config', sb: Number($('#cfgSb').value), bb: Number($('#cfgBb').value), buyin: Number($('#cfgBuyin').value), actSecs: Number($('#cfgSecs').value), timeBank: Number($('#cfgBank').value), bankHands: Number($('#cfgBankHands').value), approve: $('#cfgApprove').checked, runTwice: $('#cfgTwice').value, squid: $('#cfgSquid').checked, squidAmt: Number($('#cfgSquidAmt').value), maxSeats: Number($('#cfgMax').value) }); toast(S.hand && S.hand.phase !== 'done' ? '已保存，下一手开始生效' : '已保存'); };
  $('#runBtn').onclick = () => sendMsg({ t: S.running ? 'pause' : 'start' });
  $('#adminSeats').onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.stack) {
      const s = S.seats[b.dataset.stack];
      const v = prompt(`${s.name} 现有 ${s.stack}。要增加或减少多少筹码？\n增加填正数（如 500），减少填负数（如 -300）`, '');
      if (v !== null && v.trim()) {
        const d = Number(v.trim().replace(/^[+＋]/, '').replace(/^[−－]/, '-'));
        if (!Number.isInteger(d) || !d) return toast('请输入整数，例如 500 或 -300');
        sendMsg({ t: 'adjStack', seat: Number(b.dataset.stack), delta: d });
        if (S.hand && S.hand.phase !== 'done' && S.hand.players.some(p => p.seat === Number(b.dataset.stack))) toast('已记下，这手结束后生效');
      }
    } else if (b.dataset.kick && confirm('请这位玩家离座？')) {
      sendMsg({ t: 'kick', seat: Number(b.dataset.kick) });
    } else if (b.dataset.own && confirm('把房主转让给这位玩家？')) {
      sendMsg({ t: 'transfer', seat: Number(b.dataset.own) });
    }
  };
  $('#reqs').onclick = e => {
    const b = e.target.closest('button');
    if (b) sendMsg({ t: 'approve', id: b.dataset.ok || b.dataset.no, ok: !!b.dataset.ok });
  };

  resolveToken(connect);
}
