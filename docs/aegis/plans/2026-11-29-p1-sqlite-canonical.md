# P1 實作計畫：SQLite canonical（與 PG 並存）

日期：2026-11-29
狀態：計畫（proposed）。本文件只規劃 P1，不修改程式碼；P1 的實作另開 phase 分支執行。

- **目標**：完成 [重構規格](../specs/2026-11-22-docker-sqlite-ui-refactor.md) §11 的 P1：SQLite 成為可用的 canonical 實作，與 PG 實作並存；生產路徑（`publish.yml`、Pages、PG）完全不變。
- **權威來源**：已合併的規格（`main` 的 `08c2f88`）是唯一的需求來源。本計畫只引用規格的需求編號，不改寫需求；若執行中發現規格缺陷，另開規格 PR，不在本計畫內就地修正。
- **相容邊界**：P1 不改變任何生產行為。每個 commit 都必須讓現有的 `pnpm test`、PG integration（`pnpm test:integration`）與 static E2E（`pnpm test:e2e`）照常通過（§9.1「舊發布路徑回歸」）。
- **技術基礎**：Node 24.12（內建 SQLite 3.50.4）、Kysely 0.29.3、PG 17（僅作為 oracle 與 legacy 工具）、Vitest 4、pnpm workspace。

## 0. 交付方式與範圍

- **一個 phase、一個 PR**：依 §11「每個 phase 是一個獨立的 PR」，P1 以單一分支 `feat/p1-sqlite-canonical` 與單一 PR 交付。下列各任務是該分支上可獨立驗證的 commit（或 commit 群），每個任務完成時都必須通過自身的驗收與上述回歸檢查，才能開始下一個依賴它的任務。
- **P1 範圍內**：§11 P1 列出的五項（驅動與 baseline migration、§7.3 寫入保證；SQLite repositories、gate 與拒絕測試；golden oracle 與 archival acceptance 移植；legacy 工具 image 與 parity；ADR-0002），以及規格明文指派給 P1 的 R-DATA-46 輸入清單（任務 10）。
- **P1 範圍外**：`apps/server`、API、release／lineage／state 機制（P2）；worker、`schedule tick`、writer lock 的 `flock`、備份集、attempt（P3）；前端（P4）；cutover 與退場（P5）。§14 的 HTTP 框架、排程函式庫、base path 實作、`state.json`／commit log／attempt manifest 的 JSON schema 都延到 P2／P3 決定，本計畫不定案。
- **CI 現況**：GitHub Actions 目前因帳單問題無法執行。每個任務都列出本機等價指令；任務 12 仍會更新 `ci.yml`，待 Actions 恢復後生效。

### 0.1 跨 phase 邊界的處理

規格把下列工作放在 P1，但它們依賴之後的 phase 才出現的元件。P1 交付可驗證的部分，並在指定的 phase 重新驗證：

| 需求 | P1 交付 | 依賴（之後的 phase） | 重新驗證 |
| --- | --- | --- | --- |
| R-DATA-42「acceptance 移植」要求以 production image 在沒有 PG 的環境跑正例 | 在沒有 PG（未設定 `DATABASE_URL`、沒有 PG 服務）的 Node 環境跑正例與三種拒絕測試 | production image（P2） | P2 的容器 E2E 任務以 production image 重跑同一組測試 |
| R-DATA-43 要求把轉換後的 gen-4 SQLite 存入私有備份集 | 轉換結果與 sha256 清單存在維運者控制的私有位置（不進 repo、不進公開 artifact），並記錄路徑與 checksum | 備份集（P3，§7.7） | P3 第一次 `backup create` 前，把該檔案納入私有備份集並驗證 checksum |
| R-DATA-41 寫入 SQLite lineage `lseq=1` | 匯入產出一個獨立、經 `integrity_check`／`foreign_key_check` 的 SQLite 檔與 `objects/` 目錄 | lineage 與 `state.json`（P2）；`putImmutable` 的 fsync（P3，R-ARCH-03） | P2 以該檔案建立 `db/lineage/1.sqlite`；P3 補齊 fsync 後重跑匯入演練 |
| R-DEP-20 writer lock 取代 `withSyncAdvisoryLock` | SQLite 路徑的鎖由呼叫端注入（§5.3 `packages/sync`），P1 以行程內鎖實作並測試 | `/data/locks/writer.lock` 的 `flock`（P3） | P3 的鎖與排程測試（§9.1「鎖與排程」） |

