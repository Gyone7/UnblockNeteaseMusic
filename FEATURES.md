# UnblockNeteaseMusic 功能说明

> 本文描述当前部署版本（2026-11-28）的实际能力，适用于后续维护、部署和排障。
>
> 相关文档：[README](./README.md) · [LX 音源架构](./LX-SOURCE.md) · [请求日志模块](./LOG-MODULE.md) · [升级记录](./UPGRADES.md)

## 1. 项目定位

这不是原版 README 里“只替换几个平台音源”的简单代理，而是一套面向自建部署的网易云播放补全系统：

- 客户端通过代理访问网易云，代理拦截播放取链接口。
- 代理加载 LX Music 音源脚本，按平台搜索歌曲，调用音源 `musicUrl` 获取直链。
- 对直链做 HTTP、文件类型、文件大小和码率探测，确认可用后再回填给客户端。
- 对不可用、限流、超时、音质不符的结果做换源、降级和冷却。
- 管理台负责音源导入、测试、GitHub 在线音源、路由策略、日志和运维。

核心目标是：**尽量让客户端拿到能播、音质匹配、来源可靠且不会频繁触发音源风控的链接。**

## 2. 总体链路

```text
网易云客户端
   │  HTTP / HTTPS（代理或 hosts）
   ▼
UnblockNeteaseMusic 代理
   ├─ 识别播放取链接口
   ├─ 本地会员/音质能力伪装（可选）
   ├─ 启动保护：音源未就绪时不返回试听片段
   ▼
LX 运行时
   ├─ 读取音源脚本声明的平台与音质
   ├─ 搜索歌曲并匹配歌名/歌手/专辑/时长
   ├─ 调用音源 musicUrl 取直链
   ▼
直链探测与质量判定
   ├─ HTTP 状态 / Content-Type / 文件大小
   ├─ 容器嗅探（FLAC / MP3 / M4A 等）
   ├─ 码率区间校验
   ▼
运行时路由
   ├─ 音源级熔断
   ├─ 平台级冷却
   ├─ 音源 × 平台 × 音质格子冷却与频率控制
   ├─ URL 短时缓存
   ▼
返回客户端；失败则按阶梯换平台、换音源、降音质
```

## 3. 播放侧能力

### 3.1 变灰歌曲替换

当网易云返回以下情况时，代理会进入外部音源匹配：

- `code != 200`
- `freeTrialInfo` 表示只有试听
- `url` 为空（地区/版权限制）
- 客户端请求的音质高于网易云实际提供的档位

匹配成功后在响应中回填新的播放地址；匹配失败时按配置回退原曲或返回失败，不把试听地址当成成功结果。

### 3.2 搜索与匹配

- 同一平台优先按“歌名 - 歌手”搜索。
- 未命中时依次尝试“歌名 + 首位歌手”“歌名”“去掉括号说明的歌名 + 歌手”“去括号歌名”等变体。
- 匹配打分同时看歌名、歌手、专辑和时长；多歌手缺一个合唱者不会直接判失败。
- 搜索返回多个版本时保留前 2 个候选；第一个候选失败后继续试下一个。
- 没有可靠匹配时标记“未找到匹配歌曲”，不拿搜索列表第一条无关歌曲硬顶。

### 3.3 直链探测

返回客户端前会做硬校验：

- HTTP 状态是否正常。
- Content-Type 是否可接受。
- 文件大小、内容长度是否合理。
- 通过 ranged GET 读取文件头，识别真实容器。
- 按音质校验码率区间，识别低码率伪无损、MP3 冒充 FLAC、HTML/反爬页等情况。
- 识别 30 秒试听、截断文件和空响应。

只有通过探测的链接才进入可用结果。`master` / `hires` 在特定情况下允许 ≥1000 kbps 的高码率 MP3 作为降级结果，但不会把低码率 MP3 当母带。

### 3.4 音质阶梯与五档适配

