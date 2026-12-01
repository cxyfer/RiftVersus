# SQLite / HTTPVFS Development

The migration branch uses the same SQL.js-HTTPVFS runtime in all Vite modes.
There is no automatic mock, JSON-facts or HTTP API fallback. Node 24 is required
for the build-time SQLite exporter; browsers use the bundled WASM engine.

## Synthetic Browser Verification

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:e2e
```

Playwright builds production assets with `/RiftVersus/`, creates an explicitly
synthetic SQLite database, and starts an isolated Range-capable preview server.
It verifies actual worker/WASM requests, HTTP 206, comparison/search, PNG/ZIP and
mobile layout. This is not a production-data or live Pages acceptance result.

## Retained Data Build

Use a restored staging PostgreSQL database and filesystem object store, not a
live production database for migration experiments. See `checkpoints.md` for
verified checkpoint restoration. Set `DATABASE_URL` and `OBJECT_STORE_DIR` to
that staging state before running:

```sh
pnpm build
VITE_BASE_PATH=/RiftVersus/ pnpm --filter @riftversus/web build
PUBLIC_BASE_PATH=/RiftVersus/ pnpm data snapshot export apps/web/dist
pnpm data snapshot verify apps/web/dist
PUBLIC_SNAPSHOT_DIR=apps/web/dist pnpm data acceptance
VITE_BASE_PATH=/RiftVersus/ pnpm --filter @riftversus/web exec vite preview --host 127.0.0.1 --port 4188 --strictPort
```

Build frontend assets before exporting data: Vite clears its output directory.
Do not run the synthetic fixture generator over a retained-data build.
The public output contains only website assets, hashed presentation files, a
small manifest and `data/<sha256>/database.sqlite`. Keep raw objects and private
PostgreSQL dumps outside this directory.

Measure actual database response bytes and capture cold desktop/mobile evidence:

```sh
node scripts/measure-static-sqlite.mjs http://127.0.0.1:4188/RiftVersus/
```

The script counts every ranged response (including repeated ranges), separately
counts bodyless HEAD requests, and fails on full database GETs or page errors.
It records a single-run startup observation, not a performance percentile.

For repeatable latency measurements, use a loopback preview with the controlled
profile (150 ms per response and a shared 10 Mbit/s body limit for all assets,
including Worker XHR). Each repetition creates a cold browser context:

```sh
node scripts/measure-static-sqlite.mjs http://127.0.0.1:4188/RiftVersus/ /tmp/riftversus-perf --profile=controlled --runs=10
node --test scripts/static-network-profile.test.mjs
```

Controlled timing runs omit screenshots. The existing ordinary measurement
still captures desktop/mobile screenshots. Raw Range headers, bytes, snapshot
identity, request size and each ready time are saved in measurement.json.
Performance enforcement additionally requires --enforce-performance and at least
ten controlled repetitions; it checks 30 Range GETs, 1 MiB reads and a ten-second
median for the default comparison.
For diagnostic broad queries, --summary-timeout-ms=300000 permits a longer
observation (maximum five minutes); it does not change the performance budgets.

New exports use 16 KiB requests with unchanged 4 KiB SQLite pages. The reader
accepts only 4/16/32/64 KiB request units, preserving archived 4 KiB manifests.
Identity, team candidate and game-series indexes cover their queried columns;
the game_players primary key already covers game/side/player membership, so its
identical secondary index is removed from new exports. No query requires a new
index name, and old database layouts remain queryable.

Comparisons use resolved UUIDs/eras and normalized filters as cache keys within
one pinned API session. UUID URL canonicalization, focus/reconnect and repeated
Apply reuse the comparison; replacing the API session resets its QueryClient.

## Failure And Version Boundaries

- The first database request probes `bytes=0-99`. A full HTTP 200 response,
  incorrect Content-Range, compression, SQLite header or page size fails closed.
- Successful sessions pin one immutable database and snapshot-bound cursors.
  Offline publication verifies the entire SHA; the browser does not fetch the
  whole database merely to compute its checksum.
- Manifest/preflight failures can retry before Worker creation. Upstream hides
  the native Worker termination handle. Once Worker initialization fails, the
  client retains the failure and closes the database where available; reloading
  the page releases the Worker. Repeated retries do not create more Workers.
- The per-page HTTPVFS read budget is 128 MiB. The pinned upstream implementation
  has no cache eviction. A long-running tab can require a reload.
- `pnpm acceptance:archival` remains the separate pinned historical checkpoint
  gate and reads a SQLite canonical file, not PostgreSQL. Without arguments it
  checks the committed synthetic fixture (`input.kind: "synthetic"`); a passing
  synthetic run is not archival evidence for the real gen-4 checkpoint. That
  evidence requires `--canonical` and `--objects` on the converted checkpoint
  with `LEAGUEPEDIA_ENDPOINT` set (`input.kind: "gen-4"`). A passing current
  SQLite acceptance does not claim that archival gate passed against a
  different dataset generation.
- Local HTTP 206 tests do not prove deployed Pages behavior. Actual GitHub-only
  cold restore, Pages Range requests and rollback remain cutover gates.

## SQLite canonical 的開發與測試

以上各節描述瀏覽器使用的公開 SQLite。本節以下是伺服端的 SQLite canonical，目前與 PostgreSQL 並存；
生產發布（`publish.yml`、Pages）仍走 PostgreSQL。

- 程式位置：`packages/database/src/sqlite/`，唯一入口是 `@riftversus/database/sqlite`。
- 寫入只經 repository 介面，使用者是測試、legacy 匯入器與 synthetic fixture 載入器。`sync`、`backfill`、
  `media` 與 `freshness` 仍只走 PostgreSQL。
- Node 版本以 `.node-version` 為準。canonical SQLite 的測試只在相同小版本執行，其他版本整組顯示 skipped，不能當作通過。

### 測試

不需要 PostgreSQL：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @riftversus/database test
pnpm --filter @riftversus/data test
pnpm --filter @riftversus/database test test/sqlite-schema.test.ts
```

