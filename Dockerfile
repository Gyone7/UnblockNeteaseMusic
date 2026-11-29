FROM node:26-alpine

# openssl 用于全新安装时在启动阶段自动生成自签证书
RUN apk add --no-cache openssl

ENV NODE_ENV=production \
    LX_SOURCES_DIR=/usr/src/app/sources \
    LX_SOURCE_PLATFORMS=kg,kw,tx,mg,wy \
    LX_SOURCE_QUALITY=320k \
    LX_SOURCE_LOG=false \
    LX_ADMIN_PORT=8088

WORKDIR /usr/src/app

# 只复制运行时文件。音源与证书由 docker-compose 在运行时挂载；
# 证书模板与生成脚本让全新 checkout 无需任何证书即可首次启动。
COPY package.json app.js bridge.js ./
COPY src ./src
COPY certs/ca.cnf certs/leaf.cnf ./certs/
COPY scripts/generate-certs.sh scripts/check-certs.js ./scripts/
COPY docker-entrypoint.sh ./

RUN chmod +x scripts/generate-certs.sh docker-entrypoint.sh

EXPOSE 8080 8081 8088

ENTRYPOINT ["sh", "docker-entrypoint.sh"]
CMD ["node", "app.js"]