客户端“当前歌曲音质”菜单的 5 档（高→低：超清母带 / 高解析度无损 / 无损 / 极高 / 标准）保留原始语义，不再全部折叠成 `atmos` 或 `master`：

| 客户端档位 | 内部起始档位 | 说明 |
| --- | --- | --- |
| 超清母带 `jymaster` | `master` | 可回退 `hires` / `flac24bit` |
| 高解析度无损 `hires` | `hires` | 可回退 `flac24bit` / `flac` |
| 无损 SQ `lossless` | `flac` | 按 FLAC 取链 |
| 极高 `exhigh` | `320k` | MP3 高码率 |
| 标准 `standard` | `128k` | MP3 |

原则：

- 先在所有音源/平台中寻找声明目标档位的源。
- 再接受同族近似档位，例如 `sky` 可退 `atmos`。
- 最后才沿 `qualityLadder` 降级。
- 找不到对应档位时返回实际音质，不伪造 `level`。

> 已下线档位：`jyeffect`（高清臻音）及 `spatial*` 旧名在旧版本客户端、旧音源脚本、旧缓存里仍可能出现，统一静默归一到 `hires`，复用现有 Hi-Res 阶梯；响应回显、日志、管理台矩阵都不再出现该档位。旧的 `sky` / `vivid` 仅保留音源侧兼容映射，菜单不再放出。

### 3.5 本地会员伪装

`ENABLE_LOCAL_VIP=svip`（或 `true` / `cvip`）时，代理会改写账号信息和歌曲 `privilege`，让客户端允许选择无损、Hi-Res、母带等档位。

需要注意：

- 这是**本地显示层面的伪装**，不会获得真实会员权益。
- 实际能否播放取决于已激活音源是否真的返回对应档位。
- 改完后需要重启网易云客户端，会员状态在客户端启动时读取并缓存。

### 3.6 启动保护与试听拦截

服务启动后，音源初始化存在短暂空窗期；如果此时客户端拿到网易云的 30 秒试听并写入本地缓存，后续可能一直只播 30 秒。

当前版本的处理：

- 音源未就绪时，对 `/song/enhance/player/url` 和 `/song/enhance/download/url` 返回 `503`，并带 `Cache-Control: no-store`。
- 首个音源完成 `inited` 后释放保护。
- 全部失败时最多等待 `LX_RUNTIME_INIT_TIMEOUT_MS`（默认 20 秒）后放行，避免永久阻断。
- 换源失败且原曲只有 `freeTrialInfo` 时，清空 `url`、置为失败，防止试听片段再次进入客户端缓存。
- 可通过 `STARTUP_GUARD=false` 关闭整套启动保护和试听拦截。

### 3.7 URL 短时缓存

- 音源成功返回的直链会缓存 5 分钟（`LX_URL_CACHE_TTL_MS`）。
- 重复播放同一首歌、同一音质时先探测缓存 URL，命中后不再调用外部音源。
- 缓存命中前会重新探测，避免 CDN 签名过期。
- 缓存是进程内缓存，容器重启后清空。
- 缓存命中不会重复消耗付费音源的每日次数。

## 4. 音源管理

### 4.1 导入方式

管理台“音源管理”支持：

- 本地 `.js` 文件单选/多选导入。
- 直链 URL 导入。
- GitHub 在线音源检索后自动导入。
- 首次导入且当前没有可用音源时，自动设为当前。
- 已存在当前音源时，后续导入不会自动覆盖当前标记。

### 4.2 导入校验

导入时按 LX 音源官方格式校验：

- 必须是 UTF-8 文本。
- 能解析出 `@name` 头部。
- 包含 `globalThis.lx`、`EVENT_NAMES`、`lx.request` 等宿主特征。
- 拒绝网页、普通 JS、空文件、超过 8MB 的文件。
- 大文件（如 50KB～600KB 的聚合源）按全文校验，不再只看前 8KB。

