/*
 * fair.js —— 发牌算法（服务器和浏览器运行的是同一份文件）
 *
 * 协议（每一手牌）：
 *   1. 服务器生成 32 字节随机 serverSeed，先公布 commitment = SHA256(serverSeed)。
 *      此时服务器已经无法再更换 serverSeed（否则哈希对不上）。
 *   2. 每位参与玩家的浏览器在看到 commitment 之后，各自生成并提交一个 clientSeed。
 *      服务器在发牌前公布所有 clientSeed，每个人都能确认自己的种子被原样采用。
 *   3. 最终种子 = HMAC-SHA256(key = serverSeed, msg = "手牌ID|座位:种子,座位:种子,...")
 *      服务器定 serverSeed 时不知道玩家种子；玩家定种子时不知道 serverSeed，
 *      所以任何一方都无法单独控制牌序。
 *   4. 用最终种子驱动确定性的 Fisher–Yates 洗牌，得到 52 张牌的顺序。
 *   5. 按固定规则发牌（见 deal）。
 *   6. 这手牌结束后服务器公布 serverSeed，任何人都可以重算整副牌并核对。
 *
 * 本文件不依赖任何外部库，SHA-256 / HMAC 也是自带实现，方便逐行审计。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Fair = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- SHA-256 (FIPS 180-4) ----------
  // 常量按标准定义现场计算：前 8 个质数平方根、前 64 个质数立方根的小数部分前 32 位。
  function firstPrimes(n) {
    var ps = [];
    for (var c = 2; ps.length < n; c++) {
      if (ps.every(function (p) { return c % p !== 0; })) ps.push(c);
    }
    return ps;
  }
  function frac32(x) { return ((x - Math.floor(x)) * 4294967296) >>> 0; }
  var PRIMES = firstPrimes(64);
  var H0 = PRIMES.slice(0, 8).map(function (p) { return frac32(Math.sqrt(p)); });
  var K = PRIMES.map(function (p) { return frac32(Math.cbrt(p)); });

  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

  function sha256(msg) {
    var l = msg.length;
    var padLen = ((l + 9 + 63) >> 6) << 6;
    var buf = new Uint8Array(padLen);
    buf.set(msg);
    buf[l] = 0x80;
    var dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, Math.floor((l * 8) / 4294967296));
    dv.setUint32(padLen - 4, (l * 8) >>> 0);
    var h = H0.slice();
    var w = new Uint32Array(64);
    for (var off = 0; off < padLen; off += 64) {
      var i;
      for (i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (i = 0; i < 64; i++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (hh + S1 + ch + K[i] + w[i]) | 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        hh = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
    }
    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    for (var k = 0; k < 8; k++) odv.setUint32(k * 4, h[k] >>> 0);
    return out;
  }

  // ---------- HMAC-SHA256 (RFC 2104) ----------
  function concat(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a); out.set(b, a.length);
    return out;
  }
  function hmac(key, msg) {
    if (key.length > 64) key = sha256(key);
    var ipad = new Uint8Array(64), opad = new Uint8Array(64);
    for (var i = 0; i < 64; i++) {
      var kb = i < key.length ? key[i] : 0;
      ipad[i] = kb ^ 0x36; opad[i] = kb ^ 0x5c;
    }
    return sha256(concat(opad, sha256(concat(ipad, msg))));
  }

  // ---------- 编码工具 ----------
  function utf8(str) { return new TextEncoder().encode(str); }
  function hex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }
  function hexToBytes(h) {
    if (typeof h !== 'string' || h.length % 2 || /[^0-9a-f]/.test(h)) throw new Error('不是合法的小写十六进制串');
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }

  // ---------- 发牌协议 ----------
  var RANKS = '23456789TJQKA', SUITS = 'cdhs'; // 梅花 方块 红桃 黑桃

  // 未洗的牌：2c 2d 2h 2s 3c ... As
  function newDeck() {
    var d = [];
    for (var r = 0; r < 13; r++) for (var s = 0; s < 4; s++) d.push(RANKS[r] + SUITS[s]);
    return d;
  }

  // 承诺：commitment = SHA256(serverSeed 的原始字节)
  function commit(serverSeedHex) { return hex(sha256(hexToBytes(serverSeedHex))); }

  // 最终种子。clientSeeds 形如 [{seat: 3, seed: "abc"}, ...]，按公布的顺序拼接。
  function combine(serverSeedHex, clientSeeds, handId) {
    var msg = handId + '|' + clientSeeds.map(function (c) { return c.seat + ':' + c.seed; }).join(',');
    return hex(hmac(hexToBytes(serverSeedHex), utf8(msg)));
  }

  // 确定性洗牌：随机数流 = HMAC-SHA256(最终种子, "0"), HMAC(…, "1"), …
  // 每块 32 字节切成 8 个大端 uint32；用拒绝采样取 [0, n) 的均匀整数，避免取模偏差。
  function shuffle(finalSeedHex) {
    var key = hexToBytes(finalSeedHex), counter = 0, pool = [];
    function next32() {
      if (!pool.length) {
        var b = hmac(key, utf8(String(counter++)));
        for (var i = 0; i < 32; i += 4) pool.push(((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0);
      }
      return pool.shift();
    }
    function below(n) {
      var limit = Math.floor(4294967296 / n) * n, x;
      do { x = next32(); } while (x >= limit);
      return x % n;
    }
    var deck = newDeck();
    for (var i = 51; i > 0; i--) {
      var j = below(i + 1), t = deck[i];
      deck[i] = deck[j]; deck[j] = t;
    }
    return deck;
  }

  // 发牌规则：n 个玩家按发牌顺序（庄家左手第一位开始，庄家最后）排成 0..n-1。
  //   第 i 位玩家的底牌 = deck[i] 和 deck[n + i]
  //   公共牌 = deck[2n .. 2n+4]（翻牌 3 张、转牌、河牌），不烧牌
  function deal(deck, n) {
    var holes = [];
    for (var i = 0; i < n; i++) holes.push([deck[i], deck[n + i]]);
    return { holes: holes, board: deck.slice(2 * n, 2 * n + 5) };
  }

  // 全下发两次时第二次的公共牌：已经发出的 k 张保留，其余从 deck[2n+5] 起接着取。
  function secondBoard(deck, n, k) {
    return deck.slice(2 * n, 2 * n + k).concat(deck.slice(2 * n + 5, 2 * n + 10 - k));
  }

  // 一步到位的验证：返回承诺是否成立，以及重算出的整副牌和发牌结果。
  function verify(rec) {
    var ok = commit(rec.serverSeed) === rec.commitment;
    var deck = shuffle(combine(rec.serverSeed, rec.clientSeeds, rec.handId));
    var d = deal(deck, rec.n);
    return { commitmentOk: ok, deck: deck, holes: d.holes, board: d.board };
  }

  return {
    sha256: sha256, hmac: hmac, utf8: utf8, hex: hex, hexToBytes: hexToBytes,
    newDeck: newDeck, commit: commit, combine: combine, shuffle: shuffle, deal: deal, secondBoard: secondBoard, verify: verify
  };
});
