# 发布到 GitHub 前的检查清单

本项目包含本地证书、付费音源脚本和运行状态。推送公开仓库前，请逐项确认以下内容。

## 1. 检查工作区

```bash
git status --short
```

不应出现以下路径（`certs/*.cnf` 配置模板可以保留）：

```text
certs/*.key
certs/*.crt
certs/*.csr
sources/
source/
_backup/
backup/
backups/
.deploy-backups/
.design-backups/
release/
dist/
node_modules/
server.key
ca.key
*.key
debug-*.js
diag-*.js
*-out.txt
*-err.txt
docs/
```

`.gitignore`、`.dockerignore` 和 `.npmignore` 已覆盖这些路径，但仍应养成推送前检查 `git status` 的习惯，不要使用 `git add -f`。

## 2. 检查暂存区

```bash
git diff --cached --stat
git diff --cached
```

确认没有：

- 私钥、证书私钥或公钥证书；
- 音源脚本、付费 API Key、Cookie、Token；
- 个人 UID、服务器 IP、SSH 凭据；
- 本地备份、调试输出和内部变更文档。

## 3. 检查 Git 历史

当前仓库历史中曾出现根目录 `server.key`。即使工作区已经移除，该文件仍可能从旧提交中恢复。

**在公开推送前必须选择一种处理方式：**

1. 将仓库作为全新项目重新初始化，只保留确认干净的当前快照；或
2. 使用 `git filter-repo` 等工具重写历史，移除所有证书和敏感路径。

如果仓库已经公开或私钥曾被共享，应同时将旧证书和音源 Key 视为已泄露并立即轮换。历史重写会改变提交哈希，执行前应确认没有协作者依赖旧历史。

## 4. 检查发布资产

### npm 包

```bash
npm run pack:check
```

该检查执行 `npm pack --dry-run --json`，自动拒绝 `certs/*.key`、`certs/*.crt`、`sources/`、`source/`、`.env`（模板除外）、备份目录、调试文件或任何私钥，并验证必要的证书模板与运行文件存在。也可单独执行 `npm pack --dry-run` 人工复核；`certs/*.cnf` 模板可以包含。

### ZIP 包

Windows PowerShell：

```powershell
powershell -File scripts/package.ps1
```

默认产物与 SHA256 `checksums.txt` 位于 `release/`；指定 `-Output` 时二者写入该 ZIP 所在目录。打包脚本会排除真实证书、音源、`.env`（`.env.example` 除外）、本地工具目录、备份和调试文件，只保留运行代码与证书配置模板。

### Docker 镜像

```bash
docker build -t unblockneteasemusic-lx:local .
```

镜像只复制代码、证书配置模板和生成脚本；`certs/` 与 `sources/` 通过运行时挂载提供。

## 5. 运行验证

```bash
npm test
node scripts/check-certs.js
```

`check-certs.js` 需要部署目录中已经存在证书。全新 checkout 没有证书时，可先执行：

```bash
sh scripts/generate-certs.sh
node scripts/check-certs.js
```

## 6. 推送前最后确认

- 远程仓库地址正确。
- 当前分支正确。
- 没有把 `.env`、个人配置或部署备份加入暂存区。
- README 中的仓库地址、启动命令和端口与当前实现一致。
- 已处理 Git 历史中的私钥。
- 已轮换所有可能泄露的证书和音源 Key。