### 4.3 能力解析与展示

- 测试、解析能力或 GitHub 自动导入时加载脚本，读取 `inited.sources`。
- 缓存平台、`type`、`actions`、`qualitys` 到 `sources/.capabilities.json`。
- 管理台展示每个音源声明的平台和音质。
- 非官方音质会标记“含非官方音质”。
- `local` 平台会标记“不支持”。
- 不会在页面加载时批量执行所有脚本。

### 4.4 启用、停用、恢复、删除

- **启用**：音源参与路由。
- **停用**：文件移到 `sources/.disabled/`，不参与路由；停用的正好是当前音源时，会自动选择下一个健康源顶上。
- **恢复**：从 `.disabled/` 移回，重新参与路由。
- **删除**：真正删除音源文件。
- **批量删除**：支持多选后批量删除。
- **批量停用不可用音源**：按最近测试结果停用失败源。
- **重命名**：修改脚本文件名，当前标记、健康分、运行时统计随文件名迁移。

### 4.5 去重

- 识别内容相同的重复音源。
- 一键去重时保留一个，其余移到 `.disabled/dedupe-<时间>/`，可恢复，不直接删除。
- GitHub 自动导入时也会跳过重复脚本和低质量脚本。

### 4.6 更新检查

- 读取脚本头部 `@version` 和 `@update_url`。
- 拉取更新清单，比较本地版本。
- 支持捕获脚本运行时发送的 `lx.send(EVENT_NAMES.updateAlert, ...)`。
- `updateUrl` 为 `.js` 直链时可自动下载、校验、备份并替换。
- 文档页只打开更新页，不会把网页误写成音源脚本。
- 旧脚本备份保存在 `sources/.backups/`。

### 4.7 全量音源参与路由

当前模式不再依赖“只启用一个音源”：

- 未停用的音源都参与候选生成（默认最多 32 个，`LX_ALL_SOURCES_LIMIT`）。
- 已停用、冷却中的音源会降权或跳过。
- 管理台仍保留“设为当前”作为兼容和偏好标记，但不再限制其他音源参与。

## 5. GitHub 在线音源

### 5.1 检索与自动导入

“在线音源（GitHub）”卡片提供一键检索：

- 自动跑多组关键词收集 LX 音源仓库。
- 结果落盘保存，容器重启或接口限流后仍可继续分析。
- 自动分析脚本，读取头部和能力声明。
- 自动导入可用音源。
- 重复脚本、低质量脚本自动跳过。
- 全部过程在后台进行，页面轮询显示进度。

默认策略：

- 每次最多分析前 6 个仓库（`LX_GITHUB_AUTO_REPOS`）。
- 每次最多自动导入 8 个音源（`LX_GITHUB_AUTO_IMPORT_LIMIT`）。
- 能力评分低于 45 的脚本不自动导入（`LX_GITHUB_AUTO_IMPORT_MIN_SCORE`）。
- 自动导入可通过 `LX_GITHUB_AUTO_IMPORT=false` 关闭。

### 5.2 支持的输入

- GitHub 仓库搜索。
- 粘贴仓库链接。
- 粘贴 release 链接。
- 解析 zip 内的 `.js` 文件。
- zip 仅支持 stored / deflate，拒绝 zip64 和加密压缩包。
- 单文件限制 8MB，总解压限制 64MB，最多 200 个条目。

### 5.3 来源跟踪与定时拉取

- 自动导入时记录来源仓库/release 信息。
- 管理台显示已跟踪来源数量。
- 支持按来源定时拉取更新。
- 默认每 6 小时拉取一次，可配置，最短 15 分钟。
- 定时拉取开关在“在线音源（GitHub）”卡片内。
- 拉取只更新已跟踪来源，不会重新全量搜索。

### 5.4 网络与限流

