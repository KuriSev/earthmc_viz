# EarthMC Viz

在 EarthMC 找到近期可能换市长的城镇，比较预计继任时间、活跃居民人数、银行余额和领地大小。收藏感兴趣的城镇后，可以随时单独刷新。

**[下载 Android 安装包](https://github.com/KuriSev/earthmc_viz/releases/latest/download/app-release.apk)** · [下载网页版源码](https://github.com/KuriSev/earthmc_viz/archive/refs/heads/main.zip) · [更新日志](CHANGELOG.md)

## 第一次扫描

1. 在 Android 上安装 APK。使用电脑时，解压网页版源码，用浏览器打开 `app/index.html`。
2. 在游戏里输入 `/api key create` 获取 API Key。打开应用菜单中的「设置」，填入 Key，点击「测试连接」。
3. 回到「可抢城镇」，选择扫描窗口。第一次可以用默认的 **7 天**，点击「扫描全服」。
4. 结果按剩余时间排列。搜索城镇、国家或市长，点开卡片查看继任时间线、居民加入时间和地图位置。

## 数据可视化

<p>
  <img src="docs/screenshots/app-list.png" width="46%" alt="扫描结果列表，按剩余时间排列城镇">
  <img src="docs/screenshots/app-detail.png" width="46%" alt="城镇详情，展示继任时间线、职位和活跃居民">
</p>

应用会筛出开放加入、尚未成为废墟、没有议员，且市长接近连续 42 天未登录的城镇。只有市长一人的镇也可能入选。

- **剩余 0 天**表示距离预计继任不足 24 小时。时间按北京时间显示，目前按每天 19:00 结算。
- **其他活跃**指市长以外的活跃居民人数。没有议员时，最活跃的居民优先继任。

**候选名单无法保证继任。** 市长可能重新上线，Premium 市长也可能保留职位。加入前建议刷新确认。

## 追踪与备份

- 在详情里点击「收藏城镇」。进入「收藏」可刷新一座或全部城镇。超出当前扫描窗口也会标为失效，批量移除前请先核对窗口。
- 扫描中断后，若从开始算起未超过 10 分钟、未跨过结算点且窗口相同，可点击「继续上次扫描」。
- 换设备前，在「设置」中导出备份。导入时会合并扫描记录和收藏。API Key 需重新填写，勾选「记住 Key」会将它明文保存在本机。

## 更多资料

[命令行用法、测试与 Android 构建](docs/development.md) · [反馈问题](https://github.com/KuriSev/earthmc_viz/issues)
