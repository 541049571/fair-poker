# 公证扑克

> 仅供朋友间娱乐，筹码只是记分，没有任何货币价值，禁止用于赌博。

和朋友玩的无限注德州扑克（娱乐筹码），每一手牌的洗牌可验证。

## 本地运行

```bash
npm install
npm start          # http://localhost:3000
npm test           # 算法与牌局引擎测试
node test/bots.js <房间号> 2   # 一个人试玩时加两个机器人
```

## 发牌公证

1. 开局：服务器生成 `serverSeed`，先公布 `SHA256(serverSeed)`。
2. 每位玩家的浏览器看到承诺后提交自己的 `clientSeed`；发牌前服务器公布全部玩家种子。
3. 最终种子 = `HMAC-SHA256(serverSeed, "手牌ID|座位:种子,…")`，驱动确定性 Fisher–Yates 洗牌。
4. 结束：服务器公开 `serverSeed`，每个浏览器自动重算整副牌并核对；也可用 `/verify.html` 手动验证。

全部逻辑在 `public/fair.js`（服务器和浏览器共用同一份文件）。线上任何人都可以在 `/source` 查看正在运行的代码。

局限：服务器在牌局中知道整副牌，这套机制证明牌序未被操纵，不能证明运营者没有偷看；每手结束后弃掉的牌可被推算。

## 部署到公网

只需要 Node 18+，监听 `PORT` 环境变量，需要支持 WebSocket。牌局状态保存在内存中，重启会清空，所以只能跑单实例。
Render / Railway / Fly.io 等平台：构建命令 `npm install`，启动命令 `npm start`。

## 存档（休眠、重启、更新都不丢）

默认所有房间只在内存里，服务器一重启就没了（Render 免费实例闲置约 15 分钟会休眠）。
配上一个免费的 [Upstash Redis](https://upstash.com) 后，座位、筹码、记账、历史、聊天会自动存档，有人再进房间时读回来。

在部署平台的环境变量里填两项（Upstash 数据库页面的 REST API 一栏可以直接复制）：

- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

说明：

- 存的是「两手之间」的状态。服务器突然重启时正在打的那一手作废，筹码退回这手开始前。
- 重启后 3 分钟内回来，牌局自动继续；隔得更久（休眠过），等房主点「开始发牌」。
- 数据库连不上不影响打牌，恢复后自动补写。房间 30 天没人动自动过期。
- 测试：`node test/persist.js`（用本地的假数据库，不需要真的 Upstash）。