- 只允许 HTTPS。
- 下载域名白名单：`github.com`、`api.github.com`、`objects.githubusercontent.com`、`github-releases.githubusercontent.com`、`*.githubusercontent.com`。
- 结果内存缓存 5 分钟，最多 24 条。
- 可配置 `LX_GITHUB_TOKEN` 提高 GitHub API 限额。
- 未配置 token 时受 GitHub 匿名限额影响，检索可能只返回部分结果。

## 6. 取链路由与熔断

客户端决定每次请求的音质档位；本节描述的是“这一档怎么取、失败后怎么兜底”，不负责改变客户端下一首选择的 `level`。

### 6.1 路由顺序

实际取链顺序大致为：

1. 目标音质档位。
2. 同档位内优先声明该档位的音源。
3. 同能力层内按音源策略排序（置顶 / 权重 / 自动）。
4. 运行时健康分。
5. 同一音源内优先声明该档位的平台。
6. 平台健康与冷却状态。
7. 候选失败后换候选、换音源、换平台、降音质。

### 6.2 并发与预算

默认“均衡”策略：

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `slots` | 6 | 同时进行的候选窗口 |
| `candidateBudgetMs` | 4000 | 单候选预算 |
| `rungBudgetMs` | 0 | 单个音质档预算，0 表示不额外限制 |
| `sourceInflight` | 2 | 单音源并发上限 |
| `readyTimeoutMs` | 3000 | 候选准备超时 |
| `candidates` | 2 | 同平台同音质候选数 |
| `qualityTries` | 2 | 每个音质档最多尝试轮次 |
| `sourceTries` | 8 | 单音源单曲最多尝试 |
| `timeoutMs` | 20000 | 单曲总预算 |
| `rungFailures` | 8 | 单档失败多少次后跳过剩余候选 |
| `atmosTries` | 3 | 空间音频档尝试上限 |
| `maxAttempts` | 32 | 单曲总尝试上限 |
| `cellInflight` | 2 | 单格子并发上限 |

### 6.3 音源级熔断

- 同一音源连续失败 3 次后进入冷却。
- 基础冷却 5 分钟，按失败次数指数退避，最长 30 分钟。
- 冷却期间不再向该音源发请求。
- 冷却结束后只放 1 次半开探测：成功闭合，失败继续冷却。
- 健康状态保存在 `sources/.runtime-health.json`。

### 6.4 平台级冷却

- 同一平台连续失败 6 次后进入冷却 90 秒。
- 冷却期间排到最后并尽量跳过。
- 所有平台都在冷却时仍按评分顺序尝试，避免整体停摆。
- 状态保存在 `sources/.platform-health.json`。

### 6.5 格子级软路由

“音源 × 平台 × 音质”作为最小调度格子：

- 连续失败 3 次后进入普通冷却 60 秒。
- 遇到 429/403 等限流信号时进入限流冷却 5 分钟，最长 15 分钟。
- 每 60 秒最多 8 次请求，超过后降权/冷却。
- 冷却只影响排序和派发，不做永久硬排除。
- 已验证格子优先，但预算快用完或全部失败时仍允许试探冷却源。
- 状态保存在 `sources/.cell-health.json`。
- 管理台可一键重置全部冷却，或按音源/平台/音质重置。

### 6.6 失败回退

- 高音质档位严格匹配；只有走到最后一个降级档位时，才允许“最接近档位”兜底，避免只支持 320k 的源在 Hi-Res 阶段提前成功。
- 最低音质是硬下限；音源映射出来的实际档位低于 floor 时直接跳过，不会用 `flac24bit/320k` 冒充设置的 Hi-Res 下限。
- 格子健康按实际请求的音质记录；例如 `hires` 映射到 `master` 时，冷却的是 `master` 格子，避免同一失败被反复重试。
- 单候选失败不影响其他候选继续运行。
- 已命中的成功结果会立即返回；仍在途的慢候选会被逻辑取消，不再写缓存或健康分，已完成的失败结果会落入平台/音源熔断。
- 全部音源失败时回退客户端原始响应；如果原曲只有试听，则按启动保护策略阻断。
- 原曲可播但音质降级时标记“原曲降级”，不误记为换源失败。

