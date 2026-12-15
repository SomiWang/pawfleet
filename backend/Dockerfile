# Build context is the repo root (needs packages/protocol, docs/schemas and db/migrations)
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY backend/package.json backend/
RUN npm ci --omit=dev --workspace backend --include-workspace-root=false
COPY packages/protocol packages/protocol
COPY docs/schemas docs/schemas
COPY db/migrations db/migrations
COPY backend/src backend/src
WORKDIR /app/backend
USER node
EXPOSE 3000
CMD ["npx", "tsx", "src/index.ts"]
