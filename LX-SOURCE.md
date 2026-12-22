# LX 音源后端接入说明

本项目在原版 [UnblockNeteaseMusic](https://github.com/nondanee/UnblockNeteaseMusic) 基础上改造：**保留客户端连接本服务的代理逻辑，把“取播放直链”这一步改为加载 LX Music 自定义音源脚本**。

这样不必再维护原项目里年久失修的各平台 `src/provider/*` 取链接口，直接复用社区/付费的 LX 音源即可。

---

## 一、工作链路

```
桌面网易云客户端
      │  （hosts / PAC / 系统代理）
      ▼
UnblockNeteaseMusic 容器（MITM 代理）
      │  拦截网易「取播放链接」请求
      ▼
src/provider/match.js  match(id)
      1. find(id)  取网易元数据：歌名 / 歌手 / 专辑 / 时长
      2. 交给 lx provider：
         按平台顺序搜索目标平台 → 选中歌曲 → 调音源脚本 musicUrl(source, musicInfo, quality)
      3. 校验直链可播放 → 回填到网易响应
      ▼
客户端直接用音源返回的直链播放
```

核心代码：

| 文件 | 作用 |
| --- | --- |
| `src/provider/lx/runtime.js` | 在 Node `vm` 沙箱里模拟 LX 的 `globalThis.lx`（`on/send/request/utils`），加载并驱动 `.js` 音源 |
| `src/provider/lx/script-info.js` | 统一解析官方音源头部 `@name / @description / @version / @author / @homepage`，并兼容项目扩展 `@update_url` |
| `src/provider/lx/declarations.js` | 归一化 `inited.sources` 平台/动作/音质声明与官方 `updateAlert` 事件 |
| `src/provider/lx/index.js` | `lx` provider：`check(info) -> url`，按平台顺序“搜索→取链→校验” |
| `src/provider/lx/search/*.js` | 移植自 `lx-music-desktop` 的 kw/kg/tx/mg 搜索 |
| `src/provider/lx/sign.js` | QQ（zzcSign）、咪咕签名 |
| `src/provider/match.js` | 注册 `lx`，默认优先使用 `lx` |
| `src/app.js` | `-o` 参数允许 `lx` |

运行时会按 LX 官方自定义音源 API 对齐关键行为：

- `lx.request(url, options, callback)` 的回调签名为 `(err, resp, body)`，第三参和 `resp.body` 都携带响应体；JSON 响应保留字符串能力，同时暴露 `body.code / body.url` 等字段。
- `options` 支持 `method / headers / body / form / formData / timeout`；`formData` 自动生成 multipart boundary。
- `lx.currentScriptInfo` 从脚本注释头解析 `name / description / version / author / homepage`，并提供完整 `rawScript`。
- `lx.utils.zlib.inflate / deflate` 返回 `Promise<Buffer>`，与官方实现一致。
- 音源 `inited` 事件返回 `status: false` 时按初始化失败处理，不会误判为可用。

---

## 二、平台覆盖

音源脚本本身只负责“给定平台歌曲 ID → 返回直链”，**不包含搜索**。所以本项目补上了各平台的搜索（逻辑移植自 lx-music-desktop）：

| 平台 | 搜索来源 | 传给音源的字段 |
| --- | --- | --- |
| `kg` 酷狗 | `songsearch.kugou.com/song_search_v2` | `hash`（按音质取对应 hash） |
| `kw` 酷我 | `search.kuwo.cn/r.s` | `songmid` |
| `tx` QQ音乐 | `u.y.qq.com/cgi-bin/musics.fcg`（zzcSign 签名） | `songmid` |
| `mg` 咪咕 | `jadeite.migu.cn/music_search/v3`（签名） | `songId` |
| `wy` 网易 | 无需搜索，直接用网易 `song id` | `id` |

- `wy` 作为最后兜底；部分 VIP 歌曲音源会返回 500，此时会自动回退到前面的平台。
- `qs`（汽水）未接入：lx 官方仓库没有对应搜索实现。

---

## 三、环境变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `LX_SOURCE_PLATFORMS` | 平台尝试顺序，逗号分隔 | `kg,kw,tx,mg,wy` |
| `LX_SOURCE_QUALITY` | 兜底请求音质：`128k` / `320k` / `flac` / `flac24bit` 等；客户端请求里带了音质时以客户端为准 | `320k`（`ENABLE_FLAC=true` 时为 `flac`） |
| `LX_SOURCE_FOLLOW_LEVEL` | 是否按客户端请求的音质取链（`standard/higher/exhigh/lossless/hires/jymaster` 等），设为 `false` 则固定使用 `LX_SOURCE_QUALITY` | `true` |
| `ENABLE_LOCAL_VIP` | 本地会员伪装，解开客户端的无损/Hi-Res/母带音质选项和「开通会员」弹窗：`true`/`cvip` 为黑胶 VIP，`svip` 为 SVIP；不设置则关闭 | 不设置（`docker-compose.yml` 默认 `svip`） |
| `LOCAL_VIP_UID` | 仅对这些网易云用户 UID 启用本地会员伪装，逗号分隔 | 全部用户 |
| `LX_SOURCE_LOG` | `true` 时输出音源脚本自身日志 | `false`（静默） |
| `LX_QUALITY_BAN_FAILURES` | 同一音源×平台×音质连续失败多少次后打诊断标记（只用于展示和后台探测，不跳过取链） | `3` |
| `LX_QUALITY_BAN_TTL_MS` | 诊断标记过期时间（到期清零该格失败计数） | `600000`（10 分钟） |
| `LX_QUALITY_PROBE_INTERVAL_MS` | 后台自动探测间隔（毫秒）；`0` 关闭自动探测 | `300000`（5 分钟） |
| `LX_QUALITY_PROBE_BATCH` | 每轮最多探测多少个标记组合 | `3` |
| `LX_ROUTE_SLOTS` | 全局同时进行的取链尝试上限 | `6` |
| `LX_ROUTE_HEDGE` | 同一音质列内并发候选数 | `4` |
| `LX_ROUTE_HEDGE_DELAY_MS` | 交互请求延迟并发等待（毫秒） | `600` |
| `LX_ROUTE_CANDIDATE_BUDGET_MS` | 单候选预算 | `4000` |
| `LX_ROUTE_RUNG_BUDGET_MS` | 单个音质档预算上限 | `0`（不额外限制） |
| `LX_ROUTE_RUNG_FAILURES` | 单列真实失败达到多少次后跳过本列剩余候选 | `2` |
| `LX_ROUTE_SOURCE_INFLIGHT` | 单音源并发上限 | `2` |
| `LX_CELL_INFLIGHT` | 单单元格并发上限 | `2` |
| `LX_ROUTE_READY_TIMEOUT_MS` | 音源初始化等待超时 | `3000` |
| `LX_ROUTE_MAX_ATTEMPTS` | 单曲最多尝试次数 | `128` |
| `LX_ROUTE_SOURCE_TRIES` | 每个音源单曲最多尝试次数 | `3` |
| `LX_ROUTE_QUALITY_TRIES` | 每个音源×平台×音质档内最多尝试次数 | `2` |
| `LX_ROUTE_CANDIDATES` | 同一平台同一音质最多保留几个候选版本 | `1`（最大 3） |
| `LX_ROUTE_TIMEOUT_MS` | 后台/预取/测试的单曲总预算 | `15000` |
| `LX_SWITCH_INTERACTIVE_TIMEOUT_MS` | 交互式播放/切档的单曲总预算 | `10000` |
| `LX_SWITCH_REQUEST_TIMEOUT_MS` | 单次音源搜索/取链请求超时 | `8000` |
| `LX_CIRCUIT_ENABLED` | 音源级熔断总开关（开启后连续失败音源排到来源列表末尾） | `false`（关闭） |
| `LX_URL_CACHE_TTL_MS` | 成功直链缓存时长（缓存命中不请求音源） | `1200000`（20 分钟） |
| `LX_URL_CACHE_FRESH_MS` | 缓存新鲜期，期内直接返回不再探测 | `60000` |
| `PROXY_HOST_PORT` | Compose 发布到宿主机的代理端口（仅 Docker） | `8080` |
| `ADMIN_HOST_PORT` | Compose 发布到宿主机的管理台端口（仅 Docker） | `8088` |
| `LX_ADMIN_PORT` | 容器内管理台监听端口，通常不要改 | `8088` |
| `LX_ADMIN_AUTO_PIPELINE` | 导入后自动解析 + 体检总开关 | `true` |
| `LX_ADMIN_AUTO_HEALTH_CHECK` | 解析后自动快速体检（每个平台一个代表档位） | `true` |
| `LX_ADMIN_AUTO_QUARANTINE` | 连续两轮体检零通过后移到 `.disabled/` | `true` |
| `LX_ADMIN_AUTO_DEDUPE` | 导入后按内容哈希 / bodyHash 自动去重 | `true` |
| `LX_ADMIN_AUTO_RETRY_MS` | 首轮体检失败后的复测间隔（毫秒） | `300000` |

> 音源只能通过管理台导入。`sources/` 下所有顶层 `.js` 音源都会平等参与智能路由，不再有 `.active` / “当前默认音源”；没有导入任何音源时取链会明确报错。

> 音源更新检查由管理台“音源管理”页按需触发，不会阻塞代理播放；更新清单拉取失败只影响更新提示，不影响音源使用。

### 音源测试、失败记录与故障转移

- **全部音源平等参与**：导入即可参与路由，不再需要“设为当前/启用音源”；管理台只负责导入、测试、停用和删除。
- **测试统计**：每次音源测试仍写入 `sources/.health.json` 供管理台展示，但测试健康分不参与路由排序，也不影响生产取链的候选过滤。
- **单音源测试**：选中一个音源后，对运行时实际声明的平台和音质取链并探测；管理台音质下拉覆盖客户端五个入口对应的 `master / hires / flac / 320k / 128k`，并额外保留 `atmos_plus / atmos / flac24bit`。未声明的平台/音质、搜索无匹配都标记“跳过”。测试复用生产运行时、缓存搜索结果，并**绕过生产“音源×平台×音质”封禁**实测；成功后只解封对应平台/音质。测试结果和来源卡片统一显示脚本 `@name`（重命名后的名字），内部文件名只用于路由。
- **测试超时与取消**：单次音源取链硬超时 12 秒，搜索 8 秒；所有子操作都会受 SSE 总预算（默认 180 秒）截断。关闭测试页/断开 SSE 会停止后续排队任务，不再继续刷结果。
- **搜索匹配**：关键词至少要命中歌名或歌手的部分匹配，否则标记“无匹配”，不会拿搜索列表第一条无关歌曲去测试源。
- **探测校验**：HEAD 拿状态/大小，同时用 ranged GET 读取文件头嗅探真实容器；空响应、零字节、无 Content-Type 但文件头可识别、音频伪装成 HTML/反爬页分别处理。仅 HTTP 200 + audio Content-Type 不再算通过。
- **音质码率区间**：每个音质有固定合理区间（`32k` 24–64、`64k` 48–96、`128k` 96–192、`192k` 150–300、`256k` 200–400、`320k` 250–480、`flac` 400–5000、`flac24bit`/`24bit` 700–4500、`hires` 1000–9000、`atmos` 250–1600、`atmos_plus` 250–1200、`master` 1200–12000，单位 kbps）。实测码率明显低于区间（含 ±10% 容差）才判不符；高于区间可能是更好的编码或不可靠的 Content-Length，不直接判失败。声明无损却返回有损格式时，≥240 kbps 记“降级可用”，否则判不符；有损请求返回无损容器也判不符。
- **全部音源批量测试**：取链 + HEAD/GET 探测 + 文件大小/格式/码率校验，支持“成功 / 降级可用 / 跳过 / 失败”四档；只有真实取链/探测结果才写入对应“音源×平台×音质”的失败记录，每个平台独立计数，一个平台成功不会抹掉另一个平台的失败，也不会把其他平台一起封掉。
- **没有音源时拒绝客户端**：只要 `sources/` 中没有可用的 `.js` 音源，代理端口对 `music.163.com` 等网易目标直接返回 `403`，不再回退到网易原始响应；管理台（宿主机默认 `8088`）仍可正常访问，用于导入音源。
- **导入即参与路由**：导入音源后立即加入路由，不再自动写入 `.active`，也没有“第一个音源自动设为当前”的行为。
- **测试默认关键词**：酷狗 / 酷我 / QQ / 咪咕默认“晴天”，网易云单独默认“十年”（避开网易云无版权的《晴天》）；两个输入框都可分别修改。
- **音源×平台×音质失败记录（不封禁、不跳过）**：运行状态以 `音源|平台|音质` 为唯一维度保存在 `sources/.quality-health.json`。同一格连续失败会被排到本音质列的列尾，失败时间越近越靠后，但下次请求仍会尝试；任意一次成功立即清零并恢复原顺位。同一格连续失败达到 `LX_QUALITY_BAN_FAILURES`（默认 3）次后会被打上诊断标记，供管理台展示和后台探测使用，不影响是否发起取链。
- **手动与后台探测**：管理台“取链顺序”页按音质列/音源展示每格的列尾与失败记录，可对单格探测或重置列尾记录；后台每 5 分钟取最多 3 个带诊断标记的组合实测，成功即清零该格失败记录。
- **成功直链缓存**：音源成功返回的直链默认缓存 20 分钟（`LX_URL_CACHE_TTL_MS`），新鲜期 60 秒（`LX_URL_CACHE_FRESH_MS`）；重复播放同一首歌、同一音质时优先复用，新鲜期内直接返回，超过新鲜期先探测再返回。命中前重新校验音源文件、平台开关、黑名单和实际交付档位；缓存持久化到 `sources/.url-cache.json`，过期或探测失败会自动回源。
- **音源版本检查与更新**：读取脚本头部 `@version` 与 `@update_url`，拉取更新清单（`version/updateUrl/description`）并与本地版本比较。管理台“音源管理”页可手动检查全部音源；发现新版本时弹窗显示版本、说明和更新方式。若清单里的 `updateUrl` 是 `.js` 直链，点“立即更新（直链）”会自动下载、校验、备份旧文件并替换当前音源；若是文档页，则只提供“打开更新页”，不会把网页误写成音源脚本。接口为 `GET /api/sources/updates` 和 `POST /api/sources/update`，旧脚本备份保存在 `sources/.backups/`。
- **官方元数据展示**：音源管理卡片显示官方头部 `@name / @description / @version / @author / @homepage`；`@name` 作为展示名，文件名作为内部 ID 用于路由与排序。缺少 `@name`、超出官方建议长度或主页非 HTTP 地址会显示“元数据提示”。`GET /api/state` 对应返回 `displayName / description / author / homepage / metaWarnings`。
- **导入校验**：本地文件和直链导入都按官方格式校验：必须是 UTF-8、能解析出 `@name` 头部、包含 `globalThis.lx / EVENT_NAMES` 等宿主对象特征；网页、普通 JS、空文件、超过 8MB 的文件直接拒绝，避免导入成功后才在运行时失败。
- **官方能力声明展示**：测试音源或点击“解析能力”时，会加载脚本并读取官方 `inited.sources`，把平台、`type`、`actions`、`qualitys` 缓存到 `sources/.capabilities.json`。管理台显示各平台声明的音质，非官方音质会标记“含非官方音质”，`local` 会标记“不支持”。解析接口为 `POST /api/sources/inspect`，不会在页面加载时批量执行所有脚本。
- **官方 updateAlert 提示**：除了项目扩展 `@update_url` 清单，管理台也会捕获脚本运行时发送的官方 `lx.send(EVENT_NAMES.updateAlert, { log, updateUrl })`。有提示时卡片显示“脚本提示更新”，点“更新提示”打开弹窗；若脚本没有 `@update_url`，点“检查更新”会先解析一次脚本再判断。`log` 和 `updateUrl` 按官方限制截断到 1024 个字符，`updateUrl` 只接受 HTTP(S)。
- **音源重命名**：管理台音源卡片可直接重命名脚本文件；`音源×平台×音质` 失败记录、能力缓存随文件名一起迁移，运行中的容器下一首歌即按新文件名加载。
- **搜索引擎式命中优化**：同一平台先按“歌名 - 歌手”搜索；没命中时依次退到“歌名 首位歌手”“歌名”“去掉括号说明的歌名 + 歌手”“去括号歌名”等关键词变体，覆盖 `(Live)`、`（电视剧主题曲）`、`feat.`、多歌手等常见后缀。打分同时看歌名（精确 > 去修饰后精确 > 包含）、歌手（逐个拆开，缺一个合唱者不直接判失败）、专辑（忽略“演唱会 / 巡演 / 完整版”等噪声）和时长。
- **单平台多候选**：搜索返回多个版本（录音室 / 重制 / 现场 / 其他专辑）时保留前 2 个候选；第一个候选取链或直链探测失败后，同一个音质会继续试下一个候选，再进入降音质流程。`picked` 为空时该平台直接标记“未找到匹配歌曲”，不会拿无关歌曲硬顶。
- **固定平台顺序**：平台严格按 `LX_SOURCE_PLATFORMS` 的配置顺序尝试，不再有平台健康分、平台冷却、平台排序或拖拽“取链策略”。同一音质阶段内只按“是否声明该档位 + 音源导入顺序”排列；平台自身没有优先级。
- **无 url 也换源**：网易云可能返回 `HTTP 200`、`code 200` 但 `url` 为空（地区/版权限制）。现在 `code != 200`、`freeTrialInfo`、`url` 为空三种情况都会进入换源，不再把无地址的响应当作“原曲可用”。
- **客户端请求日志**：管理台“日志”页记录客户端每个网易云 API 请求（歌单 / 搜索 / 播放 / 下载），默认显示全部请求，并给出可读用途（播放取链、歌词、歌单数量、评论等），包括接口、状态、耗时、请求参数、歌曲 ID、最终命中的音源、平台/音质及完整尝试链；点击任意一行可查看请求详情和每次尝试的 HTTP/文件信息。日志会标明每条请求的判定：已命中音源、音源尝试失败、未触发换源（原曲可用）、普通接口无需音源、响应无歌曲数据/解析失败；只有真正匹配过且没拿到可用地址才显示“未命中”，上游响应问题会单独显示“响应无歌曲数据 / 响应解析失败”。可切到“全部请求 / 播放请求 / 音源日志 / 换源成功 / 换源失败 / 403 拦截 / 未触发换源”分类；“播放请求”会列出所有播放取链，无论原曲直出还是外部换源。播放取链接口未换源时标记为“原曲直出”，普通接口透传标记为“未触发换源”。支持按结果筛选、分页（表格下方分页条支持每页 20 / 50 / 100 条和页码跳转），最新请求排在最前，列表每 0.5 秒自动刷新，切回页面会立即补刷；请求一进入代理就先落一条记录，即使 eapi 解密失败也会以“解析失败”保留，不会静默消失。播放取链记录占用预留保留额度，不会被消息、红心、评论等高频请求挤掉。播放请求只有歌曲 ID 时，会异步调用 `/api/song/detail?ids=[id]` 补齐歌名、歌手、专辑并回写日志，不阻塞客户端播放；详情弹窗也会显示这三项。该详情接口是网易云官方接口，不经过外部音源，不消耗付费音源的每日次数；源匹配成功时直接使用音源返回的歌曲信息，不重复查询。持久化配额为 400 条：音源日志保留 300 条，其他请求保留 100 条；`/api/autopay/web/sign/status` 这类高频轮询按 1 分钟聚合，保留请求次数、时间跨度和最近样本，仍可供后续分析。日志保存在 `sources/.request-logs/`（JSONL 分卷），容器重启后仍可查看。
- **直链硬校验**：返回给客户端前会校验 HTTP 状态、Content-Type、文件大小/折算码率，能直接识别 30 秒试听、截断文件和假无损。
- **旧策略已移除**：不再读取 `sources/.switch.json`，管理台也不再提供“降低音质 / 切换平台 / 切换音源”的拖拽排序。音质降级和平台回退只作为单次取链的内部搜索空间；格子失败只影响列内顺位，不做跨请求封禁或跳过。
- 如果所有已导入音源对某首歌都失败，仍会回落到客户端原始响应，这是无法完全消除的边界。

### 客户端音质与「开通会员」弹窗

客户端是否允许选择无损 / Hi-Res / 母带，是在本地按账号 `vipType` 判断的；单曲能否按该音质播放，又取决于 `privilege` 的 `plLevel` / `dlLevel`。只替换播放直链不会改动这两处，所以用户一选择高音质，客户端在发请求之前就弹出「开通会员」。

本项目用本地会员伪装解决这个问题：

- `ENABLE_LOCAL_VIP=svip`（或 `true` / `cvip`）后，代理会把 `/api/nuser/account/get`、`/api/w/nuser/account/get` 的 `profile.vipType` 改成 `100`（SVIP）或 `11`（黑胶 VIP），并把 `/api/music-vip-membership/client|front/vip/info` 的 `associator` / `musicPackage`（SVIP 时再加 `redplus` / `albumVip`）改成有效会员；本人的 `/api/w/v1/user/detail/<uid>` 同步 `profile.vipType` 并复用账号接口的权益补丁（`vipRights` / `redplus` / `redVipLevel`），用来防止用户详情覆盖音质解锁状态。服务重启后客户端可能先拉用户详情、后拉 `vip/info`，代理不再依赖接口顺序：未确认 uid 时先按本地会员同步详情，确认后只改本人，避免缓存成“非会员”导致歌单变灰。
- 同时把歌曲 `privilege` 里的 `plLevel` / `dlLevel` 提升到这首歌的 `playMaxBrLevel` / `downloadMaxBrLevel`，并抬高 `pl` / `dl` / `playMaxbr` / `downloadMaxbr`，让客户端按单曲最高档发起请求。
- 客户端的 `hires` / `dolby` / `jymaster` 读 `privilege.flag` 的第 12、14、16 位；`jyeffect`(17) / `sky`(18) / `vivid`(21) 已下线，对应能力位在伪装 SVIP 时一并清掉，菜单不再放出这些入口。试听位（第 10 位）同样清除，否则只改 `plLevel` 仍会被客户端降级。
- `LX_SOURCE_FOLLOW_LEVEL=true` 时，客户端五个音质选项按原始档位精确取链：`lossless` 按 `flac`、`hires` 按 `hires`、`jymaster`（超清母带 Master）按 `master`、`exhigh` 按 `320k`、`standard` 按 `128k`，`dolby`/`atmos` 仍按 `atmos`。旧版本客户端或旧脚本里的 `jyeffect`（高清臻音）/ `spatial*` 旧名统一归一为 `hires`，复用 Hi-Res 阶梯；`sky` / `vivid` 仅保留音源侧兼容映射，菜单不再放出。跨档降级只沿显式阶梯执行：例如 Master 依次尝试 `master → hires → flac24bit → flac`，Hi-Res 依次尝试 `hires → flac24bit → flac → 320k`；普通解析度文件不能冒充空间音频。客户端若发送英文展示名（`surround` / `audio_vivid` / `sq` / `hi-res` / `master`），代理会先归一化到上述档位。
- 客户端请求的 `level` 是唯一档位依据，`br` 只在 `level` 缺失时补充。无损不会再静默升级成母带；要取母带，客户端必须明确发送 `jymaster/master`。空间音频与普通解析度档位分开验证，不能用普通 Hi-Res 冒充空间音频。
- 路由顺序为：目标档位阶段（`master` → `hires` → `flac24bit` → `flac` …）→ 同档位内先排声明该档位的音源 → 同一音源内按配置平台顺序。不同档位不并发，当前档全部失败/耗尽后才进入下一档；实现见 `src/provider/lx/routing.js`、`route-executor.js` 与 `index.js`。
- 这是本地显示层面的伪装，不会获得真实会员权益；实际音质取决于已导入音源是否真的返回对应档位。

改完需要重启网易云客户端（会员状态在客户端启动时读取并缓存），再进入「设置 → 音质」选择无损 / Hi-Res。

---

## 四、Docker 部署

音源文件通过管理台上传，落在 `./sources`（容器内 `/usr/src/app/sources`）；该目录下所有顶层 `.js` 音源都会平等参与路由，不再有 `.active` 当前音源标记。

```bash
# 构建并后台启动
docker compose up --build -d

# 查看日志
docker compose logs -f
```

`docker-compose.yml` 默认配置：

- 宿主机映射：`8080:8080`（HTTP 代理）、`8088:8088`（管理台）；可用 `.env` 的 `PROXY_HOST_PORT` / `ADMIN_HOST_PORT` 覆盖冒号左侧的宿主机端口
- 容器内部固定：HTTP 代理 `8080`、HTTPS MITM `8081`、管理台 `8088`；`8081` 不对外发布
- 启动参数：`-p 8080:8081`（启用 MITM）
- 挂载：`./sources`（音源目录）与整个 `./certs` 目录（MITM 证书；首次启动自动生成，已有有效证书保留）
- 环境变量：`LX_SOURCE_PLATFORMS` / `LX_SOURCE_QUALITY` / `LX_SOURCE_LOG` / `LX_ADMIN_PORT`（容器内管理台端口，默认 `8088`，端口冲突时不要改它）

#### 端口冲突

如果宿主机 `8080` 或 `8088` 已被其他程序占用，只改宿主机映射，不要改容器内端口。复制 `.env.example` 为 `.env` 并按需修改：

```bash
cp .env.example .env
# 例如两个端口都被占用：
# PROXY_HOST_PORT=18080
# ADMIN_HOST_PORT=18088
docker compose down
docker compose up -d
```

修改后：

- 管理台：`http://<服务器IP>:18088`
- 客户端代理：`<服务器IP>:18080`（HTTP/HTTPS 都填这个端口）
- PAC：`http://<服务器IP>:18080/proxy.pac`

只冲突一个端口时只改对应变量；未修改的变量继续使用默认值。详细排查步骤见 [README 的端口冲突章节](./README.md#端口冲突)。

更换音源：打开管理台 `http://<服务器IP>:8088`（若改过 `ADMIN_HOST_PORT`，换成实际宿主机端口），导入/停用/删除音源即可，所有已导入音源自动参与路由，无需改代码或重启。

> 注意：音源文件内嵌了付费 Key，不要提交到公开仓库，也不要随意外泄。`.gitignore` 已忽略 `sources/`、`certs/` 与 `_backup/`。

---

## 五、桌面端接入（同原 README）

**方法 1：系统代理**

- Windows 客户端内：设置 → 工具 → 自定义代理，填 `<服务器IP>:8080`（若改过 `PROXY_HOST_PORT`，用对应端口）
- 或系统代理 / PAC：`http://<服务器IP>:8080/proxy.pac`（端口同上）

**方法 2：修改 hosts**（服务需监听 80 端口：`-p 80`）

```
<服务器IP> music.163.com
<服务器IP> interface.music.163.com
```

> Windows 客户端默认会因 HTTPS 被置空而降级到 HTTP，因此 HTTP 代理端口（默认 8080）即可工作。
> 若在 Docker 所在机器本机运行客户端，需给容器传入正确的网易服务器 IP（`-f`）或上游代理，避免环路。

---

## 六、已知限制

1. 每首“变灰”歌曲会触发一次平台搜索 + 一次音源取链，失败自动换下一个平台，因此首次播放可能有 1～2 秒延迟。
2. 平台搜索依赖第三方公开接口，接口变动时需同步更新 `src/provider/lx/search/*`（可参考 lx-music-desktop 最新实现）。
3. `wy` 通道对部分 VIP 歌可能 500，属音源侧限制。
4. 音源脚本运行在受限沙箱（`vm`），仅暴露 `globalThis.lx`、`console`、定时器等必要对象，不提供 `require`。
