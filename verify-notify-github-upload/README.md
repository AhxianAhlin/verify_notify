# 翻配验收提醒 — GitHub Actions 版

每 15 分钟读一次飞书正式表，资源三列（剧集号 / 分批交付时间 / 导出文件）首次填满或被改动时，自动发验收卡片到正式群。

## 与现有 CloudBase 版的差异

| 项 | CloudBase 版（现有） | GitHub Actions 版（本仓库） |
|---|---|---|
| 定时器 | 云端定时触发器 | workflow `schedule`，每 15 分钟 |
| 状态存储 | PostgreSQL 表 | 仓库内 `state.json` |
| 凭证 | 环境变量 + 代码默认值 | **全部走 Secrets，代码零明文** |
| 网络 | 国内节点，稳 | 海外 runner → 国内飞书，加了超时重试 |
| 额度 | 3000 资源点/月，用完停服 | **公开仓库 Actions 分钟数免费不限量** |
| 手动测试 | 云函数「测试」按钮 | workflow「Run workflow」下拉选模式 |

判定逻辑（`core.js`）两版完全一致，未改动一行。

---

## 一、建仓库（一次性）

1. 在 GitHub 新建仓库，建议名称 `verify-notify`（可私有可公开，见下方额度说明）。
2. 把本目录的**全部内容**上传到仓库根目录，包括隐藏的 `.github/workflows/verify-notify.yml`：
   ```
   .github/workflows/verify-notify.yml
   core.js
   index.js
   state.json
   test-local.js
   README.md
   ```
3. 仓库可见性选择：
   - **公开（推荐）**：Actions 分钟数完全免费不限量，15 分钟轮询随便跑。代码公开，但密钥都在 Secrets 里，看不到明文。
   - 私有：每月 2000 分钟额度，每 15 分钟约 2880 分钟会超，需改成每小时（`0 * * * *`）。

## 二、配置 Secrets

进入仓库 **Settings → Secrets and variables → Actions → New repository secret**，逐个添加：

| Secret 名 | 值 | 必填 |
|---|---|---|
| `FEISHU_APP_ID` | 飞书自建应用的 App ID | ✅ |
| `FEISHU_APP_SECRET` | 飞书自建应用的 App Secret | ✅ |
| `FEISHU_TOKEN` | 正式表的 wiki token（`BzsdweRs7iIVijkG0Bbcv76Onpd`） | ✅ |
| `FEISHU_WEBHOOK` | 正式群机器人 webhook 完整 URL | ✅ |
| `FEISHU_SHEET_URL` | 正式表完整链接（卡片「去验收」按钮跳转用） | ✅ |
| `FEISHU_SHEET_ID` | 指定数据表 ID；留空自动取第一个 | 可选 |
| `FEISHU_HEADER_ROW` | 表头所在行，默认 1 | 可选 |
| `FEISHU_MAX_ROW` | 读取最大行，默认 500 | 可选 |
| `REQUEST_TIMEOUT_MS` | 单次请求超时毫秒，默认 20000 | 可选 |
| `REQUEST_RETRIES` | 网络错误重试次数，默认 3 | 可选 |

> Secrets 写入后只显示掩码、无法再查看明文；公开仓库也不会泄露。

## 三、🔴 首次接入顺序（很关键）

代码刚上传时 `state.json` 是空的 `{}`。如果定时任务先跑起来，会把正式表**所有填满的行**当成新行发一遍卡，轰炸正式群。所以：

| 顺序 | 操作 | 预期 |
|---|---|---|
| 1 | 先在 Actions 页点「Run workflow」→ 模式选 `baseline` → 运行 | 日志返回 `"marked":180,"sent":0`，**不发卡** |
| 2 | 再点一次「Run workflow」→ 模式选 `normal` | 返回 `"notified":0`，群里无卡 |
| 3 | 确认无误后，定时任务照常每 15 分钟跑 | 之后的新改动才发卡 |

**要点：baseline 必须在第一次 normal 之前跑。** 一旦 normal 先跑了，全量卡就发出去了，再跑 baseline 只能收尾、撤不回已发的卡。

> 如果上传后还没来得及跑 baseline，定时任务就先跑了：立刻手动跑一次 `baseline`，阻止后续重复；已发出的那批卡只发一次，不会持续刷屏。

## 四、日常使用

| 方式 | 什么时候用 | 怎么操作 |
|---|---|---|
| 自动 | 日常 | 每 15 分钟自动跑，无需干预 |
| 手动 normal | 改完表想立刻看结果 | Actions → Run workflow → 选 `normal` |
| 手动 baseline | 恢复服务 / 想跳过一批旧改动 | 选 `baseline`（只记录不发卡） |
| 手动 inspect | 排查「为什么发了/没发」 | 选 `inspect`（只读、不发卡、不写状态） |

每次运行后，`state.json` 如有变化会由 workflow 自动提交回仓库（`github-actions[bot]` 身份）。用 `GITHUB_TOKEN` 提交**不会**再次触发 workflow，所以不会无限循环。

## 五、额度账

| 频率 | 每天 | 每月 | 公开仓库 | 私有仓库（2000 分钟） |
|---|---|---|---|---|
| 每 15 分钟（当前） | 96 次 | ~2880 次 | ✅ 免费不限量 | ❌ 超限 |
| 每 30 分钟 | 48 次 | ~1440 次 | ✅ | ✅ 够用 |
| 每 1 小时 | 24 次 | ~720 次 | ✅ | ✅ 宽松 |

每次 run 实际计费约 1 分钟（含启动与网络等待）。公开仓库不限量，这是选它的核心理由。

## 六、三个已知代价（都不致命）

1. **定时延迟**：GitHub 官方说明 `schedule` 在高峰期延迟 3–15 分钟，甚至偶尔跳过一轮。验收提醒本就接受分钟级延迟，可忽略。
2. **60 天闲置停摆**：仓库 60 天无任何活动时 GitHub 会禁用 cron。你们天天在用、`state.json` 也在持续提交，不会触发。
3. **海外访问飞书偶发超时**：已加 20 秒超时 + 3 次重试兜底；极端情况某轮失败，下一轮会重试（状态未标记成功）。

## 七、与 CloudBase 版并存 / 切换

- 两个版本**完全独立**：本仓库只读正式表、只发正式群、状态存自己的 `state.json`，不碰 CloudBase 的 PG 表。
- 建议先让两边并存跑一段时间（注意：两边都会独立发卡到同一个正式群，会收到两份！）。验证稳定后，二选一：
  - **切到 Actions**：停掉 CloudBase 的定时触发器（保留代码备用），本仓库继续跑。
  - **回退 CloudBase**：停用本仓库 workflow（Actions 页 → 选 workflow → Disable workflow），恢复 CloudBase 定时器。

## 八、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 日志报 `缺少环境变量` | Secrets 没配齐或名字拼错，检查第二节 |
| 日志返回 `ok:false` + `wiki 节点转换失败` | 应用没加为正式表协作者；或 `FEISHU_TOKEN` 填错 |
| 群里没卡、日志 `notified:0` | 三列没填满 / 没改动（正常）；或本轮没判定出变化 |
| 跑完 `state.json` 没提交 | 本轮状态无变化（如 inspect 模式），属正常 |
| 想清状态重来 | 把 `state.json` 内容改回 `{}` 并提交，然后跑一次 `baseline` |