## 7. 取链策略自定义

入口：管理台“取链路由”页 → “取链策略”。

策略保存在 `sources/.routing-config.json`，保存后立即生效，不需要重启容器。

### 7.1 策略预设

| 预设 | 定位 | 主要特征 |
| --- | --- | --- |
| 均衡 `balanced` | 默认，保持原行为 | 6 窗口、4 秒候选预算、20 秒总预算 |
| 速度优先 `speed` | 音源多且健康时优先响应速度 | 8 窗口、2.5 秒候选预算、12 秒总预算、更少候选 |
| 音质优先 `quality` | 优先母带 / Hi-Res | 更长预算、更多候选和音质尝试 |
| 稳定优先 `stability` | 尽量少撞风控 | 低并发、长冷却、更长超时 |
| 自定义 `custom` | 手动调整 | 使用当前表单值 |

预设只覆盖预算和冷却参数；平台开关、音质下限、音源权重和黑名单不会被预设重置。

### 7.2 第一档：基础策略

- 策略预设。
- 平台开关：`kg` / `kw` / `tx` / `mg` / `wy`，至少保留一个。
- 最低音质：`128k` / `192k` / `320k` / `flac` / `flac24bit` / `hires` / `jymaster`。
- 音质偏好：跟随客户端 / FLAC / Hi-Res / 母带。
- 预算参数：窗口、候选预算、单曲预算、候选数、音质尝试数、单源尝试数等。
- 冷却参数：音源连续失败、平台连续失败、格子失败、限流冷却、频率窗口等。

最低音质是硬下限；音质偏好只在 `lossless/flac` 请求中向前插一档，`hires`、`vivid`、`sky` 不会被母带顶掉，找不到仍按阶梯降级。当前线上音质偏好为“跟随客户端”，即 `lossless` 命中 `flac`；若客户端实际发送的是 `lossless`、但希望优先取母带，可把音质偏好设为“母带”，这会让所有 `lossless` 请求先试 `jymaster`。

### 7.3 第二档：精细控制

- 每个音源的权重模式：自动 / 置顶 / 避让。
- 每个音源的权重值（0.2～5）。
- 音源 × 平台黑名单矩阵：点亮即禁用该组合。
- 配置导出 / 导入。
- 恢复默认。

导入/导出只包含路由策略，不会覆盖音源文件、平台健康、格子冷却或 URL 缓存。

### 7.4 明确未实现

以下第三档能力当前没有做：

- 按歌曲/歌手定制策略。
- 按设备/UA 定制策略。
- 分时段策略。
- 手动锁定单个音源作为常态方案。

## 8. 管理台

默认入口：`http://<服务器IP>:8088`。

页面：

- **音源管理**：导入、在线音源、已导入音源、已停用音源、去重、批量删除、测试入口。
- **音源测试**：单源/多平台/多音质测试，SSE 实时结果。
- **运行时路由**：音源健康、平台健康、格子状态、路由策略、冷却重置。
- **客户端日志**：请求列表、筛选、统计、详情、导出。

辅助能力：

- 无登录，打开即用；请只在可信网络暴露管理台。
- 命令面板：`Ctrl / ⌘ + K`，支持页面切换和常用操作。
- 深浅色主题。
- 首屏骨架屏。
- 状态自动刷新。
- 筛选按钮、冷却筛选、失败率卡片和阈值跳转均已修复为可点击控件。

## 9. 客户端请求日志

日志页记录客户端每个网易云 API 请求：