## 1. 任務總覽與依賴

| # | 任務 | 依賴 | 對應需求 |
| --- | --- | --- | --- |
| 1 | 驅動 spike 與定案、鎖定 Node 小版本 | — | R-DATA-03、§14 |
| 2 | 凍結 PG golden oracle | — | §9.1「差異 oracle」 |
| 3 | `sqlite/001_baseline` 與 schema 等價測試 | 1 | R-DATA-01、R-DATA-02、§7.2 |
| 4 | §7.3 寫入保證與拒絕測試 | 3 | R-DATA-10～14 |
| 5 | public ID reservation 與 `ensurePublicIds` | 3、4 | R-DATA-12、R-DATA-16 |
| 6 | SQLite repositories 與 gate | 2、4、5 | R-DATA-15、§7.2、§5.3 |
| 7 | 移植 `current-snapshot-acceptance` | 6 | R-DATA-42「acceptance 移植」 |
| 8 | 移植 `acceptance:archival` | 6 | R-DATA-43 |
| 9 | legacy 工具 image、匯入與 parity | 6 | R-DATA-40～42 |
| 10 | R-DATA-46 的 P1 輸入清單 | 6、9 | R-DATA-46 第 1 步 |
| 11 | ADR-0002 | 1～10 | §4、§13 |
| 12 | CI 與文件 | 1～11 | D1、§10 前置 |

任務 1 與 2 可以並行；任務 7、8、9 在任務 6 完成後可以並行。

## 2. 任務

### 任務 1：驅動 spike 與定案（R-DATA-03）

- **檔案**：`packages/database/spike/`（spike 完成後刪除，結論留在 ADR-0002 與本任務的證據）、`package.json`（`engines`）、`.node-version`、`.github/workflows/ci.yml`（`node-version`）。
- **步驟**：
  1. 以同一組最小 schema 與測試腳本，分別評估「`node:sqlite` 加自寫的 Kysely dialect」與「`better-sqlite3` 加 Kysely 官方 `SqliteDialect`」。
  2. 逐項驗證：
     - `BEGIN IMMEDIATE` 交易與巢狀交易的錯誤處理；
     - `9223372036854775807` sentinel 以 `BigInt` 讀寫不失真，且非 generation 欄位超過 `MAX_SAFE_INTEGER` 時能 fail closed（§7.2 `bigint` 列）；
     - `PRAGMA defer_foreign_keys=ON` 與 commit 前 `foreign_key_check`（R-DATA-02）；
     - `STRICT` 表、`CHECK (json_valid(col))`、`GLOB` 日期 CHECK；
     - `mode=ro`（`readOnly: true`）連線無法寫入；
     - `BEFORE UPDATE` trigger 內 `RAISE(ABORT)` 的錯誤能被 Kysely 正確拋出；
     - 以 synthetic fixture 量測 `searchEntities` 與 `compareHeadToHead` 等價查詢的延遲。
  3. 依結果定案。預設採用 `node:sqlite`；任一項無法滿足時改用 `better-sqlite3`（R-DATA-03）。
  4. 鎖定 Node 小版本：`engines.node` 改為 `24.12.x`，新增 `.node-version`（`24.12.0`），`ci.yml` 的 `node-version` 改為 `24.12.0`。`node:sqlite` 的 experimental 警告在測試中預期出現，不得被當成失敗，也不得隱藏其他警告。
- **測試**：spike 腳本本身就是測試；保留成 `packages/database/test/sqlite-driver.test.ts`，涵蓋第 2 步的每一項，之後的任務沿用。
- **驗收**：
  - 第 2 步每一項都有通過或不通過的紀錄與量測數據。
  - 定案結果與理由寫入任務 11 的 ADR-0002 草稿。
  - `pnpm test` 照常通過。
