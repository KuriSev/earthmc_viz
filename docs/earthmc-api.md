# EarthMC API 速查（实测笔记）

只记本仓库真正用到、或被坑过的部分。官方 OpenAPI 只覆盖 `/v4`：<https://api.earthmc.net/docs>。

## 鉴权

- **自 2026-11-19 起，所有端点（GET 与 POST）都要求 `Authorization: Bearer <key>`**
- key 在游戏内 `/api key create` 生成，免费；限流按 key 计
- 已失效的写法，别再试：
  - `X-API-Key` 头 —— 服务端从未识别过
  - 请求体里的 `key` 字段 —— 只在 11-12 ~ 11-19 的过渡期对 POST 兼容，现在返回
    `401 No API key specified. You must specify an API key through headers.`
- **401 有可能是假警报**：官方边缘节点滚动上线期间，同一个带 key 的请求会随机落到尚未更新的节点，也报上面那句。客户端应重试 3 次（0.25s / 0.5s 递增）后再判定 key 无效，否则会把好 key 判死
- **429 = 按 key 限流**，官方 180 请求/分钟；收到就等 60 秒再试
- `/mcmmo-top` 另有 **2 分钟一次**的独立配额，与总限流分开计

## 基址与端点

```
https://api.earthmc.net/v4
```

| 方法与路径 | 用途 | 请求体 |
|---|---|---|
| `GET /online` | 在线玩家 | — |
| `POST /towns` | 城镇详情，接受城镇名或 uuid | `{"query": ["Nanjing", "<uuid>", ...]}` |
| `POST /players` | 玩家详情，接受玩家名或 uuid | `{"query": [...]}` |
| `POST /nations` | 国家详情 | `{"query": [...]}` |
| `POST /nearby` | 邻近检索 | `{"query": [{"target_type": "TOWN", "target": "Nanjing", "search_type": "TOWN", "radius": 100}]}` |
| `POST /mcmmo-top` | mcMMO 排行榜 | `{"query": ["FISHING"]}`，技能名大写白名单，每个技能只回前 25 |

**单次 `query` 超过 100 条会被静默截断**（不报错，只是少数据）。所以本仓库固定分批：`towns` 100 个/批、`players` 50 个/批。

## 城镇对象（本仓库实际读取的字段）

```json
{
  "uuid": "…",
  "name": "Nanjing",
  "nation": { "name": "…" },
  "mayor": { "name": "…" },
  "residents": [ { "name": "…" } ],
  "ranks": { "Councillor": [ { "name": "…" } ], "…": [] },
  "status": { "isOpen": true, "isRuined": false, "isPublic": true },
  "stats": { "numResidents": 7, "numTownBlocks": 120, "maxTownBlocks": 130, "balance": 1234.5 },
  "coordinates": { "spawn": { "world": "minecraft:overworld", "x": 42549.336, "y": 64, "z": -3829.301 } },
  "timestamps": { "registered": 1700000000000, "ruinedAt": null },
  "board": "…", "wiki": "…", "discord": "…"
}
```

- `residents` **只含活跃成员**（42 天内登录过），见 [domain-rules.md](domain-rules.md)
- `ranks` 是「职位名 → 居民数组」，值可能为空数组
- `timestamps.*` 是 **毫秒** epoch
- `coordinates.spawn.x/z` 是带小数的实数；**展示一律向下取整**（`-3829.301 → -3830`，不是截断成 `-3829`）

玩家对象用到的是：`name`、`status.isOnline`、`timestamps.lastOnline`、`timestamps.joinedTownAt`（加入当前城镇的时刻，可为 null）、`town`（人变成 inactive 后这个字段**仍然指向原城镇**）。

## 公开地图 API（不需要 key）

| 地址 | 内容 |
|---|---|
| `GET https://api.earthmc.net/map/v1/players` | 在线玩家位置；`y` **恒为 64**（贴地表用） |
| `GET https://api.earthmc.net/map/v1/town/{名称}` | 城镇概要；**只认名字**（传 uuid 一律 404），返回**全部成员名单（含 inactive）**、`mayor`（字符串）、`nation`、`links`、`stats{founded,claims,balance}`、`status{pvp,public}`；**没有** uuid / 坐标 / 职位 |
| `GET https://map.earthmc.net/tiles/minecraft_overworld/{zoom}/{x}_{z}.png` | 地图瓦片 |
| `GET https://map.earthmc.net/tiles/minecraft_overworld/markers.json` | 城镇标记 |
| `GET https://map.earthmc.net/tiles/players.json` | 在线玩家（`y` 是真实高度，与上一行同类接口不同） |

- **不存在 `/map/v1/player/`**：`/player/<uuid>`、`/player/<名字>` 一律 `404 Endpoint GET … not found`
- CORS：`access-control-allow-origin: *`，允许头 `Content-Type, Authorization`，允许方法写着 GET/POST/OPTIONS 但 **POST 实际未实现**（404）
- 404 正文能区分故障类型：纯文本 `Not Found` = 城镇不存在；`Endpoint GET … not found` = 路径写错

## 客户端实现要点（本仓库已实现，改之前先读 AGENTS.md 第 6 条）

| 事项 | 取值 |
|---|---|
| 分批 | towns 100 / players 50 |
| 全局限速 | 2.4 请求/秒（对 180/分钟留余量） |
| 429 | 等 60 秒重试 |
| 401 抖动 | 3 次重试，0.25s / 0.5s |
| 单次全服扫描开销 | 约 108 次请求、约 10 MB 流量（详情 59 批 × 155 KB）、1 分钟左右 |
