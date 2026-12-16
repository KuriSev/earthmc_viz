# earthmc_viz

EarthMC 数据可视化工具（独立于 AstrBot，不含聊天机器人功能）。

当前实现：**可抢城镇扫描** —— 扫全服 5896 个城镇，找出「现在/近期可以接手」的城镇。

版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## 规则

官方继任规则（<https://earthmc.net/docs/town>）：

- 市长 **42 天未登录即失活**，结算时自动继任
- 「新的一天」（每日结算点）当前为 **UTC 11:00 = UTC+8 19:00**：11 月夏令时结束（进入冬令时）后官方把新的一天推后 1 小时；次年夏令时开始若恢复 18:00，需要同步改回 UTC 10:00（`scanner.js` / `scan_grab.py` / 测试）。确认依据见 [docs/domain-rules.md](docs/domain-rules.md)。App 打开旧缓存时会按当前结算点重算预计继任时间，不用先重新扫描
- 有议员（Councillor）→ **资历最长的议员**接任
- 无议员 → **最活跃的居民**接任
- **Premium 市长永久保留职位**，不触发继任

因此可抢城镇需同时满足：

1. **开放加入**：`status.isOpen == true`
2. **非废墟**：`status.isRuined == false`
3. **无议员**：`ranks.Councillor` 为空（没有自动接任的人）
4. **市长将在窗口内失活**：`lastOnline + 42 天` 落在「现在 -1 天 ~ 现在 +N 天」

第 4 条的 -1 天宽限用于「刚过结算点、继任尚未执行」的城镇。失活时刻更早、仍挂在原市长名下的，通常是 Premium 市长，已排除在窗口外。

市长本人就是最后一名活跃居民（包括只有市长一人）的城镇**也会列出**：这类镇在无人干预时会走向废墟，但只要在结算前加入并保持活跃，新居民就会成为最活跃的居民并接任。`residents` 为空（全 inactive、拿不到活跃居民数据）的镇仍暂不列出。

## 用法

```bash
# 需要 EarthMC API key（游戏内 /api key create）
export EARTHMC_API_KEY=xxxx
python3 scan_grab.py --days 7 --out out

# 或从文件读
python3 scan_grab.py --key-file ~/.earthmc_key --days 7 --out out

# 只统计规则 1-3，不查市长
python3 scan_grab.py --dry-run
```

依赖：Python 3.10+，仅标准库（urllib + 线程池），无需 pip 安装。

### 输出

| 文件 | 内容 |
|---|---|
| `out/grab_candidates.json` | `rows`（卡片数据）+ `details`（每个城镇的完整详情，按 uuid 索引） |
| `out/index.html` | 可双击打开的可视化页面：左侧筛选栏（搜索 / 时间 / 标签），一镇一卡按剩余时间排序，**点击卡片弹出城镇详情** |

浮窗内容：标签（开放/公开/首都/超额圈地/出售中/友伤）、建立时间、地块占用、银行余额、
活跃居民数、受托/通缉、继任时间线（市长最后在线 → 失活 → 预计继任）、
职位表（市长 / 议员 / 其他职位）、居民列表（含最后在线与在线状态）、城镇公告板、地图/Wiki/Discord 链接。

## 前端版（浏览器 / 手机，推荐）

`app/index.html` + `app/scanner.js` + `app/tags.js` 是一个纯前端应用：**没有服务器，Key 由用户自己填，所有请求从本机直发**。

```
直接用浏览器打开 app/index.html
  → 填 API Key → 开始扫描 → 卡片列表 + 点卡片看详情
```

- 采集逻辑（`scanner.js`）与 Python 版同一套规则：100 个/批、2.4 次/秒限速、429 等待 60 秒重试、401 抖动重试
- Key 只写入本机 `localStorage`（勾选「记住」才保存），代码里没有任何 Key
- 上次扫描结果缓存在本机，断网也能看，点「重新扫描」更新
- 断点续扫：扫描进度按批保存在 IndexedDB；扫描失败或应用被杀后，重新打开/回到应用会看到「继续上次扫描」，不用从头再拉（有效期与数据时间规则见下方「断点续扫与数据时间」）
- 扫描中「重新扫描」和窗口选择会禁用；进度条按整轮加权单调推进（阶段切换不回 0），旧扫描的进度回调按扫描代次丢弃，避免重扫时看起来像两轮同时跑
- 界面是卡片列表 + 左侧筛选栏：搜索框匹配**城镇 / 国家 / 市长**；时间按「1 天内 / 3 天内 / 更远」单选；标签多选、之间取交集；手机端筛选栏收进抽屉，点「筛选」呼出
- 标签共 5 个，判定与搜索逻辑在 `app/tags.js`（静态页生成时内联同一份）：

  | 标签 | 判定 | 默认 | 卡面徽章 |
  |---|---|---|---|
  | 开放 | `status.isOpen` | 选中 | 无 |
  | 公开 | `status.isPublic === true` | 否 | 无 |
  | 出售 | `status.isForSale === true` | 否 | 出售（金色） |
  | 首都 | `status.isCapital === true` | 否 | 首都（中性） |
  | 超额 | `status.isOverClaimed === true` | 否 | 超额（金色） |

  「开放」是候选的既定前提，默认选中只作校验；「公开」不选中时才会看到那 4 个非公开镇。
