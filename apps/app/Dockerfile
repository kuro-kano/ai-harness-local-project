# syntax=docker/dockerfile:1
# app: UI + /api on 3000, Model Gateway + runner channel on 3001 (DESIGN.md "Security & Docker").

FROM node:24-bookworm-slim AS build
RUN npm install --global --no-fund --no-audit pnpm@12.26.0
WORKDIR /repo

# Manifests first, so dependency layers are cached until the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/app/package.json apps/app/
COPY apps/web/package.json apps/web/
COPY apps/runner/package.json apps/runner/
# Only app, web and what they depend on: the runner's Claude Code binary stays out of this image.
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@harness/app..." --filter "@harness/web..."

COPY packages/shared packages/shared
COPY apps/app apps/app
COPY apps/web apps/web
RUN pnpm --filter @harness/shared run build \
 && pnpm --filter @harness/app run build \
 && pnpm --filter @harness/web run build
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm --filter @harness/app deploy --prod /out

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    INTERNAL_HOST=0.0.0.0 \
    INTERNAL_PORT=3001 \
    GATEWAY_URL=http://app:3001 \
    DATA_DIR=/data \
    CONFIG_DIR=/config \
    AGENTS_DIR=/agents \
    WEB_DIST_DIR=/app/web-dist
WORKDIR /app
COPY --from=build /out ./
COPY --from=build /repo/apps/web/dist ./web-dist
# uid 1000 (the image's "node" user) matches the owner of the bind-mounted folders.
USER 1000:1000
EXPOSE 3000 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/auth/me').then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/index.js"]
