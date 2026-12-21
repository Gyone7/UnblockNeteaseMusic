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
- 支持多音源、多平台、多候选与多音质故障转移。
- 按“音源 × 平台 × 音质”独立封禁，并支持自动或手动恢复探测；同一音源的其他平台、同一平台的其他音质互不影响。
- 成功直链缓存，减少对第三方音源的重复请求。
- 本地管理台：导入、链接导入、精选/在线仓库同步、测试、更新、重命名、停用、删除和音质封禁管理。
- 请求日志、运行时指标与 Prometheus `/metrics`。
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
    ├─ 选择音源并调用 musicUrl(...)
    ├─ 校验返回直链
    └─ 跳过已封禁的「音源 × 平台 × 音质」，按固定平台顺序继续尝试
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

仓库不附带任何音源脚本，首次部署后需要自行导入（也可以在管理台“精选音源”中一键同步可用音源）：

1. 打开管理台的“音源管理”。
2. 选择本地 `.js` 文件、HTTP(S) 直链，或使用“在线音源”检索 GitHub 仓库。
3. 导入后自动解析能力并执行快速体检，无需手动点“读取能力”：
   - 解析结果写入 `sources/.capabilities.json`，路由时优先匹配声明了目标音质的源；
   - 连续两轮体检全部失败（每轮代表档位零通过）后自动移到 `sources/.disabled/`，可随时恢复；
   - 内容哈希相同或仅头部元数据不同（bodyHash 相同）的重复脚本自动去重，保留最早导入的一份。
4. “在线音源”检索后会自动分析仓库并导入可用脚本，可用 `LX_GITHUB_AUTO_IMPORT=false` 关闭。
5. 导入完成即参与路由，无需“设为当前”。

`sources/` 下所有顶层 `.js` 音源平等参与路由，按固定平台顺序和“音源 × 平台 × 音质”封禁筛选；没有 `.active` 当前音源标记，也不会在首次导入时自动指定默认音源。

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

- **概览**：音源数量、健康状态和快捷操作。
- **音源管理**：搜索、筛选、批量停用、导入、更新、重命名、删除、详情与能力测试。
- **在线音源**：检索或手动输入 GitHub 仓库，先分析脚本清单，再逐条勾选导入；支持搜索/下载镜像与接口限流提示。候选超过 12 个时优先每个目录的 `latest.js`，界面会显示候选总数和实际分析数量。
- **精选音源**：按预设站点（含 release 压缩包、在线列表等）同步并本地复测后导入。
- **音源测试**：按平台和音质执行取链、格式、大小与码率校验；结果使用音源 `@name`（重命名后的名字），不显示内部文件名。
- **音质封禁**：按音源汇总封禁数量、失败记录和平台分布，展开后查看每个“音源 × 平台 × 音质”的连续失败与封禁状态；支持点击音质标签探测、对单个平台重置、对整个音源重置，以及后台自动探测。
- **日志**：查看客户端请求、播放结果、音源尝试链和失败原因。
- **指标**：`http://<服务器IP>:8088/metrics`，建议仅内网访问。

## 路由与音质策略

路由只负责“按请求档位找到可播链接”，不再维护音源/平台的整体健康分、冷却、半开或排序策略：

- 所有导入的音源平等参与，没有“当前默认音源”，也没有启用/停用开关。
- 路由顺序固定为：音质档位 → 音源是否声明该档位 → 音源导入顺序 → 配置里的平台顺序。平台顺序就是 `LX_SOURCE_PLATFORMS` 的顺序，不做动态平台排序。
- 唯一的生产过滤是“音源 × 平台 × 音质”封禁：同一音源在同一个平台的同一个音质连续 3 次请求失败后，后续客户端请求不再发往这个组合；该组合任意一次成功立即清零。不同平台、不同音质、不同音源互不影响。封禁键按音源实际声明并真正尝试的档位记录；音源未声明的档位只用于测试诊断，不写入封禁。
- 封禁后可在管理台“音质封禁”里按平台查看并手动探测，或等待后台每 5 分钟探测一批；探测成功只解封对应平台/音质，失败/无响应继续封禁。
- 音质阶梯逐档执行，当前档全部失败或耗尽后才进入下一档；命中有效结果立即停止。高标签只有实测分辨率满足下一档时才允许重试。
- 客户端 `level` 只解析一次；无损不会静默升级成母带，空间音频与普通解析度档位分开处理。响应只回显真实满足的档位。
- 成功直链默认缓存 5 分钟；命中缓存前重新检查音源版本、最低音质、平台开关、音源 × 平台 × 音质封禁和实际交付档位。
- 主动测试会绕过生产封禁实测，测试成功后自动解封；测试结果里的来源名称统一取脚本 `@name`。
- 路由预算保存在 `sources/.routing-config.json`，管理台不再提供平台排序、取链策略、冷却/半开或“当前音源”配置。

