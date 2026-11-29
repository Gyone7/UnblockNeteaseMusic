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
| `LX_FAILOVER` | `false` 时关闭多音源故障转移 | `true`（开启） |
| `LX_FAILOVER_SOURCES` | 当前音源失败后最多再尝试几个备选音源 | `2` |
| `LX_SWITCH_QUALITY_TRIES` | 每个音源×平台最多试几个音质 | `2` |
| `LX_SWITCH_CANDIDATES` | 同一平台同一音质最多再试几个候选版本（录音室/重制/现场） | `2`（最大 3） |
| `LX_SWITCH_SLOTS` | 同时进行的候选窗口 | `6` |
| `LX_SWITCH_CANDIDATE_BUDGET_MS` | 单候选预算 | `4000` |
| `LX_SWITCH_RUNG_BUDGET_MS` | 单个音质档预算；0 表示按档位数量自动分配总预算 | `0` |
| `LX_SWITCH_SOURCE_INFLIGHT` | 单音源并发上限 | `2` |
| `LX_SWITCH_READY_TIMEOUT_MS` | 候选准备超时 | `3000` |
| `LX_SWITCH_MAX_ATTEMPTS` | 单曲最多尝试次数（运行时健康路由的总预算） | `32` |
| `LX_SWITCH_SOURCE_TRIES` | 每个音源单曲最多尝试次数，避免一个坏源吃掉全部额度 | `8` |
| `LX_SWITCH_HEDGE` | 同一音质档内并发候选数 | `3` |
| `LX_ALL_SOURCES_LIMIT` | 全量音源参与路由时的候选上限 | `16` |
| `LX_SWITCH_TIMEOUT_MS` | 单曲取链时间上限 | `20000` |
| `LX_PLATFORM_FAILURES` | 平台连续失败多少次后降低路由排序 | `6` |
| `LX_PLATFORM_COOLDOWN_MS` | 平台故障观察期（毫秒），用于避免立即重复失败 | `90000`（90 秒） |
| `LX_CIRCUIT_FAILURES` | 连续失败多少次后进入冷却 | `3` |
| `LX_CIRCUIT_COOLDOWN_MS` | 基础冷却时长（毫秒） | `300000`（5 分钟） |
| `LX_CIRCUIT_MAX_COOLDOWN_MS` | 指数退避后的最大冷却时长 | `1800000`（30 分钟） |
| `LX_URL_CACHE_TTL_MS` | 成功直链缓存时长（缓存命中不请求音源） | `300000`（5 分钟） |
| `PROXY_HOST_PORT` | Compose 发布到宿主机的代理端口（仅 Docker） | `8080` |
| `ADMIN_HOST_PORT` | Compose 发布到宿主机的管理台端口（仅 Docker） | `8088` |
| `LX_ADMIN_PORT` | 容器内管理台监听端口，通常不要改 | `8088` |

> 音源只能通过管理台导入。`sources/` 下所有顶层 `.js` 音源都参与智能路由，`.active` 只决定首选/默认音源；没有导入任何音源时取链会明确报错。

> 音源更新检查由管理台“音源管理”页按需触发，不会阻塞代理播放；更新清单拉取失败只影响更新提示，不影响音源使用。

### 音源排序、运行时路由与故障转移

