# 开发与构建

[返回使用指南](../README.md)

## 命令行扫描

需要 Python 3.10 或更高版本，只使用标准库。通过环境变量 `EARTHMC_API_KEY` 或 `--key-file` 提供 Key。运行 `python3 scan_grab.py --help` 查看全部参数。

```bash
python3 scan_grab.py --key-file ~/.earthmc_key --days 7 --out out
```

加上 `--dry-run` 可只统计开放加入、非废墟且无议员的城镇。

| 文件 | 内容 |
|---|---|
| `out/grab_candidates.json` | `rows`（卡片数据）+ `details`（每个城镇的完整详情，按 uuid 索引） |
| `out/index.html` | 可双击打开的可视化页面：搜索、时间与标签筛选，一镇一卡按剩余时间排序，**点击卡片弹出城镇详情** |

浮窗内容：标签（开放/公开/首都/超额圈地/出售中/友伤）、建立时间、地块占用、银行余额、
活跃居民数、受托/通缉、继任时间线（市长最后在线 → 失活 → 预计继任）、
职位表（市长 / 议员 / 其他职位）、居民列表（含最后在线与在线状态）、城镇公告板、地图/Wiki/Discord 链接。

## 前端与测试

浏览器和 Android 共用 `app/` 下的界面。扫描逻辑在 `app/scanner.js`，命令行实现在 `scan_grab.py`。修改判定条件时同步更新这两处及规则测试。搜索和标签筛选由 `app/tags.js` 提供，命令行生成页面时会内联这份脚本。

```bash
node test/scanner.test.js
node test/tags.test.js
node test/e2e.db.js
```

前两项由 CI 执行。第三项使用无头 Edge 测试页面和数据库，运行前检查脚本中的浏览器、临时配置目录与页面路径。

## 本地存储

`app/db.js` 使用 IndexedDB 数据库 `emc_viz`。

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

- 「导出备份」导出 `scans` + `towns` + `meta`和 schema 版本。页面另从 localStorage 加入收藏。断点、API Key 与显示偏好不写入备份
- 「导入备份」按 id/uuid 合并，收藏同 ID 保留本机记录，不会清空现有数据；来自更高 schema 版本的备份会拒绝导入并提示升级
- 换 WebView 来源（比如从 `file://` 迁到 Capacitor 的 `https://localhost`）时数据会丢，靠导出/导入搬过去

## 断点续扫与数据时间

一轮扫描固定一个**数据基准时间 T0**（开扫时刻），窗口、预计继任、剩余天数都按 T0 计算，续扫不会把它改成续扫时刻。断点只保存原始抓取结果（城镇索引、城镇详情、玩家数据），不保存候选、near、结果这些派生状态；续扫时用同一 T0 重新计算，避免前后数据各算一半。

为了保证续扫前后不出现明显的数据时间错位：

- 只有 `now - T0 <= 10 分钟` 且没有跨过**每日结算点**（UTC 11:00 = UTC+8 19:00）才允许续扫；
- 续扫期间如果整轮扫描（从 T0 算起）超过 10 分钟或跨过结算点，结果作废，需要重新扫描；
- 断点在扫描成功、用户取消、过期或用户点「放弃」时清除；
- 续扫结果会标注「扫描于 T0 · 中断续扫，完成于 T1」。

API 不提供跨请求快照，各批次的实际采集时间可能相差几分钟。

不支持 IndexedDB 的环境（个别浏览器）会自动回退到 localStorage，页脚会明确标注当前模式。

一次扫描约 108 次请求、**约 10 MB 流量**（城镇详情 59 批 × 155 KB），移动网络下建议连 Wi-Fi。

## 请求与限流

城镇每批 100 个，玩家每批 50 人，全局限速每秒 2.4 次。遇到 429 等待 60 秒后重试。携带 Key 却收到缺少 Key 的 401 响应时最多重试 3 次。

## Android 构建与发布

GitHub Actions（`.github/workflows/android.yml`）：

| 触发 | 行为 |
|---|---|
| push / PR | 先跑扫描和标签测试，失败则不构建 |
| push 到 `main` | 构建 debug APK，上传为 Actions artifact（保留在 run 页面） |
| 打 tag `v*` | 有签名 secrets → release APK；没有 → 构建 **debug APK**（可直接安装），自动创建 Release 并附上 APK |

版本号：tag 构建用 tag（`v1.2.3` → `versionName=1.2.3`），普通构建用 `0.0.<run_number>`；`versionCode` 一律用 run_number。

在仓库 Settings → Secrets and variables → Actions 中配置签名。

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

覆盖更新需要保持应用包名和签名一致。WebView 加载来源决定本地存储域，改动前请先导出备份。
