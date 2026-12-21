# 2026-11-26 三批升级记录

## 已落地

### 1. 管理台与运维

- 管理台不启用登录，不配置账号密码；打开 `http://127.0.0.1:8088` 直接进入。
- 已删除 `src/admin/auth.js`，并从 `src/admin/index.js` 移除鉴权检查和 401/503 分支。
- `docker-compose.yml` 不再声明 `LX_ADMIN_AUTH` / `LX_ADMIN_USER` / `LX_ADMIN_PASS` / `LX_ADMIN_TOKEN`。
- 新增 `GET /health`：只返回进程、活动音源、源数量和调度状态，不探测平台、不测试音源。
- `docker-compose.yml` 增加 `healthcheck`、`no-new-privileges`、`cap_drop: ALL`。
- `Dockerfile` 改为只复制运行时文件，不再把整个仓库（包括方案包、备份）打进镜像。

### 2. 测试与 CI

- 新增 `test/*.test.js`，覆盖健康检查、URL 缓存、源级熔断、平台级冷却、错误码和调度器。
- `npm test` 命令可用。
- 新增 `.github/workflows/ci.yml`：语法检查、单元测试、部署证书检查（证书未纳入仓库时跳过）。
- 新增 `scripts/check-certs.js`：只读校验 `certs/` 的证书、私钥、CA 链和有效期，不生成、不覆盖证书。

### 3. 错误码与可选调度

- 新增 `src/errors.js`，管理台错误响应统一返回 `code` / `status` / `error`。
- 新增 `src/admin/scheduler.js`，仅做音源更新检查；默认关闭，必须显式设置 `LX_UPDATE_CHECK_INTERVAL_MS` 才启动。
- 不做自动替换音源，避免定时任务改变正在播放的音源。
- 未接入 `qs`（汽水）模块，避免未验证的音源进入播放候选。

## 明确未改动

- `certs/server.crt`、`certs/server.key`、`certs/ca.crt` 原样保留，未生成新证书，未替换 CA。
- `src/server.js`、`src/hook.js`、`src/provider/match.js` 的播放链路未改动。
- 现有证书有效期到 2028-11-21，当前无需轮换。

## 验证结果

- 18 个单元测试全部通过。
- `node scripts/check-certs.js certs` 通过。
- 主容器部署后：`/health` 200、管理台 `/` 200、`/api/state` 未登录 200；实际播放请求 200，音频范围请求 `206`，返回 320 kbps MP3。
- 主容器状态 `healthy`。

## 运维信息

- 管理台：`http://127.0.0.1:8088`，无需登录。
- 健康检查：`GET /health`。
- 播放代理：`127.0.0.1:8080`。
- VM 上不再保留管理台账号配置文件 `.env`。

## 回滚资产

- 旧镜像标签：`unblockneteasemusic:rollback-20261126-111916`
- 旧部署包：`/opt/unblockneteasemusic-backup-20261126-111916.tar.gz`
- 回滚步骤：

```bash
cd /opt/unblockneteasemusic
mkdir -p /tmp/unm-rollback
tar -xzf /opt/unblockneteasemusic-backup-20261126-111916.tar.gz -C /tmp/unm-rollback ./docker-compose.yml
cp /tmp/unm-rollback/docker-compose.yml ./docker-compose.yml
docker tag unblockneteasemusic:rollback-20261126-111916 unblockneteasemusic-unblockneteasemusic:latest
docker compose down
docker compose up -d --no-build
```

回滚不会覆盖 `sources/`，不会删除现有音源和日志。

## 2026-11-27 升级记录

### 1. 全新安装自动生成证书
- 新增 `scripts/generate-certs.sh`、`docker-entrypoint.sh`：启动前缺少证书或即将过期则自动生成，已有有效证书不覆盖。
- `Dockerfile` 内置 openssl 并改为 entrypoint 启动；`docker-compose.yml` 挂载整个 `certs/` 目录（读写）。
- 隔离验证：全新副本自动生成 CA+server，CA 指纹重启前后一致，HTTP/HTTPS 播放均 200；生产 CA 未被覆盖。

### 2. 管理后台定位与日志分类
- 管理台标题改为「UnblockNeteaseMusic 管理后台」，副标题明确「音源运维 · 播放路由 · 客户端请求日志」。
- 日志新增「后台轮询」分类：自动续费状态轮询、播放状态上报、时间校准三类高频客户端请求聚合为每分钟一条，不再混入音源/播放日志。

### 3. 四模块漏洞排查与加固
- 音源管理：更新清单下载限 1MB、更新文件下载限 8MB（并修正字节数判断）；每次自动更新只保留最近 5 份备份。
- 运行时路由：音源运行时实例缓存增加 LRU 上限（8），避免反复更新导致内存无限增长。
- 日志：CSV 导出增加公式注入防护（`= + - @` 等前缀）。
- 管理台：新增 `LX_ADMIN_BIND`（默认 `0.0.0.0` 保持现状）；`/api/sources/import-url` 仅允许 http/https 并限制响应体 8MB。

### 仍需注意（架构级，未改动默认值）
- 管理台无登录且默认监听 `0.0.0.0:8088`；如需收紧可设 `LX_ADMIN_BIND=127.0.0.1` 或用防火墙仅放行可信网段。
- 音源脚本以 vm 沙箱运行，但为兼容现有音源仍暴露 http/https/fetch，脚本可发请求、注册定时器；请只在可信网络导入音源。
- `src/provider/match.js` 的通用匹配器（非 lx 默认路径）存在少量空值保护不足，暂未改动，避免影响现有播放。

### 4. 运行时路由：五大平台可拖拽排序
- `platform-health.js` 新增手动平台顺序配置（`.platform-order.json` 持久化）；`rank()` 改为「手动顺序优先 + 冷却平台排后」，健康平台不再被学习分数自动重排。
- `src/admin/index.js` 新增 `GET/POST /api/platform/order`，`/api/state` 返回 `platformOrder`。
- 管理台「运行时路由」页的五大平台改为可拖拽卡片，拖动即保存；冷却平台仍自动排后。

### 5. 后台 UI 苹果官网风格改版
- 整体换肤为浅色苹果风格：`#f5f5f7` 背景、白卡片、大圆角（18px）、细边框、柔和阴影、毛玻璃导航、苹果蓝 `#0071e3`、系统字体，去深色主题。
- 平台卡片、按钮、表格、弹窗、日志等全部组件同步浅色化，保留原有响应式与窄屏卡片化布局。