- **直接启用**：管理台“设为当前”立即生效，不再强制先体检；可以启用后再测试健康度。
- **健康分**：每次测试结果写入 `sources/.health.json`。音源列表按健康度从高到低排序，未测试的排最后。
- **单音源测试**：选中一个音源后，只对运行时实际声明的平台和音质取链并探测；管理台单独选择的音质下拉按官方 `128k / 320k / flac / flac24bit` 提供，选“全部音质”时仍会展开源自己声明的扩展档位。未声明的平台/音质、搜索无匹配都标记“跳过”，不写入失败健康分。测试复用生产运行时、缓存搜索结果，并默认跳过生产熔断/平台/格子冷却；关闭“跳过冷却”可强制诊断，不会消费半开许可或改写生产熔断。
- **测试超时与取消**：单次音源取链硬超时 12 秒，搜索 8 秒；所有子操作都会受 SSE 总预算（默认 180 秒）截断。关闭测试页/断开 SSE 会停止后续排队任务，不再继续刷结果。
- **搜索匹配**：关键词至少要命中歌名或歌手的部分匹配，否则标记“无匹配”，不会拿搜索列表第一条无关歌曲去测试源。
- **探测校验**：HEAD 拿状态/大小，同时用 ranged GET 读取文件头嗅探真实容器；空响应、零字节、无 Content-Type 但文件头可识别、音频伪装成 HTML/反爬页分别处理。仅 HTTP 200 + audio Content-Type 不再算通过。
- **音质码率区间**：每个音质有固定合理区间（`32k` 24–64、`64k` 48–96、`128k` 96–192、`192k` 150–300、`256k` 200–400、`320k` 250–480、`flac` 400–5000、`flac24bit`/`24bit` 700–4500、`hires` 1000–9000、`atmos` 250–1600、`atmos_plus` 250–1200、`master` 1200–12000，单位 kbps）。实测码率明显低于区间（含 ±10% 容差）才判不符；高于区间可能是更好的编码或不可靠的 Content-Length，不直接判失败。声明无损却返回有损格式时，≥240 kbps 记“降级可用”，否则判不符；有损请求返回无损容器也判不符。
- **全部音源批量测试**：保持原有的取链 + HEAD/GET 探测 + 文件大小/格式/码率校验，支持“成功 / 降级可用 / 跳过 / 失败”四档，并只把真实取链/探测结果计入健康分。
- **未启用音源时拒绝客户端**：只要没有导入/激活可用音源，代理端口对 `music.163.com` 等网易目标直接返回 `403`，不再回退到网易原始响应；管理台（宿主机默认 `8088`）仍可正常访问，用于导入并“设为当前”。
- **首次导入自动启用**：项目还没有当前音源时，管理台导入第一个音源会自动写入 `.active` 并设为当前；已有当前音源时，后续导入不会自动覆盖。
- **测试默认关键词**：酷狗 / 酷我 / QQ / 咪咕默认“晴天”，网易云单独默认“十年”（避开网易云无版权的《晴天》）；两个输入框都可分别修改。
- **运行时健康路由**：管理台“运行时路由”页展示每个音源的真实成功/失败次数、连续失败、平均耗时和熔断状态。系统按近期成功率、样本量、延迟和手动测试先验综合评分；当前音源只有有限加权，连续失败会主动让健康备选优先，长期无活动的历史样本会逐步回落到先验。
- **连续失败冷却与半开恢复**：同一音源连续失败达到 `LX_CIRCUIT_FAILURES` 次后进入冷却（默认 5 分钟，失败次数增加时指数退避到最长 30 分钟）；冷却期间不再向该源发请求。冷却结束后只放 1 次半开探测，成功则闭合恢复，失败则继续冷却。
- **成功直链短时缓存**：音源成功返回的直链会缓存 5 分钟；重复播放同一首歌、同一音质时先探测缓存 URL，命中后不再调用外部音源，因此不会重复消耗付费音源的每日次数。命中前重新校验最低音质、平台开关、黑名单、音源文件和版本；缓存过期或探测失败会自动回源。
- **音源版本检查与更新**：读取脚本头部 `@version` 与 `@update_url`，拉取更新清单（`version/updateUrl/description`）并与本地版本比较。管理台“音源管理”页可手动检查全部音源；发现新版本时弹窗显示版本、说明和更新方式。若清单里的 `updateUrl` 是 `.js` 直链，点“立即更新（直链）”会自动下载、校验、备份旧文件并替换当前音源；若是文档页，则只提供“打开更新页”，不会把网页误写成音源脚本。接口为 `GET /api/sources/updates` 和 `POST /api/sources/update`，旧脚本备份保存在 `sources/.backups/`。
- **官方元数据展示**：音源管理卡片显示官方头部 `@name / @description / @version / @author / @homepage`；`@name` 作为展示名，文件名作为内部 ID 继续用于激活/排序。缺少 `@name`、超出官方建议长度或主页非 HTTP 地址会显示“元数据提示”。`GET /api/state` 对应返回 `displayName / description / author / homepage / metaWarnings`。
- **导入校验**：本地文件和直链导入都按官方格式校验：必须是 UTF-8、能解析出 `@name` 头部、包含 `globalThis.lx / EVENT_NAMES` 等宿主对象特征；网页、普通 JS、空文件、超过 8MB 的文件直接拒绝，避免导入成功后才在运行时失败。
- **官方能力声明展示**：测试音源或点击“解析能力”时，会加载脚本并读取官方 `inited.sources`，把平台、`type`、`actions`、`qualitys` 缓存到 `sources/.capabilities.json`。管理台显示各平台声明的音质，非官方音质会标记“含非官方音质”，`local` 会标记“不支持”。解析接口为 `POST /api/sources/inspect`，不会在页面加载时批量执行所有脚本。
- **官方 updateAlert 提示**：除了项目扩展 `@update_url` 清单，管理台也会捕获脚本运行时发送的官方 `lx.send(EVENT_NAMES.updateAlert, { log, updateUrl })`。有提示时卡片显示“脚本提示更新”，点“更新提示”打开弹窗；若脚本没有 `@update_url`，点“检查更新”会先解析一次脚本再判断。`log` 和 `updateUrl` 按官方限制截断到 1024 个字符，`updateUrl` 只接受 HTTP(S)。
- **音源重命名**：管理台音源卡片可直接重命名脚本文件；当前生效标记、健康分、运行时统计随文件名一起迁移，运行中的容器下一首歌即按新文件名加载。
- **搜索引擎式命中优化**：同一平台先按“歌名 - 歌手”搜索；没命中时依次退到“歌名 首位歌手”“歌名”“去掉括号说明的歌名 + 歌手”“去括号歌名”等关键词变体，覆盖 `(Live)`、`（电视剧主题曲）`、`feat.`、多歌手等常见后缀。打分同时看歌名（精确 > 去修饰后精确 > 包含）、歌手（逐个拆开，缺一个合唱者不直接判失败）、专辑（忽略“演唱会 / 巡演 / 完整版”等噪声）和时长。
- **单平台多候选**：搜索返回多个版本（录音室 / 重制 / 现场 / 其他专辑）时保留前 2 个候选；第一个候选取链或直链探测失败后，同一个音质会继续试下一个候选，再进入降音质流程。`picked` 为空时该平台直接标记“未找到匹配歌曲”，不会拿无关歌曲硬顶。
- **平台级路由**：平台健康按音源隔离，记录在 `sources/.platform-health.json`。某个音源的平台连续失败达到 `LX_PLATFORM_FAILURES` 次后，只冷却该音源的这个平台 `LX_PLATFORM_COOLDOWN_MS`，冷却期间排到最后并跳过；不会影响其他音源的同一平台。没有健康候选时仍按评分顺序尝试受控半开探测，平台和格子限流继续生效，避免整体停摆。管理台“运行时路由”页展示每个音源平台的路由顺位、成功率和平均耗时。
- **无 url 也换源**：网易云可能返回 `HTTP 200`、`code 200` 但 `url` 为空（地区/版权限制）。现在 `code != 200`、`freeTrialInfo`、`url` 为空三种情况都会进入换源，不再把无地址的响应当作“原曲可用”。
- **客户端请求日志**：管理台“日志”页记录客户端每个网易云 API 请求（歌单 / 搜索 / 播放 / 下载），默认显示全部请求，并给出可读用途（播放取链、歌词、歌单数量、评论等），包括接口、状态、耗时、请求参数、歌曲 ID、最终命中的音源、平台/音质及完整尝试链；点击任意一行可查看请求详情和每次尝试的 HTTP/文件信息。日志会标明每条请求的判定：已命中音源、音源尝试失败、未触发换源（原曲可用）、普通接口无需音源、响应无歌曲数据/解析失败；只有真正匹配过且没拿到可用地址才显示“未命中”，上游响应问题会单独显示“响应无歌曲数据 / 响应解析失败”。可切到“全部请求 / 播放请求 / 音源日志 / 换源成功 / 换源失败 / 403 拦截 / 未触发换源”分类；“播放请求”会列出所有播放取链，无论原曲直出还是外部换源。播放取链接口未换源时标记为“原曲直出”，普通接口透传标记为“未触发换源”。支持按结果筛选、分页（表格下方分页条支持每页 20 / 50 / 100 条和页码跳转），最新请求排在最前，列表每 0.5 秒自动刷新，切回页面会立即补刷；请求一进入代理就先落一条记录，即使 eapi 解密失败也会以“解析失败”保留，不会静默消失。播放取链记录占用预留保留额度，不会被消息、红心、评论等高频请求挤掉。播放请求只有歌曲 ID 时，会异步调用 `/api/song/detail?ids=[id]` 补齐歌名、歌手、专辑并回写日志，不阻塞客户端播放；详情弹窗也会显示这三项。该详情接口是网易云官方接口，不经过外部音源，不消耗付费音源的每日次数；源匹配成功时直接使用音源返回的歌曲信息，不重复查询。持久化配额为 400 条：音源日志保留 300 条，其他请求保留 100 条；`/api/autopay/web/sign/status` 这类高频轮询按 1 分钟聚合，保留请求次数、时间跨度和最近样本，仍可供后续分析。日志保存在 `sources/.request-logs/`（JSONL 分卷），容器重启后仍可查看。
- **直链硬校验**：返回给客户端前会校验 HTTP 状态、Content-Type、文件大小/折算码率，能直接识别 30 秒试听、截断文件和假无损。
- **旧策略已移除**：不再读取 `sources/.switch.json`，管理台也不再提供“降低音质 / 切换平台 / 切换音源”的拖拽排序；音质降级和平台回退只作为单次取链的内部搜索空间，何时换源由运行时健康和熔断状态决定。
- 如果所有已导入音源对某首歌都失败，仍会回落到客户端原始响应，这是无法完全消除的边界。