- **本機驗證**：`rtk proxy pnpm vitest run packages/database/test/sqlite-driver.test.ts`、`rtk proxy pnpm test`。

### 任務 2：凍結 PG golden oracle（§9.1）

- **目的**：在動到任何 SQLite repository 之前，先以 PG 路徑產生 golden 輸出並提交，作為之後 SQLite 路徑的比對基準。P5 之後仍可重跑。
- **檔案**：`packages/database/test/golden/`（golden JSON）、`packages/database/test/golden/generate.integration.ts`（需要 PG 的產生器）、`packages/database/test/golden/README.md`（產生方式與 fixture 版本）。
- **步驟**：
  1. 以 `packages/database/test/fixtures/seed.ts` 與現有 integration fixture（含 BO2、awarded score、歷史賽制、media era、public ID）為輸入。
  2. 以 PG 路徑輸出：
     - projection（`exportSnapshotFacts`）；
     - comparison 回應（`compareHeadToHead`，涵蓋 team、region、player、team era 與混合比較）；
     - `searchEntities`、`listAvailableFilters`、`getSyncStatus`、`getDatasetStatus`；
     - acceptance 結果（`verifyAcceptanceSnapshot` 與 `current-snapshot-acceptance` 的判定）。
  3. 以穩定鍵序序列化後提交。產生器只在設定 `TEST_DATABASE_URL` 時執行；比對測試不需要 PG。
- **測試**：`golden.test.ts` 讀取 golden 檔，對 PG 路徑重新產生並逐字比對（PG integration 內執行），確認 golden 本身可重現。
- **驗收**：
  - golden 檔已提交，且以同一份 fixture 重跑產生器時輸出不變。
  - golden 涵蓋上述每一類輸出，至少各有一個正例與一個邊界案例（BO2、awarded score、缺席選手）。
- **本機驗證**：啟動本機 `postgres:17` 後執行 `rtk proxy pnpm test:integration`。

### 任務 3：`sqlite/001_baseline` 與 schema 等價測試（R-DATA-01、R-DATA-02、§7.2）

- **檔案**：`packages/database/src/sqlite/migrations/001_baseline.ts`、`packages/database/src/sqlite/db.ts`（`createSqliteDb({ path, mode: "writer" | "readonly" })`）、`packages/database/src/sqlite/migrator.ts`、`packages/database/src/sqlite/types.ts`、`packages/database/test/sqlite-schema.test.ts`、`packages/database/test/sqlite-schema-equivalence.integration.test.ts`。
- **步驟**：
  1. 建立 21 張表（R-DATA-01 清單）加上 2 張 reservation 表（R-DATA-16），全部 `STRICT`。
  2. 依 §7.2 逐欄映射型別：`jsonb`→`TEXT`＋`json_valid`；`date`→`TEXT`＋`GLOB 'YYYY-MM-DD'`；`timestamptz`→固定 6 位小數的 ISO-8601 UTC `TEXT`；`boolean`→`INTEGER`＋`IN (0,1)`；`uuid`→`TEXT`＋格式 CHECK；`bigint`→`INTEGER`。
  3. 移植 PG migration 001–014 最終狀態的全部 CHECK、UNIQUE、FK 與索引（`pg_trgm` 索引不移植，§7.2）。
  4. 新增 SQLite 專用欄位：`entities.canonical_name_fold`、`entities.slug_fold`、`entities.player_id_fold`、`entity_aliases.display_name_fold`；`fact_mutation_authorizations` 的 `id`、`state`、`legacy_transaction_id`、`legacy_backend_pid`（R-DATA-10、R-DATA-13）。fold 函式（NFKC 加 Unicode lowercase）放在 `packages/database/src/sqlite/fold.ts`，由 app 寫入時計算。
  5. 寫入連線開啟時設定 `foreign_keys=ON`、`journal_mode=WAL`、`busy_timeout`；唯讀連線以 `mode=ro` 開啟。
