# Build stage runs on the build platform; the web bundle is architecture independent.
FROM --platform=$BUILDPLATFORM node:24.23.0-alpine AS build
WORKDIR /src
COPY app/package.json app/package-lock.json ./
COPY app/server/package.json server/
COPY app/web/package.json web/
RUN npm ci --no-audit --no-fund
COPY app/server server
COPY app/web web
RUN npm run build -w web

FROM node:24.23.0-alpine
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/netleader/dns-dashboard" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.title="DNS Dashboard" \
      org.opencontainers.image.description="Dashboard for two AdGuard Home servers and AdGuard Home Sync"
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8099 \
    APP_VERSION=${VERSION}
WORKDIR /app
COPY app/package.json app/package-lock.json ./
COPY app/server/package.json server/
COPY app/web/package.json web/
RUN npm ci --omit=dev --workspace server --no-audit --no-fund && npm cache clean --force
COPY app/server/src server/src
COPY --from=build /src/web/dist web/dist
RUN mkdir -p /data && chown node:node /data

USER node
VOLUME /data
EXPOSE 8099
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8099)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
