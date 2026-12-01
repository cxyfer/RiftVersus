# P1 實作計畫：SQLite canonical（與 PG 並存）

日期：2026-11-29
狀態：計畫（proposed），已依第 0 輪審查與第 1、2 次重審修訂。本文件只規劃 P1，不修改程式碼；P1 的實作另開 phase 分支執行。

- **目標**：完成 [重構規格](../specs/2026-11-22-docker-sqlite-ui-refactor.md) §11 的 P1：SQLite 成為可用的 canonical 實作，與 PG 實作並存；生產路徑（`publish.yml`、Pages、PG）完全不變。
- **權威來源**：已合併的[重構規格](../specs/2026-11-22-docker-sqlite-ui-refactor.md)（含 `08c2f88` 之後合併的修訂）是唯一的需求來源。本計畫只引用規格的需求編號，不改寫需求；若執行中發現規格缺陷，另開規格 PR，不在本計畫內就地修正。
- **相容邊界**：P1 不改變任何生產行為。每個 commit 都必須讓現有的 `pnpm test`、PG integration 與 static E2E（`pnpm test:e2e`）照常通過（§9.1「舊發布路徑回歸」）。證據的取得方式見 §0.2。
- **技術基礎**：Node 24.12（內建 SQLite 3.50.4）、Kysely 0.29.3、PG 17（僅作為 oracle 與 legacy 工具）、Vitest 4、pnpm workspace。
- **行號**：本文件引用的原始碼行號以 `08c2f88` 為準。標為「（新增）」的檔案目前不存在，由該任務建立。

## 0. 交付方式與範圍

- **一個 phase、一個 PR**：依 §11「每個 phase 是一個獨立的 PR」，P1 以單一分支 `feat/p1-sqlite-canonical` 與單一 PR 交付。下列各任務是該分支上可獨立驗證的 commit（或 commit 群）。任務依 §1 的依賴順序執行；每個任務的驗收只依賴它列出的依賴任務，完成時必須通過自身驗收與上述回歸檢查，才能開始下一個依賴它的任務。
- **P1 範圍內**：§11 P1 列出的五項（驅動與 baseline migration、§7.3 寫入保證；SQLite repositories、gate 與拒絕測試；golden oracle 與 archival acceptance 移植；legacy 工具 image 與 parity；ADR-0002），以及規格明文指派給 P1 的 R-DATA-46 輸入清單（任務 10）。
- **P1 範圍外**：
  - `apps/server`、API、release／lineage／state 機制（P2）；worker、`schedule tick`、writer lock 的 `flock`、備份集、attempt（P3）；前端（P4）；cutover 與退場（P5）。
  - §14 的 HTTP 框架、排程函式庫、base path 實作，以及 `state.json`／commit log／attempt manifest 的 JSON schema，延到 P2／P3 決定。
  - §14「是否把 schema 升到 v4」延到 P2（單局明細與 breakdown 查詢）決定，並遵守 R-DEP-42。P1 不改 `@riftversus/domain` 的 schema v3。
  - SQLite 的 CLI 寫入入口（`sync`、`backfill`、`media` 寫入 SQLite）屬於 P3 的 `run`。P1 的 SQLite 寫入只經 repository 介面，由測試、匯入器與 synthetic fixture 載入器使用；這些 CLI 指令在 P1 仍只走 PG。
  - 唯讀的 `freshness`（`sync-health.ts:20-23` 以 PG 讀 `getSyncStatus`）在 P1 仍只走 PG；SQLite 路徑由 P3 承接（R-OPS-04 的 freshness 通知與 worker healthcheck，§0.1）。`sync-map-check`（`checkLeaguepediaMappings(config)`）不讀 canonical DB，P1 不變，只是沿用 `loadSyncConfig` 而需要 `DATABASE_URL`。
- **CI 現況**：GitHub Actions 目前因帳單問題無法執行。每個任務都列出本機等價指令；任務 12 仍會更新 `ci.yml`，待 Actions 恢復後生效。

### 0.1 跨 phase 邊界的處理

規格把下列工作放在 P1，但它們依賴之後的 phase 才出現的元件。P1 交付可驗證的部分，並在指定的 phase 重新驗證：

| 需求 | P1 交付 | 依賴（之後的 phase） | 重新驗證 |
| --- | --- | --- | --- |
| R-DATA-42「acceptance 移植」要求以 production image 在沒有 PG 的環境跑正例 | 在沒有 PG 的 Node 環境跑正例與三種拒絕測試（任務 7） | production image（P2） | P2 的容器 E2E 任務以 production image 重跑同一組測試 |
| R-DATA-42「乾淨 volume 驗收」 | 在新建的空目錄中，只以匯入產出（SQLite 檔與 `objects/`）跑 current snapshot（含來源與歷史結果）、媒體與 credits 驗收（任務 9 步驟 4 第 6 項） | named volume 與 production image（P2） | P2 的容器 E2E 任務在乾淨的 named volume 上以 production image 重跑同一組驗收 |
| R-DATA-43 要求把真實 gen-4 的轉換結果存入私有備份集（僅在有可取得的來源時） | 有來源：經 `finalizeSingleFile` 後的轉換結果、`objects/`、sha256 清單、pinned 檔 checksum、commit 與重跑指令，存在維運者控制的私有位置（不進 repo、不進公開 artifact），並記錄路徑與 checksum（任務 8b）。沒有來源：只交付查證紀錄，沒有檔案可交接 | 備份集（P3，§7.7）；cutover（P5） | 有檔案時，P3 第一次 `backup create` 前整組納入私有備份集並驗證 checksum。P5 進入第 5a 步前依 R-DATA-43 處理：有來源就驗收，沒有就重新查證，不沿用 P1 紀錄 |
| R-DATA-41 寫入 SQLite lineage `lseq=1` | 匯入產出一個獨立、經 `integrity_check`／`foreign_key_check` 的單一 SQLite 檔與 `objects/` 目錄（任務 9） | lineage 與 `state.json`（P2）；`putImmutable` 的 fsync（P3，R-ARCH-03） | P2 以該檔案建立 `db/lineage/1.sqlite`；P3 補齊 fsync 後重跑匯入演練 |
| R-DEP-24「提交前切回單一檔案」 | `finalizeSingleFile(db)` helper 與測試（任務 3），匯入結束時使用（任務 9） | lineage 提交（P2） | P2 的提交流程改用同一個 helper，並以提交測試驗證 |
| R-DEP-20 writer lock 取代 `withSyncAdvisoryLock`（含 §7.2 advisory lock 列的「併發測試」） | SQLite 路徑的鎖由呼叫端注入（§5.3 `packages/sync`），P1 以行程內鎖實作並測試（任務 6） | `/data/locks/writer.lock` 的 `flock`（P3） | P3 的鎖與排程測試（§9.1「鎖與排程」） |
| R-DATA-16／R-DATA-52 第 3 步：還原時合併 reservation | 配置器 `ensurePublicIds` 與雙向唯一檢查函式（任務 5） | 備份還原（P3） | P3 的還原測試沿用同一個檢查函式 |
| R-DEP-12 環境變數 | `CANONICAL_SQLITE_PATH` 只是 P1 開發、測試與 legacy 工具用的名稱，不寫入 `.env.example` 的正式區（任務 6） | 正式設定與 `DATA_DIR`（P2） | P2 定案正式變數時取代或移除這個名稱 |
| R-DATA-46 第 1 步 | 兩份清單、`successor-check` 工具與其輸出的輸入綁定資訊（任務 10） | cutover（P5） | P5 執行實際比對、核准與綁定檢查（§4 D11） |
| R-DEP-43 `site-download` 與封存驗證 | legacy 工具 image 提供 `site-download` 與封存 site 驗證（任務 9），目前直接包裝 `apps/data` 的 `site-commands` 等模組 | `gh-pages` 分支的復原演練（P5 之前）；§10 在 P5 從 `apps/data` 刪除這些模組 | P5 之前以該能力演練一次完整復原流程；P5 依 §10 刪除時，`site-download` 與封存驗證實際用到的模組必須先移入 `apps/data/src/legacy/`（或由 legacy image 鎖定的 revision 保留），並重跑任務 9 的 `site-download` 測試，保留到 R-DEP-43 的期限屆滿 |
| `apps/data` 的 freshness（§5.3） | P1 仍只走 PG（§0「P1 範圍外」）；任務 6 只把 `sync-health.ts` 改為接收介面，PG 輸出不變 | worker healthcheck 與 R-OPS-04 通知（P3） | P3 以 SQLite 實作跑 freshness 的健康與不健康案例 |

### 0.2 測試掛載與證據規則（所有任務共用）

**現況（`main`）**：

- `packages/database/package.json` 只有 `test:integration`，沒有 `test`；根 `package.json` 的 `test:workspace` 也不含 `@riftversus/database`。因此 `pnpm test` 不會執行任何 `packages/database/test/*.test.ts`。
- `vitest.unit.config.ts` 只收 `test/**/*.test.ts`，路徑以執行目錄為基準。只有套件的 `test` 腳本（`--config ../../vitest.unit.config.ts`）才會收到該套件的測試與 alias；從根目錄以 `pnpm vitest run packages/...` 執行會收不到。
- `vitest.integration.config.ts` 只收 `*.integration.test.ts`（根、`apps/*/test/**`、`packages/*/test/**`），沒有 `resolve.alias`：裸 `@riftversus/*` 匯入解析到 `dist`，須先 `pnpm build`（與 `ci.yml` 順序相同）。
- `ci.yml` 在 job 層設定 `TEST_DATABASE_URL`，`pnpm test` 也讀得到。命名錯誤、依賴 PG 的 `*.test.ts` 會在 CI 通過，在本機被 `describe.skip` 靜默略過。
- `pnpm <script> -- <args>` 會把 `--` 原樣傳給 vitest，檔案過濾因此失效；單檔執行不加 `--`。

**命名規則**：

1. 需要 PG（`TEST_DATABASE_URL`、`CHECKPOINT_TEST_*`、`pg`、`createDb`）的測試一律命名為 `*.integration.test.ts`，沿用 `describeWithDatabase = databaseUrl ? describe : describe.skip` 的模式，由 `vitest.integration.config.ts` 收錄並序列化執行。
2. 例外：`apps/data/test/legacy-*.integration.test.ts` 由任務 9 新增的 `vitest.legacy.config.ts` 收錄，integration config 排除它們。缺少 env 時直接拋錯，不 `describe.skip`。
3. 不需要 PG 的 SQLite 測試一律命名為 `*.test.ts`，每個測試使用獨立的暫存 DB 檔（§9.1），由套件 `test` 腳本收錄；不得讀取 `TEST_DATABASE_URL`／`DATABASE_URL`／`CHECKPOINT_TEST_*`，不得匯入 `pg`。
4. 測試輔助檔（fixture、序列化器、對照表）不得以 `.test.ts` 或 `.integration.ts` 結尾。
5. `packages/database/test/` 內的測試以相對路徑直接匯入所需模組（例如 `../src/sqlite/db.js`、`authorize.js`、`write-transaction.js`），不經 `../src/sqlite/index.js`；任務 6 之後 `index.ts` 會 re-export repositories，DB 層測試（任務 3、4a、4b）因此不會間接載入 repository 模組。`apps/data` 的 unit 測試經 alias 匯入 `@riftversus/database/sqlite`（任務 3）。

**證據指令**（各任務的「本機驗證」引用這些名稱）：

- **unit 證據**：`rtk proxy env -u TEST_DATABASE_URL -u DATABASE_URL -u CHECKPOINT_TEST_SOURCE_DATABASE_URL -u CHECKPOINT_TEST_TARGET_DATABASE_URL pnpm test`。輸出中須看得到 `@riftversus/database` 的測試檔與通過數。
- **單檔 unit**：套件內為 `rtk proxy pnpm --filter <pkg> test test/<file>`；根 `test/` 為 `rtk proxy pnpm exec vitest run --config vitest.unit.config.ts test/<file>`。
- **PG integration 證據**：
  1. 啟動本機 `postgres:17`，建立 `riftversus_test`、`riftversus_checkpoint_source`、`riftversus_checkpoint_target`。
  2. `rtk proxy pnpm build`。
  3. `TEST_DATABASE_URL=… CHECKPOINT_TEST_SOURCE_DATABASE_URL=… CHECKPOINT_TEST_TARGET_DATABASE_URL=… rtk proxy pnpm exec vitest run --config vitest.integration.config.ts [檔案]`（與 `ci.yml` 相同，不加 `--passWithNoTests`）。
  - 本計畫新增的每個 `*.integration.test.ts` 都必須是 passed、skipped 為 0。未設定 `TEST_DATABASE_URL` 時的 `pnpm test:integration` 全為 `describe.skip`，不算證據。
- **legacy 證據**：`CHECKPOINT_TEST_SOURCE_DATABASE_URL=… CHECKPOINT_TEST_TARGET_DATABASE_URL=… rtk proxy pnpm test:legacy`（任務 9 新增）。

### 0.3 拒絕測試對照規則（任務 4b、5、6 共用）

R-DATA-14 第一句要求移植「PG integration suite 中所有『非法寫入必須被拒絕』的測試」。

- **盤點範圍**：`08c2f88` 既有的 12 個 PG integration 檔，以固定清單登記在對照表模組中，不以 glob 掃描：
  - `packages/database/test/` 的 `comparison`、`historical-formats`、`media-era`、`migrations`、`presentation`、`public-ids`、`query-plan`、`snapshot`、`sync-publication`、`sync-status`（皆為 `*.integration.test.ts`）；
  - `apps/data/test/` 的 `postgres-checkpoint`、`sync-service`（皆為 `*.integration.test.ts`）。
  - P1 新增的 integration 測試不在對照範圍內：任務 2 的 `golden.integration.test.ts`、`golden-acceptance.integration.test.ts`，任務 3 的 `sqlite-schema-equivalence.integration.test.ts`（它的 PG 拒絕斷言是 oracle 驗證，不是被移植的對象），以及任務 9 的 `legacy-*.integration.test.ts`。
  - 案例單位：每個 `rejects`、`toThrow`、downgrade `error` 斷言，以及 fail-closed 的讀取斷言（回傳 `null` 或不呈現），都列為一個案例。初始內容見附錄 A。
- **對照表**：`packages/database/test/sqlite-rejection-map.ts`（新增，任務 4b 建立）。每列欄位：
  - `id`、`pgFile`、`pgTest`（`it` 標題）、`assertions`（該標題內 `.rejects.` 與 `toThrow(` 的出現次數，與列數無關）；
  - `task`（`4b`／`5`／`6`／`n/a`）、`sqliteFile`、`sqliteTest`；
  - `disposition`（`ported`／`replaced`／`not-applicable`／`pending`）、`reason`；
  - `replacedBy`：只用於 `replaced`，為 `{ sqliteFile, sqliteTest }` 的陣列，可以多筆。SQLite 案例沒有 `id`，一律以檔案加 `it` 標題指出。
- **分層**：
  - **DB 層（任務 4b）**：直接以 `insertInto`／`updateTable`／`deleteFrom` 寫入，被 CHECK、UNIQUE、FK、trigger，或 `authorizeFactMutation` 加 `BEFORE UPDATE` trigger 拒絕的案例。前置資料一律以 `sqlite-seed.ts`（任務 4a）直接 INSERT，不呼叫 SQLite repository 函式。
  - **repository 層（任務 5／6）**：由 repository 函式（`ensurePublicIds`、`recordSourceObject`、`publishDataset`、`compareHeadToHead` 等）主動 `throw` 或回傳 fail-closed 結果的案例。
  - **不適用**：PG migration 的 downgrade 拒絕（SQLite 只有 `001_baseline`，R-DATA-01）、PG 專屬機制，以及不涉及 DB 的純函式。每列都要寫明理由。
- **disposition 規則**：
  - `replaced` 必須寫明理由，並以 `replacedBy` 列出取代它的 SQLite 案例。
  - `not-applicable` 沒有取代案例時，寫明由哪個 phase 處理。
  - `pending` 只允許出現在 `task` 為 `5` 或 `6` 的列，任務 6 完成時清除（見任務 6 驗收）。
- **守門測試** `test/sqlite-rejection-map.test.ts`（新增，根 unit suite，不需要 PG）：
  1. 解析固定清單中 12 個 PG 檔的每個 `it`／`it.each` 標題，每個標題都必須在對照表中；沒有拒絕斷言的標題登記為 `assertions: 0`。清單中的檔案不存在時失敗。
  2. 每個標題內 `.rejects.` 與 `toThrow(` 的出現次數必須等於 `assertions`。新增或修改 PG 拒絕測試而沒有更新對照表時，測試失敗。
  3. 每個 `ported` 列的 `sqliteTest` 標題必須存在於 `sqliteFile`；每個 `replaced` 列的 `replacedBy` 至少一筆，且每筆的標題都存在於其檔案。
  4. 常數 `allowPending` 為 `true` 時，`pending` 只能出現在 `task` 為 `5`／`6` 的列；為 `false` 時不得有任何 `pending`。
- **斷言精確度**：SQLite 對應測試不得只寫 `.rejects.toThrow()`。
  - DB 層斷言 CHECK 約束名（`CHECK constraint failed: <name>`）或 trigger 的 `RAISE` 訊息；repository 層沿用 PG 的錯誤訊息 regex。
  - 拒絕後還要斷言目標列與 `dataset_versions` 不變，避免案例被 STRICT 型別錯誤之類的其他原因意外滿足。

## 1. 任務總覽與依賴

| # | 任務 | 依賴 | 對應需求 |
| --- | --- | --- | --- |
| 1 | 驅動 spike 與定案、鎖定 Node 小版本、測試掛載、ADR-0002 草稿 | — | R-DATA-03、§14 |
| 2 | 凍結 PG golden oracle | — | §9.1「差異 oracle」 |
| 3 | `sqlite/001_baseline`、連線設定與 schema 等價測試 | 1 | R-DATA-01、R-DATA-02、§7.2、R-DEP-24 |
| 4a | 事實修改授權機制 | 3 | R-DATA-10、R-DATA-13、R-DATA-14 |
| 4b | append-only、public ID、實體類型 trigger 與 DB 層拒絕對照 | 4a | R-DATA-11、R-DATA-12、R-DATA-14 |
| 5 | public ID reservation 與 `ensurePublicIds` | 3、4b | R-DATA-12、R-DATA-16 |
| 6 | SQLite repositories、gate、canonical 選擇與 repository 層拒絕對照 | 2、4b、5 | R-DATA-14、R-DATA-15、§7.2、§5.3、§9.1 |
| 7 | 移植 `current-snapshot-acceptance` | 2、6 | R-DATA-42「acceptance 移植」 |
| 8a | 移植 `acceptance:archival`（synthetic fixture） | 2、6 | R-DATA-43「PR CI」 |
| 9 | legacy 工具 image、匯入與 parity | 6、7、8a | R-DATA-40～42、R-DEP-43 |
| 8b | 真實 checkpoint 的維運證據 | 8a、9 | R-DATA-43「真實 gen-4 證據」、R-DATA-42 |
| 10 | R-DATA-46 的 P1 輸入清單 | 6、9 | R-DATA-46 第 1 步 |
| 11 | ADR-0002 定稿 | 1～10（含 4a、4b、8a、8b） | §4、§13 |
| 12 | CI 與文件 | 1～11 | D1、§9.1、§10 前置 |

- 任務 1 與 2 可以並行。
- ADR-0002 草稿檔由任務 1 建立（`Status: proposed`）。任務 3、6 的驗收只要求把紀錄追加到這個檔案，因此只依賴任務 1；任務 11 負責定稿。
- 任務 6 完成後，任務 7 與 8a 可以並行。
- 任務 9 必須等任務 7（乾淨目錄驗收使用 current-snapshot acceptance）與 8a（synthetic fixture 與 gen-4 模式的 archival 測試）。
- 任務 8b 與 10 必須等任務 9；兩者之間可以並行。

## 2. 任務

### 任務 1：驅動 spike 與定案、鎖定 Node 小版本、測試掛載、ADR-0002 草稿（R-DATA-03）

- **依賴**：無。
- **檔案**：
  - `packages/database/spike/`（spike 完成後刪除，結論留在 ADR-0002 與本任務的證據）
  - `packages/database/test/sqlite-driver.test.ts`（新增）
  - `package.json`（`engines`、`test:workspace`）、`.node-version`（新增）、`.github/workflows/ci.yml`（只改 `node-version`）
  - `packages/database/package.json`（`test` 腳本；依定案新增依賴，見步驟 3）、`pnpm-lock.yaml`、`pnpm-workspace.yaml`（只在定案為 `better-sqlite3` 時）、`test/scripts.test.ts`、`test/test-naming.test.ts`（新增）
  - `docs/aegis/adr/ADR-0002-docker-sqlite-self-hosted-deployment.md`（新增，草稿，`Status: proposed`；章節骨架沿用 ADR-0001，之後的任務往裡面追加，任務 11 定稿）、`docs/aegis/INDEX.md`（新增該 ADR 的一列）