最後一行是單檔執行，檔名前不加 `--`。這兩個套件的測試要用套件的 `test` 腳本執行，從根目錄直接指定
`packages/…` 路徑收不到。

- SQLite 測試命名為 `*.test.ts`，每個測試使用獨立的暫存 DB 檔，不讀 PostgreSQL 連線變數，也不匯入 `pg`。
- 需要 PostgreSQL 的測試命名為 `*.integration.test.ts`（`test/test-naming.test.ts` 檢查）。
- PostgreSQL 路徑凍結的 golden 輸出與更新規則見 `packages/database/test/golden/README.md`。
- CI（`ci.yml`）分三個 job：`verify`（既有發布路徑，含 PostgreSQL）、`sqlite`（沒有任何 PostgreSQL 服務）、
  `legacy`（匯入與 parity，P5 移除）。

### `CANONICAL_SQLITE_PATH`

只有 `snapshot export` 與 `acceptance` 讀取它，並且與 `DATABASE_URL` 恰好擇一，兩個都設定時直接失敗。檔案必須
已存在，一律唯讀開啟。以下 `<imported>` 是 `import-postgres` 的輸出目錄（見下方 legacy 章節）：

```sh
pnpm build
env -u DATABASE_URL CANONICAL_SQLITE_PATH=<imported>/canonical.sqlite OBJECT_STORE_DIR=<imported>/objects \
  PUBLIC_BASE_PATH=/RiftVersus/ pnpm data snapshot export <export-dir>
pnpm data snapshot verify <export-dir>
env -u DATABASE_URL CANONICAL_SQLITE_PATH=<imported>/canonical.sqlite OBJECT_STORE_DIR=<imported>/objects \
  PUBLIC_SNAPSHOT_DIR=<export-dir> LEAGUEPEDIA_ENDPOINT=https://lol.fandom.com/api.php pnpm data acceptance
```

- 路徑用絕對路徑，或相對於 repo 根目錄的路徑。
- `acceptance` 預設使用 `data/acceptance/` 的 pinned reviewed 檔；其他資料集以 `REVIEWED_ACCEPTANCE_PATH` 指定。
- 這個名稱只供開發、測試與 legacy 工具使用，不列入 `.env.example`；正式環境變數在 P2 定案。

## `acceptance:archival`

