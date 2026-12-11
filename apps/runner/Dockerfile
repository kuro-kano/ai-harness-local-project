# syntax=docker/dockerfile:1
# runner: Agent SDK sessions and the workspaces (DESIGN.md "Security & Docker").

FROM node:24-bookworm-slim AS build
RUN npm install --global --no-fund --no-audit pnpm@12.26.0
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/app/package.json apps/app/
COPY apps/web/package.json apps/web/
COPY apps/runner/package.json apps/runner/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@harness/runner..."

COPY packages/shared packages/shared
COPY apps/runner apps/runner
RUN pnpm --filter @harness/shared run build \
 && pnpm --filter @harness/runner run build
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm --filter @harness/runner deploy --prod /out

FROM node:24-bookworm-slim
# The agent's toolbox. --no-install-recommends leaves out ca-certificates, without which
# curl and git over HTTPS fail; tzdata makes TZ=Asia/Bangkok work.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates tzdata git curl unzip jq ripgrep \
      python3 python3-pip python3-venv build-essential \
 && rm -rf /var/lib/apt/lists/*
# Commits the agent makes in a workspace carry this identity (no root needed to change it per repo).
RUN git config --system user.name "Harness Agent" \
 && git config --system user.email "agent@harness.invalid" \
 && git config --system init.defaultBranch main
ENV NODE_ENV=production \
    WORKSPACES_DIR=/workspaces \
    CLAUDE_CONFIG_DIR=/sessions
WORKDIR /app
COPY --from=build /out ./
COPY apps/runner/start.sh ./
USER 1000:1000
# The runner exits at start when it cannot write its folders (Docker Desktop's empty placeholder,
# DESIGN.md "Windows"). This shows it in `docker compose ps` if one becomes unwritable later.
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s \
  CMD ["sh", "-c", "test -w \"$WORKSPACES_DIR\" && test -x \"$WORKSPACES_DIR\" && test -w \"$CLAUDE_CONFIG_DIR\" && test -x \"$CLAUDE_CONFIG_DIR\""]
# Moves the secrets out of the environment before node starts.
CMD ["sh", "start.sh", "dist/index.js"]
