FROM node:26-bookworm-slim AS base
WORKDIR /opt/prism
RUN npm install --global pnpm@12.31.0 --no-fund --no-audit
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/database/package.json packages/database/
COPY packages/mcp/package.json packages/mcp/
COPY packages/markdown/package.json packages/markdown/

FROM base AS builder
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base AS production-deps
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM node:26-bookworm-slim
WORKDIR /opt/prism
ENV NODE_ENV=production PRISM_SERVER_CONTAINER=1 PRISM_SERVER_DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
COPY --from=production-deps /opt/prism/ ./
COPY --from=builder /opt/prism/apps/server/dist/ apps/server/dist/
COPY --from=builder /opt/prism/apps/web/dist/ apps/web/dist/
COPY --from=builder /opt/prism/packages/contracts/dist/ packages/contracts/dist/
COPY --from=builder /opt/prism/packages/core/dist/ packages/core/dist/
COPY --from=builder /opt/prism/packages/core/skills/prism/SKILL.md packages/core/skills/prism/SKILL.md
COPY --from=builder /opt/prism/packages/database/dist/ packages/database/dist/
COPY --from=builder /opt/prism/packages/mcp/dist/ packages/mcp/dist/
COPY --from=builder /opt/prism/packages/markdown/dist/ packages/markdown/dist/
COPY LICENSE docs/licenses/THIRD_PARTY_NOTICES.md docs/licenses/THIRD_PARTY_LICENSES.txt ./
USER node
EXPOSE 8787
CMD ["node", "apps/server/dist/main.js"]