- 接口、方法、状态、耗时。
- 请求参数、歌曲 ID。
- 最终命中音源、平台、音质。
- 完整尝试链和每次尝试的 HTTP/文件信息。
- 判定：已命中音源 / 音源尝试失败 / 原曲直出 / 原曲降级 / 未触发换源 / 响应无歌曲数据 / 解析失败 / 403 拦截。
- 播放取链记录占用预留额度，不会被消息、红心、评论等高频请求挤掉。
- 播放请求只有歌曲 ID 时，异步补全歌名、歌手、专辑并回写日志。
- 高频轮询按 1 分钟聚合，保留次数、时间跨度和最近样本。
- 持久化配额 400 条：音源日志 300 条，其他请求 100 条。
- 保存在 `sources/.request-logs/` JSONL 分卷，容器重启后仍可查看。
- 支持 SSE 实时刷新、分类筛选、结果筛选、分页、CSV/JSON 导出。
- CSV 导出做了公式注入防护。
- 日志默认每页 50 条，单页上限 100 条。

详细字段和接口见 [LOG-MODULE.md](./LOG-MODULE.md)。

## 10. 健康检查、指标与常用 API

### 10.1 运维端点

- `GET /health`：进程、活动音源、源数量、调度状态；不探测平台、不测试音源。
- `GET /metrics`：Prometheus 风格指标，包含请求、缓存命中、音源/平台/格子健康等。
- `GET /api/state`：管理台主状态。

### 10.2 音源与测试

- `GET /api/sources`
- `POST /api/sources/import-url`
- `POST /api/sources/inspect`
- `POST /api/sources/activate`
- `POST /api/sources/disable`
- `POST /api/sources/enable`
- `POST /api/sources/delete`
- `POST /api/sources/delete-batch`
- `POST /api/sources/prune`
- `POST /api/sources/rename`
- `GET /api/sources/updates`
- `POST /api/sources/update`
- `GET /api/sources/duplicates`
- `POST /api/sources/dedupe`
- `POST /api/test/stream`
- `GET /api/test/results`

### 10.3 GitHub 在线音源

- `GET /api/github/status`
- `GET /api/github/repos`
- `POST /api/github/discover`
- `POST /api/github/pull`
- `POST /api/github/auto`
- `POST /api/github/repos/remove`

### 10.4 路由策略

- `GET /api/routing/config`
- `POST /api/routing/config`
- `GET /api/routing/config/export`
- `POST /api/routing/config/import`
- `POST /api/routing/config/reset`
- `POST /api/cells/reset`
- `POST /api/platform/order`

### 10.5 日志

- `GET /api/logs`
- `GET /api/logs/detail`
- `GET /api/logs/stream`
- `GET /api/logs/export`
- `POST /api/logs/clear`
- `GET /api/logs/config`

## 11. 关键配置

以下为当前默认值或常用值，完整列表见 [LX-SOURCE.md](./LX-SOURCE.md)。

### 11.1 路由与并发

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `LX_ALL_SOURCES_LIMIT` | 32 | 全量音源参与路由的候选上限 |
| `LX_RUNTIME_CACHE_MAX` | 32 | 运行时音源实例缓存上限 |
| `LX_SWITCH_SLOTS` | 6 | 候选窗口 |
| `LX_SWITCH_CANDIDATE_BUDGET_MS` | 4000 | 单候选预算 |
| `LX_SWITCH_RUNG_BUDGET_MS` | 0 | 单档预算，0 为不限 |
| `LX_SWITCH_RUNG_FAILURES` | 8 | 单档失败多少次后跳过剩余候选 |
| `LX_SWITCH_SOURCE_INFLIGHT` | 2 | 单源并发 |
| `LX_SWITCH_READY_TIMEOUT_MS` | 3000 | 候选准备超时 |
| `LX_SWITCH_CANDIDATES` | 2 | 同平台同音质候选数 |
| `LX_SWITCH_QUALITY_TRIES` | 2 | 音质尝试轮次 |
| `LX_SWITCH_SOURCE_TRIES` | 8 | 单源尝试上限 |
| `LX_SWITCH_TIMEOUT_MS` | 20000 | 单曲总预算 |
| `LX_SWITCH_MAX_ATTEMPTS` | 32 | 总尝试上限 |
| `LX_SWITCH_HEDGE` | 3 | 同档并发候选数 |
| `LX_SWITCH_ATMOS_TRIES` | 3 | 空间音频尝试上限 |

