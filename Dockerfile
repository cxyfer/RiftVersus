# syntax=docker/dockerfile:1
# RiftVersus 的 image 定義。P1 只有 legacy-tools target（R-DATA-40）；production target 在 P2 加入。
# legacy-tools 只在 compose 的 legacy-import profile 搭配 postgres:17 使用，P5 依 R-DEP-43 的期限刪除。
# 不在任何 layer 寫入 token 或其他秘密：RIFTVERSUS_DATA_TOKEN 只在執行當下以 -e 注入。

FROM node:24.12.0-bookworm-slim AS legacy-tools

ARG PNPM_VERSION=10.28.0

# postgresql-client-17（pg_dump／pg_restore）來自 PGDG；bookworm 內建只有 15
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL --retry 5 --retry-all-errors -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-17 \
  && apt-get purge -y curl \
  && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/* \
  && pg_restore --version | grep -q ' 17\.'

RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate

WORKDIR /app

# 先只複製 manifest，讓依賴安裝的 layer 可以快取
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/data/package.json apps/data/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/sync/package.json packages/sync/package.json
RUN pnpm install --frozen-lockfile --filter "@riftversus/data..." --filter "riftversus"

# 只複製建置與執行需要的 tsconfig 與 src：workspace 目錄內的其他本機檔案（可能含秘密）不進 image
COPY packages/contracts/tsconfig.json packages/contracts/tsconfig.json
COPY packages/contracts/src packages/contracts/src
COPY packages/database/tsconfig.json packages/database/tsconfig.json
COPY packages/database/src packages/database/src
COPY packages/domain/tsconfig.json packages/domain/tsconfig.json
COPY packages/domain/src packages/domain/src
COPY packages/sync/tsconfig.json packages/sync/tsconfig.json
COPY packages/sync/src packages/sync/src
COPY apps/data/tsconfig.json apps/data/tsconfig.json
# src 內的 legacy/object-allowlist.json 於執行期讀取
COPY apps/data/src apps/data/src
RUN pnpm exec tsc -b apps/data

# 執行期以 dist 相對位置解析的輸入：pinned reviewed snapshot 與 synthetic archival fixture
COPY data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json
COPY data/fixtures/archival-gen4-synthetic data/fixtures/archival-gen4-synthetic

# 規格 §6 的指令名稱；與 repo 內的 node apps/data/dist/legacy/cli.js 是同一個入口
RUN printf '#!/bin/sh\nexec node --disable-warning=ExperimentalWarning /app/apps/data/dist/legacy/cli.js "$@"\n' > /usr/local/bin/riftversus-legacy \
  && chmod 0755 /usr/local/bin/riftversus-legacy

# 不掛 volume 時 /work 也要可寫；classic builder 的 WORKDIR 不隨 USER 設定擁有者，因此明確建立
RUN install -d -o node -g node /work

ENV NODE_ENV=production
USER node
WORKDIR /work
CMD ["riftversus-legacy", "--help"]