### 6. 自动深浅色主题
- 右上角新增「自动 / 浅色 / 深色」分段控件，默认「自动」跟随系统 `prefers-color-scheme`，选择结果存 `localStorage`。
- `:root[data-theme="dark"]` 提供完整深色变量集（苹果深色：纯黑底 + #1c1c1e 卡片 + #0a84ff 强调色）。
- `<head>` 内置一段同步脚本，在首次绘制前写入 `data-theme`，深色下刷新不会闪白。
- 系统主题变化时（`matchMedia` change）若处于「自动」会实时切换。

### 7. 平台拖拽顺位号修复
- 拖拽只重排 DOM、不重渲染卡片，原来的「第 N 顺位」文字不会跟着变。
- 新增 `refreshPlatformOrderLabels()`，在 `dragover` / `drop` / `dragend` 后按实际 DOM 顺序重算顺位号；并补上拖到空白处的 `drop` 处理。

### 8. 日志归类语义纠错：换源失败不再混入非音源请求
- 根因：`isSourceRecord()` 用 `outcome==='success'|'failed'` 判断，任何请求只要成功或失败就算「音源记录」；`matchesFilter('failed')` 只判 `outcome==='failed'`，不校验是否真的调用过音源。于是 `/api/pl/count`、`/api/playlist/v4/detail`、`/api/music/dislike/change`、自动续费轮询这类普通请求，一旦 4xx/5xx、解析失败或客户端中断，就会落进「换源失败」。
- 后端 `src/admin/logs.js`：
  - 新增 `hasSourceAttempt()`：只有 `record.source` 或 `matches` 里带 source/tried/triedSources 才算真正调用过音源；`isSourceRecord` 改用它。
  - 新增 `failureKind()`：失败请求分成 `source-fail`（调用过音源但没取到地址）与 `upstream-fail`（从未调用音源）。
  - `matchesFilter`：`failed` 只认 `source-fail`；新增 `upstream` 筛选；`direct` 排除后台轮询聚合。
  - `counted` / `summary` / `stats` 同步口径，`failureRate` 改为 `source-fail / 有音源尝试的请求数`。
  - `errorInfo`：非音源请求的超时标为「请求超时」，其他错误标为「转发异常」，不再一律叫「音源错误」。
  - 日志配额分桶沿用 `isSourceRecord || isPlaybackPath`：播放请求仍受音源配额保护，普通接口按 other 配额滚动。
- 前端 `src/admin/public/index.html`：新增「上游失败」筛选与计数；失败行按 `failureSide` 显示「上游失败 / 换源失败」；统计条「换源失败」改为「播放失败」；空态与筛选说明同步更新。
- 实测（生产 VM）：修复前「换源失败」14 条全是 `/api/pl/count`、`/api/playlist/v4/detail`、`/api/music/dislike/change`、`/api/autopay/web/sign/status`，`attemptedSources` 全为空；「音源日志」34 条里 14 条没有任何音源尝试，失效率显示 41%。修复后：音源日志 21、换源失败 0、失效率 0.0%，14 条非音源失败不再出现在换源失败里。
- 新增 `test/log-classify.test.js`（4 例）：非音源失败只进 upstream、音源失败只进 failed、403 拦截两边都不进、后台轮询不计入未触发换源；`npm test` 22/22 通过。

### 9. 音源测试结果按音源折叠
- 问题：测「全部音源」时 6 个源 × 5 平台 = 30 组、150 条音质结果平铺成一张超长表格，要滚动很久才能看完。
- 改动：每个音源压成一行摘要 —— 音源名、`可用 x / y`、降级/跳过数量，右侧 5 个平台徽标（绿=全通过、橙=部分通过或降级、红=0 通过、灰=跳过/未测），默认收起明细。
- 点击摘要行展开该音源的 5 个平台明细，原有音质芯片与「通过」比保持不变；再点一次收起。
- 「测试结果」标题右侧新增 `N 个音源 · M 组平台` 计数和「全部展开 / 全部收起」按钮。
- 明细行的音源名弱化为浅色小字，展开后不再和摘要行的音源名抢视觉；窄屏（≤900px）摘要行是单块标题卡，平台徽标整行排列、不参与两列卡片网格。
- 验证：恢复上次 150 条结果后默认只显示 6 个摘要行、0 条明细；点首个音源展开 5 行且顺序正确；「全部展开」30 行、「全部收起」0 行。
- 修复（宽屏布局塌陷）：首版把 `display:flex` 直接写在摘要行的 `<td>` 上，宽屏 `table-layout:fixed` 下 td 会脱离表格布局、宽度塌成第一列（16%），右侧留白、徽标竖排。改为 td 保持表格单元格、flex 放进内部 `.src-head-inner`，宽屏 1280 下 td 实测 1117px、名称/总数/5 个徽标同一行。
- 收起时隐藏原表头（摘要行横跨整行，列名没有对应列），展开任一音源后表头恢复，列语义成立。

## 2026-11-28 运行时与结构治理

### 10. Node 运行时升级到最新 LTS
- `Dockerfile`：`FROM node:20-alpine` → `FROM node:26-alpine`（Node 26 为当前 LTS 'Lithium'，26.13.1 于 2026-11-11 发布）。
- `package.json` 新增 `engines.node: ">=22"`：声明最低支持版本，避免被装到 20 及以下。
- 新增 `.nvmrc`（内容 `26`），本地用 nvm/fnm 时与生产对齐。
- CI 改为矩阵：`node: [22, 26]`，26 与生产镜像一致，22 验证最低声明版本仍可跑。
- 代码未引入 Node 26 专属语法或 API，本地 Node 22.23.2 全量测试通过；镜像内再用 26 复跑同一套测试。

### 11. 拆分 `src/provider/lx/index.js`（939 行 → 353 行）
- 原文件同时承担匹配打分、关键词回退、音质映射、运行时缓存、探测、单次取链和整体编排，任何一处改动都要在 900 行里找上下文。
- 按职责拆成同目录 8 个模块，`index.js` 只保留 `check()` 编排与对外导出：

| 模块 | 职责 | 行数 |
| --- | --- | --- |
| `match.js` | 标题/歌手/专辑/时长/版本噪声打分，纯函数 | 196 |
| `query.js` | 渐进式关键词回退、管理台按关键词试源 | 55 |
| `quality.js` | 音质映射、降级阶梯、探测判定、酷狗 hash 适配 | 114 |
| `config.js` | `PLATFORM_NAMES` 与 env 驱动的请求配置 | 54 |
| `source-runtime.js` | 活动音源发现、运行时实例缓存（mtime + LRU） | 84 |
| `probe.js` | HEAD/Range GET 直链探测 | 55 |
| `attempt.js` | 单次取链（实例就绪 → 取链 → 探测） | 111 |
| `searchers.js` | 五大平台搜索入口 | 12 |