### 11.2 熔断与冷却

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `LX_CIRCUIT_FAILURES` | 3 | 音源连续失败阈值 |
| `LX_CIRCUIT_COOLDOWN_MS` | 300000 | 音源基础冷却 |
| `LX_CIRCUIT_MAX_COOLDOWN_MS` | 1800000 | 音源最长冷却 |
| `LX_PLATFORM_FAILURES` | 6 | 平台连续失败阈值 |
| `LX_PLATFORM_COOLDOWN_MS` | 90000 | 平台冷却 |
| `LX_CELL_FAILURES` | 3 | 格子连续失败阈值 |
| `LX_CELL_ROUTING` | `true` | 是否启用格子级软路由 |
| `LX_CELL_COOLDOWN_MS` | 60000 | 格子普通冷却 |
| `LX_CELL_BLOCKED_COOLDOWN_MS` | 300000 | 格子限流冷却 |
| `LX_CELL_BLOCKED_MAX_COOLDOWN_MS` | 900000 | 格子限流最长冷却 |
| `LX_CELL_RATE_MAX` | 8 | 格子频率上限 |
| `LX_CELL_RATE_WINDOW_MS` | 60000 | 频率窗口 |
| `LX_CELL_INFLIGHT` | 2 | 格子并发 |

### 11.3 音源、音质与启动

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `LX_SOURCE_PLATFORMS` | 空 | 允许的平台，空表示跟随音源声明 |
| `LX_SOURCE_QUALITY` | 空 | 音质偏好 |
| `LX_SOURCE_FOLLOW_LEVEL` | `true` | 五档按客户端原始档位取链 |
| `LX_UPGRADE_LOSSLESS_TO_MASTER` | `false` | 不把无损 SQ 临时升级成母带 |
| `ENABLE_LOCAL_VIP` | `svip` | 本地会员伪装 |
| `LX_LOCAL_VIP_UID` | 空 | 仅对这些 UID 生效，空表示全部 |
| `STARTUP_GUARD` | `true` | 启动保护与试听拦截 |
| `LX_RUNTIME_INIT_TIMEOUT_MS` | 20000 | 启动保护最长等待 |
| `LX_URL_CACHE_TTL_MS` | 300000 | 直链缓存 |
| `LX_URL_CACHE_MAX` | 200 | 缓存条数上限 |

### 11.4 GitHub

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `LX_GITHUB_TOKEN` | 空 | 提高 GitHub API 限额 |
| `LX_GITHUB_AUTO_IMPORT` | `true` | 自动分析后自动导入 |
| `LX_GITHUB_AUTO_REPOS` | 6 | 每次分析仓库数 |
| `LX_GITHUB_AUTO_IMPORT_LIMIT` | 8 | 每次自动导入上限 |
| `LX_GITHUB_AUTO_IMPORT_MIN_SCORE` | 45 | 自动导入最低评分 |
| `LX_GITHUB_TIMEOUT_MS` | 15000 | GitHub 请求超时 |
| `LX_GITHUB_MAX_DOWNLOAD_BYTES` | 32MB | 单个下载上限 |

## 12. 数据文件

```text
sources/
  *.js                    当前音源脚本
  .disabled/              已停用音源、去重移出的副本
  .backups/               音源更新前的旧脚本
  .health.json            音源测试健康分
  .capabilities.json      音源平台/音质能力缓存
  .runtime-health.json    音源级熔断状态
  .platform-health.json   平台级冷却状态
  .cell-health.json       源×平台×音质格子状态
  .routing-config.json    路由策略
  .github-discover.json   GitHub 检索缓存
  .request-logs/          客户端请求日志 JSONL
```