- **測試**：
  - `sqlite-schema.test.ts`（不需要 PG）：每張表都是 STRICT；每個型別 CHECK 都會拒絕非法值（非法 JSON、`2026-13-01`、毫秒精度時間、`2`、非 UUID 字串）；微秒時間 round-trip 與排序；generation sentinel round-trip。
  - `sqlite-schema-equivalence.integration.test.ts`（需要 PG）：從 PG `information_schema` 與 `pg_constraint` 取得 migration 014 之後的表、欄位、可空性、UNIQUE、FK 與 CHECK，與 SQLite 的 `pragma_table_info`、`pragma_foreign_key_list`、`pragma_index_list` 逐表比對；差異只允許出現在 R-DATA-42 欄位映射表列出的 SQLite 專用欄位與表。
- **驗收**：上述兩個測試通過；空 DB 執行 `integrity_check` 與 `foreign_key_check` 皆為 ok。
- **本機驗證**：`rtk proxy pnpm vitest run packages/database/test/sqlite-schema.test.ts`、`rtk proxy pnpm test:integration`。

### 任務 4：§7.3 寫入保證與拒絕測試（R-DATA-10～14）

- **檔案**：`packages/database/src/sqlite/triggers.ts`（併入 baseline migration）、`packages/database/src/sqlite/write-transaction.ts`、`packages/database/src/sqlite/authorize.ts`、`packages/database/test/sqlite-write-guarantees.test.ts`、`packages/database/test/sqlite-rejections.test.ts`。
- **授權機制定案（§14 交由本計畫決定）**：採用「`state` 生命週期加 writer 交易包裝器的雙端斷言」，不新增 R-DATA-10 欄位清單以外的欄位：
  1. 所有寫入都經 `withWriteTransaction(db, fn)`：以 `BEGIN IMMEDIATE` 開始，開始時斷言沒有任何已 commit 的 `active` 授權（有則中止並告警），結束時斷言本交易沒有殘留的 `active` 授權（有則 rollback），然後 commit。
  2. `authorizeFactMutation` 只能在 `withWriteTransaction` 內呼叫；它先比對既有列與新值，內容相同時不授權、不 UPDATE（no-op），內容不同才插入 `active` 授權再 UPDATE。
  3. `BEFORE UPDATE` trigger 依 R-DATA-10 精確比對 `fact_table`、`fact_id`、`provenance_kind` 與 provenance 所在的表，通過後把授權改為 `consumed` 並寫入 `fact_mutation_audits`；不符則 `RAISE(ABORT)`。
  4. 交易綁定由以上三者共同成立：單一 writer 一次只有一個寫入交易；交易開始時沒有 `active` 授權、commit 時也沒有，所以 trigger 看到的 `active` 授權只可能是本交易建立的。行程中斷時 SQLite 會 rollback 未 commit 的交易，授權隨之消失。
  5. 若驅動 spike（任務 1）或拒絕測試證明上述機制無法滿足 R-DATA-10 的任一不變式，停止並另開規格 PR，不自行新增欄位。
- **步驟**：
  1. 實作 R-DATA-11 的 6 張 append-only 表的 `BEFORE UPDATE/DELETE` trigger。
  2. 實作 R-DATA-12 的 public ID 不可變 trigger，以及逐欄移植 `riftversus_enforce_entity_kinds` 的 `INSERT`／`UPDATE` 類型檢查。
  3. 實作 R-DATA-13：匯入的授權與稽核歷史列一律為 `historical`，trigger 不接受它們參與執行期授權。
  4. 稽核不倒退：首次插入時 `old_payload` 為 `{}` 的稽核，現行由 app 寫入（`upsertSeries`／`upsertGame`），不是 trigger；SQLite repository 必須保留同樣的 app 寫入行為。依 `packages/database/test/migrations.integration.test.ts` 與 `sync-publication.integration.test.ts` 列出首次插入、授權修改與退役三種情況的稽核範圍，逐一移植。
- **測試**：
  - 移植 PG integration suite 中所有「非法寫入必須被拒絕」的測試（`migrations.integration.test.ts`、`public-ids.integration.test.ts`、`sync-publication.integration.test.ts` 中的 `rejects`／`toThrow` 案例），每一個都要有對應的 SQLite 測試。測試檔開頭以表格列出 PG 測試名稱與 SQLite 測試名稱的對照。
  - R-DATA-14 新增的案例：跨交易殘留的授權；同一事實在另一個交易以相同內容再次授權；`provenance_kind` 與 provenance 所在表不符；R-DATA-12 每個欄位的錯誤 kind；竄改來源或稽核紀錄；從唯讀連線寫入；no-op upsert 不留下殘留授權；首次插入與退役的稽核範圍與 PG 相同。