固定歷史 checkpoint 的驗收。只讀 SQLite canonical 檔與物件目錄，不需要 PostgreSQL；不再接受舊的位置參數
（reviewed 檔路徑），也不讀 `DATABASE_URL` 與 `OBJECT_STORE_DIR`。只有 `status` 為 `ready` 時 exit code 為 0，輸出的
`input.kind` 標明判定依據。

| 模式 | 指令 | 輸入 | 可否作為真實 checkpoint 的證據 |
| --- | --- | --- | --- |
| synthetic | `pnpm acceptance:archival` | repo 內的 `data/fixtures/archival-gen4-synthetic/`；不需要任何 secret 與環境變數 | 否 |
| gen-4 | `node apps/data/dist/acceptance-cli.js --canonical <file> --objects <dir>` | 轉換後的 gen-4 checkpoint | 是 |

gen-4 模式：

- 先 `pnpm build`（legacy image 內已建置完成）。
- 必須設定 `LEAGUEPEDIA_ENDPOINT`。`LEAGUEPEDIA_MAX_BYTES` 可省略。
- `--snapshot <file>` 可省略，預設是 pinned 的 `data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json`。
- `--canonical` 必須是單一檔案；旁邊有 `-wal` 時拒絕。
- 取得與轉換 checkpoint 的步驟見下一節。

fixture 由 `pnpm build && node scripts/build-archival-fixture.mjs` 產生，不要手改。

## Legacy 匯入與 parity

`riftversus-legacy` 把 PostgreSQL checkpoint 轉成 SQLite canonical 並比對兩條路徑，封裝在 `Dockerfile` 的
`legacy-tools` target 與 compose 的 `legacy-import` profile。完整參數見 `riftversus-legacy --help`
（`apps/data/src/legacy/cli.ts`）。同源後繼判定 `successor-check` 見
[SQLite successor rules](sqlite-successor-rules.md)。

### 準備

在 repo 根目錄執行：

```sh
cp -n .env.example .env   # 填入 POSTGRES_USER、POSTGRES_PASSWORD、POSTGRES_DB
mkdir -p data/local/legacy
docker compose --profile legacy-import build riftversus-legacy-tools
export DATA_REPOSITORY=OWNER/PRIVATE_DATA_REPO
read -rsp 'RIFTVERSUS_DATA_TOKEN: ' RIFTVERSUS_DATA_TOKEN && export RIFTVERSUS_DATA_TOKEN
```

- token 只存在目前的 shell，以 `run -e RIFTVERSUS_DATA_TOKEN` 注入需要它的那一次執行。不要寫入 `.env`、
  指令參數或 image；用完執行 `unset RIFTVERSUS_DATA_TOKEN`。
- `/work` 對應 `data/local/legacy/`（`LEGACY_WORK_DIR` 可改），內容含私有資料，不得提交或上傳。容器以 uid 1000
  執行；主機使用者不是 1000 時，每個 `run` 加上 `--user "$(id -u):$(id -g)"`。
- 每次匯入需要空的 PostgreSQL 17 staging DB，且 `--out` 目錄不得已存在。下列流程各用一個
  `COMPOSE_PROJECT_NAME`，取得新的 volume，不碰既有的保留資料。重跑時換新的 project name 與 `--out`。
- DB 密碼會直接嵌入連線字串，避免使用需要 URL 編碼的字元。主機的 5432 已被占用時設定 `POSTGRES_PORT`。

### gen-4 archival 驗收