### 客户端音质与「开通会员」弹窗

客户端是否允许选择无损 / Hi-Res / 母带，是在本地按账号 `vipType` 判断的；单曲能否按该音质播放，又取决于 `privilege` 的 `plLevel` / `dlLevel`。只替换播放直链不会改动这两处，所以用户一选择高音质，客户端在发请求之前就弹出「开通会员」。

本项目用本地会员伪装解决这个问题：

- `ENABLE_LOCAL_VIP=svip`（或 `true` / `cvip`）后，代理会把 `/api/nuser/account/get`、`/api/w/nuser/account/get` 的 `profile.vipType` 改成 `100`（SVIP）或 `11`（黑胶 VIP），并把 `/api/music-vip-membership/client|front/vip/info` 的 `associator` / `musicPackage`（SVIP 时再加 `redplus` / `albumVip`）改成有效会员；本人的 `/api/w/v1/user/detail/<uid>` 只同步 `profile.vipType`，用来防止用户详情覆盖音质解锁状态，不再注入 `vipRights`，所以客户端不会绘制头像会员标。
- 同时把歌曲 `privilege` 里的 `plLevel` / `dlLevel` 提升到这首歌的 `playMaxBrLevel` / `downloadMaxBrLevel`，并抬高 `pl` / `dl` / `playMaxbr` / `downloadMaxbr`，让客户端按单曲最高档发起请求。
- 客户端的 `hires` / `dolby` / `jymaster` / `jyeffect` / `sky` / `vivid` 还会读 `privilege.flag` 的第 12、14、16、17、18、21 位；伪装 SVIP 时要把这些位和试听位（第 10 位）一并清掉，否则只改 `plLevel` 仍会被客户端降级。
- `LX_SOURCE_FOLLOW_LEVEL=true` 时，客户端六个音质选项按原始档位精确取链：`lossless` 按 `flac`、`hires` 按 `hires`、`jyeffect`（高清臻音 Spatial Audio）按 `jyeffect`、`sky`（沉浸环绕声 Surround Audio）按 `sky`、`vivid`（臻音全景声 Audio Vivid）按 `vivid`、`jymaster`（超清母带 Master）按 `jymaster`，`dolby`/`atmos` 仍按 `atmos`。每个档位先在所有音源/平台上寻找声明该档位的源，再接受同族近似档位（例如 `sky` 可退到 `atmos`，`jyeffect` 可退到 `flac24bit`），不会让只声明普通 `flac` 的低音源把 `master` 冒充成功，全部找不到时才沿 `qualityLadder` 降级。客户端若发送英文展示名（`surround` / `spatial` / `audio_vivid` / `sq` / `hi-res` / `master`），代理会先归一化到上述档位。
- 路由顺序为：目标档位阶段（`master` → `hires` → `flac24bit` → `flac` …）→ 同档位内先排声明该档位的音源 → 用户偏好/权重 → 近期运行时健康分与延迟 → 同一音源内先排声明该档位的平台。高音质阶段未结束前不接受低音质抢先返回；实现见 `src/provider/lx/routing.js` 与 `src/provider/lx/index.js`。
- 这是本地显示层面的伪装，不会获得真实会员权益；实际音质取决于已激活音源是否真的返回对应档位。

改完需要重启网易云客户端（会员状态在客户端启动时读取并缓存），再进入「设置 → 音质」选择无损 / Hi-Res。

---

## 四、Docker 部署

音源文件通过管理台上传，落在 `./sources`（容器内 `/usr/src/app/sources`），当前生效的音源由 `sources/.active` 标记。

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

更换音源：打开管理台 `http://<服务器IP>:8088`（若改过 `ADMIN_HOST_PORT`，换成实际宿主机端口），导入/删除音源并“设为当前”，无需改代码或重启。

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