`certs/` 保存 MITM CA、服务端证书和私钥；`sources/`、`certs/`、`_backup/` 已在 `.gitignore` 中忽略。

## 13. 部署与运维

默认 Compose 拓扑：

- 宿主 `8080` → 容器 `8080` HTTP 代理。
- 宿主 `8088` → 容器 `8088` 管理台。
- 容器 `8081` HTTPS MITM 自回连，不对外发布。
- `sources/` 挂载到容器 `/usr/src/app/sources`。
- `certs/` 挂载到容器，启动前缺证书或即将过期会自动生成。

常用命令：

```bash
cd /opt/unblockneteasemusic
docker compose up -d --build
docker compose logs -f
docker inspect -f '{{.State.Health.Status}}' unblockneteasemusic-unblockneteasemusic-1
```

端口冲突时复制 `.env.example` 为 `.env`，只改宿主机侧：

```bash
cp .env.example .env
# PROXY_HOST_PORT=18080
# ADMIN_HOST_PORT=18088
docker compose down
docker compose up -d
```

管理台、代理和 PAC 地址随宿主机端口变化；容器内的 `8080/8081/8088` 不要改。

升级前建议备份：

- `sources/`（音源、策略、健康状态、日志）。
- `certs/`。
- `docker-compose.yml`、`.env`。
- 旧镜像或 `.deploy-backups/`。

## 14. 已知限制与排障

### 14.1 已知限制

1. 首次播放变灰歌曲可能多等 1～2 秒；音源多、档位高时可能更久。
2. 平台搜索依赖第三方公开接口，接口变动会导致搜索失败。
3. 音源脚本内含付费 Key，不能提交到公开仓库或外泄。
4. 本地会员伪装只改变客户端显示和允许选择档位，不提供真实会员权益。
5. GitHub 匿名 API 有限额，未配置 token 时检索结果可能不全。
6. 冷却和健康状态是软策略，不能保证每次都不触发音源风控。
7. 所有音源都失败时仍可能回退原曲；原曲只有试听时会被阻断。

### 14.2 常见排查

| 现象 | 优先检查 |
| --- | --- |
| 客户端提示“音源正在初始化” | 等待音源 `inited`；查看 `/health` 和容器日志 |
| 一直返回 30 秒试听 | `STARTUP_GUARD` 是否为 true；清理客户端缓存后重启 |
| 某平台一直失败 | 查看平台健康与格子冷却；检查音源声明的平台 |
| 某音源不参与路由 | 是否在 `.disabled/`；是否处于熔断冷却；是否被黑名单 |
| 高音质仍只有 FLAC | 查看日志尝试链；确认音源是否声明 `hires` / `jymaster` |
| 客户端选母带但日志 `quality=flac` | 点详情看 `param.level`；若为 `lossless`，把路由策略音质偏好设为“母带”，或设 `LX_UPGRADE_LOSSLESS_TO_MASTER=true` |
| GitHub 检索结果少 | 配置 `LX_GITHUB_TOKEN`；查看 GitHub 限额和网络 |
| 路由修改不生效 | 确认策略文件 `sources/.routing-config.json` 已保存；查看 `/api/routing/config` |
| 管理台能开但播放 403 | 检查是否存在可用 `.js` 音源；查看日志“没有可用音源” |

## 15. 安全提示

- 管理台默认无登录，禁止直接暴露到公网；至少用防火墙限制来源 IP。
- 音源脚本在受限 `vm` 沙箱中运行，仅暴露必要宿主对象，不提供 `require`。
- 不要把 `sources/`、`certs/`、`.env` 和付费 Key 提交到公开仓库。
- 导入第三方音源前确认来源可信；脚本本身可能包含外部请求和密钥。