## 配置

常用环境变量（完整参数与实现说明见 [LX-SOURCE.md](./LX-SOURCE.md)）：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `LX_ADMIN_PORT` | 管理台端口 | `8088` |
| `LX_SOURCES_DIR` | 音源目录 | `sources` |
| `LX_SOURCE_PLATFORMS` | 平台尝试顺序 | `kg,kw,tx,mg,wy` |
| `LX_SOURCE_QUALITY` | 客户端未指定音质时的兜底档位 | `320k` |
| `LX_SOURCE_FOLLOW_LEVEL` | 是否跟随客户端请求音质 | `true` |
| `LX_ROUTE_TIMEOUT_MS` | 单曲取链总超时 | `15000` |
| `LX_ROUTE_MAX_ATTEMPTS` | 单曲最大尝试次数 | `12` |
| `LX_ROUTE_SOURCE_TRIES` | 单音源最大尝试次数 | `3` |
| `LX_URL_CACHE_TTL_MS` | 成功直链缓存时间 | `300000` |
| `LX_QUALITY_BAN_FAILURES` | 同一音源同一音质连续失败多少次后封禁 | `3` |
| `LX_QUALITY_PROBE_INTERVAL_MS` | 后台自动探测间隔；`0` 关闭 | `300000` |
| `LX_QUALITY_PROBE_BATCH` | 每轮最多探测多少个封禁组合 | `3` |
| `ENABLE_LOCAL_VIP` | 本地会员伪装：`true`、`cvip` 或 `svip` | 关闭 |
| `LOCAL_VIP_UID` | 仅对指定 UID 启用会员伪装，逗号分隔 | 全部用户 |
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

`docker-compose.yml` 已预设推荐的运行参数（端口、日志轮转、音质与缓存阈值等），`.env` 只需覆盖宿主机端口。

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

CI 会在 Node.js 22 与 26 上执行语法检查、单元测试、打包内容检查和证书链检查。测试覆盖音源生命周期、管理台接口、音质路由、音源 × 平台 × 音质封禁与探测、缓存、更新、错误处理和日志等模块。

## 项目结构

```text
.
├── app.js                      # CLI 与启动入口
├── bridge.js                   # 桥接入口
├── src/
│   ├── admin/                  # 管理台后端、音源生命周期、精选/在线检索、日志存储
│   │   └── public/             # 管理台前端静态资源（CSS / 模块化 JS / 字体）
│   ├── hook/                   # 请求改写钩子（匹配、缓存、音质、回退、日志、Aegis）
│   ├── provider/lx/            # LX 运行时、搜索、路由、质量健康与直链缓存
│   ├── certificate.js          # 证书路径解析
│   ├── config.js               # 环境变量与策略配置
│   ├── routing-config.js       # 用户路由策略持久化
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

发布前请阅读 [SECURITY.md](./SECURITY.md) 与 [PUBLISHING.md](./PUBLISHING.md)。

## 已知限制

- 音源质量、曲库和稳定性取决于第三方脚本及其后端。
- 平台搜索接口可能变化，需要同步维护。
- 首次播放变灰歌曲时，搜索和取链可能产生明显延迟。
- 音源脚本在 Node `vm` 沙箱中运行，不提供 `require`，但仍应只导入可信脚本。
- 本地会员伪装只影响客户端显示与请求行为，不提供真实会员权益。

## 许可与致谢

本项目沿用上游 MIT 许可证，保留原作者署名。详见 [LICENSE](./LICENSE)。

感谢 [nondanee/UnblockNeteaseMusic](https://github.com/nondanee/UnblockNeteaseMusic) 及所有上游贡献者。