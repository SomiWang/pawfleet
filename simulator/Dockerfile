# Build context is the repo root (needs packages/protocol)
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY simulator/package.json simulator/
RUN npm ci --omit=dev --workspace simulator --include-workspace-root=false
COPY packages/protocol packages/protocol
COPY simulator/src simulator/src
WORKDIR /app/simulator
ENV CONTROL_HOST=0.0.0.0
USER node
CMD ["npx", "tsx", "src/index.ts"]