- 采用按原文件行号切片生成，不手工抄写；拆分后用原文件做对照测试：`qualityLadder`（8 个档位）、`pickCandidates`（含 Live/时长异常样本）、`config` 输出完全一致。
- 对外 API 保持原样：`check, searchers, pickItem, pickCandidates, pickForKeyword, queryVariants, config, musicInfoFor, resolveQuality, bestQuality, toStandardQuality, resolveSourceFile, resolveSourceFiles, qualityLadder, PLATFORM_NAMES` 全部继续从 `src/provider/lx` 导出，`src/admin/tester.js` 与 `test/lx-quality.test.js` 无需改动。
- 各模块可独立 `require`，无循环依赖；`npm test` 49/49 通过。

### 12. MITM 证书加载与存储解耦
- 原状：`src/server.js` 写死 `path.join(__dirname,'..','server.key'/'server.crt')`；`docker-entrypoint.sh` 每次启动把 `certs/` 复制到根目录；`scripts/generate-certs.sh` 又把生成结果复制一份到根目录。读取、生成、存储三处各写一套路径。
- 新增 `src/certificate.js`：统一解析证书位置，优先级 `LX_TLS_KEY`/`LX_TLS_CERT` → `LX_CERT_DIR`（默认 `certs/`）→ 项目根目录（兼容旧部署）。只读文件，不生成、不复制、不覆盖。
- `src/server.js` 改为 `certificate.load()`，并把实际使用的 `keyPath`/`certPath` 挂到 `server.tls` 便于排查；不再关心证书来源。
- `docker-entrypoint.sh` 删除 `cp certs/server.key server.key` 等复制步骤，只保留“缺失/过期则生成”。
- `scripts/generate-certs.sh` 默认输出目录改为 `certs/` 本身，仅在显式传入其它 `OUT` 参数时才复制副本（兼容旧流程）。
- `package.json` 的 `pkg.assets` 增加 `certs/*.cnf`、`certs/*.crt`、`certs/*.key`，打包单文件运行时也能找到证书。
- 生产证书零改动：不生成新 CA、不覆盖 `certs/`，仅改变读取路径；部署后用 CA 指纹比对确认。

### 13. 部署与验证结果（2026-11-28）
- 本地：`npm test` 49/49 通过；拆分前后关键函数做对照（`qualityLadder` 8 档、`pickCandidates` 含 Live/时长异常样本、`config` 输出）完全一致；启动冒烟 `/health` 200、管理台 `/` 200。
- VM：新镜像 `8ac70c96f307`（`node:26-alpine`，容器内 `node -v` = **v26.13.1**），容器 `healthy`；`/health` 200、管理台 `/` 200。
- 证书：`certs/` 文件 mtime 仍为 2026-11-22 21:14（未重新生成）；CA SHA256 `67:8C:24:3A:…:37:B1:B4` 与部署前一致；容器内解析到 `/usr/src/app/certs/server.key` / `server.crt`，不再依赖根目录副本。
- 取链：`lx.check` 320k 命中 QQ 音乐《晴天》320k MP3；lossless（`LX_UPGRADE_LOSSLESS_TO_MASTER=true`）命中酷狗 master FLAC；经 8080 代理请求播放接口返回第三方直链（200，10.8 MB，`cached/source` 日志正常）。
- UI：HTML 未改动（与部署前 md5 一致）；DOM 验证 6 个音源摘要行、30 组平台、展开后 5 条明细、`has-open` 表头切换正常。
- 回滚点：`unblockneteasemusic:rollback-20261128-pre-refactor` = `7aea1c4b`。
- 附带同步：VM 上此前未回流的 `src/hook.js`（上游低音质也触发换源）、`src/vip.js`（SVIP 徽标与营销图标清理）、`src/provider/match.js`（FLAC 采样率/位深判定）已拉回本地并纳入本次构建，避免后续本地覆盖丢失。

## 2026-11-28 Prometheus 指标与配置集中化

### 14. `/metrics`：Prometheus 文本指标
- 背景：线上只有 `/health`，请求量、熔断状态、缓存命中率都看不到，排障只能翻日志。
- 新增 `src/metrics.js`：进程内计数器 + 读取现有健康/缓存状态，只做聚合，不改业务状态。
- 输出 `text/plain; version=0.0.4`，与管理台同端口 8088，无鉴权，建议只在内网或防火墙白名单内访问。

| 指标 | 类型 | 含义 |
| --- | --- | --- |
| `unm_http_requests_total{method,host}` | counter | 代理 HTTP 请求总数 |
| `unm_admin_requests_total{method,path}` | counter | 管理台请求数（path 超 40 条归 `other`） |
| `unm_source_circuit_state{source}` | gauge | 音源熔断 0=closed / 1=half-open / 2=open |
| `unm_source_failures_total{source}` | counter | 音源累计失败次数 |
| `unm_platform_circuit_state{platform}` | gauge | 平台冷却 0=正常 / 2=冷却 |
| `unm_url_cache_hits_total` / `_misses_total` | counter | 直链缓存命中 / 未命中 |
| `unm_url_cache_entries` | gauge | 当前缓存条数 |
| `unm_url_cache_hit_ratio` | gauge | 启动至今命中率（4 位小数） |
| `unm_uptime_seconds` | gauge | 进程运行秒数 |
| `unm_sources_total` | gauge | 已导入音源数 |
| `unm_active_source{name}` | gauge | 当前活动音源（值 1） |

- 标签基数保护：`host` 来自客户端 Host 头，和 `path` 一样上限 40 条，超出合并到 `other`，避免恶意 Host 把内存撑爆。
- 接线：`server.js` 用 `onRequest` 包装 `proxy.core.mitm`（http/https 两条 server 都走），每请求计一次；`admin/index.js` 每请求 `metrics.recordAdmin` 并新增 `GET /metrics`；`url-cache.js` 增加 hits/misses/entries 计数与 `stats()`。
- 音源列表读取失败时 `render()` 内部兜底，其余指标仍返回。

### 15. 配置统一到 `src/config.js`
- 背景：端口、阈值、缓存大小散落在各模块的 `process.env` 与魔法数字里，改一个值要翻多个文件。
- 新增 `src/config.js`：getter 式统一配置，访问时才读环境变量；非法/越界回退默认（`numberEnv`）；布尔只认 `1/true/yes/on`；列表按逗号切分去空。
- 配置段与默认值：

