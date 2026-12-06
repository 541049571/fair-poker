'use strict';
// 房间存档：写到 Upstash Redis（HTTPS 接口），服务器休眠、重启、更新后都能读回来。
// 没配置 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN 时不启用，一切只在内存里。
//
// 每个房间三个键：
//   fp:room:<id>  牌桌存档（座位、筹码、记账、历史、设置……不含文字记录）
//   fp:log:<id>   文字记录，一条一个元素，只追加
//   fp:own:<id>   当前由哪个进程负责这个房间，以及它最后一次写入的时间。更新时新旧进程会短暂并存，旧进程发现房间被接走就停手
const env = k => (process.env[k] || '').trim().replace(/^["']|["']$/g, ''); // 粘贴时带上了引号也没关系
const URL_ = env('UPSTASH_REDIS_REST_URL').replace(/\/$/, '');
const TOKEN = env('UPSTASH_REDIS_REST_TOKEN');
const TTL = 30 * 86400; // 30 天没人动的房间自动过期
const enabled = !!(URL_ && TOKEN);

async function pipeline(cmds) {
  const r = await fetch(URL_ + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error('存档服务返回 ' + r.status);
  const out = await r.json();
  if (!Array.isArray(out)) throw new Error('存档服务返回异常');
  for (const o of out) if (o.error) throw new Error(o.error);
  return out.map(o => o.result);
}

// 读出一个房间并登记为由 boot 这个进程负责。没有存档返回 null
async function load(id, boot) {
  const [state, lines, own] = await pipeline([['GET', 'fp:room:' + id], ['LRANGE', 'fp:log:' + id, '0', '-1'], ['GET', 'fp:own:' + id]]);
  if (!state) return null;
  await pipeline([stamp(id, boot)]);
  const d = JSON.parse(state);
  d.savedAt = Number(String(own || '').split(':')[1]) || 0; // 上一个进程最后一次写存档的时间
  const seen = new Set();
  d.log = (lines || []).map(x => JSON.parse(x)).filter(e => !seen.has(e.id) && seen.add(e.id)).sort((a, b) => a.id - b.id);
  return d;
}

// 房间现在归谁
async function owner(id) { return String((await pipeline([['GET', 'fp:own:' + id]]))[0] || '').split(':')[0]; }
const stamp = (id, boot) => ['SET', 'fp:own:' + id, boot + ':' + Date.now(), 'EX', String(TTL)];

// 写入存档；state 为 null 表示牌桌没变，只追加文字记录
async function save(id, boot, state, newLines) {
  const cmds = [stamp(id, boot)];
  if (state) cmds.push(['SET', 'fp:room:' + id, state, 'EX', String(TTL)]);
  if (newLines.length) cmds.push(['RPUSH', 'fp:log:' + id].concat(newLines.map(e => JSON.stringify(e))), ['EXPIRE', 'fp:log:' + id, String(TTL)]);
  await pipeline(cmds);
}

module.exports = { enabled, load, owner, save };