2026-12-01 查證：45 份 published checkpoint 沒有任何一份是可取得的來源（見
[ADR-0002](aegis/adr/ADR-0002-docker-sqlite-self-hosted-deployment.md#p1-交給後續-phase-的重新驗證) 的重新驗證小節）。
以下指令僅在取得來源時適用。

```sh
export COMPOSE_PROJECT_NAME=riftversus-legacy-gen4
docker compose --profile legacy-import run --rm -e RIFTVERSUS_DATA_TOKEN riftversus-legacy-tools \
  riftversus-legacy fetch-checkpoint --id <gen-4 checkpoint tag> --out /work/gen4
docker compose --profile legacy-import run --rm -e RIFTVERSUS_DATA_TOKEN riftversus-legacy-tools \
  riftversus-legacy import-postgres --source checkpoint --input /work/gen4 --out /work/gen4-imported --gen-4
docker compose --profile legacy-import run --rm --no-deps \
  -e LEAGUEPEDIA_ENDPOINT=https://lol.fandom.com/api.php riftversus-legacy-tools \
  node /app/apps/data/dist/acceptance-cli.js \
  --canonical /work/gen4-imported/canonical.sqlite --objects /work/gen4-imported/objects
docker compose --profile legacy-import stop postgres
```

- `--gen-4` 要求轉換結果的最新 dataset version 等於 pinned reviewed 檔的 `datasetVersion`，不符時匯入失敗。
- `import-postgres` 只在輸入缺少審閱媒體時讀取 token，向私有 media Release 補取。
- 留存證據：checkpoint ID、`input.canonicalSha256`、完整驗收輸出（`input.kind` 必須為 `gen-4`），以及物件清單：

  ```sh
  (cd data/local/legacy/gen4-imported/objects && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum)
  ```

- `gen4-imported/` 存到維運者控制的私有位置並記錄路徑與 checksum，之後可直接重跑第三個指令。

### 最新 checkpoint parity

Pages 對照需要由同一份 checkpoint 建置的 site。`<site tag>` 取現行 Pages `site-manifest.json` 的 `siteId`；
同一檔案的 `checkpointId` 必須等於 `fetch-checkpoint` 回報的 `checkpointId`。

```sh
export COMPOSE_PROJECT_NAME=riftversus-legacy-latest
docker compose --profile legacy-import run --rm -e RIFTVERSUS_DATA_TOKEN riftversus-legacy-tools \
  riftversus-legacy fetch-checkpoint --out /work/latest
docker compose --profile legacy-import run --rm --no-deps -e RIFTVERSUS_DATA_TOKEN riftversus-legacy-tools \
  riftversus-legacy site-download --id <site tag> --out /work/pages-site
docker compose --profile legacy-import run --rm -e RIFTVERSUS_DATA_TOKEN riftversus-legacy-tools \
  riftversus-legacy import-postgres --source checkpoint --input /work/latest --out /work/latest-imported
docker compose --profile legacy-import run --rm \
  -e LEAGUEPEDIA_ENDPOINT=https://lol.fandom.com/api.php riftversus-legacy-tools \
  riftversus-legacy parity --source checkpoint --imported /work/latest-imported \
  --pages-manifest /work/pages-site/site/site-manifest.json --report /work/parity-report.json
docker compose --profile legacy-import stop postgres
unset RIFTVERSUS_DATA_TOKEN
```

- `parity` 必須使用匯入時的同一個 staging DB（相同的 `COMPOSE_PROJECT_NAME`），期間不得寫入它。
- `parity` 只判定匯入產出的單一主檔：`canonical.sqlite` 必須是一般檔案、沒有 `-wal`／`-shm`／`-journal`、
  journal mode 不是 WAL，且 sha256 等於 `import-report.json` 的 `sqlite.sha256`；結束時再核對一次。任一項不符就
  直接失敗、不寫報告。匯入後不要用可寫入的指令開啟這個檔案；需要試寫時先複製到別處。
- `--report` 不覆寫既有檔案。只有匯入成功、parity 全部通過時 exit code 為 0。
- 不指定 `--reviewed` 時使用 pinned reviewed 檔。parity 不執行 `acceptance:archival`。
- 對帳發現孤兒物件時，經確認後以 `{ key, checksum, reason }` 加入
  `apps/data/src/legacy/object-allowlist.json`（提交審閱）並重建 image，再重跑。
- 已驗證的本機來源：以 `data checkpoint pack` 打包後，兩個指令改用 `--source local`，`parity` 省略
  `--pages-manifest`（比對 legacy 路徑對同一份 DB 的匯出）。
- 封存 site 的離線重新驗證：`riftversus-legacy site-download --verify /work/pages-site`。

### 不需要 token 的演練

```sh
CHECKPOINT_TEST_SOURCE_DATABASE_URL=… CHECKPOINT_TEST_TARGET_DATABASE_URL=… pnpm test:legacy
```

需要兩個 PostgreSQL 17 DB 與 PostgreSQL 17 的 `pg_dump`、`pg_restore`（在 `PATH` 中）。**測試會刪除這兩個 DB 內的
所有 schema，只能指向拋棄式 DB。** CI 的 `legacy` job 執行同一組測試，parity 報告輸出在 job log。