- 详情弹窗的居民表在每位玩家名字下方显示「加入城镇」时间（`/v4/players` 的 `timestamps.joinedTownAt`，UTC+8）；旧扫描缓存里没有该字段时显示「无数据」，重新扫描后填充；[详情预览（示例数据）](docs/screenshots/detail-joined.png)
- 已实测 CORS：`api.earthmc.net` 返回 `access-control-allow-origin: *`，预检允许 `Authorization`，`file://` 页面可直接带 Bearer 请求

### 本地数据库（IndexedDB）

结果不再只存一个 localStorage 字符串，而是存进 `emc_viz` 数据库，**升级 App 不会丢数据**：

| store | 主键 | 内容 |
|---|---|---|
| `meta` | `k` | `lastScan` 指针、schema 版本 |
| `scans` | `id`（扫描时间戳） | 每次扫描的 `rows` + `details`，保留最近 **20** 次 |
| `towns` | `uuid` | 每个城镇的最新详情，跨扫描复用、可按 uuid 直接查 |
| `checkpoints` | `k` | 断点续扫的临时进度（元信息 + 每批原始结果）；完成/取消/过期后清除，不参与备份 |

版本与迁移：

- `db.js` 顶部 `DB_VERSION` 是 schema 版本，每次改结构 +1，并在 `migrate(db, oldVersion)` 里追加分支
- 只增 store / index 的改动天然兼容旧数据；删除或改字段需要写数据迁移
- 启动时自动读取最近一次扫描；旧版存在 localStorage 里的结果会在首次启动时**自动迁移**进数据库

备份与恢复：

- 「导出备份」导出 `scans` + `towns` + `meta`（**不含** `checkpoints` 断点）+ schema 版本
- 「导入备份」按 id/uuid 合并，不会清空现有数据；来自更高 schema 版本的备份会拒绝导入并提示升级
- 换 WebView 来源（比如从 `file://` 迁到 Capacitor 的 `https://localhost`）时数据会丢，靠导出/导入搬过去

### 断点续扫与数据时间

一轮扫描固定一个**数据基准时间 T0**（开扫时刻），窗口、预计继任、剩余天数都按 T0 计算，续扫不会把它改成续扫时刻。断点只保存原始抓取结果（城镇索引、城镇详情、玩家数据），不保存候选、near、结果这些派生状态；续扫时用同一 T0 重新计算，避免前后数据各算一半。

为了保证续扫前后不出现明显的数据时间错位：

- 只有 `now - T0 <= 10 分钟` 且没有跨过**每日结算点**（UTC 11:00 = UTC+8 19:00）才允许续扫；
- 续扫期间如果整轮扫描（从 T0 算起）超过 10 分钟或跨过结算点，结果作废，需要重新扫描；
- 断点在扫描成功、用户取消、过期或用户点「放弃」时清除；
- 续扫结果会标注「扫描于 T0 · 中断续扫，完成于 T1」。

API 本身没有版本号/事务快照，所以这不是跨请求的原子快照；它能保证的是：同一轮扫描最多在一个很短的时间窗内、且不会跨过唯一会改变继任/废墟结果的每日结算点。需要更新的数据就重新扫描。

不支持 IndexedDB 的环境（个别浏览器）会自动回退到 localStorage，页脚会明确标注当前模式。

一次扫描约 108 次请求、**约 10 MB 流量**（城镇详情 59 批 × 155 KB），移动网络下建议连 Wi-Fi。

### 打成 APK

前端已经是成品，APK 只是套一层 WebView：

| 方式 | 说明 | 体积 |
|---|---|---|
| Android Studio 新建 WebView 工程 | 把 `app/` 放进 `assets/`，`loadUrl("file:///android_asset/index.html")` | 3~5 MB |
| Capacitor | `npm i @capacitor/core @capacitor/android`，`webDir` 指向 `app/` | 5~8 MB |
| Tauri v2（移动端） | 体积最小，但需要 Rust + NDK | 4~6 MB |

