'use strict';
// 牌力评估：从 5~7 张牌里取最大的 5 张牌型。
// 返回数组 [牌型, 关键牌点数...]，按字典序比较，越大越强。
const RANKS = '23456789TJQKA';
const NAMES = ['高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺'];

function straightHigh(vals) {
  const set = new Set(vals);
  if (set.has(14)) set.add(1); // A 可以当 1
  for (let hi = 14; hi >= 5; hi--) {
    let ok = true;
    for (let k = 0; k < 5; k++) if (!set.has(hi - k)) { ok = false; break; }
    if (ok) return hi;
  }
  return 0;
}

function evaluate(cards) {
  const vals = cards.map(c => RANKS.indexOf(c[0]) + 2);
  const bySuit = {};
  cards.forEach((c, i) => (bySuit[c[1]] = bySuit[c[1]] || []).push(vals[i]));
  const flush = Object.values(bySuit).find(v => v.length >= 5);
  if (flush) {
    const sf = straightHigh(flush);
    if (sf) return [8, sf];
  }
  const count = {};
  vals.forEach(v => (count[v] = (count[v] || 0) + 1));
  const uniq = Object.keys(count).map(Number).sort((a, b) => b - a);
  const of = n => uniq.filter(v => count[v] === n);
  const quads = of(4), trips = of(3), pairs = of(2);
  const kick = (excl, n) => uniq.filter(v => !excl.includes(v)).slice(0, n);

  if (quads.length) return [7, quads[0], ...kick([quads[0]], 1)];
  if (trips.length && (trips.length > 1 || pairs.length)) {
    const p = Math.max(trips[1] || 0, pairs[0] || 0);
    return [6, trips[0], p];
  }
  if (flush) return [5, ...flush.sort((a, b) => b - a).slice(0, 5)];
  const st = straightHigh(vals);
  if (st) return [4, st];
  if (trips.length) return [3, trips[0], ...kick([trips[0]], 2)];
  if (pairs.length >= 2) return [2, pairs[0], pairs[1], ...kick([pairs[0], pairs[1]], 1)];
  if (pairs.length) return [1, pairs[0], ...kick([pairs[0]], 3)];
  return [0, ...uniq.slice(0, 5)];
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}

const describe = score => NAMES[score[0]];

module.exports = { evaluate, compare, describe };