| 段 | 关键项（默认） |
| --- | --- |
| `admin` | enabled=true, port=8088, bind=0.0.0.0, maxImportBytes=8MB, bodyMaxBytes=9MB |
| `proxy` | port=`8080:8081`, address=null |
| `sources` | dir=`sources/`, failover=true, failoverLimit=2, platforms=`kg,kw,tx,mg,wy`, followLevel=true, quality=null, flac=false |
| `cache` | urlTtlMs=5min, urlMax=200, runtimeMax=8 |
| `circuit` | failures=3, cooldownMs=5min, maxCooldownMs=30min, activeBias=0.08 |
| `platform` | failures=6, cooldownMs=90s, priorWeight=2 |
| `switch` | maxAttempts=24, qualityTries=2, sourceTries=6, timeoutMs=20s, requestTimeoutMs=8s, candidates=2, hedge=2, searchWarm=true, rungFailures=8, atmosTries=3 |
| `probe` | headTimeoutMs=1.8s, getTimeoutMs=2.8s |
| `logs` | maxBytes=12MB, keepDays=14, quotaSource=300, quotaOther=100 |
| `scheduler` | intervalMs（<60s 视为关闭） |
| `runtime` | initTimeoutMs=20s |
| `testResults` | maxResults=800, maxSearches=20, saveDelayMs=200 |
| `certs` / `vip` | 证书路径、本地会员伪装 |

- 本轮补齐的硬编码与对应 env：`LX_ADMIN_MAX_IMPORT_BYTES`、`LX_ADMIN_BODY_MAX_BYTES`、`LX_RUNTIME_INIT_TIMEOUT_MS`、`LX_TEST_RESULTS_MAX`、`LX_TEST_SEARCHES_MAX`、`LX_TEST_SAVE_DELAY_MS`。
- 接线范围：`server.js`、`hook.js`、`vip.js`、`certificate.js`、`admin/{index,logs,sources,scheduler,test-results}.js`、`provider/select.js`、`provider/lx/{index,config,runtime,runtime-health,platform-health,source-runtime,url-cache,probe,attempt}.js`。
- 修启动致命 bug：`src/app.js` 的链式调用被新插入的 `const appConfig = require('./config')` 打断，`.program` 落到配置对象上（`TypeError: require(...).program is not a function`）。已改为 `config.program({...})`，默认端口改读 `appConfig.proxy.port`。
- 修语义回归：`config.vip.uids` 必须保持数字数组（`vip.js` 用 `includes(Number(userId))` 判断本人），否则 `LOCAL_VIP_UID` 失效、客户端看不到无损/SVIP 选项。已在 config 内 `parseInt`，并在 `test/config.test.js` 加断言。
- `src/admin/sources.js` 的 8MB 导入上限也统一到 `config.admin.maxImportBytes`。

### 16. 部署与验证（本轮）
- 本地 `npm test` **61/61** 通过（新增 `test/config.test.js`、`test/metrics.test.js`）；启动冒烟 `/metrics` 200。
- VM 镜像 `90c69690`（Node 26），容器 `healthy`；`/health` 200、`/metrics` 200（约 2.8KB，12 个指标名齐全）。
- 真实流量：经 8080 代理两次请求《晴天》320k 均命中 QQ 直链；`unm_url_cache_hits_total 1`、`misses 1`、`entries 1`、`hit_ratio 0.5`；`unm_http_requests_total{host="interfacepc.music.163.com",method="POST"} 5` 为真实客户端请求。
- 容器内读取配置：`vip.uids=[541801533]`、`mode=svip`、`maxImportBytes=8388608`、`runtimeMax=8`、`urlTtlMs=300000`。
- 与上线前镜像逐文件 diff：除 `process.env` → `config.*` 与 metrics 接线外无其他改动；64 个 `src/**/*.js` 本地与 VM md5 全一致。
- 回滚点：`unblockneteasemusic:rollback-20261128-pre-metrics`（= `8ac70c96f307`）。

### 17. 在线音源（GitHub 检索 / 导入 / 剔除）与切歌延迟优化（2026-11-28）

#### 17.1 在线音源
- 新增 `src/admin/zip.js`：零依赖 zip 解析（EOCD / 中央目录 / 本地文件头，stored + deflate，拒绝 zip64 与加密，200 条目 / 单文件 8MB / 总解压 64MB）。
- 新增 `src/admin/github.js`：`parseRepoRef` / `searchRepos` / `listReleases` / `inspectAsset` / `importAsset`。下载域白名单仅 `github.com`、`api.github.com`、`objects.githubusercontent.com`、`github-releases.githubusercontent.com`、`*.githubusercontent.com`，且仅 https；结果内存缓存 5 分钟（最多 24 条），`LX_GITHUB_TOKEN` 可选提高限流。
- 新增 API：`GET /api/github/search`、`GET /api/github/releases`、`POST /api/github/inspect`、`POST /api/github/import`。
- 导入命名优先脚本 `@name`（去掉反引号链接与 URL、截 48 字），重名自动追加 `-2/-3`；zip 内 GBK 文件名解码出 U+FFFD 时不再拿它当文件名。
- 校验 `validateSourceContent` 的 `globalThis.lx / EVENT_NAMES / lx.request` 特征从“前 8KB”改为全文，aya（52KB）、fish（640KB）这类大文件不再误杀。
- 停用而非删除：新增 `.disabled/` 与 `sources.disable/enable/listDisabled`；停用的正好是当前音源时，自动从 `sortedEntries()` 里选一个 `health.ok !== false` 的顶上，避免服务断掉。API：`POST /api/sources/disable|enable|prune`、`GET /api/sources/disabled`；`statePayload()` 增 `disabled`。
- 前端：音源管理页新增“在线音源（GitHub）”卡片（关键词搜索 / 粘贴 release 链接 / 解析文件表 / 勾选导入）与“已停用音源”卡片（恢复、批量停用不可用）；每张音源卡新增“停用”按钮。
- 真实 release 验证：`guoyue2010/lxmusic-` 的 `V261123`，asset `V261123.zip` 711382 字节，zip 内 32 entry / 28 js，27 个通过校验，1 个（“独家音源”）结构非标准被拒；gdstudio / Huibq 导入、停用、恢复均成功。