- **步驟**：
  1. 以同一組最小 schema 與測試腳本，分別評估「`node:sqlite` 加自寫的 Kysely dialect」與「`better-sqlite3` 加 Kysely 官方 `SqliteDialect`」。
  2. 逐項驗證：
     - `BEGIN IMMEDIATE` 交易與巢狀交易的錯誤處理；
     - `9223372036854775807` sentinel 以 `BigInt` 讀寫不失真，且非 generation 欄位超過 `MAX_SAFE_INTEGER` 時能 fail closed（§7.2 `bigint` 列）；
     - `PRAGMA defer_foreign_keys=ON` 與 commit 前 `foreign_key_check`（R-DATA-02）；
     - `STRICT` 表、`CHECK (json_valid(col))`、`GLOB` 日期 CHECK；
     - `mode=ro`（`readOnly: true`）連線無法寫入；
     - `BEFORE UPDATE` trigger 內 `RAISE(ABORT)` 的錯誤能被 Kysely 正確拋出；
     - 連線本地 SQL 函式（`node:sqlite` `database.function()`／`better-sqlite3` `db.function()`）可以在 trigger 本體中呼叫；JS 端 throw 會中止整個 statement，Kysely 拋出的錯誤保留原訊息；
     - 可以查詢連線是否在交易中（`node:sqlite` `isTransaction`／`better-sqlite3` `inTransaction`），autocommit 下的 statement 執行期間回報 false；`INSERT OR ROLLBACK` 的衝突使 SQLite 自行結束交易後，立即回報 false（任務 4a 第 2 點的逐 statement 檢查依賴這一點）；`AsyncLocalStorage` 的 store 會帶到 Kysely 經連線 mutex 排隊後才呼叫的 driver 執行點，也會帶到 `setTimeout` 回呼（任務 4a 第 2 點的範圍 token 依賴這一點）；
     - 未註冊該函式的連線與 `readOnly` 連線，執行會觸發該 trigger 的寫入時得到 `no such function`（fail closed），SELECT 不受影響；未註冊函式時仍可 `CREATE TRIGGER`；
     - authorizer 能拒絕 `SQLITE_TRANSACTION` 與 `SQLITE_SAVEPOINT`，被拒後連線仍在交易中，wrapper 暫時放行時可以正常 COMMIT（任務 4a 第 2 點）。改用 `better-sqlite3` 時它沒有 authorizer，必須提供同等的獨占交易控制；做不到就停止並另開規格 PR；
     - `PRAGMA trusted_schema` 預設為 1，改為 OFF 時 trigger 內的函式呼叫被拒（`unsafe use`），而不是被略過；
     - 部分唯一索引（`WHERE state = 'active'`）在 STRICT 表上生效；
     - 以 synthetic fixture 量測 `searchEntities` 與 `compareHeadToHead` 等價查詢的延遲。
  3. 依結果定案。預設採用 `node:sqlite`；任一項無法滿足時改用 `better-sqlite3`（R-DATA-03）。兩者都無法滿足授權相關項目時，依任務 4a 定案第 8 點停止並另開規格 PR。依賴變更：
     - `node:sqlite`：`packages/database` 的 `devDependencies` 新增 `@types/node`，版本與 `apps/data`、`packages/sync` 相同（`24.10.0`）。
     - `better-sqlite3`：新增 `better-sqlite3` 與 `@types/better-sqlite3`；pnpm 10 預設不執行依賴的 install script，須在 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies` 列出 `better-sqlite3`，native build 才會執行。
     - 兩者都要同步提交 `pnpm-lock.yaml`。`publish.yml` 與 `ci.yml` 以 `pnpm install --frozen-lockfile` 安裝，舊發布路徑的 frozen install 必須照常通過。
  4. 鎖定 Node 小版本：`engines.node` 改為 `24.12.x`，新增 `.node-version`（`24.12.0`），`ci.yml` 的 `node-version` 改為 `24.12.0`。
     - `node:sqlite` 的 experimental 警告在測試中預期出現，不得被當成失敗，也不得隱藏其他警告。
     - **P1 期間不啟用 `engine-strict`**：不新增 `.npmrc`，也不在 `pnpm-workspace.yaml` 設定 `engineStrict`。原因是 `publish.yml`（`:65`、`:168`）仍以 `node-version: 24.x` 執行 `pnpm install --frozen-lockfile`，而 P1 不得修改它（本計畫 §3 第 2 項）。
     - 實測 pnpm 10.28.0 遇到根 `engines.node` 不符時只輸出 `WARN Unsupported engine`，exit 0；啟用 `engine-strict` 後 exit 1。runner 的 `24.x` 前進到 24.13 以上時，舊發布路徑只會出現這個警告，不視為失敗。`publish.yml` 的版本對齊留給移除舊路徑的 phase。
  5. **測試掛載（§0.2，併入本任務的第一個 commit）**：
     - `packages/database/package.json` 新增 `"test": "vitest run --config ../../vitest.unit.config.ts"`，與 `apps/data`、`packages/sync` 相同。不加 `--passWithNoTests`，所以同一個 commit 必須同時加入 `packages/database/test/sqlite-driver.test.ts` 的骨架（至少一個會執行的測試），否則 vitest 以「No test files found」失敗，`pnpm test` 隨之失敗。
     - 根 `package.json` 的 `test:workspace` 在 `@riftversus/domain` 之後加入 `pnpm --filter @riftversus/database test`。
     - `test/scripts.test.ts` 新增 `expect(manifest.scripts["test:workspace"]).toContain("@riftversus/database")`。
     - `test/test-naming.test.ts` 掃描 `packages/*/test/**` 與 `apps/*/test/**`：非 `*.integration.test.ts` 的 `*.test.ts` 若含 `from "pg"` 或讀取 `process.env.(TEST_DATABASE_URL|DATABASE_URL|CHECKPOINT_TEST_…)` 即失敗；存在以 `.integration.ts` 結尾、但不是 `.integration.test.ts` 的檔案即失敗。根 `test/` 不在掃描範圍（`test/github-ci.test.ts` 會合法地引用 `TEST_DATABASE_URL`）。
- **測試**：spike 腳本保留成 `sqlite-driver.test.ts`，涵蓋第 2 步的每一項，之後的任務沿用。
- **驗收**：
  - ADR-0002 草稿檔已建立，`docs/aegis/INDEX.md` 有對應的一列。
  - 第 2 步每一項都有通過或不通過的紀錄與量測數據；定案結果與理由已寫入 ADR-0002 草稿。
  - 依賴變更與 `pnpm-lock.yaml` 已提交；`rtk proxy pnpm install --frozen-lockfile` 通過。
  - unit 證據的輸出列出 `sqlite-driver.test.ts` 並通過；`test/test-naming.test.ts` 與 `test/scripts.test.ts` 通過。
  - `rtk proxy pnpm config get engine-strict` 不為 `true`；repo 內沒有 `.npmrc`，`pnpm-workspace.yaml` 沒有 `engineStrict`；`.github/workflows/publish.yml` 沒有 diff。
- **本機驗證**：`rtk proxy pnpm --filter @riftversus/database test test/sqlite-driver.test.ts`；unit 證據（§0.2）。

### 任務 2：凍結 PG golden oracle（§9.1）

- **依賴**：無。可與任務 1 並行。
- **目的**：在動到任何 SQLite repository 之前，先以 PG 路徑產生 golden 輸出並提交，作為之後 SQLite 路徑的比對基準。P5 之後仍可重跑。
- **檔案**（全部新增）：
  - `packages/database/test/golden/fixture.ts`：方言中立、PG 欄位形狀的列資料（純資料常數加一個依 FK 順序插入 PG 的載入器）。任務 6 以同一份資料經 `legacy-row-map` 載入 SQLite。
  - `packages/database/test/golden/leaguepedia-small.rows.json`：代表性 fixture 的列資料（產生方式見步驟 1）。
  - `packages/database/test/golden/objects/`：fixture 引用的 source 與 media 物件位元組與 `metadata.json`。
  - `packages/database/test/golden/serialize.ts`：正規化與序列化。
  - `packages/database/test/golden/cases.ts`：案例清單（輸入查詢、對應的 golden 檔名、宣告為無序的欄位）。
  - `packages/database/test/golden/golden.integration.test.ts`：需要 PG 的產生與重現性測試（repository 輸出）。
  - `packages/database/test/golden/*.json`：凍結的 repository 輸出。
  - `packages/database/test/golden/README.md`：產生方式、fixture 版本、無序欄位清單、更新規則，以及 `snapshot.integration.test.ts` 的案例對照。
  - `apps/data/test/golden/`：acceptance 判定的輸入與凍結輸出。輸入為 `current-reviewed.json`（供 `verifyCurrentSnapshot`）與 `archival-reviewed.json`（供 `verifyAcceptanceSnapshot`）；物件沿用 `packages/database/test/golden/objects/`。
  - `apps/data/test/golden-acceptance.integration.test.ts`：需要 PG 的 acceptance 判定產生與重現性測試。放在 `apps/data`，因為兩個驗收函式屬於 `apps/data`，`packages/database` 不得反向依賴 apps；它以相對路徑沿用 `fixture.ts` 與 `serialize.ts`。
  - `.gitattributes`：`packages/database/test/golden/**` 與 `apps/data/test/golden/**` 設為 `text eol=lf`（`objects/` 的二進位檔另設 `binary`）。
- **非決定性來源（必須在輸入端消除，不在輸出端遮蔽）**：
  - 時間：`publishDataset` 以 `new Date()` 寫入 `sync_runs.finished_at`（`sync.ts:166,174`），`getDatasetStatus` 輸出為 `lastSuccessfulSyncAt`（`dataset.ts:30`），出現在 projection 與 comparison 回應的 `dataset`。`sync_runs.started_at`、`source_objects.retrieved_at`、`dataset_versions.published_at` 是 PG `default now()`（`001_initial.ts:80,102,203`）；`dataset_versions` 是 append-only（migration 003），發布後不能再 UPDATE。
  - 識別值：`beginSyncRun`、`publishDataset` 與其內部步驟以 `randomUUID()` 產生 `sync_runs`、`dataset_versions`、`coverage_status`、`entity_aliases`、`override_applications`、`media_assets` 的 id（`sync.ts:25,167,170,437,443,469,492`）；`seed.ts:81-82` 的 alias id 也是隨機的。
  - 順序：`exportSnapshotFacts` 的 aliases 與 media 以 `id` 排序（`snapshot.ts:25-26`），id 隨機時陣列順序與選中的媒體列不固定，`snapshotId` 也隨之改變。
  - 範圍：`getSyncStatus` 只統計 `provider = 'leaguepedia'`（`sync-status.ts:13-18`）。
- **步驟**：
  1. **輸入**：
     - **synthetic**（`fixture.ts`）：沿用 `seed.ts` 的 `seedIds`，涵蓋現有 integration fixture 的情境（BO2、awarded score、歷史賽制、media era、public ID、缺席選手），把用到的每一列寫成常數：
       - 每個 UUID 都是固定值；
       - 每個時間欄位都明確給定 6 位小數的 UTC 值，含 `sync_runs.started_at`／`finished_at`、`dataset_versions.published_at`、`source_objects.retrieved_at`、`created_at`／`updated_at`；
       - `sync_runs`、`dataset_versions`、`coverage_status`、`entity_aliases`、`media_assets` 一律直接插入，不經 `beginSyncRun`／`publishDataset`；
       - 至少一個主體有兩個以上 alias，且 alias id 的字典序與插入順序不同；
       - 含 `provider = 'leaguepedia'` 的 sync／backfill 成功與失敗列，讓 `getSyncStatus` 的 golden 有非空值；
       - 一部分主體預先有 `entity_public_ids`／`team_era_public_ids`，一部分沒有。`ensurePublicIds(db)` 只接收 `db`，依 `id` 排序決定性配置（`public-ids.ts:5-26`）：PG 載入器插入固定的 `entities`／`team_eras` 與預先存在的 `*_public_ids` 列後呼叫一次；任務 6 的 SQLite golden 以同樣方式呼叫一次 SQLite 版。README 記錄配置前缺少 ID 的主體清單，供任務 6 的缺漏案例使用。
     - **代表性**（`leaguepedia-small.rows.json`）：一次性產生並提交。對全新 PG 執行 `pnpm data migrate`、兩次 `pnpm data sync --once --fixture leaguepedia-small`（`pnpm data` 即根 `package.json` 的 `node apps/data/dist/cli.js`；第二次為 unchanged replay，`data/fixtures/leaguepedia-small.json`），再以 `golden.integration.test.ts` 的擷取模式（`RIFTVERSUS_CAPTURE_DATABASE_URL`，新增）匯出 21 張表的列，物件位元組複製到 `golden/objects/`。之後一律從已提交的列資料載入，不重跑 sync，UUID 與時間因此固定。
     - `seed.ts` 不修改，既有測試不受影響。
  2. **案例**（`cases.ts`）：不以 mock `randomUUID` 或 fake timer 取代第 1 步，因為 PG 與 SQLite 實作呼叫它們的次數與順序不同。golden 案例只走讀取路徑：
     - `exportSnapshotFacts`（projection 的 schema 與 dataset identity）；
     - `compareHeadToHead`：team、region、player、exact team era 與混合比較；league、date、best-of 篩選；cursor 逐頁走訪，每頁的列與摘要都記錄；
     - `searchEntities`（含真名與歷史 team era）、`listAvailableFilters`、`getSyncStatus`、`getDatasetStatus`、public ID 輸出；
     - acceptance 判定（由 `golden-acceptance.integration.test.ts` 產生）：`verifyCurrentSnapshot`（以 `current-reviewed.json` 與該 fixture 的 PG 匯出目錄）與 `verifyAcceptanceSnapshot`（以 `archival-reviewed.json`），兩者各有 `ready` 與 `blocked` 案例。
     - `README.md` 列出 `snapshot.integration.test.ts` 的每個測試名稱與對應的 golden 檔，作為 P5 刪除該檔的前置證據（§10）。
  3. **序列化**（`serialize.ts`）：
     - 物件鍵遞迴排序；
     - 陣列保持 API 回傳的順序（順序是契約的一部分，也影響 `snapshotId`），只有 `cases.ts` 明確宣告為無序、並列在 README 的欄位才排序；
     - `Date` 輸出 ISO-8601，BigInt 輸出十進位字串；
     - acceptance 輸出中的 `mkdtemp` 暫存目錄前綴替換為 `<tmp>`；
     - 以 `JSON.stringify(value, null, 2) + "\n"` 寫出，UTF-8、LF；
     - 遇到 `undefined`、`NaN`、函式或未知類別實例時拋錯（fail closed）。
  4. `golden.integration.test.ts` 與 `golden-acceptance.integration.test.ts` 都以 `describeWithDatabase` 包裝。每次產生都建立全新的 schema（`createTestSchemaName()`），執行 `migrateToLatest` 後以 `fixture.ts` 與 `leaguepedia-small.rows.json` 載入。預設模式重新產生並與已提交的檔案逐位元組比對；設定 `RIFTVERSUS_UPDATE_GOLDEN=1`（新增）時改為寫入檔案。
- **測試**（上述兩個 `*.integration.test.ts`，需要 PG）：
  - 重現性：在兩個不同的全新 schema 各自獨立載入 fixture 並產生全部案例，兩份序列化結果彼此 `Buffer.equals`，且都與已提交的 golden 檔逐位元組相同。
  - 識別值：輸出中出現的每個 UUID 都屬於 fixture 定義的常數；出現任何其他 UUID 即失敗。
  - 時間：輸出中的每個時間值都等於 fixture 的常數，不含執行當下的時間。
  - 順序：多 alias 主體的 aliases 順序等於 fixture alias id 的字典序，證明 golden 凍結的是 `orderBy("id")` 的結果，而不是插入順序。
  - SQLite 端的比對不在本任務，由任務 6、7、8a 執行。
- **驗收**：
  - golden 檔、fixture、`.gitattributes` 已提交。
  - PG integration 證據中，兩個 golden 測試檔的每個測試都是 passed，skipped 為 0。
  - 連續執行兩次 `RIFTVERSUS_UPDATE_GOLDEN=1` 後，`git diff --exit-code packages/database/test/golden/ apps/data/test/golden/` 無差異。
  - golden 涵蓋第 2 步的每一類輸出，每一類至少一個正例與一個邊界案例（BO2、awarded score、缺席選手）；README 的對照表中，`snapshot.integration.test.ts` 的每個案例都有對應的 golden 檔。
- **本機驗證**：PG integration 證據，檔案為 `packages/database/test/golden/golden.integration.test.ts` 與 `apps/data/test/golden-acceptance.integration.test.ts`；更新 golden 時在同一指令前加上 `RIFTVERSUS_UPDATE_GOLDEN=1` 執行兩次，再跑上述 `git diff --exit-code`。

### 任務 3：`sqlite/001_baseline`、連線設定與 schema 等價測試（R-DATA-01、R-DATA-02、§7.2、R-DEP-24）

- **依賴**：任務 1。
- **檔案**（除另註外皆新增）：
  - `packages/database/src/sqlite/migrations/001_baseline.ts`、`packages/database/src/sqlite/migrator.ts`、`packages/database/src/sqlite/types.ts`
  - `packages/database/src/sqlite/db.ts`（`createSqliteDb({ path, mode: "writer" | "readonly" })`，唯一的開檔入口）
  - `packages/database/src/sqlite/fold.ts`、`packages/database/src/sqlite/codec.ts`（寫入路徑的型別編碼）
  - `packages/database/src/sqlite/index.ts`：`@riftversus/database/sqlite` 的唯一入口，任務 4a～6 逐步擴充。`packages/database/src/index.ts` 不 re-export 任何 SQLite 模組，PG 消費端不會因此載入 `node:sqlite`。
  - `packages/database/package.json`（既有）：`exports` 新增 `"./sqlite": { "types": "./dist/sqlite/index.d.ts", "import": "./dist/sqlite/index.js" }`（`tsconfig.json` 的 `rootDir: src`／`outDir: dist` 產出此路徑）。
  - `vitest.unit.config.ts`（既有）：`resolve.alias` 改為陣列形式的精確比對，子路徑放在前面：`{ find: /^@riftversus\/database\/sqlite$/, replacement: source("./packages/database/src/sqlite/index.ts") }`、`{ find: /^@riftversus\/database$/, … }`，其餘三個套件同樣改成 `^…$`。原因：Vite 的字串 alias 以前綴比對，會把 `@riftversus/database/sqlite` 改寫成 `…/src/index.ts/sqlite`。
  - `packages/sync/test/public-entry.consumer.mjs`、`public-entry.consumer.ts`（既有）：新增 `@riftversus/database/sqlite` 的匯入與型別斷言，讓 `pnpm test:consumer` 驗證 dist 的 exports 與 `.d.ts`。
  - `test/workspace.test.ts`（既有）：新增 `@riftversus/database/sqlite` 的匯入斷言，驗證 unit alias。
  - `packages/database/test/fixtures/pg-schema-inventory.json`（由 PG catalog 產生並提交）、`sqlite-constraint-map.ts`（逐條對照表）、`constraint-cases.ts`（兩個引擎共用的合法／非法資料案例）
  - `packages/database/test/sqlite-schema.test.ts`、`sqlite-constraints.test.ts`、`sqlite-connection.test.ts`、`sqlite-codec.test.ts`、`sqlite-schema-equivalence.integration.test.ts`
- **步驟**：
  1. 建立 21 張表（R-DATA-01 清單），加上 2 張 reservation 表（R-DATA-16），全部 `STRICT`。reservation 表的 DDL：
     - `entity_public_id_reservations`：`public_id TEXT NOT NULL CHECK (public_id <> '')`、`kind TEXT NOT NULL CHECK (kind IN ('player','team','region'))`、`entity_id TEXT NOT NULL`（UUID 格式 CHECK）、`reserved_at TEXT NOT NULL`（timestamp 格式 CHECK）、`source TEXT NOT NULL CHECK (source <> '')`；`PRIMARY KEY (kind, public_id)`、`UNIQUE (entity_id)`，與 `entity_public_ids` 的唯一性相同。
     - `team_era_public_id_reservations`：`team_era_id`、`entity_id`（team scope）皆為 UUID 格式 CHECK 的 `TEXT NOT NULL`，`public_id`、`reserved_at`、`source` 同上；`PRIMARY KEY (entity_id, public_id)`、`UNIQUE (team_era_id)`，與 `team_era_public_ids` 相同。
     - 兩張表都不對 `entities`／`team_eras` 建 FK；`source` 的值域由 P3 的還原流程定義，P1 只要求非空；在對照表中標為 SQLite 專用（R-DATA-42 欄位映射表）。append-only trigger 由任務 4b 建立。
  2. **PG 約束盤點**：以 `migrateToLatest` 在空 schema 上跑完 001–014 後，從 catalog 取得最終狀態。不看 migration 原始碼，因為 005、007、012、013 都刪除或替換過約束。內容包括：
     - `pg_constraint` 中 `contype in ('p','u','f','c')` 的 `conname`、所屬表、類型與 `pg_get_constraintdef(oid)`；
     - `pg_indexes.indexdef`，含部分索引的 predicate 與表達式索引；
     - `information_schema.columns` 的 `data_type`、`is_nullable`、`column_default`、`is_identity`／`identity_generation`；
     - `pg_trigger` 中非 internal 的 trigger 名稱與所屬表（交給任務 4a／4b 對照）。

     以穩定鍵序序列化為 `pg-schema-inventory.json` 並提交。
  3. **逐條對照表**（`sqlite-constraint-map.ts`）：盤點中的每一個條目都恰好對應一筆處置，SQLite 端也不得有對照表以外的約束。處置分為：
     - `ported`：SQLite DDL 以 `CONSTRAINT <PG 名稱>` 同名宣告，PG 自動命名的也一樣（名稱一律取自 catalog）。同一張表內的 CHECK 依名稱字母序排列，與 PG 的檢查順序一致。
     - `replaced`：附規格依據與取代物。
       - `fact_mutation_authorizations` 原本以 `(transaction_id, backend_pid, fact_table, fact_id, provenance_kind, provenance_id)` 為主鍵；改為 `id` 主鍵，加上部分唯一索引 `fact_mutation_authorizations_active_unique ON fact_mutation_authorizations (fact_table, fact_id) WHERE state = 'active'`（R-DATA-10），以及 SQLite 專用的 CHECK `fact_mutation_authorizations_legacy_state`（R-DATA-13）：`(state = 'historical' AND legacy_transaction_id IS NOT NULL AND legacy_backend_pid IS NOT NULL) OR (state <> 'historical' AND legacy_transaction_id IS NULL AND legacy_backend_pid IS NULL)`。
       - PG 的 `transaction_id bigint not null`、`backend_pid integer not null` 兩欄在 SQLite 不存在，改名為可為 null 的 `legacy_transaction_id`、`legacy_backend_pid`（R-DATA-13、R-DATA-42 欄位映射表），各登記一筆 `replaced`。
       - `entities_canonical_name_search`、`entity_aliases_display_name_search` 這兩個 `lower()` 索引改為建在 fold 欄位上（§7.2）。
       - `*_trgm` GIN 索引不移植（§7.2）。
     - `known-difference`：附理由，追加到 ADR-0002 草稿（任務 1 建立）。
       - `fact_mutation_audits.audit_id` 的 `generated always as identity` 改為 `INTEGER PRIMARY KEY`：SQLite 接受明確值，legacy 匯入需要保留原 `audit_id`。
       - `uuid`：PG 接受大寫或帶大括號的輸入並正規化；SQLite 的 CHECK 只接受小寫 8-4-4-4-12 格式，寫入端一律送正規形式（`codec.ts`）。
       - PG `text` 在型別層拒絕 U+0000；SQLite 只在 `entities.canonical_name` 明確拒絕（見步驟 4）。其他 TEXT 欄位列為已知差異，並以測試記錄 SQLite 的實際行為。
     - `type-implied`：型別隱含的範圍約束，以 SQLite 專用、名為 `<table>_<column>_range` 的 CHECK 移植：
       - `smallint`（`series_facts.best_of`、`side_a_score`、`side_b_score`，`game_facts.game_number`）範圍 `-32768..32767`；
       - `integer`（`sync_runs` 的 4 個計數、`coverage_status.season_year`、`fact_mutation_authorizations.legacy_backend_pid`）範圍 `-2147483648..2147483647`；
       - `boolean` 改為 `IN (0,1)`。
  4. **PG 專屬語法的 SQLite 等價**。CHECK 一律只用 SQLite 內建函式、不註冊自訂函式：`PRAGMA integrity_check` 會重新驗證 CHECK（實測回報 `CHECK constraint failed in t`），而自訂函式只存在於註冊過的連線，legacy 工具與 `sqlite3` CLI 開檔時都無法驗證。
     - 009 的 `btrim(player_id) = player_id` 改為 `trim(player_id) = player_id`。兩者在單一參數時都只去除 U+0020（實測 SQLite `trim()` 不去除 `\t`）。
     - 014 的 `char_length(canonical_name) between 1 and 120` 改為 `length(canonical_name) between 1 and 120 AND instr(CAST(canonical_name AS BLOB), X'00') = 0`。`length()` 對 TEXT 計算字元數（實測 `한` 與 U+1F600 都是 1），但遇到 NUL 就停止（實測 `length('ab'||char(0)||'cd') = 2`），所以另以 BLOB `instr` 拒絕 U+0000，對應 PG `text` 型別本身的拒絕。
     - 014 的 `canonical_name !~ '[[:cntrl:]]'`：SQLite 沒有 regex，改為 `canonical_name NOT GLOB ('*[' || char(…) || '-' || char(…) || … || ']*')`。GLOB 的字元範圍以 code point 比對（實測 U+0085 命中、韓文不命中）。範圍集合不憑記憶寫死，因為 `[[:cntrl:]]` 對非 ASCII 字元的判定取決於 PG 的 locale provider；集合由 equivalence test 從 oracle PG 導出，見測試。
     - 001 的 `(source_object_id is not null)::integer + (override_application_id is not null)::integer = 1` 改為 `(source_object_id IS NOT NULL) + (override_application_id IS NOT NULL) = 1`。
     - 013 的 `best_of / 2 + 1`：`STRICT` 的 `INTEGER` 欄位保證整數除法，原式移植。001 的 `not completed`：`completed` 為 `INTEGER IN (0,1)`，原式移植。
     - `date`：`col GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(col) IS col`。單用 GLOB 會接受 `2026-13-01`（實測）；`date('2026-02-30')` 會被正規化為 `2026-03-02`，以 `IS` 做 round-trip 才能拒絕，與 PG `date` 型別在 DB 層的拒絕一致。寫入路徑另以 `DateSchema` 驗證（§7.2，見步驟 6）。
     - `timestamptz`：`col GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9][0-9][0-9][0-9]Z' AND strftime('%Y-%m-%dT%H:%M:%S', substr(col, 1, 19)) IS substr(col, 1, 19)`。
     - `uuid`：小寫十六進位的 8-4-4-4-12 GLOB。`jsonb`：`json_valid(col)`（實測拒絕 JSON5 的 `{a:1}` 與 trailing comma）。
     - **`default now()`**：涉及 `entities.created_at`／`updated_at`、`sync_runs.started_at`、`source_objects.retrieved_at`、`fact_mutation_authorizations.created_at`、`source_cursors.updated_at`、`dataset_versions.published_at`、`override_applications.applied_at`、`fact_mutation_audits.changed_at`。
       - SQLite 的 `%f` 只有毫秒，DEFAULT 改為 `(strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z')`，以符合 6 位小數的 CHECK。
       - PG 的 `now()` 是交易開始時間，SQLite 的 `'now'` 是每個 statement 各自的時間。DEFAULT 只作為安全網；交易時間的處理見任務 4a 的 `txNow`。
  5. 新增 SQLite 專用欄位：`entities.canonical_name_fold`、`entities.slug_fold`、`entities.player_id_fold`、`entity_aliases.display_name_fold`；`fact_mutation_authorizations` 的 `id`、`state`（CHECK `IN ('active','consumed','historical')`）、`legacy_transaction_id`、`legacy_backend_pid`（R-DATA-10、R-DATA-13）。fold 函式（NFKC 加 Unicode lowercase）放在 `fold.ts`，由 app 寫入時計算。
     - SQLite 版 `fact_mutation_authorizations` 的完整欄位恰好是 R-DATA-10 列出的欄位：`id`、`fact_table`（`series_facts|game_facts`）、`fact_id`、`provenance_kind`（`source_object|override_application`）、`provenance_id`、`state`（`active|consumed|historical`）、`created_at`，以及 `legacy_transaction_id`、`legacy_backend_pid`。沒有其他欄位。
  6. **寫入路徑編碼**（`codec.ts`，任務 6 的 repositories 一律經由它寫入）：
     - `date` 先以 `@riftversus/contracts` 的 `DateSchema` 驗證；
     - `timestamptz` 輸入可帶任何 offset，一律正規化為 UTC、6 位小數的文字；
     - `jsonb` 以穩定鍵序序列化；
     - `uuid` 轉為小寫正規形式；
     - generation 類欄位以 `BigInt` 讀寫，其他整數欄位超過 `MAX_SAFE_INTEGER` 時 fail closed（§7.2 `bigint` 列）。
  7. **連線 PRAGMA（R-DEP-24）**：在 dialect 的連線建立 hook 內、任何交易之外設定（`foreign_keys` 在交易內設定無效），之後每次重新連線也會套用。
     - 所有連線（writer 與 readonly）都設定 `foreign_keys=ON`、`busy_timeout=5000`。
     - writer 另設 `journal_mode=WAL`、`synchronous=NORMAL`、`recursive_triggers=ON`（後者用來封住 REPLACE 繞道，見任務 4b；ADR-0002 記為 R-DEP-24 之外的補充）。writer 的 `trusted_schema` 維持預設值 1（見任務 4a）。
     - readonly 以 `mode=ro`（`readOnly: true`）開啟，不設 `journal_mode`。
     - 不依賴驅動預設值：實測 `node:sqlite` 預設 `busy_timeout=0`、`synchronous=2`（FULL），每一項都要明確設定並回讀。
     - 新增 `finalizeSingleFile(db)`：依序執行 `PRAGMA wal_checkpoint(TRUNCATE)`、`PRAGMA journal_mode=DELETE`、`integrity_check` 與 `foreign_key_check`，最後關閉連線。lineage 提交時的使用屬於 P2（§0.1）。
- **測試**：
  - `sqlite-schema.test.ts`（不需要 PG）：
    - 每張表都是 STRICT。
    - 每個型別 CHECK 都拒絕非法值：非法 JSON 與 JSON5、`2026-1-01`、`20260101`、`2026-13-01`、`2026-02-30`、毫秒精度時間、`2026-02-30T00:00:00.000000Z`、boolean `2`、非 UUID 與大寫 UUID。
    - 省略 timestamp 欄位時，DEFAULT 產生的值通過格式 CHECK。
    - 微秒時間 round-trip 與字串排序；generation sentinel round-trip。
    - 非 `canonical_name` 的 TEXT 欄位寫入 U+0000 的實際行為，以測試記錄為已知差異。
  - `sqlite-codec.test.ts`（不需要 PG）：
    - 日期邊界沿用 `test/database-date-parser.test.ts` 的案例，`DateSchema` 拒絕的值不會送到 DB。
    - 帶 `+08:00` offset 的輸入正規化為 UTC 6 位小數；字串排序與時間先後一致；微秒 round-trip 不失真。
    - jsonb：鍵序不同但內容相同的物件，寫入後的文字相同，讀回與原值深度相等。
    - 大寫 UUID 被轉為小寫；非 generation 欄位超過 `MAX_SAFE_INTEGER` 時拋錯。
  - `sqlite-constraints.test.ts`（不需要 PG）：對 SQLite 執行 `constraint-cases.ts` 的每個案例，結果必須等於案例的預期。
    - CHECK 違反必須以 `CHECK constraint failed: <預期名稱>` 拒絕；UNIQUE／FK 以約束類型加欄位集合比對（SQLite 的訊息不含約束名）。
    - 每個 `ported` CHECK 至少有一個合法案例與一個非法案例；跨欄位 CHECK 的每個 OR 分支各有一個合法案例。只有在 CHECK 可求值為 NULL、且其他約束允許該列插入時，才要求一個「求值為 NULL 而放行」的案例；不可達時在 `constraint-cases.ts` 標記 `nullPass: "unreachable"` 並寫明理由。例如 `series_facts_winner_matches_score` 在分數為 NULL 時可求值為 NULL，但有 winner 的列必須是完賽列，完賽列又必須有比分（`series_facts_completed_result`），所以不可達；`*_distinct_sides` 的兩欄都是 NOT NULL，也不可達。
    - 非法案例原則上只違反一條約束；刻意違反多條的案例用來驗證字母序。
    - 必要案例：
      - `entities_player_id_owner`：合法為 `kind='player'` 且 `player_id='Faker'`、任何 kind 的 `player_id IS NULL`、`'\tFaker'`（兩邊都必須合法）；非法為 `kind='team'` 帶 `player_id`、`' Faker'`、`'Faker '`、`''`。
      - `entities_canonical_name_bounded`：合法為 1 字元、120 個 `한`、含 U+1F600 的 120 code point 名稱；非法為 `''`、121 字元、U+0001、U+001F、U+007F，以及 oracle 集合中的非 ASCII code point。U+0000 只在 SQLite 端測試。
      - `entity_aliases_valid_range`、`team_eras_valid_range`、`tournaments_date_range`、`coverage_status_date_range`：合法為兩端都 NULL、只有一端 NULL、兩端相等；非法為結束早於開始。`team_region_history_valid_range`：合法為 `valid_to` NULL 或與 `valid_from` 相等；非法為早於 `valid_from`。
      - `media_assets_owner_present`：合法為只有 entity、只有 era、兩者皆有；非法為兩者皆 NULL。
      - `sync_runs_completion_state`：合法為 `running` 加 NULL、`succeeded`／`failed` 加時間；非法為 `running` 加時間、`succeeded` 加 NULL。
      - `series_facts_best_of_check`：1、2、3、5 合法，0、4 非法。
      - `series_facts_side_a_score_check`／`side_b_score_check`：BO1、BO2、BO3、BO5 的上限分別為 1、2、2、3，上限值合法，上限加一與 `-1` 非法。
      - `series_facts_completed_result`：合法為未完成且 winner 為 NULL、完成的 BO2 1-1 且 winner 為 NULL（和局）、完成的 BO2 2-0 有 winner；非法為未完成但有 winner、完成的 BO2 2-1 有 winner、完成的 BO3 1-1 沒有 winner，以及完成且有 winner、`side_b_score` 為 NULL（CHECK 求值為 false，不是 NULL，由本約束拒絕，`013_historical_series_formats.ts:19-24`）。
      - `series_facts_winner_matches_score`：合法為 BO3 winner a 2-1、BO5 winner b 3-2、BO1 winner a 1-0；非法為 BO3 winner a 1-2，以及 BO2 1-1 有 winner（`completed_result` 通過，由本約束拒絕）。
      - 字母序案例：winner 為第三隊時同時違反 `series_facts_winner_is_participant` 與 `series_facts_winner_matches_score`，兩個引擎都必須回報前者。
      - `series_facts_distinct_sides`、`game_facts_distinct_sides`、`game_facts_winner_is_participant`。
      - `fact_mutation_audits_one_provenance`：合法為兩者恰有一個；非法為兩者皆 NULL、兩者皆有值。
      - `fact_mutation_authorizations_legacy_state`（SQLite 專用，與 U+0000 案例相同，標為只在 SQLite 執行，PG equivalence 不跑）：合法為 `historical` 帶兩個 `legacy_*`、`active` 兩個都不帶；非法為 `historical` 只帶一個或都不帶，以及 `active` 只帶 `legacy_transaction_id`、只帶 `legacy_backend_pid`、兩者都帶。
        - 任務 3 時授權表 trigger 尚未存在，本表的案例直接 INSERT；任務 4a 之後的插入方式見任務 4a 步驟 4。`consumed` 不能直接插入，由任務 4a 的 trigger 測試涵蓋。
      - 單欄 CHECK 的邊界：generation 欄位為 0、`-1`、sentinel；計數為 0 與 `-1`；`season_year` 為 2011 與 2010；`game_number` 為 1 與 0；`byte_size` 為 0 與 `-1`；`public_id` 為 `''`。
      - 各 enum 的每個合法值與一個非法值，含 `category='ewc'`、`mode='media'`。
  - `sqlite-connection.test.ts`（不需要 PG）：
    - writer 與 readonly 連線各自回讀 `foreign_keys=1`、`busy_timeout=5000`；writer 另回讀 `journal_mode=wal`、`synchronous=1`、`recursive_triggers=1`、`trusted_schema=1`。
    - readonly 連線的 INSERT／UPDATE／DELETE 都被拒絕。
    - 另一個 writer 持有 `BEGIN IMMEDIATE` 時，第二個 writer 至少等待 4.5 秒才得到 `SQLITE_BUSY`。
    - `finalizeSingleFile` 之後 `journal_mode=delete`，檔案旁沒有 `-wal`／`-shm`，`integrity_check` 與 `foreign_key_check` 皆為 ok。
  - `sqlite-schema-equivalence.integration.test.ts`（需要 PG）：
    1. 重新產生 PG 盤點，與已提交的 `pg-schema-inventory.json` 逐字相等。
    2. 盤點的每個條目在對照表中恰好有一筆處置：
       - 每個 `ported` CHECK 名稱在 `sqlite_schema.sql` 中恰好出現一次，形式為 `CONSTRAINT <name> CHECK`（`pragma_table_info` 不暴露 CHECK，只能比對 DDL 文字）；
       - PK／UNIQUE 以 `pragma_index_list`（`origin` 為 `pk`／`u`）加 `pragma_index_xinfo` 比對欄位集合；
       - FK 以 `pragma_foreign_key_list` 比對參照表、欄位與 `NO ACTION`；
       - 部分索引以 `pragma_index_list.partial=1` 與 `sqlite_schema.sql` 的 predicate 比對；
       - 欄位與可空性以 `pragma_table_xinfo` 比對；
       - 差異只允許出現在標為 `replaced`／`known-difference`／`type-implied` 的條目，以及 R-DATA-42 欄位映射表列出的 SQLite 專用欄位與表。
    3. 以 `seed.ts` 建立父列後，對 PG 執行同一份 `constraint-cases.ts`，每個案例在交易內執行後 rollback。PG 的結果與 `error.constraint` 都必須等於案例的預期。案例表因此由 oracle 驗證；SQLite 端由 `sqlite-constraints.test.ts` 對同一份預期驗證，兩者合起來就是約束語意等價。
    4. 控制字元集合：在 PG 執行 `select cp from generate_series(1, 1114111) cp where (cp < 55296 or cp > 57343) and chr(cp) ~ '[[:cntrl:]]'`，並以 `select datlocprovider, datctype, datlocale from pg_database where datname = current_database()` 記錄 locale。在 SQLite 以 recursive CTE 對同一範圍逐一評估 `canonical_name` 的 CHECK 表達式，被拒絕的集合必須與 PG 完全相同；U+0000 另外斷言被 SQLite 拒絕。oracle 與 `publish.yml` 使用同一個 `postgres:17` image；集合與 locale 寫入 ADR-0002。
- **驗收**：
  - 上述五個測試檔全部通過；`pg-schema-inventory.json` 已提交，對照表沒有未處置的條目。
  - 每一筆 `known-difference` 都寫入 ADR-0002 草稿。
  - 空 DB 的 `integrity_check` 與 `foreign_key_check` 皆為 ok。
  - `rtk proxy pnpm test:consumer` 通過，且其中包含 `@riftversus/database/sqlite` 的斷言；`test/workspace.test.ts` 的子路徑斷言通過。
  - unit 證據與 PG integration 證據照常通過。
- **本機驗證**：`rtk proxy pnpm --filter @riftversus/database test`；PG integration 證據，檔案為 `packages/database/test/sqlite-schema-equivalence.integration.test.ts`。

### 任務 4a：事實修改授權機制（R-DATA-10、R-DATA-13、R-DATA-14）

- **依賴**：任務 3。
- **檔案**（新增）：`packages/database/src/sqlite/write-transaction.ts`、`packages/database/src/sqlite/authorize.ts`、`packages/database/src/sqlite/triggers.ts`（授權相關 trigger，併入 baseline migration）、`packages/database/test/fixtures/sqlite-seed.ts`（SQLite 專用 seed：沿用 `seed.ts` 的 `seedIds`，以直接 INSERT 寫入符合 STRICT 型別的值；PG 的 `seed.ts` 寫入 JS boolean 等 PG 型別值，不能直接沿用）、`packages/database/test/sqlite-write-guarantees.test.ts`；擴充任務 3 的 `packages/database/test/fixtures/constraint-cases.ts` 與 `sqlite-constraints.test.ts`（見步驟 4）；修改任務 3 的 `packages/database/src/sqlite/db.ts`（authorizer、連線本地函式與單一執行入口）、`sqlite/migrator.ts`（改用 `withSchemaTransaction`）與 `packages/database/test/sqlite-connection.test.ts`（writer 改經 `withWriteTransaction` 取得交易）。
- **授權機制定案（§14 交由本計畫決定）**：採用「writer 連線本地函式、一次性 ticket 與授權表狀態 trigger」。全部以 trigger、CHECK、部分唯一索引與連線本地 SQL 函式實作，不新增 R-DATA-10 欄位清單以外的欄位。
  1. **連線本地函式**：`createSqliteDb({ mode: "writer" })` 在 writer 連線上註冊下列函式（依任務 1 定案的驅動）。函式不寫進 DB 檔，`mode=ro` 連線與其他未經 `createSqliteDb` 開啟的連線都沒有它們。
     - `riftversus_assert_write_transaction()`：只有在 `withWriteTransaction` 的旗標成立、且驅動回報連線仍在交易中時才回傳 1，否則 throw。
     - `riftversus_claim_authorization(id, fact_table, fact_id, provenance_kind, provenance_id)`：先做與上一函式相同的檢查，再取出並清除 JS 端唯一一張 ticket。ticket 綁定本次寫入交易的序號、`authorizeFactMutation` 產生的授權 `id` 與這 4 個參數，任一項不符就 throw；用過即失效。成功時把該 `id` 記入「本交易已發出的授權」集合。
     - `riftversus_assert_current_authorization(id)`：只有 `id` 在本交易序號的已發出集合中時回傳 1，否則 throw。它只做歸屬檢查、不在 JS 端記錄消費狀態；單次消費由 DB 層保證（部分唯一索引，加上授權表只允許 active→consumed 的 trigger），因此 statement 回滾時 JS 端與 DB 狀態不會失去同步。fact trigger 以它確認被消費的授權確實屬於當前交易。
     - `riftversus_assert_historical_import()`：只在 `withHistoricalImport` 範圍內回傳 1，否則 throw。`withHistoricalImport(db, fn)` 由本任務在 `write-transaction.ts` 實作（同樣以 `BEGIN IMMEDIATE` 開始、不可巢狀、`finally` 清除旗標），只由匯入器開啟（任務 6 的 `legacy-row-map` 載入器與任務 9 的 `import-postgres`），執行期 writer 不開。
  2. **`withWriteTransaction(db, fn)`**：
     - 已在寫入交易中就拒絕，不支援巢狀。
     - **交易控制由 wrapper 獨占**：`createSqliteDb({ mode: "writer" })` 以驅動的 authorizer（node:sqlite 的 `setAuthorizer`）拒絕 `SQLITE_TRANSACTION` 與 `SQLITE_SAVEPOINT`，只有 wrapper 自己發出 BEGIN／COMMIT／ROLLBACK 的那一刻暫時放行。`fn` 內的 COMMIT、ROLLBACK、BEGIN、END、SAVEPOINT，不論經 raw SQL、prepared statement 或 Kysely 的 `transaction()`，都在執行前被拒（`not authorized`），連線仍留在交易中，由 wrapper ROLLBACK。2026-11-29 已以 Node 24.12.0 實測這個行為；任務 1 的 spike 以測試固定下來。
       - 放行是私有且一次性的：wrapper 以 `exec` 直接執行固定的控制 SQL 字串，不經 `prepare`、不保留 statement 物件；放行旗標只在這一次同步 `exec` 期間成立，且 authorizer 只放行與該字串相符的動作。驅動 adapter 不快取任何交易控制 statement。因此沒有任何在放行期間準備、之後可以重用的 statement。
       - 拒絕即污染：authorizer（在 prepare 時）每拒絕一次交易控制，若呼叫端的 ALS token 就是當前範圍，就把當前交易標記為 `mustRollback`；範圍外的呼叫只被拒絕，不污染無關的範圍。之後即使 `fn` 捕捉了 `not authorized` 並正常返回，wrapper 也一律 ROLLBACK 並拋錯，不會 commit。
       - 非 wrapper 的 writer 用途也經同一套控制：`sqlite/migrator.ts` 不使用 Kysely `Migrator` 的 `db.transaction()`，每個 migration 由 `write-transaction.ts` 的內部 helper `withSchemaTransaction` 執行（與 `withWriteTransaction` 相同的獨占控制，但不做授權檢查）；任務 3 的 `sqlite-connection.test.ts` 中持有 `BEGIN IMMEDIATE` 的 writer 改經 `withWriteTransaction` 取得交易。
     - 開範圍的順序固定，全程同步、不 await：先建立 token（`state=open`）並設為當前範圍，再經私有路徑 `BEGIN IMMEDIATE`，遞增交易序號、清空 ticket 與已發出集合、設定旗標，並取一次 `txNow`（UTC 6 位小數）。SQLite repository 對步驟 3 的 `default now()` 欄位一律明確寫入 `txNow`，對應 PG `now()` 是交易開始時間的行為（任務 6）。
     - 斷言沒有任何已 commit 的 `active` 授權；有則 ROLLBACK、中止並告警。這項斷言與 commit 前的斷言都走 wrapper 的私有唯讀路徑：以同步的驅動呼叫 prepare 固定的 SELECT、立即取完並丟棄 statement，不經對外入口的範圍判定、不對外匯出，也不需要 authorizer 放行。之後才以 `ALS.run(token, fn)` 執行 `fn`。
     - 執行 `fn`。
     - **逐 statement 檢查交易狀態**：SQLite 會在部分錯誤時自行結束交易，例如 `INSERT OR ROLLBACK`／`ON CONFLICT ROLLBACK` 的衝突、`RAISE(ROLLBACK)`、`SQLITE_FULL`。若 `fn` 捕捉了該錯誤並繼續執行，之後的 statement 會以 autocommit 立即生效，commit 前的檢查無法撤回。因此：
       - `createSqliteDb({ mode: "writer" })` 的驅動 adapter 把所有 statement 收斂到單一執行入口。Kysely 的查詢與 `sql` raw、adapter 提供的 `exec`、`prepare` 及其回傳 statement 的 `run`／`all`／`get`，都經過這個入口。adapter 不對外提供未包裝的驅動連線。
       - 不留下延遲執行的 statement：`node:sqlite` 的 `iterate()` 是 lazy 的，DML 要到 `next()` 時才執行，可能在 wrapper commit 之後以 autocommit 生效。因此 writer adapter 的 statement 不提供 `iterate`；Kysely 的 `streamQuery`（`.stream()`）在 writer 上一律拋錯；`all`／`get` 在入口內同步取完結果。結果都在受檢查的呼叫內產生，沒有 iterator 能留到交易之外。
       - **範圍 token**：三個 wrapper（`withWriteTransaction`、`withHistoricalImport`、`withSchemaTransaction`）共用一個範圍狀態與交易序號。每次開範圍建立 token `{ seq, state }`，以 `AsyncLocalStorage.run(token, fn)` 執行 `fn`。`fn` 衍生的所有非同步呼叫都帶著這個 token，包括未 await 的 promise、`setTimeout` 回呼、Kysely 在連線 mutex 排隊後才執行的查詢，以及以一般 `db` 呼叫的 `ensurePublicIds(db)`。綁定依 statement 發出時所在的範圍，不依 handle。
       - **執行入口的判定**（範圍判定只在執行時進行；authorizer 仍在 prepare 時拒絕交易控制）：
         - statement 的所屬範圍是執行當下 ALS 的 token。另有兩種 handle 綁定，與 ALS 並用、不一致就拒絕：wrapper 傳給 `fn` 的 `trx` 是帶 token 的 Kysely（以 plugin 或包一層 executor 實作，不是 `connection()` 綁定的 handle），經它建立的 builder 與包住它的 closure 執行時都以該 token 為準；範圍內經 adapter `prepare` 準備的 statement，記下準備時的 token。因此 `fn` 回傳或保存、之後在範圍外執行的 builder、closure 與 statement 都會被拒。一般 `db` 只靠 ALS，`ensurePublicIds(db)` 不受影響。
         - 有所屬範圍時，要求它就是當前範圍、`state` 為 `open`、序號相同，且 `isTransaction` 為 true。任一不成立就不執行；若該 token 是當前範圍，同時標記 `mustRollback`；最後拋錯。
         - 沒有所屬範圍時，若當前有範圍開著（`state` 不是 `closed`），一律拒絕，範圍外的程式碼不能把 statement 混進別人的交易。沒有範圍開著時照常以 autocommit 執行，不享有 wrapper 的保證，與現行的範圍外 SQL 相同。
       - 標記 `mustRollback` 時同步把 `state` 改為 `poisoned`。因此任何污染之後（包括 authorizer 拒絕交易控制、`fn` 捕捉錯誤後繼續），`fn` 端的 statement 都在執行前被拒。
       - statement 失敗後再查一次 `isTransaction`。若已是 false，立即標記 `mustRollback`。
       - **收尾**：wrapper 觀察到 `fn` settle（返回或 throw）後，立即同步把 `state` 改為 `closing`。在此之前已抵達執行入口的 statement 屬於本交易，受 commit 前斷言約束；之後才抵達的保證被拒。commit 前的斷言與 COMMIT 由 wrapper 以同步的驅動呼叫在同一個 tick 內完成，中間不 await、不經 Kysely。`finally` 把 token 的 `state` 改為 `closed`，再釋放共用範圍。遺留的 statement 帶著已 `closed` 的 token，一律被拒，不會以 autocommit 生效，也不會混進下一個範圍。
       - **不可巢狀**：當前有範圍開著時（`open`、`closing` 或 `poisoned`），進入任何一個 wrapper 都拒絕。只有呼叫端的 ALS token 就是當前範圍時，才把外層標記為 `mustRollback`；沒有 token 或 token 屬於其他範圍時只拒絕，不污染無關的範圍。這也擋住隱式 rollback 之後在 `fn` 內另開 `withHistoricalImport` 提交寫入的路徑。
       - 被污染的交易不再執行 `fn` 端的任何 statement，wrapper 一律拋錯、不 commit。連線仍在交易中時，wrapper 經上述「交易控制由 wrapper 獨占」的私有一次性 `exec` 發出 ROLLBACK；已不在交易中時不再發出（SQLite 已回滾）。wrapper 自己的 BEGIN／COMMIT／ROLLBACK 走這條私有路徑，不經對外的執行入口。
       - COMMIT 本身失敗（例如 deferred FK 違反、`SQLITE_FULL`）且連線仍在交易中時，同樣經私有路徑 ROLLBACK；ROLLBACK 失敗或之後仍在交易中，就把 adapter 標記為 broken 並關閉連線，之後的呼叫一律拋錯。
       - `withHistoricalImport` 與 `withSchemaTransaction` 使用同一個入口、同一個範圍 token 與同一套檢查。
     - commit 前斷言：連線仍在交易中、交易沒有被標記 `mustRollback`、本交易沒有殘留的 `active` 授權。任一不成立就拋錯；只有 `isTransaction` 仍為 true 時才經私有路徑 ROLLBACK。
     - 所有出口（成功、throw、rollback）都在 `finally` 清除旗標、ticket 與已發出集合。
  3. **`authorizeFactMutation(trx, { factTable, factId, provenanceKind, provenanceId, values })`**：只能在 `withWriteTransaction` 內呼叫。
     - 讀取既有列並逐欄比對；內容完全相同時不授權、不 UPDATE，回傳 no-op。
     - 內容不同時：先檢查 fact 存在，再依 kind 檢查 provenance 存在（`source_object` 查 `source_objects.id`，`override_application` 查 `override_applications.id`），與 PG `riftversus_authorize_fact_update` 相同。接著產生授權 `id`、設定 ticket、插入 `active` 授權（`created_at = txNow`），再執行 UPDATE。
     - 最後斷言 UPDATE 恰好影響 1 列，且該授權已變成 `consumed`。
     - 每一次 UPDATE 都要重新授權；同一交易內修改同一 fact 兩次，要授權兩次。
  4. **`fact_mutation_authorizations` 的 trigger 與索引**：
     - `BEFORE INSERT WHEN NEW.state = 'active'`：呼叫 `riftversus_claim_authorization(NEW.id, NEW.fact_table, NEW.fact_id, NEW.provenance_kind, NEW.provenance_id)`，並在 SQL 內再檢查一次 fact 存在、provenance 在 kind 對應的表中存在。
     - `BEFORE INSERT WHEN NEW.state = 'consumed'`：一律 `RAISE(ABORT)`。
     - `BEFORE INSERT WHEN NEW.state = 'historical'`：呼叫 `riftversus_assert_historical_import()`。
     - `BEFORE UPDATE`：只允許 `OLD.state = 'active'` 且 `NEW.state = 'consumed'`，其他欄位都不得改變；其餘情況（consumed→active、historical→任何狀態、改寫 `fact_id`／provenance／`created_at`／`legacy_*`）一律 `RAISE(ABORT)`。
     - `BEFORE DELETE`：一律 `RAISE(ABORT)`。放棄的授權由交易 rollback 移除，不靠 DELETE。
     - 部分唯一索引與 `historical` CHECK 由任務 3 建立。
  5. **`series_facts`／`game_facts` 的 `BEFORE UPDATE` trigger**：
     - `WHEN` 子句列出該表每一欄 `OLD.c IS NOT NEW.c`，以 OR 串接。內容未變的 UPDATE（包括值相同的 `INSERT … ON CONFLICT DO UPDATE`）直接放行，不消費、不寫稽核，與 PG `row(new.*) is not distinct from row(old.*)` 相同。欄位清單由 `triggers.ts` 依 baseline 的欄位定義產生，不手寫。
     - 本體依序執行：
       1. 呼叫 `riftversus_assert_write_transaction()`。
       2. 要求恰有一筆授權符合 `state='active'`、`fact_table` 等於本表、`fact_id = OLD.id`，且 provenance 在 kind 對應的表中存在；不符就 `RAISE(ABORT)`。
       3. 以該授權的 `id` 呼叫 `riftversus_assert_current_authorization(id)`，確認它是當前交易發出的授權。
       4. 依 kind 寫入 `fact_mutation_audits`（`source_object_id` 或 `override_application_id`），`old_payload`／`new_payload` 涵蓋全部欄位，`changed_at` 取自該授權的 `created_at`。此時以 `state='active'` 定位授權列；部分唯一索引保證它唯一。
       5. 最後才把該授權改成 `consumed`。順序不可對調：同一 `fact_id` 可以有多筆 `consumed` 列（同一交易修改兩次），先改狀態就無法再精確定位這一筆。
     - 多列 UPDATE 只要有一列不符，整個 statement 連同已消費的授權一起回滾。
  6. **為何滿足 R-DATA-10**：
     - 唯一建立途徑：`active` 只能由 writer 連線上、持有本交易 ticket 的 `authorizeFactMutation` 建立。writer 上的直接 SQL 沒有 ticket；其他連線沒有函式（`no such function`）；`mode=ro` 不能寫。
     - 交易綁定：交易控制由 wrapper 獨占，`fn` 無法提前 commit 或另開交易；ticket 與已發出集合綁定交易序號，fact trigger 以 `riftversus_assert_current_authorization` 確認授權屬於當前交易；交易開始與 commit 時都沒有 `active`。
     - 精確比對：第 5 點本體第 2 步。只消費一次：部分唯一索引，加上授權表的狀態 trigger 只允許 active→consumed。無殘留：第 2 點。
     - 行程中斷時，SQLite 會 rollback 未 commit 的交易。
  7. **信任邊界**（風險表與 ADR-0002 引用這一點，不另行重述）：
     - 本機制防護的是 writer 連線上繞過 `authorizeFactMutation` 的直接 SQL、未經 `createSqliteDb` 開啟的連線，以及 `mode=ro` 連線。
     - 能在 writer 行程內註冊同名函式、執行 `DROP TRIGGER`，或把 `trusted_schema` 改回並自帶函式的程式碼，屬於 writer 與 DBA 的信任邊界，等同 PG 以函式 owner 為信任邊界（`001_initial.ts:494`）。
     - writer 的 `trusted_schema` 維持 1；設為 OFF 時 trigger 內的函式呼叫被 SQLite 拒絕（`unsafe use`），也就是 fail closed。
     - 未經 `createSqliteDb` 開啟的連線也沒有 `recursive_triggers=ON`，任務 4b 的 REPLACE 繞道屬於同一條邊界；SQLite repository 一律不使用 `REPLACE`。
  8. 若任務 1 的 spike 或下列測試證明上述機制無法滿足 R-DATA-10 的任一不變式，停止並另開規格 PR，不自行新增欄位。
- **步驟**：
  1. 實作上述第 1～5 點。
  2. 實作 R-DATA-13：匯入的授權歷史列一律為 `historical`，`legacy_transaction_id`／`legacy_backend_pid` 不為 null（任務 3 的 CHECK）。`historical` 列只能在 `withHistoricalImport` 範圍內插入，插入後不可 UPDATE／DELETE。fact trigger 只查 `state='active'`，所以 `historical` 不參與執行期授權。
  3. 授權 UPDATE 的稽核由 trigger 寫入，對應 PG `001_initial.ts` trigger 的行為。首次插入（app 寫入 `old_payload={}`，`sync.ts:503-515`）與退役（`sync.ts:249-272`）的稽核範圍屬於 repository 行為，由任務 6 移植與驗收。
  4. **調整任務 3 的約束案例**：本任務把授權表 trigger 併入 baseline 後，`active` 列的 INSERT 會先被 `BEFORE INSERT` trigger 檢查，CHECK 案例的拒絕原因因此改變。從本任務起：
     - `fact_mutation_authorizations` 的 SQLite 端 CHECK 案例（enum、格式、`fact_mutation_authorizations_legacy_state` 的 `historical` 組合）一律以 `historical` 列在 `withHistoricalImport` 內插入；
     - `fact_mutation_authorizations_legacy_state` 中 `active` 帶 `legacy_*` 的組合，經與 `authorizeFactMutation` 相同的 ticket 路徑插入；
     - 兩種方式下，拒絕原因都仍只有預期的那條 CHECK。
- **測試**（`sqlite-write-guarantees.test.ts`，不需要 PG；前置資料一律以 `sqlite-seed.ts` 建立）：
  - **建立途徑**：
    - 在 `withWriteTransaction` 外直接 INSERT `active` 授權，被拒；在其內、沒有 ticket 時直接 INSERT `active`，被拒。
    - ticket 參數不符時 INSERT `active`（換 `fact_id`、`provenance_id` 或 `provenance_kind`），被拒。
    - 直接 INSERT `consumed`，被拒。
    - 在執行期 writer 上 INSERT `historical`，被拒；只有 `withHistoricalImport` 內可以。
    - 未經 `createSqliteDb` 開啟的連線執行 INSERT 或 fact UPDATE，得到 `no such function`；從唯讀連線寫入，被拒。
  - **交易綁定**：
    - 跨交易殘留：以測試專用 hook 在 commit 後留下 `active` 列時，下一個 `withWriteTransaction` 開始即中止並告警。
    - 同一事實在另一個交易以相同內容再次授權：前一交易的授權不能被後一交易使用，相同內容也不例外。
    - 已 rollback 或失敗交易留下的 ticket，在下一個交易無效。
    - `fn` 內執行 COMMIT、ROLLBACK、BEGIN、END、SAVEPOINT（raw SQL、prepared statement 與 Kysely `transaction()` 各一例）都在提交前被拒；`withWriteTransaction` 以錯誤結束並 rollback，事前寫入的 fact、授權與稽核都沒有留下。巢狀 `withWriteTransaction`，被拒。
    - `fn` 捕捉 `not authorized` 後正常返回：wrapper 仍 ROLLBACK 並拋錯，fact、授權與稽核都沒有變更。
    - 隱式結束交易：`fn` 先插入一列 `source_objects`，再以 `INSERT OR ROLLBACK` 觸發唯一衝突並捕捉錯誤，接著再插入一列並正常返回。後一個 INSERT 在執行前被拒，`withWriteTransaction` 拋錯。前後兩列都沒有留下，表的 row count 與執行前相同。Kysely 查詢、`sql` raw 與 adapter 的 `prepare`（含在交易開始前準備的 statement）各跑一例。`withHistoricalImport` 也跑同一個案例。
    - 延遲執行：writer adapter 的 statement 沒有 `iterate`；在 writer 上呼叫 Kysely `.stream()` 拋錯。`fn` 保存一個已準備的 `INSERT … RETURNING` statement 並正常返回，wrapper commit 後再執行它，在執行前被拒，表的 row count 不變。
    - 遺留的非同步 statement：遺留 statement 一律以 `setTimeout` 或在 `fn` 返回後才 resolve 的 promise 製造，不依賴 microtask 次數。四例：經 `trx` 的 INSERT、`sql` raw、延遲到 commit 之後執行、在下一個 `withWriteTransaction` 的範圍內才抵達。四例都在執行前被拒，表與授權表的 row count 不變，下一個範圍不受影響。
    - 未執行的 builder：`fn` 回傳一個經 `trx` 建立、尚未執行的 INSERT builder，以及一個包住 `trx` 的 closure；commit 後由呼叫端執行，兩者都被拒，row count 不變。
    - 無關呼叫不污染：範圍開著時，範圍外的程式碼呼叫 `withWriteTransaction` 或 prepare COMMIT，被拒；原範圍照常 commit。
    - 範圍外的並行呼叫：範圍開著、`fn` 正在 await 時，範圍外的程式碼（沒有 token）在同一個 writer 上執行 INSERT，被拒；該範圍的 commit 不含這一列。
    - 污染後的 statement：`fn` 捕捉 `not authorized` 後再執行一個 INSERT，在執行前被拒。
    - 巢狀：隱式結束交易後，`fn` 捕捉錯誤並呼叫 `withHistoricalImport`，被拒；寫入沒有留下。
    - COMMIT 失敗：以測試 hook 在範圍內造成 deferred FK 違反，使 COMMIT 失敗。wrapper 拋錯後 `isTransaction` 為 false、該列不存在，下一個 `withWriteTransaction` 正常開始。
    - statement 重用：未放行時 prepare COMMIT 即被 authorizer 拒絕（`not authorized`），拿不到 statement；wrapper 放行期間沒有對外可取得的 statement（以測試 hook 斷言 wrapper 沒有保留任何 statement 物件）；`fn` 以相同 SQL 字串再次準備 COMMIT 也被拒。
    - migrator：`sqlite/migrator.ts` 在 writer 連線上完成 baseline migration，期間沒有任何被拒的交易控制。
    - 以測試 hook 讓 `active` 授權的 `id` 不在本交易的已發出集合中時，fact UPDATE 被拒（`riftversus_assert_current_authorization`）。
    - commit 前仍有殘留 `active` 時 rollback，fact 與稽核都不留下。
  - **只消費一次**：
    - 同一 fact 的第二筆 `active`，被部分唯一索引拒絕；已消費的授權不能再被第二次 UPDATE 使用。
    - 直接 UPDATE 授權列 consumed→active、改寫 `fact_id`／provenance、改寫 `historical` 列、DELETE 授權列，都被拒。
    - 同一交易內把同一 fact 經兩次 `authorizeFactMutation` 修改兩次，留下兩筆 `consumed` 與兩筆稽核。
  - **精確比對**：
    - `provenance_kind` 與 provenance 所在表不符（例如 `source_object` 搭配 `override_applications.id`）、provenance 不存在、fact 不存在、授權的 `fact_table` 與被 UPDATE 的表不符，都被拒。
    - 多列 UPDATE 只有一列有授權時，整個 statement 回滾，已消費的授權也還原。
  - **WHEN 子句涵蓋**：依 `pragma_table_info` 逐一改動 `series_facts`／`game_facts` 的每一欄；每一欄在沒有授權時都被拒，有授權時都會留下稽核。內容未變的直接 UPDATE 與值相同的 `INSERT … ON CONFLICT DO UPDATE` 放行，不消費、不寫稽核。
  - **primitive 層的 no-op**：以 `authorizeFactMutation` 對內容相同的列呼叫時，不建立授權、不執行 UPDATE，交易結束時沒有 `active` 授權。
  - **稽核時間**：trigger 稽核的 `changed_at` 等於授權的 `created_at`，也等於該交易的 `txNow`。
  - **連線設定**：writer 的 `trusted_schema` 設為 OFF 時，有授權的寫入也會失敗（fail closed），不會在沒有檢查的情況下放行。
- **驗收**：
  - 上列案例全部通過；任務 3 的 `sqlite-constraints.test.ts` 依步驟 4 調整後照常通過。
  - baseline 的 `sqlite_schema` 中存在授權表的 INSERT／UPDATE／DELETE trigger，以及 fact 表的 `BEFORE UPDATE` trigger。
  - 本任務的測試依 §0.2 命名規則第 5 點直接匯入模組，不 import 任何 `packages/database/src/sqlite/repositories/` 模組（含經 `sqlite/index.ts` 的間接匯入）。
  - unit 證據與 PG integration 證據照常通過。
- **本機驗證**：`rtk proxy pnpm --filter @riftversus/database test test/sqlite-write-guarantees.test.ts`；unit 證據。

### 任務 4b：append-only、public ID、實體類型 trigger 與 DB 層拒絕對照（R-DATA-11、R-DATA-12、R-DATA-14）

- **依賴**：任務 4a（M15、M20、M21 使用授權機制）。
- **檔案**：`packages/database/src/sqlite/triggers.ts`（擴充）、`packages/database/test/sqlite-rejection-map.ts`（新增）、`test/sqlite-rejection-map.test.ts`（新增）、`packages/database/test/sqlite-rejections.test.ts`（新增）。
- **步驟**：
  1. 以下 10 張表各建 `BEFORE UPDATE` 與 `BEFORE DELETE` 兩個 trigger，以 `RAISE(ABORT, …)` 無條件拒絕。SQLite 不支援 `UPDATE OR DELETE` 合併事件，每張表必須拆成兩個 trigger。
     - R-DATA-11 的 6 張表：`source_objects`、`override_applications`、`override_application_runs`、`fact_mutation_audits`、`media_objects`、`dataset_versions`。訊息為 `<table> is append-only`，與 PG `riftversus_reject_append_only_mutation` 相同。
     - R-DATA-12 的 `entity_public_ids`、`team_era_public_ids`。訊息沿用 PG 的 `Published public ID ownership is immutable`。
     - R-DATA-16 的 `entity_public_id_reservations`、`team_era_public_id_reservations`。訊息為 `<table> is append-only`。
  2. **封住 REPLACE 繞道**：實測在 `recursive_triggers` 關閉時，`INSERT OR REPLACE` 與 `REPLACE` 會刪除並覆寫受 `BEFORE UPDATE`／`BEFORE DELETE` 保護的列，DELETE trigger 不觸發；以 `entity_public_ids` 為例，可以用相同 `(kind, public_id)`、不同 `entity_id` 改綁 public ID。writer 的 `recursive_triggers=ON` 由任務 3 設定；信任邊界見任務 4a 第 7 點。
  3. 實作 R-DATA-12 的實體類型檢查：逐欄移植 `riftversus_enforce_entity_kinds` 的 `INSERT`／`UPDATE` 檢查。
  4. 建立 §0.3 的對照表，填入附錄 A 的全部列。`task=4b` 的列在本任務移植；`task=5`／`6` 的列先以 `pending` 登記；守門測試的 `allowPending` 為 `true`。
- **測試**（`sqlite-rejections.test.ts`，不需要 PG；前置資料以 `sqlite-seed.ts` 直接 INSERT，PG 版以 `publishDataset` 建立的前置資料也改用直接 INSERT）：
  - 附錄 A 中 `task=4b` 的每一列。其中 `replaced` 的兩列：
    - M20 以「授權的 `fact_table` 與 trigger 所屬表不符」取代；任務 4a 已有同一案例，本列的 `replacedBy` 指向 `sqlite-write-guarantees.test.ts` 中該案例的 `it` 標題。
    - M21 以兩個案例取代（`replacedBy` 兩筆）：「沒有 `active` 授權列時，即使 `source_objects` 中存在符合的 provenance，UPDATE 仍被拒」，以及「前一個已 commit 交易殘留的授權不可使用」。
    - M09 的名稱是「invalid-best-of」，但 013 之後 `best_of=2` 合法，實際拒絕的是 `completed_result`；SQLite 版斷言 `series_facts_completed_result`。
  - 上述 10 張表每一張，經 `createSqliteDb({ mode: "writer" })` 開啟時：
    - `UPDATE`、`DELETE` 被拒絕；
    - 以衝突鍵執行 `INSERT OR REPLACE` 與 `REPLACE` 被拒絕，且既有列逐欄不變；
    - `INSERT … ON CONFLICT DO UPDATE` 被拒絕；
    - `INSERT … ON CONFLICT DO NOTHING`／`INSERT OR IGNORE` 遇到相同鍵時不報錯，既有列不變（`sync.ts:469` 對 `override_applications` 的現行用法，必須保留）。
  - 改綁案例：對 `entity_public_ids` 以相同 `(kind, public_id)`、不同 `entity_id` 執行 `REPLACE`；對 `team_era_public_ids` 以相同 `(entity_id, public_id)`、不同 `team_era_id` 執行 `REPLACE`。兩者都被拒絕，原綁定不變。
  - R-DATA-14 新增案例中屬於本任務的部分：
    - R-DATA-12 每個欄位的錯誤 kind（`team_eras`、`series_facts`／`game_facts` 的 5 個欄位、`game_players` 的 2 個欄位、`team_region_history` 的 2 個欄位），`INSERT` 與 `UPDATE` 各一。
    - `team_era_public_ids` 的 `UPDATE`／`DELETE` 被拒（PG suite 沒有這個測試，但 R-DATA-12 要求）。
    - 竄改來源或稽核紀錄：對 `source_objects`、`override_applications`、`fact_mutation_audits` 的 UPDATE／DELETE／REPLACE 被拒。
- **驗收**：
  - `test/sqlite-rejection-map.test.ts` 通過（`allowPending` 為 `true`）。
  - 附錄 A 中 `task=4b` 的每一列都是 `ported` 或 `replaced`，且其 SQLite 測試通過；`task=5`／`6` 的列已登記為 `pending`。
  - 上列 R-DATA-14 案例全部通過；本任務的測試依 §0.2 命名規則第 5 點直接匯入模組，不 import 任何 SQLite repository 模組（含經 `sqlite/index.ts` 的間接匯入）。
  - unit 證據與 PG integration 證據照常通過。
- **本機驗證**：`rtk proxy pnpm exec vitest run --config vitest.unit.config.ts test/sqlite-rejection-map.test.ts`；`rtk proxy pnpm --filter @riftversus/database test test/sqlite-rejections.test.ts`。

### 任務 5：public ID reservation 與 `ensurePublicIds`（R-DATA-12、R-DATA-16）

- **依賴**：任務 3、4b。
- **檔案**：`packages/database/src/sqlite/repositories/public-ids.ts`（新增）、`packages/database/test/sqlite-public-ids.test.ts`（新增）、`packages/database/test/sqlite-rejection-map.ts`（填入 `task=5` 的列）。
- **步驟**：
  1. 兩張 reservation 表的 DDL 由任務 3 建立，append-only trigger 與 REPLACE 拒絕由任務 4b 建立；本任務只補上配置器與跨表檢查。
  2. 依 R-DATA-16 的兩步規則實作配置器：先依主體 UUID（與 kind 或 team scope）查詢既有的 `*_public_ids` 與 reservation，找到就取回同一個 key；找不到才依名稱產生候選 key，跳過已屬於其他 UUID 的候選。
  3. 雙向唯一檢查（`*_public_ids` 與 reservation 合起來，「一個 key 只對應一個 UUID」且「一個 UUID 只對應一個 key」）做成可重用的檢查函式，由配置器使用，P3 還原沿用（§0.1）。這項檢查維持在 app 層，不以 trigger 實作。
- **測試**：
  - 主體更名後取回同一個 key；被保留的 key 不會配置給同名的新主體；主體重新出現後認領 key，reservation 列仍保留；雙向唯一的兩個方向各有拒絕測試。
  - 附錄 A 的 P04：移植 `public-ids.integration.test.ts:28-34` 的 backfill 碰撞、後來者加入後原擁有權不變，以及重複呼叫 `ensurePublicIds` 為冪等。
- **驗收**：上述測試通過；對照表中 `task=5` 的列全部是 `ported`，且其 SQLite 測試通過；`test/sqlite-rejection-map.test.ts` 通過。golden 的 public ID 輸出比對由任務 6 驗收，不列為本任務的條件。
- **本機驗證**：`rtk proxy pnpm --filter @riftversus/database test test/sqlite-public-ids.test.ts`。

### 任務 6：SQLite repositories、gate、canonical 選擇與 repository 層拒絕對照（R-DATA-14、R-DATA-15、§7.2、§5.3、§9.1）

- **依賴**：任務 2、4b、5。
- **檔案**：
  - `packages/database/src/sqlite/repositories/*.ts`（新增）、`packages/database/src/port.ts`（新增，canonical repository 介面）、`packages/database/src/pg-adapter.ts`（新增，以現有 PG repositories 實作該介面，輸出不變）、`packages/database/src/sqlite/index.ts`（擴充）
  - `packages/database/src/sqlite/legacy-row-map.ts`（新增）：R-DATA-42 欄位映射表的實作，把 PG 欄位形狀的列轉成 SQLite 列，並在 `withHistoricalImport` 內依 FK 順序、`defer_foreign_keys=ON` 載入。任務 2 的 golden fixture、任務 8a 的 synthetic fixture 與任務 9 的 `import-postgres` 共用。
  - `apps/data/src/canonical.ts`（新增，canonical 選擇器）、`apps/data/src/cli.ts`、`apps/data/src/snapshot-commands.ts`（實際檢查 `DATABASE_URL` 並呼叫 `exportPublicSnapshot` 的位置，`cli.ts:116` 只委派）、`apps/data/src/export-snapshot.ts`
  - `apps/data/src/sync-service.ts`、`apps/data/src/media-service.ts`、`apps/data/src/sync-health.ts`：只把呼叫端改為接收 `CanonicalRepository`，仍只由 PG 路徑呼叫（§0「P1 範圍外」），PG 輸出不變，由 `apps/data` 既有測試驗證
  - `packages/sync/src/config.ts`、`packages/sync/src/index.ts`：匯出既有的 `LeaguepediaEndpointSchema`（目前未匯出），`loadSyncConfig` 不變。
  - 測試（新增）：`packages/database/test/sqlite-golden.test.ts`、`sqlite-repository-rejections.test.ts`、`sqlite-legacy-row-map.test.ts`、`sqlite-snapshot-artifact.test.ts`，以及附錄 B 列出的 SQLite 對應檔；`apps/data/test/canonical.test.ts`、`apps/data/test/snapshot-export.sqlite.test.ts`。
- **設計**：
  - 新增 `CanonicalRepository` 介面，涵蓋 `apps/data` 實際使用的 repository 函式；PG 實作與 SQLite 實作各自提供一個 adapter。`apps/data` 的呼叫端改為接收介面，PG 路徑行為與輸出不變（§5.3：PG 路徑凍結、只修 bug）。
  - `@riftversus/domain` 不依賴 `packages/database`（§13 Dependency direction）。
  - `withSyncAdvisoryLock` 不移植：SQLite 路徑的 `withLock` 由呼叫端注入（§5.3），P1 以行程內鎖實作，P3 換成 `flock`（§0.1）。
  - **canonical 選擇器**（`openCanonicalRepository(env)`）：
    - 只設定 `CANONICAL_SQLITE_PATH`（新增，P1 專用名稱，§0.1）：開啟 SQLite 實作；只讀的指令以 `readonly` 開啟。
    - 只設定 `DATABASE_URL`：沿用 PG 實作，行為與輸出不變。
    - 兩者都設定，或都沒有設定：fail closed，以明確的錯誤結束。
    - `cli.ts` 只在 `snapshot export` 與 `acceptance`（任務 7）使用選擇器；`snapshot verify` 只讀成品目錄（`snapshot-commands.ts:6-7`），不經選擇器、行為不變。選到 SQLite 時不呼叫 `loadSyncConfig`，只驗證該指令實際用到的值（`LEAGUEPEDIA_ENDPOINT` 以 `LeaguepediaEndpointSchema` 驗證）；選到 PG 時流程與現在相同。其他指令不變（§0「P1 範圍外」）。
  - **public ID 的配置入口**：
    - SQLite 只在兩個寫入入口配置 public ID：
      - `publishDataset`：與 PG `sync.ts:457` 相同，在它的 `withWriteTransaction` 內。
      - 本任務的 SQLite golden fixture 載入：見下方「golden 比對」，與任務 2 的 PG 載入器各自呼叫一次。
      - 兩者都在 `withWriteTransaction` 內呼叫 `ensurePublicIds(db)`。
    - 遷移與匯入路徑一律不配置 public ID，包括 `legacy-row-map`、任務 9 的 `import-postgres`，以及任務 8a 的 synthetic 載入：
      - `legacy-row-map` 只原樣複製來源的 `*_public_ids` 列，不呼叫 `ensurePublicIds`，也不補配。golden 載入後的配置是上述第二個入口，在另一個交易執行。
      - `import-postgres` 遇到來源有 entity 或 team era 缺少 public ID 時，停止並回報缺漏的主體 id，見任務 9 步驟 3 第 2 小步。
      - 任務 8a 的 `canonical-rows.json` 為每個主體都備妥 public ID，載入後不配置（任務 8a 步驟 1）。
    - SQLite 版 `exportSnapshotFacts` 在 `readonly` 連線以讀取交易（`BEGIN DEFERRED`）執行，不呼叫 `ensurePublicIds`、不寫入。任何 entity 或 team era 缺少 public ID 時 fail closed（明確的 `public ID missing` 錯誤），不產生成品。
    - PG 版維持在 projection 內配置（`snapshot.ts:15`），§5.3 凍結 PG 路徑。
  - **寫入規則**：
    - 所有寫入都經任務 4a 的 `withWriteTransaction` 與任務 3 的 `codec.ts`；`default now()` 欄位明確寫入 `txNow`（PG 依賴 default 的寫入點：`sync.ts:23-25`、`:82`、`:167`、`:422`、`:469`、`:507`、`:514`）。
    - PG 允許同一交易以一筆授權做多次 UPDATE；SQLite 授權只消費一次，所以 upsert 與退役（`retireMissingFacts`，`sync.ts:261-269`）的每一次 UPDATE 都經 `authorizeFactMutation`。
    - 一律不使用 `INSERT OR REPLACE`／`REPLACE`（任務 4b）。
- **步驟**：
  1. 逐一移植 `packages/database/src/repositories/` 匯出的每個函式（`sync`、`dataset`、`entities`、`comparison`、`filters`、`snapshot`、`presentation`、`media`、`public-ids`、`publication`、`sync-status`），以及其中約 36 處 PG 專屬語法（`ilike`、`jsonb`、型別轉換、`returning`、`onConflict`、advisory lock 等）。
  2. 搜尋改用 fold 欄位：`=` 或 `LIKE … ESCAPE '\'`，不得對原始欄位直接用 `LIKE`（§7.2）。
  3. 讓 `export-snapshot` 可以從 SQLite canonical 匯出（R-DATA-42 的匯出比對需要）。
  4. 實作 `legacy-row-map.ts`：`*_fold` 由 `fold.ts` 計算；授權列的 `transaction_id`／`backend_pid` 寫入 `legacy_*`，`state` 為 `historical`；時間、BigInt、boolean 依 R-DATA-42 的正規化轉換。
  5. 實作 canonical 選擇器。
  6. R-DATA-15 的 gate（mapping 缺漏、redirect 目標缺少 player dimension、BO2／格式證據、partial coverage、awarded score）與 corrections、alternative game review、identity overrides 的載入與 checksum 方式不變。
- **測試**：
  - **golden 比對**（`sqlite-golden.test.ts`）：以 `legacy-row-map` 把任務 2 的 `fixture.ts` 與 `leaguepedia-small.rows.json` 載入暫存 SQLite 檔；`withHistoricalImport` commit 之後，另開一個 `withWriteTransaction`（兩者不可巢狀），呼叫一次 SQLite 的 `ensurePublicIds(db)`。之後用同一個 `serialize.ts` 輸出，與 golden 檔逐位元組比對。類別為 projection、comparison 回應（含篩選與 cursor 走訪）、`searchEntities`、`listAvailableFilters`、`getSyncStatus`、`getDatasetStatus`、public ID 輸出。acceptance 判定的 golden 分別由任務 7 與 8a 比對。
  - **欄位映射**（`sqlite-legacy-row-map.test.ts`）：映射表的每一列各一個案例；授權列轉為 `historical` 並保留 `legacy_*`；`*_fold` 等於 fold(來源欄位)；不在 `withHistoricalImport` 內載入 `historical` 列被拒；含 `reused_dataset_version_id` 的互相引用在單一交易內載入後 `foreign_key_check` 通過。
  - **repository 層拒絕**（`sqlite-repository-rejections.test.ts`）：附錄 A 中 `task=6` 的每一列，依 §0.3 的斷言精確度。另外：
    - S17 另外斷言 `media_assets.is_current` 不變。
    - S09（entity id 只差大小寫）：PG `uuid` 不分大小寫，SQLite 經 `codec.ts` 把 UUID 正規化為小寫，因此訊息與 PG 相同（`canonical name conflicts`），且不建立 dataset version。
    - S20（`withSyncAdvisoryLock`）登記為 `replaced`，取代案例是注入的行程內 `withLock`：同一個 lock key 在持有期間第二次呼叫回傳 `locked`，釋放後可以再次取得。這也是 §7.2 advisory lock 列要求的併發測試。
    - C01 在 PG 以 `trx` rollback 建立 fixture；SQLite 改用獨立暫存 DB 建立同一個不一致的 fact。
  - **R-DATA-14 的 repository 層案例**：
    - 以同一份 facts 連續兩次 `publishDataset`（對應 `sync-publication.integration.test.ts:538-553` 的 retry）：第二次推進 `publication_generation`（`sync.ts:135-136`、`:503-515`），所以每個 fact 都消費一筆授權並留下一筆 trigger 稽核，與 PG 相同；列數不變，交易結束時沒有 `active` 授權。稽核筆數與 PG 對同一輸入的結果相等。
    - repository 層的 no-op：`completeUnchangedSyncRun` 的 unchanged run 不改動 fact、授權與稽核；同一交易內以相同值重複 upsert 同一 fact（generation 相同、全欄位相同）時，不建立授權、不寫稽核。primitive 層的 no-op 由任務 4a 涵蓋。
    - 首次插入稽核（對應 `:623-648`）：`old_payload` 為 `{}`、`new_payload` 欄位範圍與 PG 相同。
    - 退役稽核（對應 `:469-488`）：`retired_generation` 的授權 UPDATE 留下的稽核範圍與 PG 相同，重新出現的 fact 能復原。
  - **integration 對照**（§9.1）：附錄 B 的每一列都有 SQLite 對應測試，每個測試使用獨立的暫存 DB 檔。
  - **搜尋**：韓文、中文、全形字元，以及名稱含 `%`／`_` 的案例（§7.2）。
  - **gate**：每一個 R-DATA-15 gate 都有 SQLite 路徑的 fail-closed 測試。現有測試多在 `apps/data/test`（例如 `publish.test.ts`）以 mock DB 執行；SQLite 版以同樣的輸入得到同樣的 blocker。
  - **搜尋延遲與 FTS5 判準（§14）**：`sqlite-query-plan.test.ts` 沿用 `query-plan.integration.test.ts` 的規模（100,000 筆 entities、5,000 場 series）與預算（搜尋 500ms、比較查詢 500／750ms），並以 `EXPLAIN QUERY PLAN` 確認使用 fold 欄位與比較查詢的索引。`searchEntities` 的 canonical name、slug、alias、player ID 四種查詢都在 500ms 內，就不實作 FTS5 trigram；任一種超出就實作 FTS5 trigram，並重跑同一組量測。數據與判定追加到 ADR-0002 草稿（任務 1 建立）。
  - **唯讀匯出**（`apps/data/test/snapshot-export.sqlite.test.ts`）：從 CLI 執行 `snapshot export`（`CANONICAL_SQLITE_PATH`）。public ID 齊全的 fixture 匯出成功；未配置某個主體 public ID 的 fixture（載入後不呼叫 `ensurePublicIds`，不是刪除既有列；`*_public_ids` 不可 DELETE），匯出以 `public ID missing` 失敗、不產生成品。兩種情況下，canonical 檔的 sha256 在執行前後相同，且沒有產生 `-wal` 檔。
  - **公開成品對照**（`sqlite-snapshot-artifact.test.ts`，對應 `snapshot.integration.test.ts`）：以 SQLite canonical 匯出成品目錄，用 `openPublicSqlite` 重新開啟，以 `compareSqlite`／`searchSqlite` 查詢，再與 SQLite canonical repository 的 `compareHeadToHead`／`searchEntities` 比對。涵蓋 `snapshot.integration.test.ts` 的 5 個案例：schema 與 dataset identity；players、regions、teams、exact team eras 的比較；league、date、best-of 篩選；搜尋（真名與歷史 team era）；cursor 走訪時列與摘要相等、cursor 綁定不同。不依賴 PG，P5 刪除 PG 檔後仍可重跑。
  - **選擇器**（`canonical.test.ts`）：四種 env 組合各一個測試；選到 SQLite 時未設定 `DATABASE_URL` 也能執行，且沒有建立 PG 連線；只設定 `DATABASE_URL` 時，`publish-run` 的既有測試照常通過。
- **驗收**：
  - 上列 golden 類別全部逐字一致。
  - 對照表中 `task=6` 的列全部是 `ported` 或 `replaced`，且其 SQLite 測試通過；守門測試的 `allowPending` 改為 `false` 後通過，整張表不再有 `pending`。
  - 附錄 B 每一列都有通過的 SQLite 測試，或寫明排除理由。
  - R-DATA-14 的 repository 層案例、gate、搜尋、選擇器測試通過；FTS5 判定與量測數據已記錄。
  - unit 證據（須看到 `@riftversus/database` 的 `sqlite-*.test.ts` 被執行）與 PG integration 證據照常通過；`apps/data` 現有測試照常通過；`rtk proxy pnpm --filter @riftversus/data test` 中匯入 `@riftversus/database/sqlite` 的測試通過。
- **本機驗證**：unit 證據；PG integration 證據（全部檔案）。

### 任務 7：移植 `current-snapshot-acceptance`（R-DATA-42「acceptance 移植」）

- **依賴**：任務 2、6。
- **檔案**：
  - `apps/data/src/current-snapshot-acceptance.ts`、`apps/data/src/cli.ts`（`acceptance` 指令經任務 6 的選擇器，`cli.ts:132` 的 PG 路徑改傳 PG adapter）
  - `packages/database/src/port.ts`（擴充）：新增目前在 `current-snapshot-acceptance.ts:493` 之後以 Kysely 直接執行的查詢所需的方法，即最新 generation、fact provenance 與媒體 owner／object metadata。
  - 任務 6 的 `packages/database/src/pg-adapter.ts` 與 `packages/database/src/sqlite/repositories/`：實作上述新方法（PG 版沿用現有 SQL，輸出不變）。
  - 測試：`apps/data/test/current-snapshot-acceptance.test.ts`；`apps/data/test/golden-acceptance.integration.test.ts`（任務 2 建立，改用新簽名、傳入 PG adapter，golden 不重新產生）。
- **步驟**：
  1. 驗收規則與成品讀取器（`verifyPublicSnapshot`）保留。
  2. `verifyCurrentSnapshot` 不再接收 `databaseUrl` 並自行 `createDb`（`current-snapshot-acceptance.ts:493`），改為接收 `CanonicalRepository`。目前透過 PG 執行的 canonical 查詢（最新 generation、dataset 狀態、重做 projection、fact provenance、媒體 metadata）改經介面，SQLite 路徑使用 SQLite 實作。
  3. `pnpm data acceptance` 在設定 `CANONICAL_SQLITE_PATH`、`OBJECT_STORE_DIR`、`PUBLIC_SNAPSHOT_DIR` 時使用 SQLite 實作；`REVIEWED_ACCEPTANCE_PATH` 的預設值（`cli.ts:134`，pinned 的 `data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json`）不變。
  4. **blocker 訊息**：`current-snapshot-acceptance.ts:286,304,365,369,375,376,500` 與 `acceptance.ts:176,246,247` 的 blocker 文字含「PostgreSQL」。兩個驗收函式由兩個引擎共用，訊息維持原樣，接受為已知的訊息差異（SQLite 路徑也顯示「PostgreSQL」），追加到 ADR-0002 草稿的 known-difference。不改為引擎中立的文字，因為那會改變 PG 路徑的輸出（§5.3 凍結 PG 路徑），並迫使任務 2 的 golden 在 SQLite 工作開始後重新產生。任務 8a 沿用本規則。
- **測試**：以明確傳入、不含 `DATABASE_URL` 與 `TEST_DATABASE_URL` 的 env 物件執行（不讀寫 `process.env`，符合任務 1 的命名守門），並斷言沒有 import `pg`、也沒有建立 PG 連線：
  - 正例：以任務 2 的 `fixture.ts` 載入 SQLite、匯出後，以 `apps/data/test/golden/current-reviewed.json` 驗收通過；canonical 以 `readonly` 開啟，執行前後 sha256 相同；
  - 三種拒絕：錯誤的 generation、缺少 provenance、媒體不符；
  - public ID 缺漏：保留一份有效的公開成品，canonical 改用未配置某個主體 public ID 的 fixture，從 CLI 執行 `pnpm data acceptance`（`CANONICAL_SQLITE_PATH`）。結果為明確拒絕（`public ID missing`），canonical 檔的 sha256 在執行前後相同；
  - golden：以 SQLite 路徑重新產生任務 2 的 `verifyCurrentSnapshot` 判定，與 golden 逐字比對。
- **驗收**：上述案例與 golden 比對通過；PG 版的既有測試與 `golden-acceptance.integration.test.ts`（PG integration 證據）照常通過，golden 檔沒有 diff；blocker 訊息差異已記錄在 ADR-0002 草稿。以 production image 重跑屬於 P2（§0.1）。
- **本機驗證**：`rtk proxy pnpm --filter @riftversus/data test test/current-snapshot-acceptance.test.ts`；unit 證據；PG integration 證據，檔案為 `apps/data/test/golden-acceptance.integration.test.ts`。

### 任務 8a：移植 `acceptance:archival`（synthetic fixture，R-DATA-43「PR CI」）

- **依賴**：任務 2、6。不依賴任務 9，可與任務 7 並行。
- **檔案**：
  - `apps/data/src/acceptance-cli.ts`、`apps/data/src/archival-acceptance-config.ts`（新增）、`apps/data/src/acceptance.ts`（驗收規則不變）
  - `data/fixtures/archival-gen4-synthetic/`（新增：`fixture.json`、`canonical-rows.json`、`reviewed-snapshot.json`、`objects/`、`README.md`）
  - `apps/data/test/acceptance.test.ts`、`apps/data/test/acceptance-cli.test.ts`（新增）
  - `docs/sqlite-development.md`（既有；只改寫第 94–96 行關於 `acceptance:archival` 的敘述）
- **現況**：`acceptance-cli.ts:13` 呼叫 `loadSyncConfig`，它要求 `DATABASE_URL`、`LEAGUEPEDIA_ENDPOINT`、`LEAGUEPEDIA_USER_AGENT`、`LEAGUEPEDIA_MEDIA_HOSTS`（`packages/sync/src/config.ts:118-138`）；`:17` 以 `createDb` 連 PG；`:9` 的預設輸入是只存在於真實 checkpoint 的 pinned reviewed snapshot。因此在沒有 PG 的 PR 環境無法通過。
- **步驟**：
  1. **synthetic fixture**：形狀與真實 gen-4 轉換結果相同，不含任何私有資料，也不需要 secret：
     - `canonical-rows.json`：21 張表的列，PG 欄位形狀，依 R-DATA-42 正規化（UTC 6 位小數時間文字、BigInt 十進位字串、boolean `1/0`）；授權列帶 `transaction_id`／`backend_pid`，載入 SQLite 時經 `legacy-row-map` 轉為 `historical`。每個 `entities`／`team_eras` 都有對應的 `entity_public_ids`／`team_era_public_ids` 列，reservation 表為空；任務 9 的 synthetic 匯入依賴這一點，`import-postgres` 不補配（任務 6「public ID 的配置入口」）。
     - `objects/`：raw source 與 reviewed media 的位元組，以及對應的 `metadata.json`。
     - `reviewed-snapshot.json`：`schemaVersion: 2`，與現行 pinned reviewed snapshot 同形。同一份檔案要同時通過 `acceptance.ts` 的 `ReviewedSnapshotSchema`（含 `datasetVersion`）與 `current-snapshot-acceptance.ts:34` 的 passthrough schema，任務 9 的 synthetic 匯入測試以它同時跑兩種驗收。
     - `fixture.json`：`approvedLeaguepediaEndpoint: "https://lol.fandom.com/api.php"`、`maxRawObjectBytes`、各檔案的 sha256。
     - UUID、名稱、raw source 與圖片全部是 synthetic。URL 沿用 `https://lol.fandom.com` 與 `https://static.wikia.nocookie.net`，以通過 `acceptance.ts:113-133` 的同源檢查與 `MediaRightsBasisSchema`。
     - `README.md` 記錄產生方式與每個檔案的 sha256。
  2. **移除 PG 與 sync 設定依賴**：
     - 簽名由 `runDataAcceptanceCheck(path = defaultSnapshot, environment)`（`acceptance-cli.ts:11`）改為 `runDataAcceptanceCheck(argv: string[], env: Record<string, string | undefined>)`；main 入口（`:37`）由 `runDataAcceptanceCheck(process.argv[2])` 改為 `runDataAcceptanceCheck(process.argv.slice(2), process.env)`。
     - `acceptance-cli.ts` 不再呼叫 `loadSyncConfig` 或 `createDb`，改由 `loadArchivalAcceptanceConfig(argv, env)` 解析 CLI 實際用到的參數：
       - `--canonical <SQLite 檔>`、`--objects <目錄>`、`--snapshot <reviewed JSON>`；
       - `LEAGUEPEDIA_ENDPOINT`：以 `LeaguepediaEndpointSchema` 驗證（任務 6 匯出）；
       - `LEAGUEPEDIA_MAX_BYTES`：選填，範圍與預設值同 `config.ts:134`；
       - 不讀取 `DATABASE_URL`、`LEAGUEPEDIA_USER_AGENT`、`LEAGUEPEDIA_MEDIA_HOSTS`。
  3. **兩種輸入模式**：
     - `synthetic`（不帶參數，PR CI 的模式）：在 `mkdtemp` 暫存目錄以 `sqlite/001_baseline` 建立 DB，經 `legacy-row-map` 載入 `canonical-rows.json`，再以 `createSqliteDb({ mode: "readonly" })` 重新開啟。endpoint 與上限取自 `fixture.json`，不讀取 `LEAGUEPEDIA_*` env。
     - `gen-4`（帶 `--canonical`）：`--canonical` 與 `--objects` 都必填；`--snapshot` 省略時沿用 `data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json`；`LEAGUEPEDIA_ENDPOINT` 必填。開啟前先計算 canonical 檔的 sha256，再以唯讀模式開啟，不得建立或修改該檔。任務 9 的 synthetic 匯入測試與任務 8b 步驟 1 使用這個模式。
  4. `verifyAcceptanceSnapshot` 的依賴（`compareHeadToHead`、`findSourceObjectMetadataByKey`、`findAcceptanceDatasetEvidence`、`findMediaObjectMetadataByKey`、`getAvatarIdentity`，`acceptance-cli.ts:4、21-27`）改由任務 6 的 SQLite `CanonicalRepository` 提供。驗收規則不變（blocker 訊息依任務 7 步驟 4 維持原樣）。
     - 本驗收不是最新 checkpoint parity 的條件（R-DATA-43）：`verifyCanonical`（`acceptance.ts:215`）要求最新 dataset version 等於 reviewed snapshot 的 `datasetVersion`，比 gen-4 新的 checkpoint 一定 `blocked`。任務 9 的 parity 因此不呼叫它。
  5. 輸出的 JSON 新增 `input: { kind: "synthetic" | "gen-4", canonicalSha256, snapshotSha256 }`，讓 synthetic 的通過結果無法被誤當成真實 archival 證據。同步改寫 `docs/sqlite-development.md:94-96`，說明 synthetic 通過不等於真實 gen-4 的 archival 證據。
- **測試**（`apps/data/test/acceptance-cli.test.ts`）：
  - 無 PG 正例：以 `vi.mock("@riftversus/database")` 讓 PG 的 `createDb` 一被呼叫就拋錯；env 中 `DATABASE_URL`、`LEAGUEPEDIA_USER_AGENT`、`LEAGUEPEDIA_MEDIA_HOSTS`、`LEAGUEPEDIA_ENDPOINT` 全部未設定；`runDataAcceptanceCheck([], {})` 回傳 `ready`、`input.kind === "synthetic"`，且 `createDb` 從未被呼叫。
  - 竄改拒絕：把 fixture 複製到暫存目錄後逐項竄改，每一項都回傳 `blocked` 並附對應的 blocker：source object 位元組被改（checksum 不符）、`source_objects.checksum` 被改、刪除一個 media 物件、`reviewed-snapshot.json` 的 `datasetVersion` 被改。
  - 設定錯誤：gen-4 模式只帶 `--canonical`、沒有 `--objects`；`LEAGUEPEDIA_ENDPOINT` 非法；`--canonical` 指向不存在的檔案（且不得因此建立該檔）。都回傳 `blocked`，blocker 符合 `/runtime configuration/i`。這組測試取代 `acceptance.test.ts:718-721` 現有的「`{}` 即 blocked」斷言，並同步改寫該測試。
  - golden：以 SQLite 路徑重新產生任務 2 的 `verifyAcceptanceSnapshot` 判定，與 golden 逐字比對。
  - public ID 齊全：把 `canonical-rows.json` 載入暫存 SQLite 後，以 `readonly` 連線執行 SQLite 版 `exportSnapshotFacts`，成功且沒有 `public ID missing`。
- **驗收**：
  - 在沒有 PG 服務、未設定 `DATABASE_URL` 的環境，`pnpm acceptance:archival` 以 synthetic fixture 回傳 `ready`。
  - 上述測試與 golden 比對通過；`apps/data/test/acceptance.test.ts` 的其餘既有案例照常通過。
- **本機驗證**：`rtk proxy env -u DATABASE_URL -u TEST_DATABASE_URL pnpm acceptance:archival`；`rtk proxy pnpm --filter @riftversus/data test test/acceptance-cli.test.ts test/acceptance.test.ts`。

### 任務 9：legacy 工具 image、匯入與 parity（R-DATA-40～42、R-DEP-43）

- **依賴**：任務 6、7、8a。
- **檔案**：
  - `Dockerfile`（新增；P1 只有 `legacy-tools` target，production target 在 P2 加入）
  - `compose.yaml`（既有）：`postgres` service 的 `profiles` 加入 `legacy-import`，image 維持 `postgres:17-bookworm`；新增 `riftversus-legacy-tools` service（`image: riftversus-legacy-tools:local`），只屬於 `legacy-import` profile，名稱對齊 R-DEP-10。
  - `apps/data/src/legacy/`（新增）：`cli.ts`（`fetch-checkpoint`、`import-postgres`、`parity`、`site-download`）、`media-fallback.ts`、`link-parity.ts`、`object-allowlist.json`（R-DATA-41 第 4 步的白名單，見步驟 3）
  - 指令名稱：repo 內與測試一律寫 `node apps/data/dist/legacy/cli.js …`；`Dockerfile` 在 image 內提供 `riftversus-legacy` 包裝指令（執行同一個 `cli.js`），對應規格 §6 的 `riftversus-legacy fetch-checkpoint|import-postgres|parity|site-download`。不在 `apps/data/package.json` 新增 `bin`。
  - `vitest.legacy.config.ts`（新增）、`vitest.integration.config.ts`（`exclude` legacy 測試）、`test/integration-config.test.ts`、根 `package.json`（`test:legacy` script）
  - 測試（新增）：`apps/data/test/legacy-import.integration.test.ts`、`legacy-parity.integration.test.ts`（需要 PG 17）；`apps/data/test/legacy-parity-normalize.test.ts`、`legacy-cli.test.ts`、`legacy-media-fallback.test.ts`（不需要 PG）
- **步驟**：
  1. **image**：`legacy-tools` target 基於 Node 24.12，內含 `postgresql-client-17` 與 PG 版 `apps/data`。`RIFTVERSUS_DATA_TOKEN` 只在執行當下注入（R-DATA-40），例如 `docker compose --profile legacy-import run --rm -e RIFTVERSUS_DATA_TOKEN riftversus-legacy-tools riftversus-legacy …`，不寫入 image layer 或 compose 檔。compose 的 `postgres` service 沿用既有的 `.env`（由 `.env.example` 複製）。
  2. **`fetch-checkpoint` 與 `site-download`**：
     - `fetch-checkpoint [--id <checkpoint tag>]`：未指定 `--id` 時沿用 `resolveLatestCheckpoint`（`checkpoint-release.ts:262`，只選最新 sequence）。指定時依 tag 取得該 checkpoint，沿用同一套 index、manifest 與 lineage 驗證（從 sequence 1 驗到該 sequence）。兩種方式都在下載後執行 `verifyCheckpoint`，並在報告記錄 checkpoint tag 與 sequence。
     - gen-4 模式的輸入檢查：`import-postgres` 完成後，轉換結果的最新 `dataset_versions.version` 必須等於 pinned archival snapshot 的 `datasetVersion`（`acceptance.ts:215`），不符就在執行 `acceptance:archival` 前失敗。
     - `site-download` 包裝既有的 `site download`，並一併提供封存 site 的驗證（manifest 與各檔 checksum，以及 `snapshot verify`）。R-DEP-43 的緊急復原依賴這項能力；P5 刪除被包裝模組時的保留方式見 §0.1 的 R-DEP-43 列。
  3. **`import-postgres`**（R-DATA-41 的 5 步，展開為下列 6 小步；`--source checkpoint|local`，`local` 的輸入是已驗證本機 DB 的 dump，加上它引用的物件封存與 checksum）：
     1. 在空的 PG 17 以既有的 `restoreDatabase` 還原 dump，接著執行 `migrateToLatest`，讓 schema 達到 migration 014 的最終狀態（早期的 checkpoint 或備份可能早於 migration 009–014）。記錄還原前後的 migration 版本。
     2. **凍結基準**：既定的 PG migrations（第 1 小步）完成後、任何匯出之前，依 R-DATA-42 的正規化計算 21 張表的逐表 row count 與 sha256，寫入報告作為 PG 基準。之後不得在 PG 上執行任何寫入，包括 `ensurePublicIds`。
        - public ID 缺漏視為輸入差異：任何 entity 或 team era 沒有 public ID 時，停止並回報缺漏的主體 id，不補配。舊 checkpoint 由 migration 010 配置的 ID 屬於既定 migrations 的結果，包含在基準內。
        - parity 的 PG 匯出路徑（`snapshot.ts:15` 會呼叫 `ensurePublicIds`）在基準完整時不寫入；匯出後重算逐表 sha256，必須等於基準，否則失敗。
     3. 目標 SQLite 檔一律以 `createSqliteDb({ mode: "writer" })` 開啟，以任務 6 的 `legacy-row-map` 在單一交易內複製 21 張表（`defer_foreign_keys=ON`，commit 前 `foreign_key_check`）。未註冊連線本地函式的連線無法插入授權表，即使是 `historical` 列也一樣（任務 4a 第 1 點）。
     4. 透過 `putImmutable` 寫入遷移輸入的所有物件與 `metadata.json`。
     5. **雙向對帳**（R-DATA-41 第 4 步）：
        - 正向：每個 `source_objects`／`media_objects` 參照都要有物件，key、checksum、大小與類型一致；產出初步的缺漏清單（第 6 小步可補取審閱媒體）。
        - 反向：`objects/` 中每個邏輯 key 的物件都要被 `source_objects` 或 `media_objects` 引用，否則必須列在 `object-allowlist.json`。`metadata.json` 是各邏輯 key 的附屬檔，不列入反向掃描。
        - 白名單：已提交的 JSON 陣列，每筆為 `{ key, checksum, reason }`，以 key 加 checksum 綁定，同名但內容不同的物件不會被放行；`reason` 必填，新增項目隨 PR 審閱。P1 初始為空陣列。
        - 未引用、也不在白名單的物件（孤兒物件）讓匯入失敗（fail closed），報告逐項列出其 key 與 checksum。
     6. 驗證被引用的媒體，並補取缺少的審閱媒體：
        - **驗證**：`media_assets` 引用的每個 `media_objects` 列都要驗證，包含 `is_current = false` 與不在目前 `data/overrides/media.json` 的列。位元組的 sha256、大小、類型必須等於該列的 `checksum`、`byte_size`、`content_type`；`rights_basis` 不為 null 時，`rights_basis.fileChecksum` 也必須等於 `media_objects.checksum`。位元組存在但不符時直接失敗，不得以補取掩蓋損毀。
        - **補取**：只適用於位元組缺少且 `rights_basis` 不為 null（審閱媒體）的情況。
          - 從遷移輸入自身的 `source_objects` 找出 `source_key` 以 `reviewed-media:sha256:` 開頭的列（`media-service.ts:77`），讀取其物件位元組，以 `ReviewedMediaManifestSchema` 解析。
          - 選出 `assets` 含有該 `source_url`、且 `rightsBasis.fileChecksum` 等於 `media_objects.checksum` 的 manifest。
          - 以該 manifest 的 `archive` 與**完整的** `assets` 呼叫 `downloadReviewedMedia`。原因：`media-archive.ts:37-38` 要求 ZIP 條目集合與傳入清單完全相同，只傳缺漏子集一定會失敗。
          - 取得後只保留缺漏的物件，重新套用驗證，再經 `putImmutable` 以相同的邏輯 key 與 `metadata.json` 寫入。
          - 不讀取目前的 `data/overrides/media.json`，不連 CDN。
        - **fail closed**：找不到對應的 manifest、manifest 的 source object 本身缺少、Release 不是已發布且 immutable、archive 與 pin 不符、缺少的物件 `rights_basis` 為 null，任一情況都讓匯入失敗，並列出缺漏的 key。
        - **token**：只有實際需要補取時，才讀取 `RIFTVERSUS_DATA_TOKEN` 並建立 `ReleaseStore`；沒有缺漏時，匯入不需要 token。
        - **對帳**：補取後重跑第 5 小步的雙向對帳，最終結果不得有任何缺漏或孤兒物件。報告逐物件標示 `origin: "input" | "media-release"`，補取的物件附上 Release tag。
     - 結束時以 `finalizeSingleFile` 收尾，之後才計算 sha256 並寫入報告。產出是獨立的單一 SQLite 檔與 `objects/` 目錄，P2 才成為 `lseq=1`（§0.1）。
  4. **`parity`**（R-DATA-42 全部子項，`--source checkpoint|local`，`--reviewed <path>` 選填、預設為 pinned 的 `data/acceptance/leaguepedia-t1-lpl-worlds-bo5.json`，傳給第 6 項的 `REVIEWED_ACCEPTANCE_PATH`）：輸出機器可讀的 parity 報告，每一項都有通過／失敗與差異位置，並記錄輸入種類、輸入 checksum 與 reviewed 檔的 sha256。
     1. **匯出比對**：PG 路徑與 SQLite 路徑在相同 `basePath`（`/RiftVersus/`）與相同 exporter 版本下，`snapshotId` 相等。輸入是 checkpoint 時，還要等於來自同一 checkpoint 的 Pages manifest；輸入是 `local` 時，改為等於 legacy 路徑對同一份 DB 的匯出（R-DATA-46 第 1 步）。
     2. **逐表比對**：先比 row count，再依欄位映射表正規化，按 PG 原有主鍵排序（複合鍵依欄位順序；`fact_mutation_authorizations` 以 `legacy_transaction_id`、`legacy_backend_pid` 重建），算 sha256。
     3. **欄位映射表**：`*_fold` 等於 fold(來源欄位)；匯入的授權列 `state` 全部為 `historical`；reservation 表為空。
     4. **public ID**：`entity_public_ids`／`team_era_public_ids` 與第 2 小步的 PG 基準逐列相同。另外以 `resolvePublicSubject`（`packages/domain/src/public-route.ts`）在兩條路徑匯出的公開 DB 上解析下列輸入，兩邊結果逐欄相等，且都解析到同一個 `id`／`teamEraId`：每個有 public ID 的主體以 legacy UUID 輸入；同一主體以 readable `public_id` 輸入；team era 以 `public_era_ids` 的 readable 輸入與 legacy UUID 輸入；正常成品中每個主體都有 public ID，所以 UUID fallback（`public-route.ts:19`）另以刻意省略一筆對應的公開成品 fixture 驗證，不從正常成品選取。
     5. **物件**：重跑步驟 3 第 5 小步的雙向對帳，沒有缺漏，也沒有不在白名單的孤兒物件；報告逐項列出孤兒物件與白名單命中的項目。
     6. **乾淨目錄驗收**（R-DATA-42「乾淨 volume 驗收」的 P1 版本，§0.1）：建立一個新的空目錄，只放入匯入產出的 SQLite 檔與 `objects/`，依序執行：
        - SQLite 路徑的 `snapshot export`（`CANONICAL_SQLITE_PATH`，任務 6），以及對其輸出的 `snapshot verify`；
        - 任務 7 的 SQLite `current-snapshot-acceptance`（`REVIEWED_ACCEPTANCE_PATH` 為 `--reviewed` 的值），涵蓋 R-DATA-42 的「current snapshot acceptance」「來源與歷史結果驗收」與媒體驗收：
          - 來源：`verifyFactProvenance`（`current-snapshot-acceptance.ts:501`）以最新 generation 驗證 fact provenance 與物件；
          - 歷史結果：`verifyHistoricalInvariant`（`:503`）以 reviewed 檔驗證歷史比較結果；
          - 媒體：`verifyPresentationAssets`（`:502`）比對媒體 metadata 與物件。
          - 這也是 `publish-run.ts:139-140` 每次正式發布執行的同一個指令，已知在最新資料上可以通過。
        - `acceptance:archival` 不在本項（R-DATA-43：它不是最新 checkpoint parity 的條件，原因見任務 8a 步驟 4），只在任務 8b 步驟 1 與本任務的 synthetic 匯入測試執行。
        - credits 驗收：`presentation/image-credits.html` 與 PG 路徑的匯出逐位元組相等，並等於 `renderMediaCredits(projection, basePath)` 的輸出。

        全部通過，這一項才算通過。
  5. **legacy 測試掛載**：
     - `vitest.legacy.config.ts`：`include: ["apps/data/test/legacy-*.integration.test.ts"]`，`fileParallelism: false`。setup file 在 `CHECKPOINT_TEST_SOURCE_DATABASE_URL` 或 `CHECKPOINT_TEST_TARGET_DATABASE_URL` 缺少時直接拋錯，不 `describe.skip`。
     - `vitest.integration.config.ts` 的 `exclude` 加入 `apps/data/test/legacy-*.integration.test.ts`，讓 legacy parity 只在 legacy 證據（與任務 12 的 legacy job）執行，P5 可以整組移除。
     - 根 `package.json` 新增 `"test:legacy": "pnpm build && vitest run --config vitest.legacy.config.ts"`。測試以子行程執行 `node apps/data/dist/legacy/cli.js`，所以需要先 build。
     - `test/integration-config.test.ts` 新增兩項斷言：legacy config 的 `fileParallelism` 為 `false`；integration config 排除 legacy 測試。
- **測試**：
  - **reviewed 檔規則**：每次以 fixture 執行的 `parity` 都以 `--reviewed` 傳入該 fixture 自己的 reviewed 檔：任務 2 的 fixture 用 `apps/data/test/golden/current-reviewed.json`，任務 8a 的 fixture 用 `data/fixtures/archival-gen4-synthetic/reviewed-snapshot.json`。只有任務 8b 的真實 checkpoint 使用 pinned 預設值。下列每個 parity 案例（含 008 狀態、unchanged run、`--source local`、刻意製造差異）都依此規則。
  - 匯入與 parity（`legacy-*.integration.test.ts`，需要 PG）：
    - 以任務 2 的 PG 載入器在 PG 建立資料（含它在 dump 之前呼叫的那一次 `ensurePublicIds`，屬於來源 DB 的準備，不是 `import-postgres` 的寫入），匯入 SQLite 後以 `parity --reviewed apps/data/test/golden/current-reviewed.json` 執行，全部通過，包含連結解析與第 6 項。
    - synthetic 匯入：把任務 8a 的 `canonical-rows.json` 以測試用 superuser 直接 INSERT 到 PG，經 `pg_dump`／`import-postgres` 後：
      - 以 `parity --reviewed data/fixtures/archival-gen4-synthetic/reviewed-snapshot.json` 跑第 4 步，全部通過；
      - 另外以任務 8a 的 gen-4 模式執行 `acceptance:archival --canonical <檔> --objects <目錄> --snapshot <同一份 reviewed 檔>`，回傳 `ready`。這一步是獨立測試，不屬於 parity 第 6 項。
    - 雙向對帳：在匯入輸入多放一個未被引用、也不在白名單的物件時，`import-postgres` 與 parity 第 5 項都失敗，並列出該物件的 key；把它以正確的 key 與 checksum 加入測試用白名單後通過；白名單的 checksum 與物件不符時仍失敗。
    - schema 版本：以 `createMigrator(db, { schema }).migrateTo("008_entity_search_indexes")` 建立 008 狀態的 PG dump，`import-postgres` 先遷移到 014 再匯入，parity 通過。
    - 含 unchanged run（`reused_dataset_version_id`）的 fixture，兩向引用保留、`foreign_key_check` 通過（§9.1「遷移匯入」）。
    - `--source local`：以 fixture DB 匯入，匯出比對的基準是 legacy 匯出，不是 Pages。
    - 匯入後授權表只有 `historical` 列，沒有任何 `active`／`consumed`；reservation 表為空。
    - public ID 缺漏的輸入：已在 migration 014、但缺一筆 entity public ID 的本機封存（`--source local`），`import-postgres` 停止並指出缺漏的主體 id；PG 端沒有任何寫入（逐表 sha256 等於基準）。
    - UUID fallback：以刻意省略一筆 `public_ids` 對應的公開成品 fixture，`resolvePublicSubject` 以 UUID 輸入解析到該主體。
    - 產出目錄沒有 `-wal`／`-shm`；以 `readonly` 重新開啟時 `journal_mode` 為 `delete`；重算的 sha256 與報告相同。
    - 刻意製造差異時，`parity` 逐項失敗並指出差異所在：改一列、刪一個物件、改一個 public ID、毫秒精度時間、打亂列順序（雜湊不變，證明排序以主鍵為準）、SQLite 匯出的 `public_era_ids` 把一個 era 指到另一個 `team_era_id`（連結解析失敗）、乾淨目錄中少一個媒體物件（第 6 項失敗並指出物件 key）、`image-credits.html` 被改動（credits 驗收失敗）。
    - `site-download`：竄改一個封存 site 檔案時，驗證失敗。
    - `fetch-checkpoint`（`legacy-cli.test.ts`，fake `ReleaseStore` 同時含歷史與最新兩份 checkpoint）：未指定 `--id` 時選到最新；`--id` 選到歷史那一份；`--id` 不存在、或該 sequence 之前的 lineage 斷裂時失敗。gen-4 輸入檢查：dataset version 與 pinned snapshot 不符時，在 archival 驗收前失敗。
  - 正規化與 CLI（`legacy-parity-normalize.test.ts`、`legacy-cli.test.ts`，不需要 PG）：正規化 sha256 規則、時間 6 位小數、BigInt 十進位字串、boolean `1/0`；CLI 參數解析；token 只從執行當下的 env 讀取。
  - 媒體補取（`legacy-media-fallback.test.ts`，不需要 PG，fake `ReleaseStore` 沿用 `apps/data/test/media-archive.test.ts` 的寫法）：
    - 正例：遷移輸入缺少一個審閱媒體的位元組，manifest 存在於輸入的 source object，Release 提供含完整 assets 的 ZIP。匯入完成，報告標示 `origin: "media-release"`，最終對帳無缺漏。
    - 正例：舊 checkpoint 保留、`is_current = false`、且不在目前 `data/overrides/media.json` 的物件，只以輸入自身的 `media_objects`／`media_assets` 驗證通過，`ReleaseStore` 未被呼叫。
    - 正例：沒有缺漏時，env 不含 `RIFTVERSUS_DATA_TOKEN` 也能匯入，`ReleaseStore` 工廠未被呼叫。
    - 反例：位元組存在但 checksum 不符時直接失敗，`ReleaseStore` 未被呼叫；Release ZIP 內的位元組與 `media_objects.checksum`、`rights_basis.fileChecksum` 或 `content_type` 不符；Release 是 draft 或 `immutable !== true`；遷移輸入缺少 `reviewed-media:` source object（也不讀取目前的 `media.json`）；缺少的物件 `rights_basis` 為 null；需要補取時沒有 token，錯誤訊息明確。
- **驗收**：
  - `docker build --target legacy-tools .` 成功。
  - `apps/data/src/legacy/object-allowlist.json` 已提交（P1 初始為空陣列）。
  - `docker compose --profile legacy-import` 能在本機以 fixture 跑完匯入、parity、連結解析與乾淨目錄驗收（`--reviewed` 依上述 reviewed 檔規則），並在 PR 附上輸出。
  - legacy 證據中 `legacy-*.integration.test.ts` 全部通過；上述不需要 PG 的測試通過；`test/integration-config.test.ts` 通過。
- **本機驗證**：`rtk proxy docker build --target legacy-tools -t riftversus-legacy-tools:dev .`；`rtk proxy docker compose --profile legacy-import up -d postgres` 後以 `riftversus-legacy-tools` service 執行匯入與 parity；legacy 證據；`rtk proxy pnpm --filter @riftversus/data test test/legacy-media-fallback.test.ts test/legacy-parity-normalize.test.ts test/legacy-cli.test.ts`。

### 任務 8b：真實 checkpoint 的維運證據（R-DATA-43「真實 gen-4 證據」、R-DATA-42）

- **依賴**：任務 8a、9。本任務需要 token，由維運者在本機執行，不在 PR CI 執行。
- **步驟**：
  1. **gen-4 archival**（R-DATA-43）。完整指令（compose、token 注入、容器路徑）見 `docs/sqlite-development.md`（任務 12）。
     1. **確認來源**（每次實跑，不得引用先前的查證代替）：
        - 逐一檢查所有 published checkpoint：下載 database dump 並核對 manifest 的 checksum，還原到拋棄式 PG 17，記錄 `dataset_versions` 的最新版本與 generation、pinned 版本的 generation。清單存在私有位置並記錄 sha256。
        - 盤點維運者持有的本機與離線備份，記錄範圍與排除理由。
        - 依 R-DATA-43 判定。沒有可取得的來源時，略過下列 2～4，仍要做第 5 項與步驟 2。無法判定的候選維持待處理。
     2. 有來源時，以任務 9 的 `riftversus-legacy-tools` image 轉成 SQLite 檔與 `objects/` 目錄，`RIFTVERSUS_DATA_TOKEN` 只在執行當下注入：
        - checkpoint 來源：`fetch-checkpoint --id <tag> --out <dir>`，再 `import-postgres --source checkpoint --input <dir> --out <out> --gen-4`。
        - 備份來源：還原資料庫並備齊引用物件，以 `pnpm data checkpoint pack <dir>` 封存，再 `import-postgres --source local --input <dir> --out <out> --gen-4`。產出只供本驗收。
     3. 以任務 8a 的 gen-4 模式執行 `node apps/data/dist/acceptance-cli.js --canonical <轉換後 SQLite> --objects <objects 目錄>`（image 內是 `/app/apps/data/dist/acceptance-cli.js`），並設定 `LEAGUEPEDIA_ENDPOINT=https://lol.fandom.com/api.php`。
     4. 留存證據：checkpoint ID 或備份識別、`input.canonicalSha256`（在 `finalizeSingleFile` 之後計算，作為 §0.1 交給 P3 重新驗證的 checksum）、`objects/` 的 sha256 清單、完整的驗收輸出（`input.kind` 必須為 `gen-4`）。依 R-DATA-43 把整組檔案存放在維運者控制的私有位置（§0.1）。
     5. 交接（有無來源都要做）：寫入 ADR-0002 的「P1 交給後續 phase 的重新驗證」小節（§3 第 6 項）。有來源時寫 tag 或備份識別、`input.canonicalSha256` 與完整重跑指令，供 P3 納入備份集與 P5 之後重跑；沒有時寫 R-DATA-43 的留存紀錄與涵蓋缺口。
  2. **最新 checkpoint parity**（R-DATA-42）：以 `fetch-checkpoint` 取得最後一份 verified checkpoint，執行 `import-postgres` 與 `parity --source checkpoint`（`--reviewed` 用預設的 pinned reviewed snapshot）。parity 包含連結解析與乾淨目錄驗收；pinned 檔只交給第 6 項的 current-snapshot acceptance（`verifyHistoricalInvariant`），不執行 `acceptance:archival`（任務 9 步驟 4 第 6 項）。最新 checkpoint 沒有對應的 site 時，不得改用較舊的 checkpoint 充當最新證據。若有從私有 media Release 補取的物件，報告逐一列出物件 key 與 Release tag。真實 checkpoint 的雙向對帳若發現孤兒物件（例如 sync run 失敗前已由 `putImmutable` 存入的物件），經維運者確認後以 `{ key, checksum, reason }` 加入 `object-allowlist.json`，只記錄 key 與 checksum，不含私有內容，隨 P1 PR 審閱後重跑。
- **驗收**：
  - gen-4：有可取得的來源時，驗收輸出為 `ready`，且 `input.kind` 為 `gen-4`；沒有時，R-DATA-43 的兩項成立條件都已核實、留存紀錄齊全，並明寫「真實 gen-4 證據：未取得」。
  - 最新 checkpoint 的 parity 全部通過。
  - 兩項紀錄都寫在 P1 PR 中：checkpoint ID、checksum、報告的 sha256 與結果摘要；原始輸出另存私有位置，不貼私有資料。

### 任務 10：R-DATA-46 的 P1 輸入清單

規格在 R-DATA-46 第 1 步指定兩份清單「在 P1 定義」。這兩份清單是 D11 決策（§4）的輸入，P5 cutover 的同源後繼判定也依它們執行。

- **依賴**：任務 6、9（沿用任務 9 的逐表正規化與物件對帳）。
- **檔案**（新增）：`packages/database/src/sqlite/successor-rules.ts`（機器可讀清單）、`docs/sqlite-successor-rules.md`（人工審閱用說明）、`apps/data/src/legacy/successor-check.ts`、`apps/data/test/legacy-successor-check.test.ts`（比對已正規化的列資料，不需要 PG；若需要 PG 的部分，依 §0.2 命名為 `legacy-successor-check.integration.test.ts`）。
- **步驟**：
  1. **合法變更清單（預設拒絕）**：逐一檢查現行 repositories（`packages/database/src/repositories/sync.ts`、`public-ids.ts`）與 `001_initial.ts` trigger／function 的每一個 `INSERT`、`UPDATE`、`DELETE` 與 upsert，把 21 張表逐表歸入下列一類，每一項附上程式碼位置。沒有歸類的表一律視為不可變。除了 `game_players` 的 roster 替換，任何表出現 checkpoint 既有列被刪除，都判為分岔。

     | 類別 | 規則 | 表與寫入點 |
     | --- | --- | --- |
     | (A) append-only 與 public ID 表 | 只能多出新列 | `source_objects`（`sync.ts:82-86`）、`override_applications`（`:469`）、`override_application_runs`（`:471`）、`fact_mutation_audits`（`:507`、`:514`；trigger `001_initial.ts:372-377`）、`media_objects`（`:483`）、`dataset_versions`（`:167`）、`entity_public_ids`、`team_era_public_ids`（`public-ids.ts:14`、`:24`） |
     | (B) 只插入、既有列不可變 | 可以多出新列，checkpoint 既有列正規化後完全相同 | `entity_aliases`（`sync.ts:437`、`:443`；檢查 `:436`、`:442`）、`team_eras`（`:449`／`:448`）、`team_region_history`（`:454`／`:453`）、`tournaments`（`:461`／`:460`）、`coverage_status`（`:169`）、`fact_mutation_authorizations`（`001_initial.ts:300`，由 `sync.ts:499` 呼叫；每次合法授權修正都會新增列） |
     | (C) 可變欄位 | 只有列出的欄位、依列出的轉移可以不同 | 見下列 |
     | (D) fact 表 | 只能由 audit 鏈證明 | `series_facts`、`game_facts`（upsert `sync.ts:506`、`:513`；retire `:262`、`:269`） |
     | (E) `game_players` | roster 替換，沒有 audit | 見下列 |

     - (C) 的欄位與轉移：
       - `sync_runs`：新列（`sync.ts:24`）。checkpoint 中 `status='running'` 的列可以轉為 `succeeded` 並寫入 `finished_at`，unchanged 路徑另寫 `reused_dataset_version_id`（`:110`、`:174`）；也可以轉為 `failed` 並寫入 `finished_at` 與 `error`（`:518`）。已是 `succeeded`／`failed` 的列不得改變。
       - `media_assets`：新列（`:492`）；既有列只有 `is_current` 可以改變（`:489-490`、`:493`），其餘欄位受 `:487-488` 保護。
       - `entities`：新列與 upsert（`:422-431`）。`kind` 與 `slug` 不變（`:365`、`:374`）。`player_id` 只能由 null 補為非 null（`:430`、`:377-379`）。`canonical_name` 只在 `kind='player'`、且該 DB 中 `player_id` 非 null 時可以改變，也就是真名採納（`:327-329`、`:368-371`）。
       - `source_cursors`：規格（R-DATA-46 第 1 步）點名為合法可變，但現行 repositories 沒有寫入點（只見於 `001_initial.ts:192-198` 與 `packages/database/src/types.ts:221`）。依規格允許新增列，以及 `cursor_value`／`updated_at` 改變；`docs/sqlite-successor-rules.md` 明列「無現行寫入點」。
     - (E) 允許 `DELETE`（`sync.ts:157-158`）、`INSERT`，以及 upsert 改變 `side`／`team_entity_id`（`:161-163`）。這一類沒有 audit 可以證明來源，判定只是依 `publishDataset` 前置條件做的結構一致性檢查，不是 provenance 證明；`docs/sqlite-successor-rules.md` 必須明文寫出這項限制。條件：
       - roster 有差異的每個 `game_id` 都存在於該 DB 的 `game_facts`；
       - 該 DB 有 checkpoint 之後的新 `dataset_versions`，其 `sync_run` 的 provider 等於該 game 的 provider（`:146-147`）；
       - 差異後該 game 的每一列，`team_entity_id` 都等於其 `side` 對應的 `side_a_team_id`／`side_b_team_id`（`:156`），`player_entity_id` 的實體類型為 `player`；
       - 刪除只能以整份 roster 替換的形式出現：全部刪除（`:157`），或刪除不在新 roster 內的 player（`:158`）。
  2. **audit payload 比較欄位清單**：列出 `series_facts`／`game_facts` 兩種 audit 各自的欄位：新增時的 audit 由 app 寫入、只含寫入欄位（`sync.ts:505-507`、`:512-514`）；修改時的 audit 由 trigger 寫入、含完整列（`001_initial.ts:370-377`）。並定義正規化後的比較欄位。
  3. 在 legacy 工具中實作 `successor-check`，依 R-DATA-46 第 1 步的四個條件逐項判定，輸出「同源後繼」或「分岔」與逐項證據：
     1. (A) 類表只多新列；
     2. `dataset_versions` 延續 generation；
     3. (B)(C)(E) 類只有清單允許的變更；
     4. fact 差異由 audit 鏈逐筆證明，而且每筆 audit 引用的 `source_objects`／`override_applications` 都存在於該 DB 並通過來源驗證：`source_objects` 依 R-DATA-41 第 4 步對帳物件的 key、checksum、大小與類型；`override_applications` 的 `checksum` 等於封存中對應審閱輸入的 checksum。

     報告開頭記錄輸入綁定資訊，供 P5 機械比對 R-DATA-46「輸入綁定」：checkpoint ID 與 sequence、本機 DB dump 與封存（`backups/pre-cutover-local-<ts>/`）的 sha256、`successor-rules.ts` 清單的版本與 hash。P1 只交付工具與測試；實際比對、核准與綁定檢查在 P5 執行（§4 D11）。
- **測試**：
  - 同源後繼：只新增列；合法切換 `is_current`；`sync_runs` 由 `running` 轉為 `succeeded`／`failed`；player 真名採納與 `player_id` 由 null 補齊；(B) 類表只多新列，`fact_mutation_authorizations` 隨授權修正新增列；generation 不變、只改 `played_at` 的授權修正；checkpoint 之後新增、再經授權修正的 fact；正常 roster 替換（同一 game 刪除部分 player、新增 player、改變 `side`／`team_entity_id`，且有對應 provider 的新 publication）；以空 roster 刪除該 game 的全部 `game_players`。
  - 分岔：
    - append-only 表的既有列被改或被刪；同一 generation 有不同版本；audit 鏈斷裂；現值與最後一筆 `new_payload` 不符；
    - 引用的來源不存在；來源紀錄存在但來源驗證失敗（物件缺少，或 checksum／大小／類型與 `source_objects` 不符；`override_applications.checksum` 與封存的審閱輸入不符）；
    - 修改了不在清單內的欄位，例如 `media_assets.attribution`、team 的 `canonical_name`、`player_id` 由非 null 改為其他值、已 `succeeded` 的 `sync_runs`；
    - (B) 類表的既有列被改（例如 `entity_aliases.display_name`）；
    - `game_players` 的 `team_entity_id` 與其 `side` 不一致；roster 改變但沒有對應 provider 的新 publication；`game_players` 以外的表刪除了 checkpoint 既有列。
- **驗收**：
  - 兩份清單已提交；21 張表都有分類，每一項都附 `file:line`，`source_cursors` 標明「無現行寫入點」。
  - 上述每個案例的判定正確；報告包含 checkpoint ID、DB／封存 sha256 與清單 hash。
- **本機驗證**：`rtk proxy pnpm --filter @riftversus/data test test/legacy-successor-check.test.ts`。

### 任務 11：ADR-0002 定稿

- **依賴**：任務 1～10（含 4a、4b、8a、8b）。
- **檔案**：`docs/aegis/adr/ADR-0002-docker-sqlite-self-hosted-deployment.md`（任務 1 建立的草稿，本任務定稿）；`docs/aegis/INDEX.md` 的列由任務 1 新增，標題改變時才更新。
- **內容**：
  - 格式完整沿用 ADR-0001：開頭的 `Status`、`Date` 兩行，以及 Source Evidence、Context、Decision、Alternatives Considered、Consequences、Compatibility Boundary、Retirement Impact、Baseline Sync、Evidence References、Boundary 十個章節。
  - Status：P1 PR 核准後為 accepted。Decision 逐條寫明生效 phase：SQLite canonical 與 legacy 工具在 P1；`apps/server` 與 `/api/v1` 在 P2；worker、排程與備份在 P3；取代 Actions、Pages、private checkpoint Release 與 HTTPVFS 的條款在 P5 cutover 完成時。各條生效之前，ADR-0001（含 2026-10-03 amendment）仍是生產路徑的依據。
  - 逐條取代 §4 表中標為「取代」或「依本次需求變更，刻意重新引入」的 ADR-0001 條款，寫明新的相容契約、終止條件與退場時點（§4 結尾）。
  - 記錄 §13 Contract changes 列出的新增與行為變更。
  - Retirement Impact：PG migrations 在 P5 後移到 `docs/archive/postgres-migrations/`；`legacy-tools` target、`legacy-import` profile 與 `site-download` 在 R-DEP-43 的期限屆滿時，由 ADR-0002 宣告終止並刪除；差異 oracle 改由 golden 取代；`acceptance:archival` 改以 SQLite 輸入驗收（CI 用 synthetic fixture；固定的 gen-4 轉換檔僅在可取得時，R-DATA-43）。
  - 整理草稿中已追加的 P1 定案與已知差異：任務 1 的驅動定案；任務 4a 的授權機制與信任邊界（引用任務 4a 第 7 點）；任務 3 的 `known-difference` 條目、控制字元集合與 locale；`recursive_triggers=ON` 作為 R-DEP-24 之外的補充；任務 6 的 FTS5 判定；任務 7 步驟 4 的 blocker 訊息差異。
  - Consequences 段落新增「P1 交給後續 phase 的重新驗證」小節，逐列對應 §0.1 的每一列（需求、P1 交付、承接 phase、重新驗證方式），作為後續 phase 計畫的引用來源（本計畫 §3 第 6 項）。
  - Evidence References：任務 1 的驅動量測、任務 4b／6 的拒絕對照表、任務 6 的 FTS5 量測、任務 9 與 8b 的 parity 報告 checksum、任務 8b 的 gen-4 驗收證據摘要（checksum 與結果），或 R-DATA-43 的「未取得」查證紀錄。
  - ADR-0001 關於 facts provider、媒體權利與生成頭像的決策不變。
- **驗收**：
  - `Status`、`Date` 與十個章節齊全。
  - §4 中每一列「取代」與「重新引入」都在 ADR-0002 有對應段落，並寫明生效 phase。
  - §13 的每一項 contract change 都有記錄；R-DEP-43 的 30 天終止條款已記錄。
  - 任務 3 的每一筆 `known-difference` 與任務 7 的 blocker 訊息差異都有對應段落。
  - Consequences 的重新驗證小節與 §0.1 逐列一致，沒有遺漏。

### 任務 12：CI 與文件

- **依賴**：任務 1～11。
- **檔案**：`.github/workflows/ci.yml`、`test/github-ci.test.ts`、`docs/sqlite-development.md`（既有檔案，增補章節）。
- **步驟**：
  1. **`verify` job 維持不變**：保留 PG service、PG 17 client、checkpoint DB 與現有步驟（`node-version` 已由任務 1 調整）。`test/github-ci.test.ts` 的既有斷言全部不改。
  2. **新增 `sqlite` job**（D1；R-DATA-43「PR CI」）：
     - 不設 `services`；job 與 step 都不設 `DATABASE_URL`、`TEST_DATABASE_URL`。
     - 使用與 `verify` 相同的三個 pinned action（checkout、pnpm/action-setup、setup-node），依序執行 `pnpm install --frozen-lockfile`、`pnpm build`。
     - step「Run SQLite canonical suites without PostgreSQL」：`pnpm --filter @riftversus/database test && pnpm --filter @riftversus/data test`。
     - step「Run archival acceptance with synthetic fixture」：`pnpm acceptance:archival`（不帶參數即任務 8a 的 synthetic 模式，不需要任何 secret）。
  3. **新增 `legacy` job**（§9.1「Legacy parity：在 CI 的 legacy job 中執行」；P5 依 §10 刪除）：
     - `services.postgres.image: postgres:17`，healthcheck 與 `verify` 相同；job env 設定 `CHECKPOINT_TEST_SOURCE_DATABASE_URL` 與 `CHECKPOINT_TEST_TARGET_DATABASE_URL`，值與 `verify` 相同（拋棄式）。
     - 步驟依序為：checkout、pnpm、setup-node（同一組 pinned action）→ `pnpm install --frozen-lockfile` → step「Install PostgreSQL 17 client tools for legacy parity」（與 `verify` 不同名，避免既有測試以名稱尋找 step 時產生歧義）→ `pnpm build` → 以 `psql` 建立兩個拋棄式 DB → step「Build legacy tools image」：`docker build --target legacy-tools -t riftversus-legacy-tools:ci .` → step「Run legacy import and parity on fixtures」：`pnpm test:legacy`。parity 報告輸出到 job log。
     - 不使用 `docker compose`／`docker run`（`test/github-ci.test.ts:63`），也不使用其他 action（`:78` 的白名單不放寬，因此不上傳 artifact）。legacy CLI 在 runner 上以 Node 搭配 PG 17 service 執行；image 本身的執行由任務 9 以 `docker compose --profile legacy-import` 在本機驗收。
     - 不設 `RIFTVERSUS_DATA_TOKEN`，不引用 `secrets.`（`:62`）。fixture 測試的 media 補取一律使用 fake `ReleaseStore`。
  4. **`test/github-ci.test.ts` 只新增斷言**：
     - `it("runs SQLite suites and synthetic archival acceptance without PostgreSQL")`：`jobs.sqlite.services` 為 undefined；`jobs.sqlite.env` 不含 `DATABASE_URL`／`TEST_DATABASE_URL`；該 job 的 `run` 含有一行完全等於 `pnpm acceptance:archival`。
     - `it("runs legacy parity in a dedicated PostgreSQL 17 job")`：`jobs.legacy.services.postgres.image` 為 `postgres:17`；該 job 的 `run` 含有 `docker build --target legacy-tools` 與 `pnpm test:legacy`。
     - 既有的 `docker compose|docker run`、`secrets.`、action 白名單斷言保持不變，並自動涵蓋新 job。
  5. **`docs/sqlite-development.md`**：P5 前現有的 HTTPVFS 內容仍然有效，不刪改（全文改寫留到 P5，§10）。增補三個章節：SQLite canonical 的開發與測試（含 `CANONICAL_SQLITE_PATH`）；`acceptance:archival` 的 synthetic 與 gen-4 兩種模式（含沒有可取得的 gen-4 來源時的查證與紀錄，R-DATA-43）；legacy 匯入與 parity 的操作（compose `legacy-import` profile、token 只在執行當下注入）。
- **驗收**：
  - `ci.yml` 通過 `test/github-ci.test.ts`（在 `pnpm test` 內）；有 `actionlint` 時一併通過。
  - Actions 恢復前，以下本機等價指令全部通過並在 PR 附上輸出，作為合併條件。這份清單與 `ci.yml` 的三個 job 一一對應；integration 與 legacy 的輸出必須顯示 suite 沒有被 skip：
    - `verify`：`rtk proxy pnpm install --frozen-lockfile`、`rtk proxy pnpm build`、`rtk proxy pnpm typecheck`、`rtk proxy pnpm lint`、unit 證據、`rtk proxy node --test scripts/static-network-profile.test.mjs`、PG integration 證據（PATH 使用 PG 17 的 `pg_dump`／`pg_restore`）、`rtk proxy pnpm --filter @riftversus/web build`、`VITE_BASE_PATH=/RiftVersus/ rtk proxy pnpm test:e2e`。
    - `sqlite`：`rtk proxy pnpm --filter @riftversus/database test`、`rtk proxy pnpm --filter @riftversus/data test`、`rtk proxy env -u DATABASE_URL -u TEST_DATABASE_URL pnpm acceptance:archival`（不啟動任何 PG 服務）。
    - `legacy`：`rtk proxy docker build --target legacy-tools -t riftversus-legacy-tools:dev .`、legacy 證據。

## 3. P1 完成條件

以下全部成立，P1 PR 才可合併：

1. 任務 1～12（含 4a、4b、8a、8b）的驗收全部通過，且每一項都在 PR 中附上 §0.2 證據指令的輸出（8b 附維運者留存的 checksum 與結果）。
2. 舊發布路徑回歸：unit 證據、PG integration 證據與 `pnpm test:e2e` 照常通過；`publish.yml` 與 Pages 沒有任何變更。
3. 任務 8b 的兩項真實 checkpoint 證據已記錄：gen-4 archival 為 `ready`，或依 R-DATA-43 核實兩項成立條件後記為「未取得」並附查證紀錄；最新 checkpoint 的 `import-postgres` 與 `parity`（含雙向物件對帳、連結解析，以及以 current-snapshot acceptance 執行的乾淨目錄驗收；不含 `acceptance:archival`，R-DATA-43）全部通過，補取的物件逐一列出 key 與 Release tag。PR 只留存 checksum 與結果，不貼私有資料。
4. 拒絕對照表沒有 `pending`（§0.3）；附錄 B 每一列都有通過的 SQLite 對應或排除理由。
5. ADR-0002 已定稿並提交（任務 11）。
6. §0.1 列出的每一項重新驗證，都已寫入 ADR-0002 Consequences 的「P1 交給後續 phase 的重新驗證」小節（任務 11），可在 P1 PR 內逐列核對；P2、P3、P5 的計畫必須引用這一節。

## 4. 待使用者決定的事項

- **D11：已分岔本機資料的處理（P5 cutover 前必須由使用者核准）**
  - 規格的建議預設：已分岔的本機資料不自動整併。遷移輸入固定為正式 checkpoint，分岔資料完整封存、永久保留，cutover 後以新的 run 重新取得。這是 G6 的明文例外。替代方案是開發雙 lineage 的受控整併工具。
  - 決策輸入：任務 10 的兩份清單與 `successor-check` 工具。報告記錄 checkpoint ID、DB／封存 sha256 與清單 hash。
  - 核准分兩層，時點不同：
    1. **政策選擇**（採規格預設，或改做整併工具）：P5 計畫定稿前由使用者決定，並記錄在 P5 計畫中。若選整併工具，另開規格 PR，不在 P5 內就地實作。
    2. **分岔差異紀錄的核准**（R-DATA-46 第 1 步「分岔處理」）：先在 P5 執行第 1 步，以 R-DATA-42 的逐表雜湊比較本機 DB 與 checkpoint，建立 `backups/pre-cutover-local-<ts>/` 封存與 checksum，並以 `successor-check` 產出判定與逐表差異報告。判定為分岔時，使用者才依這份報告核准決策紀錄；核准紀錄綁定該報告的 checkpoint ID 與封存 checksum，寫入 P5 的 PR。判定為同源後繼時沒有這一層核准，但判定同樣綁定上述輸入。
  - 輸入綁定（R-DATA-46 第 1 步「輸入綁定」、第 3 步）：第 3 步 `archive resolve` 鎖定 checkpoint 後，比對它與核准紀錄綁定的 checkpoint ID，並重算封存 checksum 比對。checkpoint 不同、封存 checksum 改變，或判定所依據的清單 hash 改變時，就重做第 1 步，包括重新判定、產生新報告與重新核准。綁定一致之前，不得進入第 4 步（重新遷移）。
  - 時點：不阻擋 P1～P4。P1 只交付任務 10 的清單、工具與其輸出的綁定資訊。實際比對、核准與綁定檢查都在 P5 執行，並記錄在 P5 的計畫與 PR。未核准、或綁定不一致時，不得進入 cutover。

## 5. 風險

| 風險 | 緩解 |
| --- | --- |
| `node:sqlite` 仍是 experimental，行為可能隨 Node 版本改變 | 鎖定 Node 小版本，升級時跑完整測試（R-DATA-03）；任務 1 保留 `better-sqlite3` 作為備案 |
| 授權機制若有漏洞，會讓 fact 被無稽核地修改 | writer 連線本地函式、一次性 ticket、部分唯一索引與授權表狀態 trigger 在 DB 層 fail closed（任務 4a），信任邊界見任務 4a 第 7 點；拒絕測試逐條對照 PG（§0.3）；機制無法滿足不變式時停止並開規格 PR |
| `REPLACE` 繞過 append-only 與 public ID trigger | writer 固定 `recursive_triggers=ON`（任務 3），10 張表各有 REPLACE 拒絕測試（任務 4b），repository 不使用 `REPLACE` |
| golden oracle 若在 SQLite 工作之後才產生，或含執行當下的時間與隨機 id，會失去比對意義 | 任務 2 必須在任務 6 之前完成並提交；fixture 固定所有 UUID 與時間，並以兩次獨立產生逐位元組一致驗收 |
| 依賴 PG 的測試命名錯誤，在本機被靜默略過 | §0.2 的命名規則與 `test/test-naming.test.ts`；證據指令要求 skipped 為 0 |
| 真實 checkpoint 的 schema 早於 migration 014 | `import-postgres` 還原後先 `migrateToLatest`，並以 008 狀態的 dump 測試（任務 9） |
| 單一 P1 PR 體積大，審查困難 | 任務以可獨立驗證的 commit 交付，PR 內附任務對照與各自的驗證輸出 |
| 真實 checkpoint 含私有資料 | 只在 legacy 工具 image 內處理，token 執行當下注入、且只在需要補取媒體時讀取；PR 只記錄 checksum 與結果 |

## 附錄 A：PG 拒絕案例盤點（§0.3 對照表的初始內容）

格式為「id 行號 案例 → 負責任務」。`n/a` 的理由寫在同一列。

**`packages/database/test/migrations.integration.test.ts`**

「creates the canonical schema idempotently and enforces fact integrity」（:28）：

| id | 行號 | 案例 | 任務 |
| --- | --- | --- | --- |
| M01 | 183-189 | `entities.kind` 非法值 | 4b |
| M02 | 193-195 | `canonical_name` 121 字 | 4b |
| M03 | 196-198 | `canonical_name` 含控制字元 U+0001 | 4b |
| M04 | 227-229 | UPDATE `player_id` 為前空白、後空白、空字串、純空白（4 例） | 4b |
| M05 | 232-240 | INSERT player 帶上述 4 種 `player_id` | 4b |
| M06 | 243-246 | team 實體設定 `player_id` | 4b |
| M07 | 247-254 | `team_eras.team_entity_id` 指向 player（R-DATA-12） | 4b |
| M08 | 263-271 | `tournaments.category` 非法 | 4b |
| M09 | 273-288 | `best_of=2` 完賽 1:0，由 013 之後的 `completed_result` 拒絕 | 4b |
| M10 | 289-310 | 不可能比分 BO1 4:0、BO3 3:2、BO5 7:6 | 4b |
| M11 | 311-326 | `series_facts.side_a_team_id` 為 player（R-DATA-12） | 4b |
| M12 | 327-335 | `team_region_history.region_entity_id` 為 team（R-DATA-12） | 4b |
| M13 | 336-352 | `series_facts.side_a_region_id` 為 team（R-DATA-12） | 4b |
| M14 | 361-369 | `entity_aliases` 的 (provider, source_key) 重複 | 4b |
| M15 | 384-390 | 未授權 UPDATE `series_facts`（R-DATA-10） | 4b |
| M16 | 415-420 | UPDATE `source_objects` | 4b |
| M17 | 421-423 | DELETE `source_objects` | 4b |
| M18 | 424-429 | UPDATE `override_applications` | 4b |
| M19 | 430-432 | DELETE `override_applications` | 4b |
| M20 | 433-449 | 以 decoy schema 同名表的 regclass 授權 | 4b，`replaced`：PG schema／regclass 專屬，以「`fact_table` 與 trigger 所屬表不符」取代 |
| M21 | 450-462 | 以 session 層 `set_config` 的 GUC 偽造 provenance | 4b，`replaced`：PG GUC 專屬，以「無授權列」與「跨交易殘留授權」取代 |
| M22 | 530-535 | UPDATE `fact_mutation_audits` | 4b |
| M23 | 536-540 | DELETE `fact_mutation_audits` | 4b |
| M24 | 541-556 | 比分 0:2 但 winner 為 side A | 4b |
| M25 | 558-570 | `game_facts.winner_team_id` 不屬於任一方 | 4b |
| M26 | 582-590 | `game_players.side` 非法 | 4b |
| M27 | 591-598 | `game_players.player_entity_id` 為 team（R-DATA-12） | 4b |

其他 describe：

| id | 行號 | 案例 | 任務 |
| --- | --- | --- | --- |
| M28 | 664 | player ID 有損 downgrade | n/a：SQLite 只有單一 baseline（R-DATA-01），沒有 down migration |
| M29 | 728 | 並發寫入 player ID 後拒絕 downgrade | n/a：同 M28，且依賴 PG 鎖 |
| M30 | 795 | override provenance 有損 downgrade | n/a：同 M28 |
| M31 | 847 | media object 多擁有者有損 downgrade | n/a：同 M28 |
| M32 | 872-878 | UPDATE `media_objects` 的 checksum、content_type、byte_size，以及 DELETE（R-DATA-11） | 4b |
| M33 | 902 | retired series／game 有損 downgrade | n/a：同 M28 |

**其他 `packages/database/test/` 檔案**

| id | 檔案:行號 | 案例 | 任務 |
| --- | --- | --- | --- |
| H01 | `historical-formats`:40-42 | BO2 完賽 2:1（`completed_result`） | 4b |
| H02 | `historical-formats`:45-48 | 有 BO2 fact 時拒絕 downgrade | n/a：同 M28 |
| E01 | `media-era`:36-43 | 同一 object 變更 `rights_basis`（`Immutable media rights`，`sync.ts:488`） | 6 |
| E02 | `media-era`:44-46 | downgrade 至 010 被拒 | n/a：同 M28 |
| P01 | `public-ids`:35 | UPDATE `entity_public_ids`（R-DATA-12） | 4b |
| P02 | `public-ids`:36 | DELETE `entity_public_ids` | 4b |
| P03 | `public-ids`:37-39 | downgrade 至 009 被拒 | n/a：同 M28 |
| P04 | `public-ids`:28-34 | backfill 碰撞、後來者不改變既有擁有權、重複呼叫冪等（正例，`assertions: 0`） | 5 |
| S01 | `sync-publication`:28 | `recordSourceObject` 的 checksum 衝突 | 6 |
| S02 | `sync-publication`:172-180 | 以不同 checksum 重用 media object key | 6 |
| S03 | `sync-publication`:195 | DELETE `override_application_runs`（R-DATA-11） | 4b |
| S04 | `sync-publication`:226-246 | 初次發布時 player ID 衝突（兩種順序） | 6 |
| S05 | `sync-publication`:252-269 | canonical identity 欄位衝突（兩種順序） | 6 |
| S06 | `sync-publication`:324 | 同批 player ID 衝突，preflight 不留下任何變更 | 6 |
| S07 | `sync-publication`:339 | team 帶 `playerId` | 6 |
| S08 | `sync-publication`:343-357 | 與既有列的 player ID 衝突 | 6 |
| S09 | `sync-publication`:410-422 | entity id 只差大小寫（見任務 6） | 6 |
| S10 | `sync-publication`:426-441 | team canonical name 衝突 | 6 |
| S11 | `sync-publication`:445-464 | player real-name 變更 fail-closed（2 例） | 6 |
| S12 | `sync-publication`:490-502 | 8 種跨 provider 發布面 | 6 |
| S13 | `sync-publication`:505-533 | series／game 的 team era 不屬於該隊 | 6 |
| S14 | `sync-publication`:556 | roster 缺少 `sourceObjectId` | 6 |
| S15 | `sync-publication`:559 | `gamePlayers` 未列於 `rosterGameIds` | 6 |
| S16 | `sync-publication`:567 | source object provider 不符 | 6 |
| S17 | `sync-publication`:573 | 無效 game 使整批 rollback（generation、dataset、`media_assets.is_current` 不變） | 6 |
| S18 | `sync-publication`:606 | game identity 衝突 | 6 |
| S19 | `sync-publication`:613 | 已失敗的 run 不得發布 | 6 |
| S20 | `sync-publication`:614-620 | `withSyncAdvisoryLock` 回傳 `locked` | 6，`replaced`：以注入的行程內 `withLock` 取代（§5.3） |
| S21 | `sync-publication`:687-688 | UPDATE、DELETE `dataset_versions`（R-DATA-11） | 4b |
| C01 | `comparison`:82-96 | 不呈現屬於另一隊的 era（讀取路徑 fail-closed） | 6 |
| C02 | `comparison`:164 | 無效的 comparison cursor（`comparison.ts:67`） | 6 |
| C03 | `comparison`:165 | team era 不屬於選定隊伍（`comparison.ts:89`） | 6 |
| R01 | `presentation`:59-64 | `presentationImageUrl` 收到無效 UUID | n/a：純函式，不在 `describeWithDatabase` 內，SQLite 路徑共用同一段程式碼 |
| R02 | `presentation`:89-124 | `getAvatarIdentity` 對 staged、未知 id、錯 kind 回傳 `null` | 6 |

**`apps/data/test/postgres-checkpoint.integration.test.ts`**

| id | 行號 | 案例 | 任務 |
| --- | --- | --- | --- |
| K01 | 39 | bundle 的 size／checksum 被竄改時 restore 被拒 | n/a（P1）：PG `pg_dump` checkpoint；SQLite 備份驗證屬於 P3（§7.7） |
| K02 | 47 | staging DB 非空時 restore 被拒 | n/a（P1）：SQLite 還原 gating 屬於 P3 |

沒有拒絕斷言的檔案（守門測試仍要求每個標題都登記 `assertions: 0`）：`snapshot.integration.test.ts`、`sync-status.integration.test.ts`、`query-plan.integration.test.ts`、`apps/data/test/sync-service.integration.test.ts`。

合計：任務 4b 共 33 列，任務 5 共 1 列，任務 6 共 24 列，n/a 共 11 列。實作時以守門測試的解析結果為準；行號或計數不符時更新本附錄與對照表。

## 附錄 B：PG integration suite 的 SQLite 對照（§9.1，任務 6 驗收）

每個 PG integration 檔都要有 SQLite 對應，或明文排除。SQLite 對應檔皆為新增、不需要 PG、每個測試使用獨立的暫存 DB 檔。

| PG 檔 | SQLite 對應 | 涵蓋內容 |
| --- | --- | --- |
| `comparison.integration.test.ts` | `sqlite-comparison.test.ts` | 9 種主體組合、side B 方向、keyset 分頁、era 歸屬；C01–C03 在 `sqlite-repository-rejections.test.ts` |
| `historical-formats.integration.test.ts` | `sqlite-historical-formats.test.ts` | BO2 draw 可見；H01 由任務 4b 涵蓋；downgrade 案例排除 |
| `media-era.integration.test.ts` | `sqlite-media-era.test.ts` | 兩個 era logo 各自 current；editorial 證據保留；downgrade 案例排除 |
| `migrations.integration.test.ts` | `sqlite-schema.test.ts`、`sqlite-constraints.test.ts`、`sqlite-rejections.test.ts` | 完整性與拒絕案例由任務 3、4b 涵蓋；down migration 案例排除（SQLite 只有 baseline） |
| `presentation.integration.test.ts` | `sqlite-presentation.test.ts` | `escapeLikePattern` 改測 SQLite `LIKE … ESCAPE '\'`；R02 在 `sqlite-repository-rejections.test.ts` |
| `public-ids.integration.test.ts` | `sqlite-public-ids.test.ts` | 任務 5 |
| `query-plan.integration.test.ts` | `sqlite-query-plan.test.ts` | 相同規模與預算，`EXPLAIN QUERY PLAN`；FTS5 判準見任務 6 |
| `snapshot.integration.test.ts` | `sqlite-snapshot-artifact.test.ts`、`sqlite-golden.test.ts` | 公開成品的產生、重新開啟與查詢（5 個案例逐一對應，任務 6）；golden 比對的案例對照見任務 2 的 README |
| `sync-publication.integration.test.ts` | `sqlite-sync-publication.test.ts` | 冪等、真名採納、retire exact scope、retry key 重用物件、unchanged run；拒絕案例在 `sqlite-repository-rejections.test.ts`；「excludes concurrent provider work」改測注入的行程內鎖（S20） |
| `sync-status.integration.test.ts` | `sqlite-sync-status.test.ts` | 保留歷史 coverage、unchanged 計數 |
| `apps/data/test/sync-service.integration.test.ts` | `apps/data/test/sync-service.sqlite.test.ts` | deployable fixture 發布一次，replay 為 unchanged；partial coverage 標記 |
| `apps/data/test/postgres-checkpoint.integration.test.ts` | 排除 | PG 專屬，屬 legacy 工具，P5 退場（K01、K02 見附錄 A） |