- **驗收**：對照表中每一個 PG 拒絕測試都有通過的 SQLite 對應；R-DATA-14 的每個新增案例都通過；`pnpm test:integration` 照常通過。
- **本機驗證**：`rtk proxy pnpm vitest run packages/database/test/sqlite-write-guarantees.test.ts packages/database/test/sqlite-rejections.test.ts`。

### 任務 5：public ID reservation 與 `ensurePublicIds`（R-DATA-12、R-DATA-16）

- **檔案**：`packages/database/src/sqlite/repositories/public-ids.ts`、`packages/database/test/sqlite-public-ids.test.ts`。
- **步驟**：
  1. 兩張 reservation 表為 append-only，不對 `entities`／`team_eras` 建 FK。
  2. 依 R-DATA-16 的兩步規則實作配置器：先依主體 UUID（與 kind 或 team scope）查詢既有的 `*_public_ids` 與 reservation，找到就取回同一個 key；找不到才依名稱產生候選 key，跳過已屬於其他 UUID 的候選。
  3. 雙向唯一檢查：同一個 namespace 內，`*_public_ids` 與 reservation 合起來「一個 key 只對應一個 UUID」且「一個 UUID 只對應一個 key」。
- **測試**：主體更名後取回同一個 key；被保留的 key 不會配置給同名的新主體；主體重新出現後認領 key，reservation 列仍保留；雙向唯一的兩個方向各有拒絕測試；與 PG `public-ids.integration.test.ts` 的既有案例結果相同。
- **驗收**：上述測試通過；golden 中的 public ID 輸出與 SQLite 一致（任務 6 一併驗證）。
- **備註**：還原時合併 reservation（R-DATA-52 第 3 步）屬於 P3，本任務只提供配置器與檢查函式，P3 沿用。

### 任務 6：SQLite repositories 與 gate（R-DATA-15、§7.2、§5.3）

- **檔案**：`packages/database/src/sqlite/repositories/*.ts`、`packages/database/src/port.ts`（canonical repository 介面）、`packages/database/src/index.ts`（新增 `@riftversus/database/sqlite` 子路徑 export）、`apps/data/src/export-snapshot.ts`、`apps/data/src/sync-service.ts`、`apps/data/src/media-service.ts`、`apps/data/src/sync-health.ts`、`packages/database/test/sqlite-*.test.ts`。
- **設計**：
  - 新增 `CanonicalRepository` 介面，涵蓋 `apps/data` 實際使用的 repository 函式；PG 實作與 SQLite 實作各自提供一個 adapter。`apps/data` 的呼叫端改為接收介面，PG 路徑行為與輸出不變（§5.3：PG 路徑凍結、只修 bug）。
  - `@riftversus/domain` 不依賴 `packages/database`（§13 Dependency direction）。
  - `withSyncAdvisoryLock` 不移植：SQLite 路徑的 `withLock` 由呼叫端注入（§5.3），P1 以行程內鎖實作，P3 換成 `flock`（§0.1）。
- **步驟**：
  1. 逐一移植 `packages/database/src/repositories/` 匯出的每個函式（`sync`、`dataset`、`entities`、`comparison`、`filters`、`snapshot`、`presentation`、`media`、`public-ids`、`publication`、`sync-status`），以及其中約 36 處 PG 專屬語法（`ilike`、`jsonb`、型別轉換、`returning`、`onConflict`、advisory lock 等）。
  2. 搜尋改用 fold 欄位：`=` 或 `LIKE … ESCAPE '\'`，不得對原始欄位直接用 `LIKE`（§7.2）。
  3. 讓 `export-snapshot` 可以從 SQLite canonical 匯出（R-DATA-42 的匯出比對需要）。
  4. R-DATA-15 的 gate（mapping 缺漏、redirect 目標缺少 player dimension、BO2／格式證據、partial coverage、awarded score）與 corrections、alternative game review、identity overrides 的載入與 checksum 方式不變。
