#!/bin/sh
# 容器启动入口：保证代理所需的证书存在后再启动应用。
# 证书持久化在挂载的 ./certs 目录；生成脚本会校验并保留有效证书，
# server 证书续期不会更换客户端已信任的 CA。
set -e
cd /usr/src/app

# 显式挂载的密钥对由部署方负责续期，不在容器内生成另一套证书。
if [ -z "${LX_TLS_KEY:-}" ] || [ -z "${LX_TLS_CERT:-}" ]; then
  sh scripts/generate-certs.sh
fi

# src/certificate.js 直接读取 certs/（可用 LX_CERT_DIR / LX_TLS_KEY / LX_TLS_CERT 覆盖），
# 无需再把证书复制到项目根目录。
exec "$@"
