# UnblockNeteaseMusic（LX 音源改造版）

[![CI](https://github.com/Gyone7/UnblockNeteaseMusic/actions/workflows/ci.yml/badge.svg)](https://github.com/Gyone7/UnblockNeteaseMusic/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Gyone7/UnblockNeteaseMusic)](https://github.com/Gyone7/UnblockNeteaseMusic/releases)
[![License](https://img.shields.io/github/license/Gyone7/UnblockNeteaseMusic)](LICENSE)

一个自建网易云音乐代理服务：保留原项目的 HTTP/HTTPS 代理与响应改写逻辑，把播放取链改为加载 **LX Music 自定义音源脚本**，并附带一个用于导入、测试和管理音源的本地管理台。

本项目基于 [nondanee/UnblockNeteaseMusic](https://github.com/nondanee/UnblockNeteaseMusic) 改造。**仓库不附带音源脚本、付费 Key 或可用证书私钥，也不提供在线代理服务。**

## 功能特性

- 代理网易云音乐客户端的 HTTP/HTTPS 请求，并改写歌曲播放地址。
- 加载符合 LX Music `globalThis.lx` 协议的自定义音源脚本。
- 支持酷狗、酷我、QQ 音乐、咪咕和网易云平台的搜索与取链。
- 支持多音源、多平台、多候选与多音质的故障转移。
- 按客户端音质分列取链：同一音质列内并发尝试多个候选，先拿到有效直链先交付；测试判定为「不支持 / 失败 / 降级」或真实客户端请求失败的「音源 × 平台 × 音质」单元格会立即从取链矩阵剔除，按原因 TTL 到期、探测或手动恢复后重新参与。
- 直链缓存持久化到 `sources/.url-cache.json`，默认缓存 20 分钟，减少对第三方音源的重复请求。
- 启动保护：音源尚未就绪时对播放取链接口返回 `503`，并拦截只有试听片段的原曲，避免客户端把 30 秒试听链接长期缓存。
- 本地管理台：音源列表（导入、更新、重命名、停用、删除、重复扫描）、在线音源（自动检索 / 已记录仓库 / 精选源站）、测试矩阵、取链顺序、请求日志与 Prometheus `/metrics`。
- 可选本地会员伪装，用于解锁客户端的音质选项（不提供真实会员权益）。

> 音源脚本由第三方提供，通常包含付费 API Key。请自行确认音源来源、服务条款和当地法律法规的合规性。

## 工作原理

```text
网易云客户端
    │ hosts / PAC / 系统代理
    ▼
UnblockNeteaseMusic（HTTP/HTTPS MITM 代理）
    │ 拦截歌曲播放地址请求
    ▼
LX 路由引擎
    ├─ 搜索目标平台歌曲
    ├─ 按客户端请求的音质进入对应音质列（标准 / 极高 / 无损 / Hi-Res / 超清母带）
    ├─ 列内按「音源 → 平台」排序，已剔除单元格移出本列，同列并发取链
    ├─ 调用 musicUrl(...) 并实测校验返回直链（容器 / 码率 / 位深 / 采样率）
    └─ 整列所有候选都取不到，才降级到下一档音质
    ▼
将可用直链回填到网易云响应
```

管理台独立监听 `LX_ADMIN_PORT`（默认 `8088`），与客户端代理端口分开。它**没有内置鉴权**，只能监听本机回环地址或受信任的内网地址。

## 环境要求

- [Docker](https://docs.docker.com/get-docker/) 与 Docker Compose（推荐部署方式）
- 或 Node.js 22 及以上版本（本机运行）
- OpenSSL（本机生成证书或在容器内自动生成证书时需要，`node:26-alpine` 镜像已包含）

项目没有运行时 npm 依赖，本机运行无需执行 `npm install`。

## 快速开始

### 方式一：Docker Compose（本地构建）

```bash
git clone https://github.com/Gyone7/UnblockNeteaseMusic.git
cd UnblockNeteaseMusic
cp .env.example .env
docker compose up --build -d
```

> 首次构建需要拉取基础镜像 `node:26-alpine`，请确保 Docker 能正常访问镜像仓库或已配置镜像加速。

### 方式二：预构建镜像（GHCR）

每次发布都会构建 `linux/amd64` / `linux/arm64` 镜像并推送到 GitHub Container Registry，可直接拉取运行：

```bash
git clone https://github.com/Gyone7/UnblockNeteaseMusic.git
cd UnblockNeteaseMusic
cp .env.example .env
docker pull ghcr.io/gyone7/unblockneteasemusic:latest
docker compose up -d
```

指定版本请将 `latest` 换成 Release 的标签，例如 `v0.25.3-lx.1`。

### 方式三：下载 Release 源码包（无需 git）

不方便使用 git 时，可在 [Releases](https://github.com/Gyone7/UnblockNeteaseMusic/releases) 页面下载对应版本的 `Source code (tar.gz)`，解压后进入目录执行：

```bash
cp .env.example .env
docker compose up --build -d
```

### 启动与检查

首次启动时，容器会在挂载的 `./certs/` 目录自动生成自签 CA 和服务器证书；已有有效证书不会被覆盖。

默认端口：

| 服务 | 宿主机端口 | 容器端口 |
| --- | ---: | ---: |
| 客户端代理 | `8080` | `8080` |
| 管理台 | `8088` | `8088` |
| HTTPS MITM 自回连 | 不发布 | `8081` |

启动完成后检查服务状态：

```bash
curl http://127.0.0.1:8088/health
```

返回 `{"ok":true,...}` 即表示服务已就绪；也可以打开管理台：

```text
http://127.0.0.1:8088
```

如果服务器在另一台机器上，请把 `127.0.0.1` 换成服务器内网 IP。**不要把管理台暴露到公网。**

### 端口冲突

只修改宿主机映射端口，不要修改容器内部的 `8080`、`8081`、`8088`。复制 `.env.example` 为 `.env` 后修改：

```dotenv
PROXY_HOST_PORT=18080
ADMIN_HOST_PORT=18088
```

再重新创建容器：

```bash
docker compose up -d
```

管理台变为 `http://127.0.0.1:18088`，客户端代理变为 `127.0.0.1:18080`。

### 本机运行（不使用 Docker）

```bash
sh scripts/generate-certs.sh
node app.js -p 8080:8081
```

Windows 可在 Git Bash / WSL 中执行上述命令，或直接使用 Docker 方式。管理台端口可通过环境变量调整：

```bash
LX_ADMIN_PORT=18088 node app.js -p 18080:18081
```

## 导入音源

仓库不附带任何音源脚本，首次部署后需要自行导入（也可以在管理台“音源 → 在线音源 → 精选源站”中一键同步可用音源）：

1. 打开管理台的“音源”页签。
2. 点击“导入音源”，拖入或选择本地 `.js` 文件（支持多选），或者粘贴 HTTP(S) 直链（每行一个）；也可以打开“在线音源”让管理台自动检索、拉取并导入。
3. 导入后自动解析能力并执行快速体检，无需手动点“读取能力”：
   - 解析结果写入 `sources/.capabilities.json`，路由时优先匹配声明了目标音质的源；
   - 连续两轮体检全部失败（每轮代表档位零通过）后自动移到 `sources/.disabled/`，可随时恢复；
   - 内容哈希相同或仅头部元数据不同（bodyHash 相同）的重复脚本自动去重，保留最早导入的一份；
   - 也可以在音源列表里手动“扫描重复音源”，重复项会被移到 `sources/.disabled/dedupe-<时间>/`，不会被删除。
4. “在线音源 → 自动检索”按计划定时或在点击“立即检索”后检索 GitHub 音源仓库，自动分析脚本、并发实测并导入可用脚本（`LX_GITHUB_AUTO_IMPORT=false` 可关闭自动导入）。
5. 导入完成即参与路由，无需“设为当前”。

`sources/` 下所有顶层 `.js` 音源平等参与路由，按音质列与“最近成功优先、失败靠后”的顺序参与尝试；没有 `.active` 当前音源标记，也不会在首次导入时自动指定默认音源。

音源文件保存在 `sources/`，该目录已被 Git 忽略。不要将音源文件、备份目录或其中的 API Key 提交到公开仓库。

## 客户端接入

### 方法一：系统代理或客户端内自定义代理

在网易云客户端或系统中填写：

```text
代理地址：<服务器IP>
代理端口：8080
```

PAC 地址：

```text
http://<服务器IP>:8080/proxy.pac
```

| 平台 | 设置位置 |
| --- | --- |
| Windows 客户端 | 设置 → 工具 → 自定义代理 |
| Windows 系统 | 设置 → 网络和 Internet → 代理 |
| macOS | 系统设置 → 网络 → 详细信息 → 代理 |
| Linux | 系统设置 → 网络 → 网络代理 |
| Android | WLAN → 修改网络 → 高级选项 → 代理 |
| iOS | 无线局域网 → HTTP 代理 |

### 方法二：修改 hosts

```text
<服务器IP> music.163.com
<服务器IP> interface.music.163.com
```

使用 hosts 方式时，代理需要监听 `80` 端口，例如 `node app.js -p 80`。Docker 部署需要相应调整宿主机端口映射，并确保没有端口冲突。

如果客户端与代理运行在同一台机器上，需要避免请求环路：指定正确的网易云服务器 IP（`-f`）或配置上游代理（`-u`）。

### 信任证书

HTTPS 拦截需要客户端信任自签 CA：

- 将 `certs/ca.crt` 导入客户端或系统信任库。
- `certs/ca.key` 和 `certs/server.key` 是私钥，只能留在服务器。
- 更换 CA 后，客户端需要重新信任新的 `ca.crt`。

部分桌面客户端默认会降级到 HTTP；Linux、macOS 和网页版通常需要显式信任证书或使用 `--ignore-certificate-errors` 参数。

## 管理台

管理台是左侧导航 + 右侧内容的单页布局，共四个页签：**音源**、**测试矩阵**、**取链顺序**、**日志**；导航栏底部可切换外观主题（自动 / 浅色 / 深色）。窗口宽度不超过 960px 时，左侧导航会收起为顶部栏。

界面采用纸感底色 + 墨色文字 + 单一信号橙强调色，状态用文字标签和细边框表达，不依赖颜色区分；测试矩阵单元格支持方向键移动、Enter / 空格打开详情。

### 音源

- **音源列表**：顶部统计“可用音源 / 已测试 / 已剔除单元格 / 已停用”；支持搜索、按 全部 / 已测试 / 未测试 / 需要关注 筛选，按 最近导入 / 名称 / 健康度优先 排序。
  - **导入音源**：本地文件拖拽多选，或 HTTP(S) 直链逐行导入；导入后自动解析能力并体检，连续两轮全部失败自动移到停用区。
  - **在线音源**：弹窗内分三块——
    1. **自动检索**：可开关定时自动检索、设置时间点 / 并发 / 每轮仓库数 / 每库脚本数，可勾选同时检查已记录仓库更新，支持“立即检索”“停止”；
    2. **已记录仓库**：查看已记录的 GitHub 仓库，支持全选、批量重新拉取、删除记录；
    3. **精选源站**：内置若干预设源站（如 `cf-anheplayer`、`guoyue-lxmusic`、`pdone-remote`），支持“同步全部启用站点”、定时自动同步、并发 / 候选上限设置，也可添加自定义精选源类型（`json-list` / `readme-remote`）。
  - **批量与维护**：勾选后可测试选中 / 停用选中 / 删除选中；支持“检查更新”（通过脚本 `@update_url` 获取更新，可选“正常更新”校验 `@name` / `@author` 一致且版本前进，或“覆盖更新”强制替换，保存前自动备份）、“扫描重复音源”、对不可用音源一键批量停用。
  - **已停用区**：列出停用或隔离的音源，可随时恢复，也可一键“全部删除”（只清 `.disabled/` 根目录脚本，去重/历史归档保留）。
  - **音源详情**：查看能力声明、健康信息与最近一轮测试结果（按平台汇总通过 / 降级 / 失败 / 跳过），支持重命名等操作（测试结果与日志统一显示脚本 `@name`）。
- **测试矩阵**：独立页签，按 平台 × 音质实测可用性，结果按“音源 × 平台 × 音质”展开；可勾选音源、平台和音质（平台和音质支持“全部”）。测试会实际取链并校验格式、大小与码率。快速体检只搜索并测试音源实际声明的平台；单源内按平台并发、起点保持间隔节流，撞上限流时按平台短接冷却，不再整轮等待。
- **弱源跳过**：只有“全部音源”的全量扫描会自动跳过弱源，手动勾选的音源始终实测。同一脚本文件连续 2 轮全量扫描 0 通过后，默认移出测试池 12 小时；期间源文件有改动（大小或修改时间变化）会自动恢复测试。测试页“查看弱源（N）”面板列出连续 0 通过轮数、上次全量时间和状态，可调整重测间隔（1 小时～7 天，默认 12 小时）与长期弱源阈值（7～365 天，默认 30 天），可单个解除或“全部重测本批（含弱源）”；音源行菜单里也有“重置弱源跳过”。长期弱源指连续 0 通过不少于 5 轮、且首次 0 通过已超过阈值。
- **单元格剔除**：测试判定「不支持 / 失败 / 降级」或真实客户端请求失败后，对应单元格立即从取链矩阵剔除（管理台“取链顺序”列内隐藏并在“已剔除单元格”面板列出原因与剩余恢复时间），取链路由不再尝试它；可按单格“恢复”或等待 TTL 到期自动恢复。

### 取链顺序

- 按客户端音质分列展示每一列的单元格（音源 × 平台）及其顺位：
  - 每列固定对应一个客户端音质；列内按“音源 → 平台”排列；
  - 规划阶段会过滤掉不支持该档位的单元格；“超清母带”列只挂声明 `master` / `jymaster` 的格子，“Hi-Res”列只挂声明 `hires` 的格子并按 24bit / 48kHz 实测核验；
  - 测试判定为不支持 / 失败 / 降级，或真实请求失败的单元格会从本列移除并进入“已剔除单元格”面板（显示原因、来源与自动恢复时间），取链路由会跳过这些格子；
  - 剔除按原因设置 TTL：瞬时失败/降级 10 分钟、虚标或“不支持”24 小时、限流 60 秒；到期自动恢复，某格后续实测/取链成功或后台探测成功也会解除剔除，面板里也可点“恢复”立即恢复；
  - 空列会保留并标注“暂无音源声明”，与客户端音质菜单保持一致。
- 顶部提供“恢复全部已剔除单元格”“刷新状态”；页面同时显示后台探测设置（默认每 5 分钟探测 3 个单元格）和直链缓存时长。
- 下方“音源明细”按音源查看成功率、耗时、最近活动和剔除概览，可展开、点击音质标签探测该格、恢复单个音源记录。

### 请求日志

- 展示每条客户端请求的时间、客户端接口、歌曲、命中音源、平台与音质、结果，以及音源尝试链和失败归因；
- 支持请求概览、关键字与结果筛选、分页、清空日志和导出（CSV 导出带公式注入防护）。

### 指标

- `http://<服务器IP>:8088/metrics` 提供 Prometheus 文本格式指标，建议仅内网访问。

## 路由与音质策略

- **现行音质档位**：与桌面客户端菜单一致的 5 档，高 → 低为 超清母带（`jymaster`）/ 高解析度无损 Hi-Res（`hires`）/ 无损 SQ（`flac`）/ 极高（`320k`）/ 标准（`128k`）。已下线的旧档位名（如 `jyeffect` 高清臻音、`spatial*`）在读取历史缓存和旧日志时统一归一为 Hi-Res。
- **严格按音质列推进**：客户端请求哪一档，就只在该档这一列里尝试；同列可并发取链（`LX_ROUTE_HEDGE` 默认 4 路，全局同时进行的尝试 `LX_ROUTE_SLOTS` 默认 6），先拿到有效直链的候选先交付并停止本列；整列所有候选都取不到，才进入下一档。
- **列内顺位**：默认按“音源 → 平台”，能力精确声明该档的音源排前；同一首歌最近成功交付过的音源优先；最近成功过的单元格优先。已剔除的单元格不参与取链；排除剔除后，剩余单元格按上述顺位尝试。
- **空列与降级阶梯**：本列没有任何音源声明或可探测到该档时，空列在规划阶段会被剪掉；最后一档始终保留作为跨族兜底。降级阶梯由 `src/provider/lx/quality.js` 的 `qualityLadder` 决定，例如：超清母带 → Hi-Res → 24bit → 无损；Hi-Res → 24bit → 无损 → 极高；无损 → 极高 → 256k/192k；每档最多 4 级。
- **预算**：单列内真实失败达到 `LX_ROUTE_RUNG_FAILURES`（默认 2）次，就停止本列剩余候选、降级到下一档；单曲取链总超时 `LX_ROUTE_TIMEOUT_MS`（默认 15 秒），交互式切档超时 `LX_SWITCH_INTERACTIVE_TIMEOUT_MS`（默认 10 秒），候选预算 `LX_ROUTE_CANDIDATE_BUDGET_MS`（默认 4 秒）。
- **实测核验与不冒充**：返回的直链会校验容器、码率、位深与采样率；Hi-Res、超清母带等档位不允许用低码率文件冒充，纯无损不会静默升级成母带（`LX_UPGRADE_LOSSLESS_TO_MASTER` 默认关闭），响应只回显实际交付的档位。
- **直链缓存**：成功直链写入 `sources/.url-cache.json`，默认缓存 20 分钟（`LX_URL_CACHE_TTL_MS`），新鲜期 60 秒（`LX_URL_CACHE_FRESH_MS`）；命中缓存前会重新校验并探测，过期或探测失败自动回源。
- **单元格剔除（取链跳过）**：测试判定为「不支持 / 失败 / 降级」或真实客户端请求失败时，立即把对应「音源 × 平台 × 音质」单元格移出取链矩阵并跳过尝试；剔除按原因 TTL 自动恢复（失败/降级/请求失败默认 10 分钟，虚标与“不支持”默认 24 小时，限流默认 60 秒）。后台探测（`LX_QUALITY_PROBE_INTERVAL_MS` 默认 5 分钟、每批 `LX_QUALITY_PROBE_BATCH` 默认 3 个）、后续成功或管理台“恢复”会解除剔除。
- **路由配置**：路由预算等持久化策略保存在 `sources/.routing-config.json`，环境变量优先级为 `LX_ROUTE_*` > 历史别名 `LX_SWITCH_*` > 持久化策略 > 默认值。管理台不提供平台排序、冷却/半开或“当前音源”配置；整体熔断 `LX_CIRCUIT_ENABLED` 默认关闭。

## 歌词同步

- **按交付平台取词**：每次取链成功会记住“网易歌曲 ID → 实际供链平台 + 平台条目 + 网易元数据”；客户端请求 `/api/song/lyric/v1` 时，代理用**同一条目**去该平台官方歌词接口取词（酷我 / 酷狗 / QQ / 咪咕 / 网易云），替换 `lrc`/`yrc`/`tlyric`/`romalrc` 并清空旧 `klyric`，按原 EAPI 编码回包。命中网易云音频（`wy`）时保持官方歌词不动。
- **取不到才换源**：同平台条目无词/无时间轴/请求失败时，按 LX `matchMusic` 规则（歌名/歌手/专辑 + 时长相差 ≤5 秒 + 版本词一致）在该平台或其它平台找同版本条目借词；全部失败原样回退网易云歌词，不影响播放。
- **交付映射持久化**：`sources/.lyric-deliveries.json`（保留 12 小时），容器/虚拟机重启后播放中的歌仍能按原平台取词；`LX_LYRIC_PERSIST=false` 可关闭。
- **可观测**：歌词回写成功时请求日志记录 `lyricSource` 与 `lyricLines`。

## 配置

常用环境变量（下表默认值以代码 `src/config.js` 为准；完整参数、平台搜索覆盖与已知限制见 [FEATURES.md](./FEATURES.md)）：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `LX_ADMIN_PORT` | 管理台端口 | `8088` |
| `LX_ADMIN_BIND` | 管理台监听地址 | `0.0.0.0` |
| `LX_SOURCES_DIR` | 音源目录 | `<工作目录>/sources` |
| `LX_SOURCE_PLATFORMS` | 平台尝试顺序 | `kg,kw,tx,mg,wy` |
| `LX_SOURCE_FOLLOW_LEVEL` | 是否跟随客户端请求的音质 | `true` |
| `LX_SOURCE_QUALITY` | 客户端未指定音质时的兜底档位；未设置时按 `320k`（`ENABLE_FLAC=true` 时 `flac`） | 未设置 |
| `LX_ROUTE_SLOTS` | 全局同时进行的取链尝试数 | `6` |
| `LX_ROUTE_HEDGE` | 同一音质列内最多并发尝试的候选数 | `4` |
| `LX_ROUTE_HEDGE_DELAY_MS` | 并发补发的延迟（毫秒） | `600` |
| `LX_ROUTE_RUNG_FAILURES` | 单列真实失败达到多少次后跳过本列进入下一档 | `2` |
| `LX_ROUTE_MAX_ATTEMPTS` | 单曲最大尝试次数 | `128` |
| `LX_ROUTE_SOURCE_TRIES` | 单音源最大尝试次数 | `3` |
| `LX_ROUTE_QUALITY_TRIES` | 单音源单平台单档位的尝试次数 | `2` |
| `LX_ROUTE_SOURCE_INFLIGHT` / `LX_CELL_INFLIGHT` | 单音源 / 单单元格的并发上限 | `2` / `2` |
| `LX_ROUTE_TIMEOUT_MS` | 单曲取链总超时 | `15000` |
| `LX_SWITCH_INTERACTIVE_TIMEOUT_MS` | 交互式切档超时 | `10000` |
| `LX_SWITCH_REQUEST_TIMEOUT_MS` | 单次音源请求超时 | `8000` |
| `LX_ROUTE_CANDIDATE_BUDGET_MS` | 单轮候选预算 | `4000` |
| `LX_URL_CACHE_TTL_MS` | 成功直链缓存时间 | `1200000`（20 分钟） |
| `LX_URL_CACHE_FRESH_MS` | 缓存新鲜期，期内不重复探测 | `60000` |
| `LX_URL_CACHE_MAX` | 最多缓存多少条直链 | `200` |
| `LX_QUALITY_BAN_FAILURES` | 兼容保留：连续失败阈值（现行策略首次失败即剔除，不再等阈值） | `3` |
| `LX_QUALITY_BAN_TTL_MS` | 失败/降级/请求失败单元格剔除的过期时间（到期自动恢复；虚标与“不支持”固定 24 小时） | `600000` |
| `LX_CELL_UNSUPPORTED_TTL_MS` | 测试判定“不支持”的单元格剔除时长 | `86400000` |
| `LX_CELL_RATE_LIMIT_TTL_MS` | 限流类单元格剔除时长 | `60000` |
| `LX_QUALITY_PROBE_INTERVAL_MS` | 后台探测间隔；`0` 关闭 | `300000` |
| `LX_QUALITY_PROBE_BATCH` | 每轮最多探测多少个单元格 | `3` |
| `STARTUP_GUARD` | 启动保护：音源未就绪时播放取链接口返回 `503` | `true` |
| `LX_RUNTIME_INIT_TIMEOUT_MS` | 启动时等待音源运行时初始化的超时 | `20000` |
| `LX_PREFETCH` | 是否提前预取候选直链 | `true` |
| `LX_UPGRADE_LOSSLESS_TO_MASTER` | 无损是否自动升级为超清母带 | `false` |
| `LX_CIRCUIT_ENABLED` | 整体熔断开关 | `false` |
| `ENABLE_LOCAL_VIP` | 本地会员伪装：`true`、`cvip` 或 `svip` | 关闭 |
| `LOCAL_VIP_UID` | 仅对指定 UID 启用会员伪装，逗号分隔 | 空（全部用户） |
| `LX_CERT_DIR` | 证书目录 | `certs` |
| `LX_TLS_KEY` / `LX_TLS_CERT` | 覆盖证书和私钥路径 | 未设置 |
| `LX_GITHUB_API_BASE` | GitHub API 主地址 | `https://api.github.com` |
| `LX_GITHUB_API_MIRRORS` | GitHub API 回退镜像，逗号分隔；直连失败或限流时按顺序尝试；设 `off` 可禁用公共镜像 | `https://gh-proxy.com/https://api.github.com` |
| `LX_GITHUB_MIRRORS` | 脚本/仓库包下载镜像前缀，逗号分隔；支持 `https://mirror/` 或 `{url}` 模板 | 未设置 |
| `LX_GITHUB_RATE_LIMIT` / `LX_GITHUB_RATE_WINDOW_MS` | 本地 GitHub 请求滑动窗口预算 | `60` / `60000` |
| `LX_GITHUB_TOKEN` | 可选只读 token；不会转发给第三方 API 镜像 | 未设置 |
| `LX_GITHUB_AUTO_IMPORT` | 检索后自动分析并导入可用脚本 | `true` |
| `LX_GITHUB_AUTO_REPOS` / `LX_GITHUB_AUTO_IMPORT_LIMIT` | 每轮自动分析仓库数 / 最多自动导入脚本数 | `6` / `8` |
| `LX_GITHUB_AUTO_IMPORT_MIN_SCORE` | 自动导入的最低脚本评分 | `45` |
| `LX_ADMIN_AUTO_PIPELINE` | 导入后的自动解析 + 体检总开关 | `true` |
| `LX_ADMIN_AUTO_INSPECT` / `LX_ADMIN_AUTO_HEALTH_CHECK` | 自动解析能力 / 自动快速体检 | `true` |
| `LX_ADMIN_AUTO_QUARANTINE` | 连续两轮体检零通过后自动停用 | `true` |
| `LX_ADMIN_AUTO_DEDUPE` | 导入后按内容/正文哈希自动去重 | `true` |
| `LX_ADMIN_AUTO_RETRY_MS` | 首轮体检失败后的复测间隔 | `300000` |
| `LX_UPDATE_CHECK_INTERVAL_MS` | 定时检查音源更新间隔；`0` 关闭 | `0` |
| `LX_LOG_MAX_BYTES` / `LX_LOG_KEEP_DAYS` | 日志文件轮转大小 / 保留天数 | `12MB` / `14` |
| `LX_HTTP_LOG` | 是否记录 HTTP 访问日志 | `true`（compose 中设为 `0`） |

`docker-compose.yml` 已预设推荐的运行参数：`LX_SOURCE_QUALITY=320k`、`LX_SOURCE_FOLLOW_LEVEL=true`、`ENABLE_LOCAL_VIP=svip`、`LX_DISABLE_NPU=true`、`LX_HIDE_HIRES=false`、`LX_SOURCE_LOG=false`、`LX_HTTP_LOG=0`、`LX_QUALITY_BAN_FAILURES=3`、`LX_QUALITY_BAN_TTL_MS=600000`、`LX_QUALITY_PROBE_INTERVAL_MS=300000`、`LX_QUALITY_PROBE_BATCH=3`、`LX_GLOBAL_SOURCE_SLOTS=16`、`LX_STARTUP_GUARD_WAIT_MS=8000`，并配置了日志轮转；`.env` 只需覆盖宿主机端口。

## 发布与版本

- 镜像：`ghcr.io/gyone7/unblockneteasemusic`，提供 `latest` 与版本标签（如 `v0.25.3-lx.1`），支持 `linux/amd64`、`linux/arm64`。
- 发布流程：更新 `package.json` 版本号 → 打 `v*` 标签并推送 → GitHub Actions 自动构建多架构镜像并创建 Release。

```bash
git tag -a v0.25.3-lx.2 -m "释放说明"
git push origin v0.25.3-lx.2
```

## 开发与测试

```bash
npm test              # 运行全部单元测试（Node.js 内置测试框架）
npm run pack:check    # 检查 npm 包未包含私钥、真实证书、音源或本地配置
node scripts/check-certs.js   # 单独检查本地证书链
```

CI 会在 Node.js 22 与 26 上执行语法检查、生成测试证书、单元测试、打包内容检查和证书链检查。测试覆盖音源生命周期、管理台接口、音质路由与单元格剔除、缓存、更新、错误处理和日志等模块。

## 项目结构

```text
.
├── app.js                      # CLI 与启动入口
├── bridge.js                   # 桥接入口
├── src/
│   ├── admin/                  # 管理台后端、音源生命周期、精选/在线检索、日志存储
│   │   └── public/             # 管理台前端静态资源（CSS / 模块化 JS / 字体）
│   ├── hook/                   # 请求改写钩子（匹配、缓存、音质、回退、日志、Aegis）
│   ├── provider/lx/            # LX 运行时、搜索、路由与取链执行、单元格剔除账本、直链缓存
│   ├── certificate.js          # 证书路径解析
│   ├── config.js               # 环境变量与策略配置
│   ├── routing-config.js       # 路由预算持久化
│   ├── server.js               # HTTP/HTTPS 代理服务器
│   └── ...
├── certs/                      # 仅 cnf 模板入库；真实证书和私钥不入库
├── sources/                    # 本地音源与运行状态，不入库
├── scripts/                    # 证书、检查、模拟与打包脚本
├── test/                       # 自动化测试
├── .github/workflows/          # CI 与发布工作流
├── docker-compose.yml
└── Dockerfile
```

## 安全与合规

- 不要把代理或管理台直接暴露到公网。
- 管理台没有鉴权，只能监听本机或受信任内网。
- 严格模式 `-s` 只能限制代理目标域名，不能替代网络访问控制。
- 不要把 `certs/*.key`、`sources/`、`source/`、备份目录或包含 Key 的日志发布到公开仓库。
- 代理能够看到客户端请求的明文内容，请只在可信设备上运行。

发布前请阅读 [SECURITY.md](./SECURITY.md) 与 [发布检查清单](./docs/PUBLISHING.md)。

## 已知限制

- 音源质量、曲库和稳定性取决于第三方脚本及其后端。
- 平台搜索接口可能变化，需要同步维护。
- 首次播放变灰歌曲时，搜索和取链可能产生明显延迟。
- 音源脚本在 Node `vm` 沙箱中运行，不提供 `require`，但仍应只导入可信脚本。
- 本地会员伪装只影响客户端显示与请求行为，不提供真实会员权益。

## 许可与致谢

本项目沿用上游 MIT 许可证，保留原作者署名。详见 [LICENSE](./LICENSE)。

感谢 [nondanee/UnblockNeteaseMusic](https://github.com/nondanee/UnblockNeteaseMusic) 及所有上游贡献者。