#### 17.2 切歌延迟
- 现象：客户端切歌要等 3–4 秒；生产 25 条 source 记录 p50 1707ms、p90 4243ms、max 20.7s。瓶颈是高音质档位内“跨平台串行重试 + 每档多次失败”。
- `src/provider/lx/index.js` 主循环重构：`attemptOne(candidate)` + `runWindow(batch)`，同一音质档内并发 `hedge` 个候选，任一成功立即返回，失败方继续跑完以落健康数据；档位失败计数达阈值跳过该档剩余候选（atmos 用更小阈值）；进入循环前对 `platformOrder` 前 3 个平台并行预热搜索。
- 新配置：`switch.hedge`（默认 2，1=串行）、`switch.searchWarm`（true）、`switch.rungFailures`（8）、`switch.atmosTries`（3）；`probe` 默认下调到 1800 / 2800ms。

#### 17.3 部署与验证（本轮）
- 本地 `npm test` **61/61** 通过；本地起 `node app.js -p 8080:8081`，浏览器实测搜索 129 个仓库、解析 28 文件 27 通过、勾选导入、停用 / 恢复均正常，页面无 console 错误。
- 上传 10 个文件到 VM，`src` 备份 `/tmp/src-backup-20261128b`；7 个关键文件本地 / VM md5 全一致。
- 新镜像 `73753cc091da`，容器 `healthy`；`/health` 200、`/metrics` 2901 字节；`/api/state` 的 `disabled=[]`；VM 可访问 GitHub（search total=129、releases=1、inspect 28 文件 27 通过）。
- 代理实测：`/api/song/enhance/player/url` 三首 879ms / 40ms / 56ms；`level=atmos` 三首 188ms / 655ms / 698ms；近 60 条请求 p50 154ms、p90 643ms（此前生产 source p90 4243ms）。
- 回滚点：`unblockneteasemusic:rollback-20261128-pre-github`（= `90c696909657`）。

### 18. 管理台视觉改版 P0 / P1（2026-11-28）

#### 18.1 P0 设计令牌 + 玻璃态 + 动画曲线（仅改 `<style>`）
- 令牌合并：新增 `--surface-1/2/3` 作为表面单一真源，旧 `--panel` / `--panel-2` / `--bg-2` 全部改为别名；`--radius` 归一到 `--radius-lg`。
- 玻璃态：新增 `--glass-bg` / `--glass-border` / `--glass-blur` / `--glass-shadow`。`.card` 改为半透明 + `backdrop-filter: blur(22px) saturate(180%)`（浅色 68% 白、深色 62%），`@supports` 不支持时回退实色；toast 与命令面板同套玻璃。边框改用 `border-color` 长写，避免主题切换时 shorthand 内 `var()` 不重算。
- 动效令牌：`--ease-out` / `--ease-spring` / `--dur-fast` / `--dur` / `--dur-slow`，统一按钮按压、卡片悬浮、toast、modal、页面进入；`prefers-reduced-motion` 全局降级。

#### 18.2 P1 过渡 + 命令面板 + 骨架屏
- 页面切换：`.view.active` 使用 `viewIn`（0.38s ease-out，透明度 + 8px 位移），tab 下划线用 `tabLine` 展开。
- 命令面板：`Ctrl / ⌘ + K` 打开，8 个命令（4 个页面 + 检查音源更新 / 停用不可用音源 / 聚焦 GitHub 搜索 / 刷新状态），支持 ↑↓ 选择、Enter 执行、Esc 与遮罩关闭、输入即时过滤。
- 骨架屏：`#sourceList` 首屏渲染 3 张 shimmer 骨架卡，`loadState()` 完成后替换为真实卡片。

#### 18.3 验证与部署
- 本地 `npm test` **61/61**；浏览器无 console 错误；命令面板默认 8 项，输入“日志”过滤为 1 项，Enter 正确切到日志页；主题切换后卡片背景 / 边框 / 文字均正常。
- 部署 VM 镜像 `89475da6`，容器 healthy，`/health` 200，页面含命令面板与骨架屏标记；1440 宽生产截图布局正常、无塌陷。
- 回滚点：`unblockneteasemusic:rollback-20261128-pre-ui`（= `73753cc091da`）。
- P2 分两步推进：第一步日志表虚拟滚动见第 19 节；第二步色板 / 排版全量替换仍未实施，建议单独 PR。

### 19. 管理台 P2 第一步：日志表虚拟滚动（2026-11-28）

#### 19.1 实现
- 触发条件：开关开启（默认开，`localStorage.unm-log-virtual` 持久化）、当前页 ≥ 40 行、视口 > 720px；窄屏卡片布局和开关关闭时保持整页渲染，分页语义不变。
- 默认每页由 20 调到 50（`LOG_PAGE_SIZE`），让虚拟滚动在默认配置下即可生效；`LOG_PAGE_SIZES` 仍为 20 / 50 / 100，后端单页上限 100 不变。
- 渲染拆为 `logRowHtml(item)` 单行模板 + `renderLogBody()`：先把整页行挂载一次，逐行 `getBoundingClientRect().height` 得出 offsets 前缀和（日志行高不固定，含 2–5 条 subline），再替换成「上 spacer + 可视窗口 + 下 spacer」；spacer 高度按 offsets 精确补齐，`scrollHeight` 与整页渲染一致。
- 滚动：`#view-logs .table-wrap` 的 scroll 事件用 `requestAnimationFrame` 节流，二分查找 offsets 定位首个可见行，上下各 5 行 overscan；窗口范围没变时跳过重绘。
- 切页 / 筛选：`renderLogs` 检测到 `data.page` 变化后把容器 `scrollTop` 归零；同页轮询刷新保留滚动位置。
- 切回日志页：`switchTab('logs')` 时若已有行数据则重建，覆盖后台标签页无法测量行高的情况；`resize` 防抖 180ms 重新测量。
- 开关：日志工具栏新增「虚拟滚动：开 / 关」按钮，关闭后立即整页渲染当前页并写入 localStorage；`.vpad` 占位行 `td` 去掉 padding / border，避免出现分隔线。

#### 19.2 验证
- `npm test` **61/61**。
- 本地 CDP（1440×1300）造 100 行：DOM 21 行 + 1 spacer；滚到 55% 窗口为 `[46,67]`；滚到底 14 行、末行 `test-99`；虚拟态与整页态 `scrollHeight` 均为 7007px，无跳动；关开关变 100 行、无 spacer，再开恢复 21 行。
- 交互：真实行点击详情正常；虚拟窗口内末行（真实 rid）点击详情正常；搜索无匹配显示空态；重置筛选回到 50 行 / 页；700px 宽自动回退整页 100 行（`max-height:none`），全程无 JS 异常。
- 生产：日志 142 条、50 条 / 页，DOM 21 行 + 1 spacer，按钮默认开启；容器 healthy。