- **測試**：
  - golden 比對：每一份任務 2 的 golden 都以 SQLite 路徑重新產生並逐字比對。每個測試使用獨立的暫存 DB 檔（§9.1）。
  - 搜尋：韓文、中文、全形字元，以及名稱含 `%`／`_` 的案例（§7.2）。
  - gate：每一個 R-DATA-15 gate 都有 SQLite 版的 fail-closed 測試，與 PG 版結果相同。
  - 搜尋延遲量測（§7.2 `pg_trgm` 列）：以 synthetic fixture 記錄 `searchEntities` 延遲，作為「是否需要 FTS5 trigram」的證據；P1 不實作 FTS5，除非量測顯示需要。
- **驗收**：所有 golden 比對通過；gate 與搜尋測試通過；`apps/data` 現有測試與 PG integration 照常通過；搜尋延遲量測已記錄。
- **本機驗證**：`rtk proxy pnpm test`、`rtk proxy pnpm test:integration`。

### 任務 7：移植 `current-snapshot-acceptance`（R-DATA-42「acceptance 移植」）

- **檔案**：`apps/data/src/current-snapshot-acceptance.ts`、`apps/data/test/current-snapshot-acceptance.test.ts`。
- **步驟**：驗收規則與成品讀取器（`verifyPublicSnapshot`）保留；目前透過 PG 執行的 canonical 查詢（最新 generation、dataset 狀態、重做 projection、fact provenance、媒體 metadata）改為經 `CanonicalRepository` 介面，使用 SQLite 實作。
- **測試**：在沒有 PG（未設定 `DATABASE_URL`、沒有 PG 服務）的環境執行：
  - 正例：以 synthetic fixture 匯出後驗收通過；
  - 三種拒絕：錯誤的 generation、缺少 provenance、媒體不符。
- **驗收**：上述四個案例通過；PG 版的既有測試照常通過。以 production image 重跑屬於 P2（§0.1）。

### 任務 8：移植 `acceptance:archival`（R-DATA-43）

- **檔案**：`apps/data/src/acceptance-cli.ts`、`apps/data/src/acceptance.ts`、`data/fixtures/archival-gen4-synthetic/`（新增，synthetic）、`apps/data/test/acceptance.test.ts`。
- **步驟**：
  1. 新增 repo 內的 synthetic fixture，形狀與 gen-4 checkpoint 相同、不含任何私有資料，不需要 secret。
  2. `acceptance:archival` 改為從 SQLite canonical 讀取，與最新 checkpoint 的 parity 無關。
  3. 維運者以 legacy 工具 image（任務 9）注入 token，對真實 gen-4 checkpoint 執行驗收，留存證據：checkpoint ID、轉換後 SQLite 的 sha256、驗收輸出。轉換結果存放在維運者控制的私有位置，P3 納入備份集（§0.1）。
- **測試**：synthetic fixture 的正例；fixture 被竄改（例如 source object checksum 不符）時的拒絕。
- **驗收**：PR 環境中 `pnpm acceptance:archival` 以 synthetic fixture 通過；真實 gen-4 的驗收證據已記錄在 P1 PR 中（只記錄 checksum 與結果，不貼私有資料）。

### 任務 9：legacy 工具 image、匯入與 parity（R-DATA-40～42）

