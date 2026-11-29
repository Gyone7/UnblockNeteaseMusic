#!/bin/sh
# 自动生成 UnblockNeteaseMusic 的自签 CA 与网易域名服务器证书。
# 证书统一持久化在项目 certs/ 目录；已有有效证书原样保留。
# 单独续期 server 证书时保留原 CA，避免客户端必须重新信任根证书。
set -e
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CERTS="$ROOT/certs"
# 证书统一落在 certs/，src/certificate.js 直接从这里读取。
# 可选参数 OUT 用于兼容旧流程（把副本放到别的目录，例如项目根）。
OUT="${1:-$CERTS}"

mkdir -p "$CERTS" "$OUT"

# 把 certs/ 里的证书同步到 OUT；OUT 与 CERTS 相同时无需复制。
sync_out() {
  if [ "$OUT" != "$CERTS" ]; then
    cp "$CERTS/server.key" "$OUT/server.key"
    cp "$CERTS/server.crt" "$OUT/server.crt"
    cp "$CERTS/ca.crt" "$OUT/ca.crt"
  fi
}

issue_server() {
  openssl genrsa -out "$CERTS/server.key" 2048 2>/dev/null
  openssl req -new -key "$CERTS/server.key" \
    -config "$CERTS/leaf.cnf" -out "$CERTS/server.csr" 2>/dev/null
  openssl x509 -req -in "$CERTS/server.csr" \
    -CA "$CERTS/ca.crt" -CAkey "$CERTS/ca.key" -CAcreateserial -days 3650 \
    -extfile "$CERTS/leaf.cnf" -extensions v3_leaf \
    -out "$CERTS/server.crt" 2>/dev/null
  rm -f "$CERTS/server.csr" "$CERTS/ca.srl"
}

valid_leaf() {
  [ -f "$CERTS/server.crt" ] && [ -f "$CERTS/server.key" ] && \
    openssl x509 -in "$CERTS/server.crt" -noout -checkend 86400 >/dev/null 2>&1
}

# 完整校验通过时不做任何写入，保证重复启动不会轮换证书。
if [ -f "$CERTS/ca.crt" ] && valid_leaf \
   && openssl x509 -in "$CERTS/ca.crt" -noout -checkend 86400 >/dev/null 2>&1 \
   && node "$ROOT/scripts/check-certs.js" "$CERTS" >/dev/null 2>&1; then
  echo "[generate-certs] certs/ 证书有效，跳过生成"
  sync_out
  exit 0
fi

# 仅在 CA 缺失、损坏或即将过期时更换 CA；server 证书单独续期。
if [ ! -f "$CERTS/ca.crt" ] || [ ! -f "$CERTS/ca.key" ] \
   || ! openssl x509 -in "$CERTS/ca.crt" -noout -checkend 86400 >/dev/null 2>&1; then
  echo "[generate-certs] CA 缺失、损坏或即将过期，生成新的 CA（客户端需重新信任）"
  openssl genrsa -out "$CERTS/ca.key" 2048 2>/dev/null
  openssl req -x509 -new -key "$CERTS/ca.key" -days 3650 \
    -config "$CERTS/ca.cnf" -out "$CERTS/ca.crt" 2>/dev/null
else
  echo "[generate-certs] 保留现有 CA，仅续期服务器证书"
fi
issue_server
node "$ROOT/scripts/check-certs.js" "$CERTS" >/dev/null
sync_out

chmod 600 "$CERTS/ca.key" "$CERTS/server.key" 2>/dev/null || true
chmod 644 "$CERTS/ca.crt" "$CERTS/server.crt" 2>/dev/null || true

echo "[generate-certs] 已生成证书："
echo "  CA     $CERTS/ca.crt"
echo "  server $CERTS/server.crt"
echo "  请将 ca.crt 导入客户端/系统信任库后即可正常听歌"