#### 19.3 部署与回滚
- VM 镜像 `1c3382125fec`，容器 `unblockneteasemusic-unblockneteasemusic-1` healthy，`/health` 200，页面含 `toggleLogVirtual` 标记。
- 回滚点 `unblockneteasemusic:rollback-20261128-pre-p2`（= `38342628ec40`，P0 / P1 线上镜像）；`rollback-20261128-pre-ui`（= `73753cc091da`）继续保留。
- 备份 `_backup/index-20261128-pre-p2.html`（md5 `b0783fc453f28dec932ff420d0e612fe`），截图 `docs/admin-logs-virtual-20261128.png`。

#### 19.4 未实施
- P2 第二步「色板 / 排版全量替换」仍未开始（300+ 处零散样式，建议单独 PR 并分屏截图比对）。
- 后端 `pageSize` 上限仍为 100；若要「一页 300+ 行连续滚动」，需同时放开 `src/admin/logs.js` 上限并评估 JSONL 聚合与响应体积。

### 20. 音源测试限流与 403 日志修复（2026-11-28 07:20）

#### 20.1 音源测试“请求过于频繁”
- 现象：部分聚合音源测试时返回“请求过于频繁，限制 3 次/1 秒，请稍后重试”。该文案来自音源脚本自身的限流器（星澜聚合音源 `RATE_LIMIT_MAX=3` / `RATE_LIMIT_WINDOW=1000` / 等待预算 1500ms），不是代理层限流。
- 原因：测试器一次按「音源 × 5 平台」并发，平台内再按音质开 4 路，单源瞬时并发可达 20 路；音源排队等待超过自身预算即抛限流错误，被当成测试失败。
- 修复（`src/admin/tester.js`）：新增 `callSource()`，同一音源的取链调用串行排队并保持 350ms 间隔（约 2.8 次/秒，低于 3 次/1 秒阈值）；`combo()` 识别限流文案后等待 1 秒重试，最多 3 次，重试仍走同一队列。`quickTest` 与全量 `run` 共用该队列。
- 验证：星澜源全平台全音质 29 个组合，“请求过于频繁” **0 次**（修复前必现）；耗时 104s，仍在 180s 预算内。其余 17 个失败均为音源自身问题（咪咕后端停服 / QQ 只返回 29kbps 试听 / 酷我低码率），与限流无关。

#### 20.2 日志 403 拦截
- 现象：日志累计 96 条 `blocked`，错误“未启用音源，已返回 403”，占日志大半。
- 原因：旧版 `src/server.js` 的 `hasActiveSource()` 只读 `sources/.active`。当前是「全部音源参与路由」模式（`state.allActive=true`，无 `.active` 标记），于是代理把所有网易 CONNECT 请求拒成 403。该问题在旧版本 07:10 之前集中产生。
- 修复：`hasActiveSource()` 改为“`sources` 目录下存在任意 `.js` 即放行”，错误文案改为“没有可用音源”；07:17 新容器启动后代理 CONNECT 实测 200，日志无新增 `blocked`。
- 历史 96 条记录属于旧版误拦，仍可在日志页点「清空日志」清除；代码层根因已修复。

#### 20.3 源码同步与验证
- 本地与线上曾分叉：VM 上 `admin/github.js`、`admin/index.js`、`admin/sources.js`、`config.js`、`provider/lx/index.js`、`provider/lx/quality.js`、`provider/lx/source-runtime.js`、`server.js` 共 8 个文件较新（GitHub 自动导入、音源去重、全量音源路由 `allLimit=16`、`runtimeMax=24`、`maxAttempts=32`、`sourceTries=8`、`hedge=3`）。已先备份本地到 `_backup/src-20261128-local-before-sync/`，再以线上为准同步，md5 全部一致。
- `test/config.test.js` 断言同步到新默认值，`npm test` **61/61**。
- VM 镜像 `7ffbbccb33dc`，容器 healthy、`/health` 200；回滚点 `unblockneteasemusic:rollback-20261128-pre-tester`（= `1c3382125fec`，P2 虚拟滚动版）。

### 21. 管理台移除日志虚拟滚动（2026-11-28）

- 需求：去掉日志表的虚拟滚动，恢复整页渲染。
- 前端（`src/admin/public/index.html`）：删除「虚拟滚动：开 / 关」按钮与 `toggleLogVirtual` 点击处理、localStorage 键 `unm-log-virtual`、`.vpad` 占位行样式，以及 `logVirtualAllowed` / `measureLogRows` / `renderLogBody` / `paintLogWindow` / `syncLogVirtualButton` 与滚动节流、resize 重新测量等辅助逻辑。
- 渲染：`renderLogs` 直接 `$('logBody').innerHTML = items.map(logRowHtml).join('')`，一行模板 `logRowHtml()` 与分页、筛选、空态、切页归零 `scrollTop` 的行为保持不变；每页 50 行默认值和后端单页上限 100 未改。
- 验证：内联脚本 `node --check` 通过；`npm test` **61/61**；页面已无 `logVirtual` / `vpad` / `unm-log-virtual` 残留引用。

#### 21.1 上线
- 注意：VM 上 `/opt/unblockneteasemusic/src/admin/public/index.html` 比本地版本新（多出音源批量选择 / 停用列表 / GitHub 定时拉取等面板），因此没有整文件覆盖；只对线上文件做虚拟滚动相关代码的精确摘除，其余内容原样保留。
- 备份 `_deploy-backups/index-20261128-0747-pre-remove-logvirtual.html`（md5 `156f738542b5afbef2f6120678026433`），改后文件 md5 `521b925709d2052e858e8248f7cd4086`。
- 回滚点 `unblockneteasemusic:rollback-20261128-pre-novirtual`（= `316b7b54f8a3`，上线前线上镜像）。
- 镜像 `b425f615acf7`，容器 `unblockneteasemusic-unblockneteasemusic-1` healthy，`/health` 200；线上页面 `toggleLogVirtual` / `logVirtual` / `vpad` / `renderLogBody` 等计数均为 0，`/api/logs` 正常返回。

### 22. 日志页点击失效与降级回退（2026-11-28）