- **檔案**：`Dockerfile`（P1 只新增 `legacy-tools` target；production target 在 P2 加入）、`compose.yaml`（新增 `legacy-import` profile，搭配 `postgres:17`）、`apps/data/src/legacy/`（`riftversus-legacy` 入口：`fetch-checkpoint`、`import-postgres`、`parity`、`site-download`）、`apps/data/test/legacy-*.test.ts`。
- **步驟**：
  1. `legacy-tools` image 內含 `postgresql-client-17` 與 PG 版 `apps/data`；`RIFTVERSUS_DATA_TOKEN` 只在執行當下注入（R-DATA-40），不寫入 image layer 或 compose 檔。
  2. `fetch-checkpoint` 與 `site-download` 包裝既有的 checkpoint 與 site 下載能力。
  3. `import-postgres` 依 R-DATA-41 的 5 步：在 PG 17 還原 dump；在單一交易內設定 `PRAGMA defer_foreign_keys=ON` 把 21 張表複製到 SQLite，commit 前 `foreign_key_check`；透過 `putImmutable` 寫入物件與 `metadata.json`；對帳 `source_objects`／`media_objects`；以遷移輸入自身的 `media_objects` 與 `media_assets` 驗證被引用的媒體位元組。匯入的授權與稽核列設為 `historical`（R-DATA-13）。產出是獨立的 SQLite 檔與 `objects/` 目錄，P2 才成為 `lseq=1`（§0.1）。
  4. `parity` 依 R-DATA-42：匯出比對（同 `basePath`、同 exporter 版本，`snapshotId` 相等；來自同一 checkpoint 時也等於 Pages manifest）；逐表 row count 與正規化 sha256（JSON 穩定鍵序、時間以 UTC 6 位小數文字逐字比對、BigInt 十進位字串、boolean `1/0`）；欄位映射表的每一列；public ID 完全一致；物件對帳無缺漏。輸出機器可讀的 parity 報告。
- **測試**：
  - 以任務 2 的 fixture 在 PG 建立資料，匯入 SQLite 後 `parity` 全部通過。
  - 含 unchanged run（`reused_dataset_version_id`）的 fixture，兩向引用保留、`foreign_key_check` 通過（§9.1「遷移匯入」）。
  - 刻意製造差異（改一列、刪一個物件、改一個 public ID、毫秒精度時間）時，`parity` 逐項失敗並指出差異所在。
  - reservation 表在匯入後為空。
- **驗收**：`docker build --target legacy-tools .` 成功；`docker compose --profile legacy-import` 能在本機以 fixture 跑完匯入與 parity；上述測試通過。
- **本機驗證**：`rtk proxy docker build --target legacy-tools -t riftversus-legacy:dev .`、`rtk proxy docker compose --profile legacy-import up -d postgres` 後執行匯入與 parity。

### 任務 10：R-DATA-46 的 P1 輸入清單

規格在 R-DATA-46 第 1 步指定兩份清單「在 P1 定義」。這兩份清單是 D11 決策（§3）的輸入，P5 cutover 的同源後繼判定也依它們執行。

- **檔案**：`packages/database/src/sqlite/successor-rules.ts`（機器可讀清單）、`docs/sqlite-successor-rules.md`（人工審閱用說明）、`apps/data/src/legacy/successor-check.ts`、`apps/data/test/legacy-successor-check.test.ts`。
- **步驟**：
  1. **合法可變欄位清單**：逐一檢查現行 repositories 的每個 UPDATE 與 upsert，列出寫入 API 合法更新的表與欄位（例如 `media_assets.is_current`、`sync_runs` 狀態、`source_cursors`、`entities` 的真名採納與 `player_id` 補齊、`game_players`），每一項附上程式碼位置。
  2. **audit payload 比較欄位清單**：列出 `series_facts`／`game_facts` 的新增 audit（app 寫入、只含寫入欄位）與 trigger audit（完整列）各自的欄位，定義正規化後的比較欄位。
  3. 在 legacy 工具中實作 `successor-check`：依 R-DATA-46 第 1 步的四個條件（append-only 表與 public ID 表只多新列；`dataset_versions` 延續 generation；合法可變欄位；fact 差異由 audit 鏈逐筆證明），輸出「同源後繼」或「分岔」與逐項證據。P1 只交付工具與測試，實際比對在 P5 執行。
- **測試**：
  - 同源後繼：只新增列；合法切換 `is_current`；generation 不變、只改 `played_at` 的授權修正；checkpoint 之後新增、再經授權修正的 fact。
  - 分岔：append-only 表的既有列被改；同一 generation 有不同版本；audit 鏈斷裂；引用的來源不存在；現值與最後一筆 `new_payload` 不符；修改了不在清單內的欄位。
- **驗收**：兩份清單已提交並附程式碼位置；上述每個案例的判定正確。