注意：

- 本机目前**没有 Android SDK**，且 Java 是 26（Android Gradle Plugin 通常要求 JDK 17/21），打包前需要装 SDK 并把 Gradle 指向 JDK 21
- **包名（applicationId）固定**，同包名覆盖安装不会清数据，IndexedDB 里的历史扫描会保留；换包名等于换数据库，先用「导出备份」迁移
- **WebView 的加载来源要固定**（`file:///android_asset/` 或 Capacitor 的 `https://localhost`），换来源等于换存储域，同样靠备份迁移
- Key 仍存 `localStorage`；需要更强保护可加 `EncryptedSharedPreferences` 桥接
- 不想装工具链的话，可以用 GitHub Actions 的 Android 构建跑出 APK 产物

## 成本与限流

- 一次全服扫描约 **108 次请求、1 分钟左右**
  - `GET /towns` 1 次（5896 个 uuid）
  - `POST /towns` 59 次（100 个/批，全量详情）
  - `POST /players` 约 48 次（市长 + 相关居民，50 人/批）
- 官方限流 **180 请求/分钟**（按 key 计），脚本内置 2.4 次/秒的全局限速，429 会自动等待 60 秒重试
- 同一 key 若同时在跑 AstrBot 的监控轮询，扫描期间可能额外触发限流，属正常

## 已知限制

- **无法识别 Premium 市长**：`/v4` 返回的玩家对象没有 premium 字段（只有网页地图接口对在线玩家给出）。理论上存在「市长 premium、标记为候选但不会继任」的误报，7 天窗口把大部分这类城镇排除了
- **居民口径是活跃的**：`/v4` 的 `residents` 不含 42 天未登录的人（inactive），所以「其他活跃居民」是活跃数
- 数据是扫描时刻的快照，市长上线后条件会立刻失效，建议每次使用前重新跑
- 前端版的 Key 存在设备 `localStorage`（明文，位于应用私有目录）；设备被 root 或整机备份时可能被读取，介意可不勾选「记住 Key」

## 目录

```
earthmc_viz/
├── scan_grab.py      # 命令行版：采集 + 判定 + 生成静态页
├── app/
│   ├── index.html    # 前端应用（Key 输入、扫描进度、表格、详情浮窗）
│   ├── scanner.js    # 前端扫描逻辑（规则与 Python 版一致，可被 Node 测试）
│   └── db.js         # 本地数据库（IndexedDB，schema 版本 + 迁移 + 备份）
├── test/
│   ├── scanner.test.js   # node test/scanner.test.js（纯逻辑）
│   └── e2e.db.js         # node test/e2e.db.js（无头 Edge 验证数据库与 UI 全流程）
├── out/
│   ├── grab_candidates.json
│   └── index.html
└── README.md
```

测试：`node test/scanner.test.js`（结算点、规则筛选、全流程、401 抖动、无效 Key）。

## 仓库与自动构建

GitHub Actions（`.github/workflows/android.yml`）：

| 触发 | 行为 |
|---|---|
| push / PR | 先跑 `node test/scanner.test.js`，失败则不构建 |
| push 到 `main` | 构建 debug APK，上传为 Actions artifact（保留在 run 页面） |
| 打 tag `v*` | 有签名 secrets → release APK；没有 → 构建 **debug APK**（可直接安装），自动创建 Release 并附上 APK |

版本号：tag 构建用 tag（`v1.2.3` → `versionName=1.2.3`），普通构建用 `0.0.<run_number>`；`versionCode` 一律用 run_number。

签名 secrets（仓库 Settings → Secrets and variables → Actions）：

| Secret | 内容 |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 release.keystore` 的结果 |
| `KEYSTORE_PASSWORD` | keystore 密码 |
| `KEY_ALIAS` | key 别名 |
| `KEY_PASSWORD` | key 密码 |

未配置签名时，tag 构建会自动改出 debug APK（调试证书签名，可直接安装），避免 Release 里挂一个装不上的未签名包。Android 要求 APK 必须签名，未签名的 release 包无法安装。

本地构建（需要 JDK 17 + Android SDK）：

```bash
cd android
gradle assembleDebug      # 产物：app/build/outputs/apk/debug/app-debug.apk
```

前端资源在构建时由 Gradle 任务 `syncWebAssets` 从 `../app` 同步进 `assets/www`，**不需要手动复制**。

## 后续可以加的可视化

- 到期日历热力图（未来 60 天每天有多少镇进入可抢状态）
- 城镇详情：成员最后登录时间分布、异动历史
- 每日快照历史：哪些城镇从候选变成废墟 / 被接手