#### 22.1 失败率卡片点击失效
- 现象：点击「直链探测异常」等错误标签或失败源，页面没有变化，看起来像按钮失效。
- 根因：日志页每 0.5s 自动刷新，`renderLogAnalytics()` 每次都重写 `#logAnalytics` 的 innerHTML；用户 mousedown 与 mouseup 之间按钮节点被替换时，click 事件丢失。
- 修复（`src/admin/public/index.html`）：`pointerdown` 时冻结分析卡片渲染 1.5s；点击后立即给标签加 `active` / `aria-pressed` 并 toast；失败源改为可点击的 `data-source` 按钮，按音源筛选；空结果提示当前筛选条件，可再次点击取消。

#### 22.2 原曲可播时不再误判换源失败
- 现象：请求 `lossless/master` 时网易返回 256k m4a（可播），换源没命中后被记为 `failed`，失败率虚高、客户端等待约 20s。
- 修复（`src/hook.js`）：`match` 失败时若原曲 `code=200`、有 url、无 freeTrialInfo，标记 `delivery=origin-degraded`、`matchState=not-needed`、`directReason=quality-degraded`，回退原曲；`src/admin/logs.js` 的 `finish()` 优先把该记录判为 `direct`，不计入换源失败。
- 前端显示「交付: 网易原曲（降级）」/「原曲降级」。

#### 22.3 高质量 MP3 作为 master/hires 降级
- 背景：玉宁熙源在 wy 平台对 master 返回 3114 kbps MP3、hires 返回 1815 kbps MP3；旧 `quality.js` 要求 FLAC，直接判「音质不符」，多次尝试拖到 20s 后失败。
- 修复（`src/provider/lx/quality.js`）：`master` / `jymaster` / `hires` 允许 ≥1000 kbps 的 MP3 作为降级结果；`flac` 仍 ≥240 kbps；`flac24bit`、`atmos` 仍必须对应容器，不接受 MP3。
- 效果：上述两条可正常交付；低码率 MP3 仍拒绝，不会把 49 kbps 当母带。

#### 22.4 VM config.js 语法修复
- 现象：`docker compose up -d --build` 后容器反复重启，日志 `src/config.js:117 SyntaxError: Unexpected token 'get'`。
- 原因：VM 上 `switch` 配置块新增的 `slots` / `candidateBudgetMs` / `rungBudgetMs` / `sourceInflight` 与前一行 `hedge` 之间缺少逗号；旧容器未重建所以未暴露。
- 修复：补齐 5 处逗号，未改任何默认值或语义；该块为 VM 特有（本地无此配置）。

#### 22.5 验证与回滚
- 本地 `npm test` **63/63**（新增「原曲降级回退不计失败」与「高码率 MP3 降级」用例）。
- VM 浏览器实测：错误标签点击后高亮、筛选、toast；再次点击取消；失败源点击后按源筛选；空音源点「开始测试」提示「请选择要测试的音源…」。
- 线上文件 md5：`index.html 59964f1acdbaa0ff6d1ff1831953213b`、`hook.js ea8527edbb1ef7ec709f2761e3b8cf3c`、`logs.js 33429aa98d4159df2ce53bc0ca417743`、`quality.js 9ca89a163df9ef9e7b877e7d47e252d5`、`config.js e710141f8d57eac286fc6a4df557d900`；镜像 `9a2d6b366d5d`，`/health` 200。
- 回滚：`unblockneteasemusic:rollback-20261128-pre-click-degrade`（部署前线上镜像）；源码备份 `/opt/unblockneteasemusic/_backup/src-20261128-click-degrade/`（hook/logs/quality/config/index.html/index-pre-hold.html）。

## 23. 启动保护：避免客户端缓存 30 秒试听（2026-11-28）

#### 23.1 背景
- 现象：客户端重启后偶发“播放 30 秒就停 + 弹窗 + 降音质”，清理客户端缓存后恢复。
- 原因：服务/音源初始化空窗期，`player/url/v1` 可能拿到网易的 30 秒试听；客户端把试听片段写入本地缓存，重启也不会清，导致后续一直只播 30 秒。
- 日志里的 `freeTrialInfo end:30` 是改写前快照；正常换源成功会清空，不表示最终响应仍是试听。

#### 23.2 实现
- `src/startup.js`：识别 `/song/enhance/player/url` 与 `/song/enhance/download/url`，提供 `shouldGuard(ready, path)`。
- `src/server.js`：新增 `server.startup = {ready, since}`；`proxy.requireReady` 在音源未就绪时，对上述播放取链返回 `503`（JSON `{"code":503,"message":"音源正在初始化，请稍后重试。"}`，带 `Cache-Control: no-store`），普通接口不受影响；同时记录 `blocked` 日志。
- `src/app.js`：服务监听后预加载排名前 3 的 LX 音源；首个完成 `inited` 即释放保护；全部失败则到 `LX_RUNTIME_INIT_TIMEOUT_MS`（默认 20s）后放行，避免永久阻断。
- `src/hook.js`：新增 `blockTrial(item)`；换源失败且原曲只有 `freeTrialInfo` 时，清空 `url`、置 `code=404`、清试听标记，日志记 `trial-blocked` / `delivery=failed`，防止 30 秒试听再次进入客户端缓存。该行为受 `STARTUP_GUARD` 控制。

#### 23.3 配置
- `STARTUP_GUARD`：默认 `true`；设为 `false` 同时关闭启动 503 和试听片段拦截。
- `LX_RUNTIME_INIT_TIMEOUT_MS`：默认 `20000`，作为预加载/保护释放上限。

#### 23.4 测试与部署
- 本地 `npm test` **66/66** 通过（新增播放路径识别、启动保护判断、30 秒试听拦截三组用例）。
- 容器内强制未就绪态验证：
  - `guard=false playback` → `503 {"code":503,"message":"音源正在初始化，请稍后重试。"}`
  - `guard=false privilege` → 放行
  - `guard=true playback` → 放行
- VM 启动日志：`LX startup guard released (source ready)`；容器 `healthy`，`/health` 200；正常播放日志 `matched/source`，未误拦。
- 线上镜像 `d3caa39dccee`；文件 md5：`startup.js ad5732d0b88fdee07bdf7bedeb92c2b2`、`hook.js 00222b3c02c4ec56739c34d20a4b8019`、`server.js 55ce4051c8312ee95198241c01d81685`、`app.js 2976c42c66622efb5fdf6709178a3476`、`config.js 91bfe6050e4ab91733f012bf8f0e2665`。