### 任務 11：ADR-0002

- **檔案**：`docs/aegis/adr/ADR-0002-docker-sqlite-self-hosted-deployment.md`、`docs/aegis/INDEX.md`。
- **內容**：沿用 ADR-0001 的格式（Status、Source Evidence、Context、Decision、Alternatives Considered、Consequences、Compatibility Boundary）。
  - 逐條取代 §4 表中標為「取代」或「依本次需求變更，刻意重新引入」的 ADR-0001 條款，寫明新的相容契約、終止條件與退場時點（§4 結尾）。
  - 記錄 §13 Contract changes 列出的新增與行為變更。
  - 記錄任務 1 的驅動定案、任務 4 的授權機制定案與其證據。
  - ADR-0001 關於 facts provider、媒體權利與生成頭像的決策不變。
- **驗收**：§4 中每一列「取代」與「重新引入」都在 ADR-0002 有對應段落；§13 的每一項 contract change 都有記錄。

### 任務 12：CI 與文件

- **檔案**：`.github/workflows/ci.yml`、`docs/sqlite-development.md`、`docs/aegis/INDEX.md`。
- **步驟**：
  1. `ci.yml`（D1）：保留 PG service 與現有步驟；新增不需要 PG 的 SQLite 測試步驟；新增 `docker build --target legacy-tools` 步驟。不加入生產 secret，不 push image。
  2. `docs/sqlite-development.md`：新增 SQLite canonical 的開發、測試與 legacy 匯入、parity 的操作說明。
- **驗收**：`ci.yml` 的語法以 `actionlint`（或 `test/github-ci.test.ts`）驗證通過；Actions 恢復前，以本機等價指令（`pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm test:integration`、`pnpm test:e2e`、`docker build --target legacy-tools .`）全部通過作為合併條件。

## 3. P1 完成條件

以下全部成立，P1 PR 才可合併：

1. 任務 1～12 的驗收全部通過，且每一項都在 PR 中附上本機驗證輸出。
2. 舊發布路徑回歸：`pnpm test`、`pnpm test:integration`、`pnpm test:e2e` 照常通過；`publish.yml` 與 Pages 沒有任何變更。
3. 以真實 checkpoint 在 legacy 工具 image 跑過一次 `import-postgres` 與 `parity` 並全部通過，留存 parity 報告的 checksum（不貼私有資料）。
4. ADR-0002 已提交。
5. §0.1 列出的每一項重新驗證，都已寫入對應 phase（P2、P3）的計畫待辦。

## 4. 待使用者決定的事項

- **D11：已分岔本機資料的處理（P5 cutover 前必須由使用者核准）**
  - 規格的建議預設：已分岔的本機資料不自動整併，遷移輸入固定為正式 checkpoint，分岔資料完整封存、永久保留，cutover 後以新的 run 重新取得；這是 G6 的明文例外。替代方案是開發雙 lineage 的受控整併工具。
  - 決策輸入：任務 10 的兩份清單與 `successor-check` 工具。
  - 時點：不阻擋 P1～P4；P5 執行 R-DATA-46 第 1 步之前必須取得使用者的明確核准，並記錄在 P5 的計畫與 PR 中。未核准前不得進入 cutover。

## 5. 風險

| 風險 | 緩解 |
| --- | --- |
| `node:sqlite` 仍是 experimental，行為可能隨 Node 版本改變 | 鎖定 Node 小版本，升級時跑完整測試（R-DATA-03）；任務 1 保留 `better-sqlite3` 作為備案 |
| 授權機制若有漏洞，會讓 fact 被無稽核地修改 | 任務 4 的拒絕測試逐條對照 PG；機制無法滿足不變式時停止並開規格 PR |
| golden oracle 若在 SQLite 工作之後才產生，會失去比對意義 | 任務 2 必須在任務 6 之前完成並提交 |
| 單一 P1 PR 體積大，審查困難 | 任務以可獨立驗證的 commit 交付，PR 內附任務對照與各自的驗證輸出 |
| 真實 checkpoint 含私有資料 | 只在 legacy 工具 image 內處理，token 執行當下注入；PR 只記錄 checksum 與結果 |
