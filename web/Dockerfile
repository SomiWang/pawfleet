# Build context is the repo root. Builds the static site, then serves it with Caddy,
# which also terminates TLS and reverse-proxies /api and /ws to the backend.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY web/package.json web/
RUN npm ci --workspace web --include-workspace-root=false
COPY packages/protocol packages/protocol
COPY web web
RUN npm run build -w web

FROM caddy:2-alpine
COPY --from=build /app/web/dist /srv
COPY deploy/aws/Caddyfile /etc/caddy/Caddyfile
COPY deploy/aws/caddy-entrypoint.sh /caddy-entrypoint.sh
ENTRYPOINT ["/bin/sh", "/caddy-entrypoint.sh"]