#### 23.5 回滚
- 镜像 `unblockneteasemusic:rollback-20261128-pre-startup-guard`（= `6d8dc15b`）。
- 源码备份 `/opt/unblockneteasemusic/_backup/src-20261128-startup-guard/`（hook/server/app/config 的部署前版本）。
- 只关闭功能可设 `STARTUP_GUARD=false` 并重建容器，无需回滚代码。

## 24. 客户端六档音质精确适配（2026-11-28）

#### 24.1 背景
- 客户端「当前歌曲音质」提供六档：沉浸环绕声 Surround Audio、超清母带 Master、臻音全景声 Audio Vivid、高清臻音 Spatial Audio、高解析度无损 Hi-Res、无损 SQ。
- 旧映射把 `sky`/`vivid` 折叠成 `atmos`、`jyeffect` 折叠成 `flac24bit`、`jymaster` 折叠成 `master`，导致 `quality.js` 里已有的精确优先顺序失效；同时线上 `LX_UPGRADE_LOSSLESS_TO_MASTER=true` 会把客户端“无损 SQ”的 `lossless` 请求升级成 `master`，六个选项无法一一对应。

#### 24.2 映射
- 客户端原始 `level` 保留原名：`sky → sky`、`vivid → vivid`、`jyeffect → jyeffect`、`jymaster → jymaster`、`hires → hires`、`lossless → flac`。
- 兼容展示名/英文名：`surround → sky`、`spatial → jyeffect`、`audio_vivid/audiovivid → vivid`、`sq → flac`、`hi-res/hi_res → hires`、`master → jymaster`。
- `quality.js` 增加 `jymaster`/`jyeffect`/`atmos_plus` 的偏好顺序；空间档子排序为 `atmos < atmos_plus < sky < vivid`，`jyeffect` 高于 `flac24bit`，`master` 与 `jymaster` 同属最高档。`hook.js` 的 `needsSource` 据此在网易原曲只给到同族低档时继续换源，避免 `vivid` 被 `atmos` 直接满足。
- `docker-compose.yml` 将 `LX_UPGRADE_LOSSLESS_TO_MASTER` 改为 `"false"`，无损 SQ 不再被临时升级成母带。

#### 24.3 测试
- 本地 `npm test` **75/75** 通过；新增六档精确映射、展示名别名、`sky/vivid/jyeffect/jymaster` 同族优先、`qualityLadder` 起始档、`hook.needsSource` 同档位误判、酷狗 hash 旧档位回退等用例。
- VM 容器内映射检查：`lossless→flac`、`hires→hires`、`jyeffect→jyeffect`、`sky→sky`、`vivid→vivid`、`jymaster→jymaster`；`qualityLadder` 起始档分别为 `flac/hires/jyeffect/sky/vivid/jymaster`。
- 用客户端同款 EAPI `player/url/v1` 经 8080 实发六档请求（歌曲 2115522482）：
  - `lossless` → 网易 `lossless` FLAC，约 918 kbps，无试听；
  - `hires` → `hires` FLAC，约 1680 kbps；
  - `jymaster` → `jymaster` FLAC，约 4750 kbps；
  - `jyeffect` → 当前音源无 `jyeffect`，按 `jyeffect → flac24bit → flac` 回退为 `lossless` FLAC（不伪造 level）；
  - `sky` / `vivid` → 当前音源无对应空间档，按 `sky/vivid → atmos` 回退，返回文件为 FLAC，客户端显示实际 `lossless`（不伪造 level）。
- 管理台日志可见六档请求的原始 `param.level` 与尝试链；`sky` 先试 `sky` 再退 `atmos`，`vivid` 当前音源只声明 `sky`，实际尝试 `sky → atmos`（若有 `vivid` 声明会先试 `vivid`），`jymaster` 先试 `jymaster` 再退 `master`。

#### 24.4 部署与回滚
- 线上镜像 `3e7073348e28`；容器 healthy，`/health` 200，启动日志 `LX startup guard released (source ready)`；`LX_UPGRADE_LOSSLESS_TO_MASTER=false`。
- 文件 md5：`hook.js 0f74d08fb352c7857ff3a28d122f20e9`、`provider/lx/config.js 0c1d09d33dc00b03514ca3f5a919af13`、`provider/lx/quality.js 65456ebce86b69856c849172a95e762e`。
- 回滚镜像 `unblockneteasemusic:rollback-20261128-pre-quality`（= `d3caa39d`）；另保留 `unblockneteasemusic:rollback-20261128-pre-kghash`（= `f5b0aaa0`）。源码备份 `/opt/unblockneteasemusic/_backup/src-20261128-quality/`（hook/config/quality 部署前版本，另含 `quality-pre-hash-fix.js`）。

## 25. 下线「高清臻音」jyeffect 档位（2026-12-21）

### 25.1 背景
jyeffect（高清臻音 Spatial Audio）在取链模块里没有音源能精确声明，长期只能落到 flac24bit/flac 降级；该入口只会让客户端看到“点了必降档”的档位。本轮整体下线，菜单收敛为 5 档（超清母带 / 高解析度无损 / 无损 / 极高 / 标准）。

### 25.2 处理
- 元数据源 `src/quality-meta.js`：活动档位、别名、rank、码率、菜单顺序、stage 全部收敛为 5 档；`jyeffect` 与 `spatial*` 旧名作为历史别名归一到 `hires`。
- 后端 `vip.js`、`hook/quality.js`、`routing-config.js`、`provider/lx/*`（quality/attempt/index/config/prefetch/url-cache/route-executor/match）、`admin/*` 清理独立档位分支；`privilege.flag` 清除 bit17（臻音），hideHires 不回归。
- 持久化兼容：旧 `.quality-health.json` / `.quality-memory.json` / `.test-results.json` 等读取时把旧 jyeffect 条目迁移/归一到 hires，不崩、不显示独立列；旧路由配置 `floor=jyeffect` 归一为 hires。
- 旧客户端/旧音源脚本仍发 `jyeffect` / `spatial*` 时静默降级为 hires，复用现有 hires 阶梯；响应 level、日志、页面/接口都不再出现该档位。
- 前端 `index.html`、`20-updates.js` 与脚本 `simulate-client-quality.js`、`summarize-quality-sim.js` 同步为 5 档。

### 25.3 验证与交付
- 本地 `npm test` 440/440 通过；新增 9 个下线回归用例（5 档菜单、flag 清位、legacy 归一、旧配置/旧缓存/旧日志兼容、错误文案与 rawQualitys 归一、矩阵列一致）。
- VM 实测、音质切换测试数据与改动摘要见 `docs/下线高清臻音-20261221.md`。


