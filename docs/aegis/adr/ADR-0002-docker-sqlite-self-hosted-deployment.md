# ADR-0002 - Docker／SQLite 自主部署

Status: `proposed`
Date: `2026-12-01`

## Source Evidence

- 已合併的規格 `docs/aegis/specs/2026-11-22-docker-sqlite-ui-refactor.md`（`main` 的 `08c2f88`）：§3 決策點 D1～D11、§4 Baseline 與 ADR 對照、§7 資料需求、§10 退場清單、§11 分階段計畫、§13 Contract changes。
- P1 實作計畫 `docs/aegis/plans/2026-11-29-p1-sqlite-canonical.md`。
- P1 分支 `feat/p1-sqlite-canonical` 的實作與測試；各任務的定案、量測與已知差異記在本文件末尾的「P1 執行紀錄」。
- 任務 1 驅動 spike（2026-12-01，Node 24.12.0）：結論固定為 `packages/database/test/sqlite-driver.test.ts`；spike 腳本已依計畫刪除，數據記在下方「R-DATA-03 驅動定案」。
- 任務 8b 的真實 checkpoint 驗收（2026-12-01；gen-4 查證用 commit `352b98a` 的 legacy image，parity 用審查修正後的 `65ee47d`）：gen-4 archival 證據未取得，最新 checkpoint parity 全部通過，見 Evidence References。

## Context

現行架構以 GitHub Actions `publish.yml` 為唯一排程寫入者，PostgreSQL 只是暫時性的 ingestion／restore 工具，持久資料靠私有 checkpoint Release，瀏覽器以 `sql.js-httpvfs` 查詢 Pages 上的 SQLite（ADR-0001 2026-10-03 amendment）。使用者要求改為單一 Docker image 部署、SQLite 成為唯一資料庫、移除 Actions 發布方式並重新設計前端（規格 §1）。ingestion 與 serving 使用兩種引擎、每次 sync 還原完整 PG dump，是目前主要的維運成本。

遷移分成 P1～P5（規格 §11）。P1 只讓 SQLite canonical 與 PG 實作並存，生產環境在 P5 cutover 之前仍由 `publish.yml` 與 Pages 提供。

## Decision

本 ADR 目前是 `proposed`。**P1 PR 核准後才改為 `accepted`**；在此之前不構成已生效的決策。P1 PR 的合併條件由計畫 §3 決定，其中 gen-4 archival 一項在現行規格下未達成（見 Consequences 的「P1 合併條件現況」）；其餘條件以 P1 PR 的證據為準，本 ADR 不代為判定。

### 目標決策與生效 phase

持久資料由 volume 上的 SQLite canonical lineage 與備份集擁有，SQLite 是唯一的資料庫；單一 production image 的 `web` 提供網站與 `/api/v1`，`worker` 擁有排程與寫入。各部分依下表生效：

| 生效時點 | 內容 |
| --- | --- |
| P1 | SQLite canonical（驅動、baseline、寫入保證、repositories、golden oracle、archival acceptance 移植）與 legacy 工具 image；與 PG 並存，不改變生產發布路徑 |
| P2 | `apps/server` 與 `/api/v1`、release／lineage／state 機制、production Dockerfile 與 compose、runtime base path |
| P3 | `worker`、排程、writer lock、attempt、備份集、`run media --pack` |
| P5 cutover 完成時 | 取代 GitHub Actions 發布、GitHub Pages、私有 checkpoint Release 與 HTTPVFS 的條款 |

**各條生效之前，ADR-0001（含 2026-10-03 amendment）仍是生產路徑的依據。** P2、P3 完成的元件在 cutover 之前只用於開發、CI 與 shadow run，不取代生產 owner。

### 取代與重新引入的 ADR-0001 條款

以下逐列對應規格 §4 中標為「取代」或「依本次需求變更，刻意重新引入」的條目；另列「取代傳輸方式，保留 gate」的審閱媒體一列。

#### 1. 持久化資料的 owner（取代）

- 原條款：私有 immutable checkpoint Release 擁有持久化資料（ADR-0001 Compatibility Boundary）。
- 新相容契約：volume 上的 canonical lineage 與備份集擁有持久化資料（§5.2、§7.7）。備份集可在沒有 `/data` 的情況下還原當時的 head 與 serving（R-DATA-50～R-DATA-53）；異地保存由維運者同步整個 `backups/`（D4）。既有 Releases 改為遷移來源與歷史證據。
- 生效 phase：canonical 格式在 P1；lineage／state 在 P2；備份集在 P3；取代舊 owner 在 P5 cutover 完成時。
- 終止條件與退場時點：P5 依 R-DATA-46 凍結舊 writer、鎖定 checkpoint 並重新遷移。第 5b 步之前可把 `PUBLISH_ENABLED` 改回 `true` 退回舊路徑；之後不回到 Actions。Release 版的寫入模組在 P5 刪除（§10），既有 Releases 永久保留、不刪除。

#### 2. `apps/data` 的儲存與 PostgreSQL（取代）

- 原條款：`apps/data` 擁有一次性的 import／acceptance／export；PostgreSQL 只是暫時性工具。
- 新相容契約：`apps/data` 的指令保留，儲存改為 SQLite；PostgreSQL 只出現在 legacy 工具 image（R-DATA-40）。
- 生效 phase：P1 提供 SQLite repositories，`snapshot export` 與 `acceptance` 可唯讀讀取 SQLite；`sync`、`backfill`、`media`、`freshness` 在 P1 仍只走 PG，SQLite 寫入入口在 P3 的 `run`。取代生產路徑在 P5 cutover 完成時。
- 終止條件與退場時點：P5 刪除 `packages/database` 的 PG 實作與 `pg` 依賴（§10）；legacy 工具 image 在 R-DEP-43 期限屆滿後刪除。

#### 3. PostgreSQL migrations、archival acceptance 與差異 oracle（取代）

- 原條款：ADR-0001 Retirement Impact「Retain PostgreSQL migrations, archival acceptance and differential test oracle」。
- 新相容契約：migrations 在 P5 之前保留原位；archival acceptance 移植到 SQLite（R-DATA-43）；差異 oracle 改為凍結的 golden fixture，SQLite 路徑必須持續產生相同輸出，P5 之後仍可重跑。
- 生效 phase：archival acceptance 移植與 golden 在 P1；migrations 封存與 PG 差異測試移除在 P5。
- 終止條件與退場時點：P5 把 migrations 移到 `docs/archive/postgres-migrations/`，以 golden 取代 PG 差異測試後刪除後者。規格要求 archival acceptance 以固定的歷史 checkpoint（gen-4）驗收；P1 沒有取得真實 gen-4 證據，目前只有 synthetic fixture 的驗收（見 Consequences）。

#### 4. 瀏覽器查詢與 HTTP API（取代，D5）

- 原條款：ADR-0001「Browser queries execute … sql.js-httpvfs … No HTTP API … survives」。
- 新相容契約：`apps/server` 以 `node:sqlite` 唯讀開啟已發布的 release，經 `/api/v1` 提供查詢並重用 `@riftversus/domain`。回應綁定 release（R-API-01、R-API-02）；URL 參數、schema v3 與快照內的媒體 URL 格式不變。
- 生效 phase：server 與 API 在 P2；取代生產查詢路徑在 P5 cutover 完成時。
- 終止條件與退場時點：P2～P4 期間 `apps/web` 保留 `build:pages`（HTTPVFS）供 `publish.yml` 使用（R-WEB-01）；P5 移除 `build:pages`、`static-runtime`、`snapshot-client`、`sql.js-httpvfs` 與 static E2E。

#### 5. server、application Docker carriers 與 resident scheduler（重新引入）

- 原條款：ADR-0001 Retirement Impact「Delete Fastify/server workspace, application Docker carriers, resident cron scheduler」。
- 新相容契約：依本次需求變更刻意重新引入新的 `apps/server`、Dockerfile 與 worker 排程。只有一個 production image，`web` 與 `worker` 使用同一個 image ID（G1），由部署主機從已審核的 git revision 建置（D2）。**不恢復 PostgreSQL、S3 或 MinIO 依賴**；HTTP 框架與排程函式庫在 P2／P3 選定，不要求沿用 Fastify。
- 生效 phase：`apps/server` 與 production Dockerfile 在 P2；worker 排程在 P3；用於生產在 P5 cutover。P1 只加入暫時性的 `legacy-tools` target 與 `legacy-import` profile，不是 application carrier。
- 終止條件與退場時點：重新引入的元件是新的長期 owner，沒有到期日；原刪除條款對各元件自其生效 phase 起不再適用。

#### 6. 排程發布者（取代，D3）

- 原條款：`publish.yml` 是單一的排程 publisher。
- 新相容契約：`worker` 加 writer lock（§6.3、R-DEP-20）是唯一的寫入者。預設內建排程（UTC `17 19 * * *` current、`47 20 * * 6` history），可改用主機 timer 呼叫 `schedule tick`；每種 run kind 各保留一筆 pending（D10）。`ci.yml` 只做驗證，不持有生產 secret，也不部署（D1）。
- 生效 phase：worker 在 P3（shadow volume，`publish.yml` 仍是唯一生產寫入者）；取代在 P5 cutover 完成時。
- 終止條件與退場時點：R-DATA-46 第 2 步停用 `publish.yml`（`PUBLISH_ENABLED=false`）。新 writer 的第一次提交通過 R-OPS-07 後，另開 PR 刪除 `publish.yml`（§9.3）。

#### 7. 公開網站（取代，D6）

- 原條款：GitHub Pages 提供公開網站。
- 新相容契約：`web` 容器提供網站，base path 由 `PUBLIC_BASE_PATH` 決定（預設 `/`），TLS 與網域由維運者的 reverse proxy 負責（D7）。舊 origin 的 Pages 改由 `gh-pages` 分支發布遷移頁，保留分享連結、保存比較轉移與 JSON 下載（§8.6）。
- 生效 phase：容器在 P2 建置；取代在 P5 cutover 完成時。
- 終止條件與退場時點：遷移頁至少保留 12 個月（R-WEB-10）。緊急復原舊靜態 site 的能力依 R-DEP-43，cutover 後 30 天終止（見 Compatibility Boundary）。

#### 8. 審閱媒體的傳輸方式（取代傳輸方式，保留 gate，D9）

- 原條款：審閱過的圖片存放在私有 immutable media Release，publication 時校驗。
- 新相容契約：`riftversus run media --pack <zip>` 匯入受審 ZIP 到本機 object store；受信任的 checksum 只來自 repo 中已審閱的 `data/overrides/media.json`（R-DATA-31）。發布資格 gate 不變（R-DATA-30）；執行期不需要 GitHub token。
- 生效 phase：`run media --pack` 在 P3；取代在 P5 cutover 完成時。
- 終止條件與退場時點：P5 刪除 Release 版的 `media-archive` writer。legacy 匯入仍可依遷移輸入自身的 manifest 與權利紀錄，從私有 media Release 補取缺少的審閱媒體（R-DATA-41），該能力隨 legacy 工具 image 刪除。既有 media Releases 保留。

### 不變的決策

ADR-0001 關於 facts provider、媒體權利與生成頭像的決策（含各 amendment）不變：Leaguepedia 是唯一的自動 facts provider；只發布有授權或有結構化 editorial rights basis 的媒體，其他一律 fail closed；生成頭像只是呈現輸出，不構成 provenance。規格 §4 標為「保留」的條目（reviewed mapping 的 fail closed、competition map、失敗 attempt 不得作為還原基礎、正規化 SQLite 擁有公開查詢、public ID 的持久擁有權、分享／保存／匯出為 client 功能）一併沿用。

### P1 定案的子決策

量測、理由與限制見「P1 執行紀錄」。

- **R-DATA-03 驅動**：Node 內建 `node:sqlite` 加自寫的 Kysely adapter（`SqliteDialect` 的 `SqliteDatabase` 介面）。Node 鎖定 `24.12.x`（`.node-version` 為 `24.12.0`），每次升級都要跑完整測試。
- **事實修改授權**（R-DATA-10）：依計畫任務 4a「授權機制定案」實作；防護範圍與信任邊界以該處第 7 點為準，不另重述。
- **R-DEP-24 的補充**：writer 另設 `recursive_triggers=ON`，使 `REPLACE` 造成的刪除也觸發 DELETE trigger。
- **搜尋**（§7.2、§14）：不實作 FTS5 `trigram`，使用 fold 欄位的 `LIKE`。
- **已知差異**：PG 與 SQLite 的值域差異登記在 `sqlite-constraint-map.ts`；兩個引擎共用的 acceptance blocker 文字維持含「PostgreSQL」。
- **比規格或 PG 更嚴的行為**：fact 不可刪除；repository 與 legacy 匯入拒絕 U+0000。

## Alternatives Considered

- `better-sqlite3` 12.11.1 加 Kysely 官方 `SqliteDialect`：拒絕。決定性原因是它沒有 authorizer API，無法提供任務 4a 定案第 2 點要求的「交易控制由 wrapper 獨占」。另外它預設讀取超出 safe range 的整數時靜默失真（sentinel 讀成 `9223372036854776000`），開啟 `safeIntegers(true)` 才能精確讀回，預設不是 fail closed。其餘第 1～12 項與 `node:sqlite` 等價，延遲同一量級。
- 保留 PostgreSQL 作為 canonical、只把 serving 改成 SQLite：拒絕，與規格 G2 衝突。
- FTS5 `trigram`：P1 不採用；量測的四種查詢都遠低於預算。
- 保留 HTTPVFS，容器只提供靜態檔與 Range（D5 替代方案）：不採用。有 server 後查詢放在 server 端更簡單、也更容易觀測。
- 保留 `release-store` 作為異地備份 adapter（D4 替代方案）：不採用，避免長期保存 `RIFTVERSUS_DATA_TOKEN`。
- worker 直接讀取私有 media Release（D9 替代方案）：不採用，執行期不持有 GitHub token。
- 直接停用 Pages（D6 替代方案）：不採用，會讓分享連結與使用者的 localStorage 失效。
- 主機 cron／systemd timer 排程（D3 替代方案）：不是預設，但保留支援（`WORKER_SCHEDULE=off` 加 `schedule tick`）。

D11（已分岔本機資料的政策選擇與差異紀錄核准）尚待 P5 前由使用者決定（計畫 §4），本 ADR 不代為核准。

## Consequences

- `node:sqlite` 仍是 experimental：執行時輸出 `ExperimentalWarning: SQLite is an experimental feature`，測試中預期出現、不視為失敗，也不隱藏其他警告（`sqlite-driver.test.ts` 第一個測試斷言只有這一則警告）。
- Node 小版本與內建 SQLite 版本（24.12.0／3.50.4）綁定。`publish.yml` 在 P1 仍為 `24.x`，pnpm 10.28.0 對根 `engines.node` 不符只輸出 `WARN Unsupported engine`、exit 0（2026-12-01 實測；`--config.engine-strict=true` 時 exit 1）。P1 不啟用 `engine-strict`。
- `publish.yml`（`:84`）在存取生產封存前以浮動的 `24.x`（2026-12-01 npm 上最新為 24.23.0）執行 `pnpm test`。基線的靜態匯出路徑（`apps/data/src/export-snapshot.ts`）與其測試原本就使用 `node:sqlite`；P1 新增的 canonical SQLite suite 另外依賴 authorizer、連線本地函式與 `isTransaction` 等行為，因此一律以 `packages/database/test/support/sqlite-suite.ts` 的 `describeSqlite` 在非鎖定的 Node 小版本上整組 skip，避免舊發布路徑因此失敗。`test/sqlite-gate.test.ts` 檢查到得了 canonical 開檔模組的測試都使用這個 gate（規則見下），`test/scripts.test.ts` 檢查 `ci.yml` 使用鎖定版本；CI 與本機證據要求 skipped 為 0。不修改 `publish.yml`。
- P5 之前 PG 與 SQLite 兩套實作並存，修改 canonical 行為時兩邊與 golden 都要維持一致。
- 驅動行為的限制與各任務的處理結果，見「P1 執行紀錄」。

**gate 守門規則**（`test/sqlite-gate-guard.ts`，2026-12-01 取代只看直接匯入的檢查）：

- 以 TypeScript AST 沿執行期匯入（含相對路徑、workspace 套件、字面值的動態匯入；排除 `import type`）追到唯一建立 canonical `DatabaseSync` 的 `packages/database/src/sqlite/db.ts`；`packages/database/test` 內直接匯入 `node:sqlite` 也算。範圍是根目錄、`apps/*`、`packages/*` 的 `test/` 中非 integration 的 `*.test.ts(x)` 與 `*.consumer.mjs`。
- 到得了的測試，頂層 suite 與 test 必須在 `describeSqlite` 內，且不得有頂層 hook；刻意不 gate 的 suite 逐一列在 `sqliteGateExemptions`（含理由），過期項目讓測試失敗。consumer 檢查無法 gate，只能匯入、不得呼叫 canonical SQLite 函式。
- 限制：看不到子行程與非字面值的 `import()`；例外清單內「不開啟資料庫」是人工聲明；`describeSqlite` 的 callback 在 skip 時仍會執行，直接寫在 callback 或模組頂層的開檔程式不會被發現；放在 `src/` 旁的測試（`apps/web`）與以別名宣告的 suite 不在檢查範圍。

### P1 合併條件現況

本節只記錄 gen-4 archival 一項與同屬任務 8b 的最新 checkpoint parity，其他合併條件不在此判定。

- **真實 gen-4 證據：未取得**（任務 8b，2026-12-01，查證紀錄見 Evidence References）。沒有 gen-4 轉換檔，也沒有它的 `canonicalSha256`；synthetic fixture 與最新 checkpoint 的結果都不是 gen-4 證據。
- 現行規格 R-DATA-43 與計畫（任務 8b 驗收、§3 第 3 項）要求 gen-4 archival 為 `ready`，目前**未達成**。
- 使用者決定另開規格 PR [#19](https://github.com/cxyfer/RiftVersus/pull/19)（尚未合併）修正 R-DATA-43：沒有可取得的來源時，以 CI synthetic fixture 加最新 checkpoint parity 為證據。涵蓋缺口是不驗證 generation 4 的 dataset 狀態與當時的原始來源證據。
- #19 要求兩項成立條件才能記為「未取得」。條件 1（逐份檢查 published checkpoint）已核實，見 Evidence References；條件 2（維運者盤點本機與離線備份）**尚待維運者確認**。本機仍有未讀取過的舊 Docker volume。
- #19 另要求 P5 進入第 5a 步前重新查證，不得沿用本紀錄。
- #19 合併前，現行規格與計畫的合併條件仍未達成。本 ADR 不改寫需求。
- 最新 checkpoint parity 已全部通過。

### P1 交給後續 phase 的重新驗證

逐列對應計畫 §0.1；P2、P3、P5 的計畫必須引用本節（計畫 §3 第 6 項）。

| 需求 | P1 交付 | 承接 phase（依賴） | 重新驗證方式 |
| --- | --- | --- | --- |
| R-DATA-42「acceptance 移植」要求以 production image 在沒有 PG 的環境跑正例 | 在沒有 PG 的 Node 環境跑正例與三種拒絕測試（任務 7） | P2（production image） | P2 的容器 E2E 任務以 production image 重跑同一組測試 |
| R-DATA-42「乾淨 volume 驗收」 | 在新建的空目錄中，只以匯入產出（SQLite 檔與 `objects/`）跑 current snapshot（含來源與歷史結果）、媒體與 credits 驗收（任務 9 步驟 4 第 6 項） | P2（named volume 與 production image） | P2 的容器 E2E 任務在乾淨的 named volume 上以 production image 重跑同一組驗收 |
| R-DATA-43 要求把轉換後的 gen-4 SQLite 存入私有備份集 | **真實 gen-4 證據：未取得**。只交付查證紀錄；沒有轉換檔、`canonicalSha256` 或私有位置可交接，本列的現行要求未達成 | P3（備份集，§7.7） | 現行要求是 P3 第一次 `backup create` 前把該檔案納入私有備份集並驗證 checksum，目前沒有檔案可納入。取得來源後，先依任務 8b 步驟 1 匯入（`import-postgres --gen-4`），再以 `LEAGUEPEDIA_ENDPOINT=https://lol.fandom.com/api.php node apps/data/dist/acceptance-cli.js --canonical <轉換後 SQLite> --objects <objects 目錄>` 驗收，把來源 ID、`input.canonicalSha256` 與完整重跑指令補入本列，之後才交給 P3 納入備份集（P5 之後仍可重跑）。現行 R-DATA-43 也要求 cutover 時驗收，因此 P5 承接同一個缺口，P5 計畫必須引用本列；#19 合併後，P5 進入第 5a 步前依修正後的 R-DATA-43 重新查證 |
| R-DATA-41 寫入 SQLite lineage `lseq=1` | 匯入產出一個獨立、經 `integrity_check`／`foreign_key_check` 的單一 SQLite 檔與 `objects/` 目錄（任務 9） | P2（lineage 與 `state.json`）；P3（`putImmutable` 的 fsync，R-ARCH-03） | P2 以該檔案建立 `db/lineage/1.sqlite`；P3 補齊 fsync 後重跑匯入演練 |
| R-DEP-24「提交前切回單一檔案」 | `finalizeSingleFile(db)` helper 與測試（任務 3），匯入結束時使用（任務 9） | P2（lineage 提交） | P2 的提交流程改用同一個 helper，並以提交測試驗證 |
| R-DEP-20 writer lock 取代 `withSyncAdvisoryLock`（含 §7.2 advisory lock 列的「併發測試」） | SQLite 路徑的鎖由呼叫端注入（§5.3 `packages/sync`），P1 以行程內鎖 `createInProcessLock` 實作並測試（任務 6） | P3（`/data/locks/writer.lock` 的 `flock`） | P3 的鎖與排程測試（§9.1「鎖與排程」） |
| R-DATA-16／R-DATA-52 第 3 步：還原時合併 reservation | 配置器 `ensurePublicIds` 與雙向唯一檢查函式 `checkPublicIdBindings`（任務 5） | P3（備份還原） | P3 的還原測試沿用同一個檢查函式 |
| R-DEP-12 環境變數 | `CANONICAL_SQLITE_PATH` 只是 P1 開發、測試與 legacy 工具用的名稱，不寫入 `.env.example` 的正式區（任務 6） | P2（正式設定與 `DATA_DIR`） | P2 定案正式變數時取代或移除這個名稱 |
| R-DATA-46 第 1 步 | 兩份清單、`successor-check` 工具與其輸出的輸入綁定資訊（任務 10） | P5（cutover） | P5 執行實際比對、核准與綁定檢查（計畫 §4 D11） |
| R-DEP-43 `site-download` 與封存驗證 | legacy 工具 image 提供 `site-download` 與封存 site 驗證（任務 9）；`apps/data/src/legacy/site-archive.ts` 目前直接包裝 `apps/data` 的 `site-bundle` 與 `release-store` 模組 | P5 之前（`gh-pages` 分支的復原演練）；P5（§10 從 `apps/data` 刪除這些模組） | P5 之前以該能力演練一次完整復原流程。P5 刪除時，`site-download` 與封存驗證實際用到的模組（含間接匯入者）必須先移入 `apps/data/src/legacy/`（或由 legacy image 鎖定的 revision 保留），並重跑任務 9 的 `site-download` 測試，保留到 R-DEP-43 的期限屆滿 |
| `apps/data` 的 freshness（§5.3） | P1 仍只走 PG（計畫 §0「P1 範圍外」）；任務 6 只把 `sync-health.ts` 改為接收介面，PG 輸出不變 | P3（worker healthcheck 與 R-OPS-04 通知） | P3 以 SQLite 實作跑 freshness 的健康與不健康案例 |

## Compatibility Boundary

### P1 期間

生產發布路徑不改變：`publish.yml` 與 Pages 沒有變更，PG migrations 與 PG integration suite 照常運作；SQLite 與 PG 實作並存，`packages/database` 的主入口不 re-export 任何 SQLite 模組。P1 內可觀察的變更：

- PG 路徑行為修正：比較結果的 `rows[].gameDetailsComplete` 原本恆為 `false`（`count(*)` 以字串回傳），改為 `count(*)::int` 後單局明細齊全的系列回報 `true`，golden 在修正後重新產生。
- `acceptance:archival` 是破壞性變更：只讀 SQLite canonical，不再接受舊的位置參數，也不讀 `DATABASE_URL`、`OBJECT_STORE_DIR` 與 sync 設定。
- `snapshot export` 與 `acceptance` 另外接受 `CANONICAL_SQLITE_PATH`（與 `DATABASE_URL` 擇一）。
- 根 `engines.node` 與 `ci.yml` 鎖定 Node 24.12。

### Contract changes（規格 §13）

phase 欄是實作的位置；對生產使用者一律在 P5 cutover 完成後生效。

| 類型 | 項目 | phase |
| --- | --- | --- |
| 新增 | `/api/v1` | P2 |
| 新增 | release identity 與 API cursor | P2 |
| 新增 | `410 release_expired`（release 超過保留範圍）與 `400 invalid_cursor`（cursor 無效） | P2 |
| 新增 | 單局明細與 breakdown | P2（查詢與 API）、P4（UI） |
| 新增 | 保存比較的匯入 | P4（舊 origin 的遷移頁在 P5 部署） |
| 行為變更 | 篩選改為立即套用 | P4 |
| 行為變更 | base path 預設 `/`，runtime 由 `PUBLIC_BASE_PATH` 設定 | P2 |
| 行為變更 | rollback 拆成三條路徑：serving rollback（R-DEP-40）、image rollback（R-DEP-41）、舊靜態 site 的緊急復原（R-DEP-43） | P2（release 模型）、P3（備份還原）、P5（緊急復原） |
| 行為變更 | pending 改為每種 run kind 各一筆（D10） | P3 |
| 行為變更 | 保存已滿時要求明確選擇替換或取消 | P4 |
| 不變 | URL 參數 | — |
| 不變 | schema v3 | — |
| 不變 | 快照內的媒體 URL 格式 | — |

升級到 schema v4 與否在 P2 決定，並遵守 R-DEP-42 的相容矩陣。

### 舊靜態 site 封存的終止條款（R-DEP-43）

- P5 後，私有 Release 中 schema 2／3 的 immutable site 轉為歷史證據。
- cutover 後 30 天內保留可執行的緊急復原能力：legacy 工具 image 的 `site-download` 與封存驗證；入口是 `gh-pages` 分支，不依賴 `publish.yml`。P5 之前必須沿這條路徑演練取件、驗證、發布封存 site、以真實舊 origin 驗證並切回遷移頁，不得以舊 workflow 代替。
- **本 ADR 宣告：cutover 後 30 天期滿，這項相容契約終止，`legacy-tools` target、`legacy-import` profile 與 `site-download` 隨即刪除。** 起算日由 P5 的 cutover 紀錄決定。

## Retirement Impact

P1 不刪除任何 PG 程式碼、Release、volume 或備份；唯一移除的是 `acceptance:archival` 原本讀 PostgreSQL 的參數與環境變數。

P5（規格 §10）：

- 刪除 `publish.yml`（`PUBLISH_ENABLED` 維持 `false`），以及 `ci.yml` 的 PostgreSQL service、PG client、checkpoint DB 與 legacy job。
- 刪除 `apps/data` 的 Actions／Release／Pages 發布模組（清單見 §10）。`site-download` 與封存驗證暫留到 R-DEP-43 期限屆滿。
- PG migrations 移到 `docs/archive/postgres-migrations/`；刪除 `packages/database` 的 PG 實作、`pg` 與 `@types/pg`。
- 差異 oracle 由 golden 取代後，刪除 PG 差異測試。
- `acceptance:archival`：規格 §10 要求以固定的 gen-4 checkpoint 驗收，即固定的 gen-4 轉換檔。目前沒有這個檔案，只有 CI 的 synthetic fixture 可重跑；處置依上方「P1 合併條件現況」。
- 刪除 `build:pages`、`static-runtime`、`snapshot-client`、`sql.js-httpvfs`、static E2E 與其專用腳本；改寫 `test/github-publish.test.ts`、`test/github-ci.test.ts`。
- 刪除 compose 的 `postgres`、`minio` profile；舊發布與封存文件移到 `docs/archive/`。

R-DEP-43 期限屆滿：刪除 `Dockerfile` 的 `legacy-tools` target、compose 的 `legacy-import` profile 與 `site-download`。

保留且不實體刪除：私有 `RiftVersus-data` 的 Releases、舊 volume、保留容器與備份。任何未來刪除都要先取得確認。

## Baseline Sync

- Needed: needed
- Target: P5 完成後另建的新 baseline（規格 §4 最後一段）
- Action: create snapshot
- Reason: 持久化、查詢、部署與排程寫入的 owner 全部改變，須在 P5 以實測狀態記錄。

## Evidence References

- docs/aegis/specs/2026-11-22-docker-sqlite-ui-refactor.md
- docs/aegis/plans/2026-11-29-p1-sqlite-canonical.md
- docs/aegis/work/2026-12-01-p1-sqlite-canonical/90-evidence.md
- 驅動量測（任務 1）：packages/database/test/sqlite-driver.test.ts；數據見「R-DATA-03 驅動定案」。
- 拒絕對照表（任務 4b／6）：packages/database/test/sqlite-rejection-map.ts，守門測試 test/sqlite-rejection-map.test.ts（不允許 `pending`）。
- FTS5 量測（任務 6）：packages/database/test/sqlite-query-plan.test.ts；數據見「搜尋延遲與 FTS5 判定」。
- 同源後繼清單（任務 10）：docs/sqlite-successor-rules.md。
- parity（任務 9）：apps/data/test/legacy-import.integration.test.ts、apps/data/test/legacy-parity.integration.test.ts（fixture 資料，由 `pnpm test:legacy` 執行）。沒有留存任務 9 的報告 checksum；留存 checksum 的是下列任務 8b 報告。

### 任務 8b：真實 checkpoint 驗收（2026-12-01）

這裡只記 checkpoint ID、checksum 與結果。轉換結果與報告保存在維運者本機的私有目錄 `~/.local/share/riftversus-p1/`，不進 repo。

#### A. gen-4 archival：真實 gen-4 證據未取得

legacy image 建置自 commit `352b98a`。

| 項目 | 值 |
| --- | --- |
| 查證用 checkpoint（sequence 1） | `checkpoint-1-bootstrap-20261003-retry-2` |
| manifestSha256 | `b9d78165a2492e6f0bcc6645feb54ef3989be0d1ac7cdbaec9334ccf1d6b40e0` |
| databaseDumpSha256 | `63e8ff7cd17118eee80736c75e552bd25353d63824ac0014a4ce3f9088fe32ea` |
| `import-postgres --gen-4` | 失敗 |
| 最新 dataset version（generation 8） | `leaguepedia-02aa3a6766144f1a70d35a57ee0cb0f526e79428ebaa2e97c4295d9021d8a21b` |
| pinned dataset version（generation 4，只剩歷史列） | `leaguepedia-a9277cebd9d2be1006b8e35d41d41af06d599507741c0770615a76489d33c7a2` |
| 失敗輸出 sha256 | `3cd47cc8a0069bdf9dd28b9acc465fa5b901b9a0fddb2319682875798f2fe419` |
| `import-report.json` sha256 | `1cee9f000c74b0b4c0f71e03b9eb1b4ead4f6ce4455127af9a318cd9ca26a4ce` |
| dataset_versions 清單 sha256 | `98646160a4656df834698387d3127688959b3b34e6638712057f1c71f0b1cdc9` |

草稿 release `checkpoint-1-bootstrap-20261003` 的 database dump checksum 與上述相同。沒有 `canonicalSha256`、沒有 gen-4 轉換檔，本項不是 `ready`。

同日另逐份還原所有 published checkpoint 的 database dump 到拋棄式 PG 17 查證（唯讀讀取 Release）：

| 項目 | 結果 |
| --- | --- |
| 檢查的 published checkpoint（sequence 1～45） | 45 |
| dump checksum 與 manifest 相符 | 45／45 |
| `dataset_versions` 延續 parent | 45／45 |
| pinned dataset version 的 generation | 每份都是 4 |
| 最新 generation 範圍 | 8～81 |
| 最新 dataset version 等於 pinned 的份數 | 0 |
| 逐份清單 sha256 | `50ec580054ac8302bdd86b6e62ed8326188a1f29c998a0af3ef1a71aa1199060` |

#### B. 最新 checkpoint parity：全部通過

legacy image 建置自 commit `65ee47d`（本地審查修正之後）。修正前以 `352b98a` 跑過一次，同樣全部通過；當時的比較對 WAL、西元前日期與超出 double 精度的小數有缺口，結果由本次取代。

| 項目 | 值 |
| --- | --- |
| checkpoint（sequence 45） | `checkpoint-45-45926716343-1` |
| manifestSha256 | `871e67299b5339209cf898bcec3d04624f927fe669f71e44b75e1f33341297e6` |
| databaseDumpSha256 | `d3e8df2fd42097d3eb61a4bbaa74342d80deda23101c88190ebaa766a86977cd` |
| Pages site | `site-46184132851-1` |
| snapshotId | `sha256:d9a92a3a5bc1f23daf7fd274fbd84b7801640ae1d9ea934b16bc8d0e30ad8f7b` |
| `site-manifest.json` sha256 | `f6358a8101a53cb1e74a0bbfe8574b511e8cfc7235ffb73e666ee5992a3f854b` |
| `canonical.sqlite` sha256 | `8a567fc140a72ee2da606d28c65e8a26e4b7fdf4a7104ae1a4a8f23be62ed828` |
| `import-report.json` sha256 | `b28dbad8dc391e084f1d7439458829b354f8d7b3a53406c95e70b1f9a9b63aa1` |
| `parity-report.json` sha256 | `efc5f506b1d161a9901fc7b2ef9b244c2108503fc2c0cc5d934700d9ec199713` |
| reviewed 檔 sha256 | `0c4efd87e3286c9abe8e77e8e1d84808eda1a5adb324efb2b6dedd30fdb47bbf` |
| 物件清單檔 sha256 | `3a69c03b03c143df539a4fddee3b85f2efefba61ff32aee84b6e72cf40ebe969` |

| parity 項目 | 結果 |
| --- | --- |
| `export` | passed |
| `tables` | passed |
| `columnMapping` | passed |
| `publicIds` | passed |
| `objects` | passed |
| `cleanDirectory`（export／verify／acceptance `ready`） | passed |

孤兒物件 0，allowlist 維持空陣列；沒有任何物件需要從私有 media Release 補取。

## Boundary

This ADR is an advisory Aegis Method Pack record. It does not grant completion authority or replace project-authoritative architecture sources.

## P1 執行紀錄

本節是各任務完成時的紀錄；任務 11 已對照現行程式碼修訂。量測數據是當時的實測值。

### R-DATA-03 驅動定案（任務 1，2026-12-01）

**環境**：Node 24.12.0（內建 SQLite 3.50.4）、Kysely 0.29.3、pnpm 10.28.0、WSL2 Linux。比較對象為 `better-sqlite3` 12.11.1（內建 SQLite 3.53.2），只裝在 repo 外的暫存目錄，未進入依賴。

**方法**：兩個驅動跑同一份 spike 腳本、同一組最小 schema，每項都使用獨立的暫存檔 DB。第 1、2、4、6、7、8、10、13 項的寫入、錯誤與查詢經 Kysely（`node:sqlite` 用自寫 adapter，`better-sqlite3` 用官方 `SqliteDialect`），並輔以直接的驅動呼叫；第 3、5、9、11、12 項屬於連線、PRAGMA 與約束層的行為，直接以驅動 API 執行。

**結果**：

| # | 計畫步驟 2 的項目 | `node:sqlite` | `better-sqlite3` | 實測 |
| --- | --- | --- | --- | --- |
| 1 | `BEGIN IMMEDIATE` 與巢狀交易 | 通過 | 通過 | `BEGIN IMMEDIATE` 後 `isTransaction=true`，另一連線 `BEGIN IMMEDIATE` 立即得到 `database is locked`（errcode 5，busy_timeout=0）。交易內 `BEGIN`（raw 或經 Kysely `sql`）得到 `cannot start a transaction within a transaction`，連線仍在交易中。`trx.transaction()` 拋 `calling the transaction method for a Transaction is not supported`。**外層 `db.transaction()` 內再呼叫 `db.transaction()` 不會拋錯，而是在連線 mutex 上互等、永不 settle**（500 ms 逾時）。 |
| 2 | sentinel `BigInt` 不失真；非 generation 欄位超過 `MAX_SAFE_INTEGER` fail closed | 通過（有附帶條件） | 部分：`safeIntegers(true)` 精確，預設靜默失真 | `node:sqlite` 以 `BigInt` 參數寫入 `9223372036854775807n`，`setReadBigInts(true)` 讀回不失真。預設讀取（`readBigInts=false`）時，任何超出 safe range 的整數都拋 `ERR_OUT_OF_RANGE`（`Value is too large to be represented as a JavaScript number`），sentinel 也一樣。`readBigInts` 只能設在 statement 層；以 `stmt.columns()` 的來源欄位（`table`／`column`）逐欄決定「generation 保留 BigInt、其他轉 Number 或拋錯」可行，但運算式欄位的來源是 `null`。**寫入端不會 fail closed**：JS number 一律以 REAL 綁定（`typeof(?)` 為 `real`），STRICT INTEGER 欄位接受可無損轉換的 REAL，因此 `2**53+2` 照樣寫入為 INTEGER；只有無法無損轉換的值（如 `Number(9223372036854775807n)`）被拒（`cannot store REAL value in INTEGER column`，errcode 3091）。`better-sqlite3` 預設讀取把 sentinel 靜默讀成 `9223372036854776000`、`2**53+2` 照常回傳 number，不會拋錯；statement 層 `safeIntegers(true)` 讀回 `9223372036854775807n`。 |
| 3 | `PRAGMA defer_foreign_keys=ON` 與 commit 前 `foreign_key_check` | 通過 | 通過 | 交易內互相引用的兩列可以 commit；孤兒列使 `foreign_key_check` 回傳 `{ table, rowid, parent, fkid }`，COMMIT 失敗（`FOREIGN KEY constraint failed`，errcode 787）。**COMMIT 失敗後連線仍在交易中**，ROLLBACK 後才結束；`defer_foreign_keys` 在交易結束時自動回到 0。`node:sqlite` 預設 `foreign_keys=1`。 |
| 4 | `STRICT`、`CHECK (json_valid(col))`、`GLOB` 日期 CHECK | 通過 | 通過 | `pragma_table_list.strict=1`；型別錯誤為 `cannot store TEXT value in INTEGER column s.n`（errcode 3091）；CHECK 違反為 `CHECK constraint failed: <名稱>`（errcode 275）。`json_valid` 拒絕 JSON5 `{a:1}` 與 `[1,]`；`GLOB` 加 `date(d) IS d` 拒絕 `2026-13-01`、`2026-02-30`、`2026-1-01`、`20260101`。STRICT 先把可無損轉換的值轉成欄位型別，再評估 CHECK。 |
| 5 | `readOnly: true` 連線無法寫入 | 通過 | 通過 | WAL 檔、writer 開著時，唯讀連線的 INSERT／UPDATE／DELETE 皆得到 `attempt to write a readonly database`（errcode 8），可讀到 writer 之後 commit 的列，`journal_mode` 回報 `wal`。 |
| 6 | `BEFORE UPDATE` trigger 的 `RAISE(ABORT)` 經 Kysely 拋出 | 通過 | 通過 | Kysely 拋出的錯誤保留 `RAISE` 訊息原文（`node:sqlite` errcode 1811 `SQLITE_CONSTRAINT_TRIGGER`）。 |
| 7 | 連線本地 SQL 函式可在 trigger 內呼叫；JS throw 中止整個 statement | 通過 | 通過 | 函式未註冊時仍可 `CREATE TRIGGER`。多列 UPDATE 在第 2 列的函式 throw 時整個 statement 回滾（第 1 列也不變）。`node:sqlite` 下 Kysely 拿到的就是 JS 端丟出的同一個 `Error` 物件（`toBe` 成立）。 |
| 8 | 交易狀態查詢；`INSERT OR ROLLBACK` 後立即為 false；ALS 帶到 mutex 排隊後的執行點與 `setTimeout` | 通過 | 通過 | 在函式內讀 `isTransaction`：autocommit statement 執行期間為 false，交易內為 true。`INSERT OR ROLLBACK` 衝突（errcode 1555）後立即為 false，先前寫入已回滾。A 以 Kysely 交易佔住連線時，B 在另一個 ALS 範圍排隊，driver 執行點的順序為 `begin@A, select a1@A, select a2@A, commit@A, select b1@B`。`setTimeout` 回呼、函式本體與 **authorizer 回呼**內的 `als.getStore()` 都是呼叫端的 store。 |
| 9 | 未註冊函式與 `readOnly` 連線執行觸發該 trigger 的寫入得到 `no such function`；SELECT 不受影響 | 通過 | 通過 | 另一個未註冊函式的連線：`no such function: riftversus_assert_write_transaction`（errcode 1）。`readOnly` 連線在 **prepare** 階段即因缺函式失敗，先於唯讀檢查；若在唯讀連線上註冊同名函式，則改為 `attempt to write a readonly database`。兩者 SELECT 都正常。 |
| 10 | authorizer 拒絕 `SQLITE_TRANSACTION`／`SQLITE_SAVEPOINT`，被拒後仍在交易中，wrapper 放行時可 COMMIT | 通過 | **不通過** | `setAuthorizer` 在 prepare 時呼叫，動作碼 22（`TRANSACTION`，arg1 為 `BEGIN`／`COMMIT`／`ROLLBACK`，`END` 回報為 `COMMIT`）與 32（`SAVEPOINT`，arg1 為 `BEGIN`／`RELEASE`／`ROLLBACK`，arg2 為名稱）。`COMMIT`、`END`、`ROLLBACK`、`BEGIN`、`SAVEPOINT`、`RELEASE`、`ROLLBACK TO`（raw `exec`、`prepare`、Kysely `sql`、Kysely `transaction()`）全部得到 `not authorized`（errcode 23），連線仍在交易中；wrapper 放行後 COMMIT 成功、寫入保留。**授權只在 prepare 時檢查**：放行期間 prepare 的 `BEGIN` statement，之後在未放行時仍可執行。`better-sqlite3` 沒有 authorizer API，無法提供同等的獨占交易控制。 |
| 11 | `trusted_schema` 預設 1；OFF 時 trigger 內的函式呼叫被拒 | 通過 | 通過 | 預設 1；OFF 時觸發 trigger 的 UPDATE 得到 `unsafe use of riftversus_fn()`（errcode 1），值不變，沒有被略過。只限制 schema 內的呼叫，直接 `select riftversus_fn()` 仍可執行。 |
| 12 | 部分唯一索引（`WHERE state='active'`）在 STRICT 表上生效 | 通過 | 通過 | `pragma_index_list.partial=1`；第二筆 `active` 得到 `UNIQUE constraint failed: a.fact_id`（errcode 2067）；多筆 `consumed` 可並存；`active` 改為 `consumed` 後可再插入 `active`。 |
| 13 | 以 synthetic fixture 量測 `searchEntities` 與 `compareHeadToHead` 等價查詢延遲 | 量測完成 | 量測完成 | 見下表。兩個驅動同一量級，驅動不是瓶頸。 |

其他驅動事實（任務 3／4a 依賴）：

- `node:sqlite` 的錯誤一律是 `code: "ERR_SQLITE_ERROR"`，以數字 `errcode`（extended result code）與 `errstr` 區分；沒有 PG `error.constraint` 這類欄位。UNIQUE／FK 訊息不含約束名，CHECK 名稱只能從訊息取得。
- adapter 以 `stmt.columns().length > 0` 判斷 Kysely 的 `reader`；`INSERT … RETURNING` 因此走 `all()` 並回傳列（測試固定）。
- 布林值不能直接綁定（`node:sqlite`：`Provided value cannot be bound to SQLite parameter`）。

**延遲量測**（synthetic fixture：4,020 entities、4,000 aliases、1,000 team eras、300 tournaments、10,000 series、24,834 games、248,340 game_players；生產的 2026-10-04 合併 SQLite 為 7,316 series、1,787 entity／era 變體，games 數未記錄）。查詢為 PG 版本的 SQLite 等價：搜尋在 fold 欄位上做 `%term% LIKE … ESCAPE '\'`；head-to-head 依序執行 candidate、summary、direct 三個查詢。單位 ms。每列先暖機 2 次；「直接移植」每列只取 8 個樣本（p95 即最大值），其他搜尋列 40 個樣本，head-to-head 60 個樣本：

| 查詢 | 符合實體數 | `node:sqlite` p50／p95 | `better-sqlite3` p50／p95 |
| --- | --- | --- | --- |
| fold LIKE（只有 matched CTE）`faker` | 1 | 1.6／2.6 | 2.0／3.2 |
| fold LIKE `한` | 251 | 1.6／2.5 | 4.2／7.0 |
| fold LIKE `ｆａ`（全形） | 328 | 1.7／2.9 | 1.8／2.5 |
| fold LIKE `%_`（字面 `%`、`_`） | 2,560 | 3.0／3.6 | 3.1／3.7 |
| searchEntities，直接移植 PG 可見性條件，`faker` | 1 | 14.9／17.4 | 11.7／12.3 |
| 同上，`한` | 251 | 2,573／2,949 | 1,739／1,874 |
| 同上，`ｆａ` | 328 | 3,109／3,195 | 1,906／2,440 |
| 同上，`%_` | 2,560 | 24,857／37,718 | 18,322／32,418 |
| searchEntities，分欄 EXISTS 加 4 個 SQLite 專用索引，`faker` | 1 | 3.3／3.9 | 6.7／9.8 |
| 同上，`한` | 251 | 34.4／41.0 | 23.3／29.7 |
| 同上，`ｆａ` | 328 | 42.9／45.8 | 29.0／36.7 |
| 同上，`%_` | 2,560 | 306.7／365.8 | 204.8／230.1 |
| compareHeadToHead team vs team（770 列） | — | 50.1／60.6 | 35.8／42.8 |
| compareHeadToHead player vs player（783 列） | — | 34.6／49.4 | 25.7／39.9 |

- `sqlite-driver.test.ts` 在同一 fixture 上重跑（已建分欄索引，每列 15 個樣本，p95 即最大值）：fold LIKE p95 2.2～4.5，分欄搜尋 `한`／`ｆａ` p95 40～64，head-to-head team／player p95 約 23／34。測試只以 p50 對寬鬆上限（LIKE 250 ms、其他 2,000 ms）斷言，避免共用 runner 的雜訊。
- **§7.2 `pg_trgm` 列的結論**：fold 欄位 LIKE 本身在 2,560 筆符合時 p95 仍低於 5 ms，不需要 FTS5 `trigram`。瓶頸在 `publishedEntityVisibility` 的 `entity.id in (side_a_team_id, side_b_team_id, side_a_region_id, side_b_region_id)`：SQLite 無法以索引回答，對每個候選實體掃描整張 `series_facts`（球員實體一定掃完全表才進入 `game_players` 分支）。改為四個分欄 `EXISTS` 並在 `series_facts` 的四個 side 欄位各建索引後，降到上表的數值。這些索引是 PG 沒有的 SQLite 專用索引，任務 3 已納入 baseline 並登記在對照表。

**定案**：採用 `node:sqlite`。第 1～12 項全部滿足；第 2 項的寫入端限制由任務 3 的 `codec.ts` 處理（計畫已規劃），不影響驅動選擇。`better-sqlite3` 第 10 項（授權相關）無法滿足，單憑這一項就不採用；第 2 項預設失真、需逐 statement 開啟 `safeIntegers` 是次要理由。授權相關項目有一個驅動可以滿足，未觸發任務 4a 定案第 8 點的停止條件。

**依賴變更**：`packages/database` 新增 `devDependencies` `@types/node` `24.10.0`（與 `apps/data`、`packages/sync` 相同，已宣告 `setAuthorizer`、`isTransaction`、`setReadBigInts`、`columns()`）。沒有新增執行期依賴，不需要 `onlyBuiltDependencies`。

**給後續任務的實測注意事項**（處理結果見任務 3、4a、6 的紀錄）：

1. 任務 3（codec）：`node:sqlite` 的寫入端不會拒絕超出 safe range、但可精確表示為 double 的 JS number；非 generation 整數的 fail closed 必須由 codec 在寫入前檢查。讀取端預設對所有欄位 fail closed，generation 欄位需要 statement 層 `readBigInts` 加逐欄轉換；`latestPublicationGeneration` 這類運算式欄位沒有來源欄位，需以別名或查詢層級的宣告決定。
2. 任務 4a（wrapper）：
   - 外層 `db.transaction()` 內再呼叫 `db.transaction()` 會在 Kysely 連線 mutex 上永久等待；巢狀拒絕必須在進入 mutex 之前同步完成。writer 上 Kysely 的 `transaction()` 在 `begin` 就被 authorizer 拒絕，但仍會先取得 mutex。
   - COMMIT 失敗（deferred FK）時連線仍在交易中，wrapper 必須經私有路徑 ROLLBACK（計畫第 2 點已涵蓋）。
   - authorizer 只在 prepare 時檢查，放行期間準備的 statement 可在之後重用；這正是計畫「放行一次性、不保留 statement」的前提，已實測成立。
   - authorizer 回呼內 `AsyncLocalStorage` 取得的是呼叫端的 store，可用於「只有當前範圍才標記 `mustRollback`」。
3. 任務 6（repositories）：`searchEntities` 不能逐字移植 PG 的可見性條件，見上方延遲結論。

### Baseline schema 與已知差異（任務 3，2026-12-01）

逐條處置在 `packages/database/test/fixtures/sqlite-constraint-map.ts`，盤點在同目錄的 `pg-schema-inventory.json`（PG 17.12，migration 001–014 最終狀態，不含 Kysely migration metadata 表）。

**已知差異**（對照表的 `known-difference`；SQLite 寫入一律經 `codec.ts` 送正規形式）：

| key | 欄位 | 差異 |
| --- | --- | --- |
| `uuid-canonical-text` | 所有 PG `uuid` 欄位 | PG 接受大寫、大括號、無連字號等寫法並正規化；SQLite CHECK 只接受小寫 8-4-4-4-12。 |
| `date-canonical-text` | 所有 PG `date` 欄位 | PG 接受多種輸入格式、`infinity` 與五位數年份；SQLite 只接受 0001–9999 年的 `YYYY-MM-DD`。西元 0 年兩邊都拒絕。 |
| `timestamp-canonical-text` | 所有 PG `timestamptz` 欄位 | PG 接受任意格式與 offset，`24:00:00` 正規化為隔天；SQLite 只接受 `YYYY-MM-DDTHH:MM:SS.ffffffZ`（0001–9999 年、00–23 時）。 |
| `default-statement-time` | 9 個 PG `default now()` 欄位 | PG `now()` 是交易開始時間；SQLite DEFAULT 的 `'now'` 是各 statement 時間，只有毫秒精度（補 `000`）。DEFAULT 只是安全網，交易時間由任務 4a 的 `txNow` 處理。 |
| `jsonb-text` | `media_assets.rights_basis`、`fact_mutation_audits.old_payload`／`new_payload` | PG jsonb 拒絕 `\u0000` 跳脫、移除重複鍵並自行排序；SQLite `json_valid` 接受 `\u0000` 與重複鍵，文字原樣保存。`json_valid` 兩邊同樣拒絕 JSON5 與 trailing comma。 |
| `text-nul` | `entities.canonical_name` 以外的 PG `text` 欄位 | PG 在型別層拒絕 U+0000；SQLite 完整儲存，但 `length()` 與 `node:sqlite` 的讀取都在第一個 NUL 截斷（實測 `'ab\0cd'` 讀回 `'ab'`、`length` 為 2、`= 'ab'` 為 false；`'\0'` 通過 `public_id <> ''` 但讀回空字串）。PG 匯入資料不含 NUL；任務 6 定案由 repository 寫入入口與 legacy 匯入拒絕（見下方 U+0000）。 |
| `audit-identity` | `fact_mutation_audits.audit_id` | PG `generated always as identity` 拒絕明確值；SQLite 是 `INTEGER PRIMARY KEY`，接受明確值，legacy 匯入保留原 `audit_id`。未用 `AUTOINCREMENT`：該表 append-only（任務 4b），最大值不會被刪除後重用。 |
| `fact-id-immutable` | `series_facts.id`、`game_facts.id` | PG 允許經授權更新 fact 主鍵（實測：稽核 `fact_id` 為舊 id、`new_payload.id` 為新 id，同一事實的稽核鏈因此斷開；只有沒被 FK 參照的列改得動）。SQLite 的 `*_require_provenance_before_update` 第一個敘述以 `NEW.id IS NOT OLD.id` 一律 `RAISE(ABORT)`，`authorizeFactMutation` 的 `values` 型別排除 `id`、執行期也拒絕。現行寫入路徑不改 fact id。 |

**取代**（`replaced`）：授權表主鍵改為 `id` 加部分唯一索引 `fact_mutation_authorizations_active_unique`（R-DATA-10）；`transaction_id`／`backend_pid` 改為可為 null 的 `legacy_transaction_id`／`legacy_backend_pid`（R-DATA-13）；兩個 `lower()` 索引改建在 fold 欄位；4 個 `*_trgm` GIN 索引不移植（§7.2）；15 個 PG trigger 由任務 4a（provenance）與 4b（entity kind、append-only、public ID）以 SQLite trigger 取代。

**SQLite 專用索引**：`series_facts_side_a_team_lookup`、`series_facts_side_b_team_lookup`、`series_facts_side_a_region_lookup`、`series_facts_side_b_region_lookup`。理由見上方 `pg_trgm` 結論：公開實體可見性查詢若直接用 `id IN (四個 side 欄位)` 會對每個候選實體掃描整張表（`한` 251 筆 p95 約 2.9 s），改為逐欄 `EXISTS` 加這四個索引後約 41 ms。PG 沒有任何以這些欄位為前導欄位的索引；非唯一索引不改變約束語意。任務 6 的查詢必須寫成逐欄 `EXISTS` 才用得到它們。

**控制字元集合**：`entities_canonical_name_bounded` 的 `[[:cntrl:]]` 在 oracle PG（`postgres:17`，與 `publish.yml` 相同 image；`datlocprovider=c`、`datctype=en_US.utf8`、`datlocale` 為 null）實測為 U+0001～U+001F 與 U+007F～U+009F，共 64 個 code point（U+0000 無法存入 `text`）。SQLite 以 `NOT GLOB` 字元範圍加 BLOB `instr` 拒絕 U+0000；equivalence test 對 1～0x10FFFF（排除 surrogate）逐一比對兩邊集合。PG 換 locale provider 時需重跑該測試。

**實作決定**：

- 型別格式 CHECK（`_uuid`、`_date`、`_timestamp`、`_json`、`_range`）宣告在語意 CHECK 之前，對應 PG 在型別層先拒絕；語意 CHECK 依名稱字母序。SQLite 依宣告順序回報第一個違反的 CHECK。
- `date`／`timestamp` CHECK 另加 `>= '0001'`；`timestamp` 另加時 `< '24'`。原因：`date()`／`strftime()` 會讓 `0000-01-01` 與 `24:00:00` round-trip 成立，PG 拒絕前者、正規化後者。
- `sync_runs_status_check` 無法單獨違反：不合法的 status 一定同時違反字母序較前的 `sync_runs_completion_state`，兩個引擎都回報後者。
- migration 版本記在 `PRAGMA user_version`，不建立 metadata 表（canonical schema 恰好 23 張 STRICT 表）。版本 0 但非空、或版本新於程式支援時拒絕。
- 連線 PRAGMA 在 R-DEP-24 之外，writer 另設 `recursive_triggers=ON`（封住 `REPLACE` 繞過 DELETE trigger），`trusted_schema` 維持預設 1（任務 4a 的 trigger 需呼叫連線本地函式）。
- adapter 讀取一律 `readBigInts`：來源欄位為 `dataset_versions.generation` 或兩張 fact 表的 `publication_generation`／`retired_generation` 時保留 BigInt；運算式欄位（無來源欄位）以結果名稱是否以 `generation` 結尾判定；其他整數超出 safe range 即拋錯。
- adapter 另拒絕多段 SQL（驅動只編譯第一段）、物件參數（驅動視為具名參數，位置參數錯位）與串流（`iterate()` 延遲執行）。

### 事實修改授權機制（任務 4a，2026-12-01）

依計畫任務 4a「授權機制定案」1～8 點實作，信任邊界見該處第 7 點，不另重述。程式在 `packages/database/src/sqlite/`：`db.ts`（authorizer、連線本地函式、單一執行入口與範圍狀態）、`write-transaction.ts`（`withWriteTransaction`／`withHistoricalImport`／`withSchemaTransaction`）、`authorize.ts`（`authorizeFactMutation`）、`triggers.ts`（併入 `001_baseline`，baseline 版本仍為 1）。測試在 `packages/database/test/sqlite-write-guarantees.test.ts`。未觸發第 8 點的停止條件：計畫列出的每個測試案例都以現有欄位通過。

**補充的驅動實測**（`sqlite-driver.test.ts`）：交易內 trigger 呼叫的函式 throw 時只回滾該 statement、`isTransaction` 仍為 true；多列 statement 中後一列被拒時，前一列 trigger 本體對其他表的寫入一併回滾；BEFORE trigger 看到的 `NEW` 已是 STRICT 轉型後的值（JS number 綁定為 REAL，`typeof(NEW.n)` 為 `integer`），且 BEFORE INSERT trigger 先於 CHECK 與 UNIQUE；`REPLACE` 是刪除加插入，不觸發 UPDATE trigger，DELETE trigger 只在 `recursive_triggers=ON` 時觸發。

**實作決定**：

- 範圍狀態、交易序號與兩個 `AsyncLocalStorage`（範圍 token 與 handle 綁定）以連線為單位。handle 綁定放在 executor 層（`ScopedExecutor`），`trx.withPlugin()`、`trx.connection()`、`trx.transaction()` 衍生的 handle 與 builder 都帶著同一個 token。
- 同一連線上已有範圍開著時，另一個 wrapper（不論巢狀或並行）一律拒絕，不排隊；呼叫端須自行序列化（任務 6 的行程內鎖）。
- `txNow` 取自 `Date`，毫秒精度補 `000`。殘留的已 commit `active` 授權以 `process.emitWarning`（code `RIFTVERSUS_AUTHORIZATION_RESIDUE`）告警並中止，`withHistoricalImport` 同樣檢查。
- trigger 稽核的 `old_payload`／`new_payload` 以 `json_object` 寫入整列的儲存形式（boolean 為 0/1、時間為 6 位小數 UTC 文字、generation 為整數），鍵依欄位名稱排序，與 `codec.ts` 的 JSON 鍵序相同。計畫未規定編碼；與 PG `to_jsonb` 的比較正規化屬於任務 8b。
- 未經 `createSqliteDb` 的連線寫入授權表時，INSERT 的三個 trigger 在 prepare 時一起編譯，回報的是 `no such function: riftversus_assert_historical_import`；`trusted_schema=OFF` 時同理回報第一個 `unsafe use of riftversus_…()`。兩者都是 fail closed。
- 約束案例「historical beside an active authorization」無法在單一交易內成立（historical 只能在 `withHistoricalImport`、active 只能在 `withWriteTransaction` 插入，兩者不可巢狀），改為等價的「已 commit 的 historical 旁插入 active」；已 commit 的 `active` 父列改為 `historical`。
- 範圍結束後遺留的工作（審查修正）：
  - `sqliteRawConnection(trx)` 取得的 raw handle 記下取得當下 `trx` 的範圍，之後的 `prepare`／`exec` 一律以它為準；範圍結束後在外層使用、或在下一個範圍內才抵達，都被拒（`SqliteScopeError`），不會落到 autocommit。由根 `db` 取得的 raw handle 與一般 `db` 相同，只靠 ALS。
  - 呼叫端 ALS 帶著已結束範圍的 token 時，三個 wrapper 在開交易前就拒絕。例如 `fn` 排入、在回滾或 commit 之後才執行的 `recordSourceObject(input, db)`：它原本會另開一筆交易並 commit。這比 PG 嚴格：PG 的同一呼叫在 pool 的另一條連線上 autocommit，資料會留下。`await withWriteTransaction()` 之後的一般外層呼叫不帶 token，不受影響。
- `authorizeFactMutation` 在範圍檢查之後的任何失敗（fact 或 provenance 不存在、授權列 INSERT、UPDATE 違反 CHECK／UNIQUE／FK／trigger、消費檢查）都污染當前範圍：之後 `fn` 端的 statement 全部被拒，結束時整筆回滾，原始錯誤照常拋出。對應 PG 敘述失敗後整個交易中止；否則 `fn` 捕捉錯誤後，殘留的 `active` 授權可被未授權的直接 UPDATE 消費並 commit。SQLite 一般 statement 失敗仍只回滾該 statement，範圍照常可用。
- `fn` 內關閉連線（例如 `db.destroy()`）時，SQLite 在關閉時回滾；wrapper 收尾與執行入口先判斷連線是否開著，不讀 `isTransaction`（關閉後會拋 `ERR_INVALID_STATE`）。`fn` 拋錯時保留原始錯誤，正常返回時拋 `SqliteScopeError`。
- 測試 hook 只有 `writeTransactionTestHooks.forgetIssuedAuthorizations`（只會讓檢查更嚴）與唯讀的 `isTransaction`，都不經 `sqlite/index.ts` 匯出。跨交易殘留以未經 `createSqliteDb`、自行註冊同名函式的連線製造（即第 7 點信任邊界外的情境），不在產品程式留後門。

**自我檢查後新增的 SQLite 專用 trigger**：`series_facts_reject_delete`、`game_facts_reject_delete` 無條件拒絕 fact 的 DELETE。原因：只有 BEFORE UPDATE trigger 時，`INSERT OR REPLACE`／`REPLACE`、撞到他列唯一鍵的 `UPDATE OR REPLACE`，以及 DELETE 加 INSERT，都能在 writer 上（甚至範圍外）改寫或移除 fact 而不留授權與稽核（實測）。現行寫入路徑沒有刪除 fact（退役是授權後的 UPDATE），successor 規則也把 checkpoint 既有 fact 被刪除判為分岔，因此不影響後續任務。PG 行為不變（PG 本身沒有 DELETE trigger）。

**殘餘風險（屬第 7 點信任邊界，未處理）**：writer 上任何程式碼都能執行 `PRAGMA recursive_triggers = OFF`，效果持續到連線關閉，之後 `REPLACE` 的刪除不再觸發 DELETE trigger，可繞過上述 fact 刪除拒絕與任務 4b 的 append-only 拒絕。authorizer 目前只攔交易控制；若要封住，可在 authorizer 拒絕寫入 `recursive_triggers`／`trusted_schema` 的 PRAGMA，需另行決定。`fact_mutation_audits` 的 UPDATE／DELETE 由任務 4b 的 append-only trigger 拒絕。

**殘餘風險（續）**：SQLite 在 prepare 時就套用旗標類 PRAGMA（`recursive_triggers`、`ignore_check_constraints` 等，`sqlite-driver.test.ts` 固定），而執行入口依計畫只在執行時做範圍判定。因此範圍開著時，範圍外的程式碼送出這類 PRAGMA 雖然得到 `SqliteScopeError`，旗標仍已改變（實測 `recursive_triggers` 變 0、`ignore_check_constraints` 變 1；`foreign_keys` 在交易內無效，`defer_foreign_keys` 在交易結束時重設）。不會讓 fact 不經授權被修改：fact UPDATE 仍需 trigger，交易控制仍由 authorizer 拒絕；影響與上一段相同（關掉 `recursive_triggers` 後 `REPLACE` 不觸發 DELETE trigger），屬同一條信任邊界，未改為 prepare 前判定。

### append-only、public ID 與實體類型 trigger（任務 4b，2026-12-01）

程式在 `packages/database/src/sqlite/triggers.ts`，併入 `001_baseline`（版本仍為 1）。測試在 `packages/database/test/sqlite-rejections.test.ts`；與 PG integration suite 的逐案對照在 `sqlite-rejection-map.ts`，由根目錄 `test/sqlite-rejection-map.test.ts` 守門。

**SQLite 專用差異**：

- SQLite 沒有 `UPDATE OR DELETE` 合併事件：10 張不可變表各有 `<table>_reject_update` 與 `<table>_reject_delete`；`riftversus_enforce_entity_kinds` 拆成 5 張表各自的 `<table>_require_entity_kinds_before_insert`／`_before_update`。RAISE 訊息與 PG 相同。
- 兩張 reservation 表的 append-only 是 SQLite 專用（PG 沒有這兩張表，R-DATA-16）。
- `REPLACE`／`INSERT OR REPLACE` 靠 writer 的 `recursive_triggers=ON` 觸發 DELETE trigger 而被拒；`INSERT OR IGNORE` 與 `ON CONFLICT DO NOTHING` 照常放行，`ON CONFLICT DO UPDATE` 由 UPDATE trigger 拒絕。任務 4a 當時尚未涵蓋的 `fact_mutation_audits` UPDATE／DELETE 至此被拒；`PRAGMA recursive_triggers = OFF` 與未經 `createSqliteDb` 的連線仍屬同一條信任邊界。
- 這些 trigger 只用內建 SQL，不呼叫連線本地函式，任何連線寫入都會檢查。
- BEFORE trigger 先於 NOT NULL、CHECK、UNIQUE 與 FK：受 kind 檢查的欄位寫入不合法文字、缺少父列時，回報的是 kind 訊息（`got missing`），該欄位的 uuid CHECK 與 FK 只在 trigger 之後作為結構保證。kind trigger 不受 `defer_foreign_keys` 影響，批次匯入必須先寫入 `entities`。
- PG 依 trigger 名稱順序先檢查 kind、再檢查 provenance；SQLite 不保證同一事件多個 trigger 的順序，因此未授權且 kind 錯誤的 fact UPDATE 可能回報任一訊息。兩者都回滾整個 statement。
- 與 PG 相同，`entities.kind` 本身的修改不在這些 trigger 的檢查範圍。


### public ID reservation 與配置器（任務 5，2026-12-01）

程式在 `packages/database/src/sqlite/repositories/public-ids.ts`，測試在 `packages/database/test/sqlite-public-ids.test.ts`。與 PG 版 `ensurePublicIds` 的差異：

- 配置器同時讀 `*_public_ids` 與 reservation（R-DATA-16）：主體已有 reservation 時以同一個 key 寫入 `*_public_ids`（認領），reservation 列保留；他人持有的 key 視為已占用。候選的組成與 PG 版相同，沿用 `@riftversus/domain` 的 `allocatePublicIds`。
- 雙向唯一檢查在 app 層（`checkPublicIdBindings`），不以 trigger 實作；它回傳合併後的綁定與衝突雙方，讓 P3 還原能沿用並保存證據。配置器遇到衝突時拋 `PublicIdConflictError`，不寫入任何列。
- 主體的 kind 或 team scope 與既有 reservation 不同時 fail closed（`Public ID namespace is immutable.`），不另配第二個 key。
- 只能在 `withWriteTransaction` 內呼叫；`withHistoricalImport`（匯入路徑不配置 public ID）與範圍外都拒絕。

### SQLite repositories、canonical 介面與 legacy 匯入（任務 6 第一部分，2026-12-01）

程式：`packages/database/src/sqlite/repositories/`（PG `repositories/` 匯出函式逐一移植）、`src/port.ts`（`CanonicalReader`／`CanonicalWriter`／`CanonicalRepository`，只有型別）、`src/pg-adapter.ts`、`src/sqlite/canonical-repository.ts`、`src/sqlite/legacy-row-map.ts`。測試：`sqlite-golden.test.ts`、`sqlite-legacy-row-map.test.ts`、`sqlite-repository-writes.test.ts`。`src/index.ts` 只多匯出介面型別與 PG adapter，不匯出任何 SQLite 模組。

**golden**：18 個案例在 SQLite 上（legacy 匯入 → `ensurePublicIds` → finalize → 唯讀重開）與已提交的 golden 逐位元組一致，golden 未修改。排序沿用原始 `canonical_name`，但文字排序規則不同：PG 依 DB collation（golden 產生時為 libc `en_US.utf8`），SQLite 依預設的 binary 順序。golden 案例只涵蓋兩者順序相同的結果；一般資料上兩種排序可能不同（例如 `LPL` 與 `Lee Sang-hyeok`、小寫開頭的 `knight`，見 golden README）。

**稽核 payload（裁決）**：

- repository 寫入的首次插入稽核：`old_payload` 為 `{}`；`new_payload` 只含寫入的欄位，以 trigger 同一個 `factPayloadJson`（`json_object`，鍵依欄名排序）從剛插入的列產生，因此編碼與 trigger 相同（boolean 0/1、時間 6 位小數 UTC、generation 整數）；`changed_at` 為 `txNow`。不從 JS 綁定值產生：JS number 綁定為 REAL，`json_object(?)` 會輸出 `1.0`。
- generation（含 sentinel `9223372036854775807`）在 payload 中是 JSON number，全程不經 `Number()`／`JSON.parse`；測試以文字比對首次插入的 `new_payload` 與下一次授權 UPDATE 的 trigger `old_payload` 逐位元組相同（含 sentinel）。
- 匯入的 PG 歷史稽核保留 PG 形狀：jsonb 欄位必須以文字提供並原樣寫入（不接受物件），超出 double 精度的整數不失真。

**U+0000**：fail closed。repository 寫入入口與 legacy 匯入在寫入前深層檢查字串，含 NUL 即拋錯（`text-nul` 已知差異中，`node:sqlite` 讀取會在 NUL 截斷）。不放在驅動層：既有 schema 與約束測試需要直接寫入 NUL 來驗證 CHECK。writer 上直接執行的 SQL 仍屬信任邊界。

**PG 端重構（行為不變）**：為讓兩個引擎共用組裝邏輯，從 PG repositories 抽出純函式並匯出：`assembleComparisonResponse`、`projectSnapshot`（及 `SnapshotRows`）、`assertDistinctGameSlots`、`remapExistingGameIdentities`，另匯出 `validateProviderBinding`、`slug`、`mergeConsistentStagedEntities`、`decodeCursor` 與數個列型別。PG 的查詢與呼叫順序不變；PG integration（含 golden）照常通過。

**實作決定**：

- 輸出沿用 PG 形狀：generation 與 bigint 為十進位字串，時間為毫秒精度 ISO（截斷，與 node-pg 讀 `timestamptz` 相同）。
- 方言替換：`DISTINCT ON` 改為 `row_number()` 視窗；`::date` 改為 `substr(played_at, 1, 10)`；`= any(array)` 改為 `IN`；可見性查詢逐欄 `EXISTS`（任務 1 的四個 side 索引）。多列 INSERT 每批 500 列、`IN` 清單每批 1000 個（綁定變數上限 32766）。
- 搜尋比對 fold 欄位，樣式以同一個 `fold()` 處理並寫明 `ESCAPE '\'`，`%`、`_` 為字面字元。
- 寫入入口把輸入中的 UUID 正規化為小寫（PG uuid 不分大小寫）；錯誤訊息中的 id 因此為小寫（例如 canonical name 衝突）。
- 交易時間欄位（`published_at`、`changed_at`、授權 `created_at`、entities `created_at`／`updated_at`、`applied_at`）用 `txNow`；`sync_runs.finished_at` 與 PG 的 `new Date()` 相同，取當下時間。
- `exportSnapshotFacts` 只在唯讀連線以讀取交易執行，不配置 public ID；缺少時拋 `PublicIdMissingError`（`public ID missing`）。writer adapter 呼叫時另開一條暫時的唯讀連線。
- adapter 把同一連線上的所有操作串成單一佇列（範圍開著時其他 statement 會被拒，不排隊）。provider 鎖由呼叫端注入，P1 預設 `createInProcessLock()`（以 key 區分、不排隊，已持有回傳 `locked`），P3 換成 flock。adapter 不負責 migrate；唯讀模式要求檔案已存在。
- legacy 匯入：21 張表在單一 `withHistoricalImport` 內依序寫入（`entities` 最先，kind trigger 不受 `defer_foreign_keys` 影響），`defer_foreign_keys=ON`，commit 前 `foreign_key_check` 有違反即整筆回滾。來源列欄位必須與預期完全相同；時間必須是文字（`Date` 只有毫秒，會丟微秒），任何 offset 正規化為 UTC 6 位小數；fold 欄位由來源欄位推導，來源不得自帶；reservation 表不匯入、不配置 public ID。
- roster：PG 以單一 `INSERT … ON CONFLICT DO UPDATE` 寫入整份 `game_players`，同一 `(game_id, player_entity_id)` 出現兩次時（含完全相同的兩列、player UUID 只差大小寫）以 21000 拒絕並回滾。SQLite 分批 upsert，後一列會覆寫前一列，因此在 game ID 重映射與 side 檢查之後、upsert 之前整份檢查，訊息不同（`sqlite-rejection-map.ts` S22）。重映射後才撞在一起的 game ID，兩邊都先在 roster provenance 檢查失敗（PG 實測）。game UUID 只差大小寫時兩邊都拒絕但原因不同：PG 的 `rosterGameIds` 以原字串去重，先在 roster provenance 檢查失敗；SQLite 先正規化為小寫，由本檢查拒絕。
- 授權列：`state` 一律 `historical`，`transaction_id`／`backend_pid` 寫入 `legacy_*`；SQLite 專用的 `id` 由 PG 複合主鍵的 sha256 決定性產生（UUIDv8 形式），同一份輸入重複匯入結果相同。

### 搜尋延遲與 FTS5 判定（任務 6 第二部分，2026-12-01）

**判定：不實作 FTS5 `trigram`。** `searchEntities` 的 canonical name、slug、alias、player ID 四種查詢都遠低於 500 ms。

量測方式（`packages/database/test/sqlite-query-plan.test.ts`）：規模同 `query-plan.integration.test.ts`（100,000 筆干擾 entities 加 100,000 筆 alias、5,000 場干擾 series／game、10,000 筆 game players，另含 comparison fixture）；唯讀連線、不執行 `ANALYZE`；暖機 1 次後取 10 次。環境：Node 24.12.0（SQLite 3.50.4）、WSL2、8 vCPU。

| 查詢 | 中位數 | 最大值 | 預算 |
| --- | --- | --- | --- |
| 搜尋 canonical name | 51.8 ms | 57.6 ms | 500 ms |
| 搜尋 slug | 53.9 ms | 56.3 ms | 500 ms |
| 搜尋 alias | 55.8 ms | 58.9 ms | 500 ms |
| 搜尋 player ID | 50.1 ms | 51.2 ms | 500 ms |
| avatar identity | 0.3 ms | 0.4 ms | 250 ms |
| 比較（candidate／summary） | 0.8／0.4 ms | 0.9／0.4 ms | 500 ms |
| 比較（direct games） | 0.4 ms | 0.5 ms | 750 ms |

**query plan**：

- 子字串 `LIKE` 無法以索引定位，`entities`（三個 fold 欄位）與 `entity_aliases` 的候選查詢是整表掃描，屬預期；候選以主鍵回查 `entities`。因此不沿用 PG「不得 Seq Scan」的斷言。
- 可見性子查詢使用四個 `series_facts_side_*_lookup` 索引與 `game_players_player_game_lookup`；avatar identity 走 `entities` 主鍵。
- 比較查詢的修正：`matched_series` 在 direct games 查詢中被 planner 改成整表掃描 `game_facts`（5,000 場時 10.8 ms，隨比賽數線性成長）。改以 `CROSS JOIN` 固定由 `participant_games` 驅動後為 0.4 ms；輸出不變（golden 與 repository 測試通過）。

**未量測**：`media_assets` 的 current 媒體以 SQLite 自動索引（只含 `is_current`）連接，成本隨「可見匹配實體數 × current 媒體數」成長；上述四種查詢各只匹配一個實體，沒有涵蓋大量匹配的寬鬆查詢詞。

### canonical 選擇器、gate 與 integration 對照（任務 6 第二部分，2026-12-01）

- `openCanonicalRepository(env)`（`apps/data/src/canonical.ts`）只回傳 `CanonicalReader`：SQLite 一律唯讀開啟，P1 沒有任何指令經選擇器寫入；P3 需要寫入時另加入口。空字串視為未設定。只有選到 SQLite 時才動態載入 `@riftversus/database/sqlite`。
- `snapshot export` 在沒有設定 `CANONICAL_SQLITE_PATH` 時保留原有的前置檢查與訊息；選了 SQLite 而缺 `OBJECT_STORE_DIR` 時為 `Snapshot export requires OBJECT_STORE_DIR.`；兩個 canonical 變數都設定時由選擇器拒絕。PG 路徑的匯出內容不變。
- `exportPublicSnapshot` 改為接收呼叫端擁有的 `canonical`；`sync`、`media` 的核心流程接收 `CanonicalRepository`，`freshness` 的 `readCanonicalSyncHealth` 接收 `CanonicalReader`，三個指令入口仍只開啟 PG。
- R-DATA-15 的 gate 都在 provider 與組合層，SQLite 路徑以 `apps/data/test/sync-gates.sqlite.test.ts` 驗證：相同 blocker、已發布內容不變，只留下 failed run（解析失敗時另保留原始證據）。
- awarded score 沒有獨立的拒絕條件：賽程比分為準，比賽列少於比分時照常發布並標記 `gameDetailsComplete: false`，比賽結果超出比分時由 `game rows conflict with final score` 拒絕。

### current snapshot acceptance 移植（任務 7，2026-12-01）

- `verifyCurrentSnapshot` 改為接收呼叫端擁有的 `CanonicalReader`，不再接收 `databaseUrl`。`CanonicalReader` 新增 `findLatestDatasetVersion`、`findAcceptanceFacts`、`listFactAudits`、`findSourceObjectsByIds`、`listCurrentMediaOwners`；PG 版沿用原查詢，驗收規則與呼叫順序不變，兩個引擎的判定與 golden 逐位元組一致。
- SQLite 版把 id 清單去重後分批，稽核列跨批合併後依 `audit_id` 排序；查詢另加 `fact_table IN (…)` 以使用 `fact_mutation_audits_fact_lookup`（CHECK 保證只有這兩個值）。
- `data acceptance` 設定 `CANONICAL_SQLITE_PATH` 時不呼叫 `loadSyncConfig`，只驗證 `LEAGUEPEDIA_ENDPOINT`、`OBJECT_STORE_DIR`、`PUBLIC_SNAPSHOT_DIR`（`REVIEWED_ACCEPTANCE_PATH` 預設值不變）。public ID 缺漏不是 blocker，而是 `public ID missing` 錯誤，指令以非 0 結束且不寫入 canonical。
- 沒有設定 `CANONICAL_SQLITE_PATH` 時，`data acceptance` 直接以 `loadSyncConfig` 回傳的 `databaseUrl` 建立 PG adapter，不經選擇器。base `b2033ce` 對照發現：全空白的 `DATABASE_URL` 通過 `loadSyncConfig`，原本回報連線錯誤，經選擇器後變成 `No canonical database is configured`；本項恢復原行為。

**known-difference（`acceptance-blocker-engine-name`）**：兩個引擎共用驗收函式，`current-snapshot-acceptance.ts` 與 `acceptance.ts` 中含「PostgreSQL」的 blocker 文字維持原樣，SQLite 路徑也顯示「PostgreSQL」。改成引擎中立文字會改變 PG 路徑輸出（§5.3 凍結），也會迫使任務 2 的 golden 重新產生，因此接受這項訊息差異；P5 移除 PG 後再改。

### archival acceptance 移植（任務 8a，2026-12-01）

- `acceptance-cli.ts` 只讀 SQLite canonical（唯讀開啟），不呼叫 `loadSyncConfig` 或 `createDb`；參數由 `archival-acceptance-config.ts` 解析。驗收規則與 golden 不變，blocker 訊息沿用 `acceptance-blocker-engine-name`。
- 不帶參數為 synthetic 模式（`data/fixtures/archival-gen4-synthetic/`，由 `scripts/build-archival-fixture.mjs` 產生）；帶 `--canonical` 為 gen-4 模式，必須同時帶 `--objects` 並設定 `LEAGUEPEDIA_ENDPOINT`。其他參數組合一律 blocked。
- 輸出的 `input` 綁定判定依據。synthetic 模式的 `canonicalSha256` 是當次由 fixture 重建的暫存檔（實測同一 fixture 與 Node 24.12.0 連續執行得到相同值，但沒有測試保證），不能當作 checkpoint 識別；gen-4 模式是開啟前對指定檔案計算的值。設定或開檔失敗時沒有 `input`。
- 開檔前的 fail-closed：canonical 旁有 `-wal` 檔（主檔 checksum 不代表實際內容）或物件目錄不存在（object store 讀取時會建立根目錄）時拒絕。兩個模式共用這段檢查，實際只會發生在指定檔案的 gen-4 模式。
- `input.kind` 只反映參數：帶 `--canonical` 一律標為 `gen-4`，`--snapshot` 可覆寫 pinned 檔。作為真實 gen-4 證據時，必須使用 pinned 檔（核對 `input.snapshotSha256`），輸入來源也要符合 R-DATA-43。
- `fixture.json` 的 sha256 清單由測試核對，執行時不比對，讓內容錯誤由驗收規則本身指出。`runDataAcceptanceCheck` 另有第三個選填參數指定 fixture 目錄，只供竄改測試使用。

### legacy 工具、匯入與 parity（任務 9，2026-12-01）

- 工具在 `apps/data/src/legacy/`，以 `Dockerfile` 的 `legacy-tools` target（Node 24.12.0、PGDG `postgresql-client-17`、非 root）與 `compose.yaml` 的 `legacy-import` profile 提供；入口為 `riftversus-legacy`。image 與 compose 不含秘密，`RIFTVERSUS_DATA_TOKEN` 只以 `run -e` 在需要 Release 的那次執行注入。
- build context 與 image 內容（審查修正）：`.dockerignore` 以 `**/.env`、`**/.env.*` 遞迴排除（只放行根目錄的 `.env.example`）；`COPY` 只列各 workspace 的 `package.json`、`tsconfig.json`、`src`、pinned reviewed snapshot 與 synthetic fixture 目錄。原本的缺陷：整個 workspace 目錄被複製，子目錄的本機 `.env*` 會進入 image。列入的 `src` 與 fixture 目錄內、檔名不是 `.env*` 的本機檔案仍會被複製。`/work` 在切換到 `node` 之前以 `install -d -o node -g node` 建立（classic builder 下原本屬於 root；BuildKit 不受影響）。`test/dockerfile.test.ts` 做靜態守門。
- `--source local` 的輸入也是 checkpoint 格式（由 `data checkpoint pack` 從已驗證的本機 DB 產生），與 `--source checkpoint` 共用驗證、還原到空的 PG 17 staging DB、migrate 的路徑；migrate 後仍有未套用的 migration 就失敗。報告記錄套用前後的最新 migration 與本次套用的清單。
- 匯入在寫入 SQLite 前先以 R-DATA-42 正規化計算 PG 各表 digest，結束前再算一次並要求不變；缺 public ID 時列出缺漏的實體與 team era 並停止，importer 不補配。此時 SQLite 沒有任何寫入（`canonical.sqlite` 與 `objects/` 尚未建立），但 staging PG 已經還原並套用過 migration，輸出目錄中也會寫出失敗的 `import-report.json`。通過 checkpoint 驗證後的任何失敗都刪除 `canonical.sqlite*` 並保留失敗報告；已還原物件之後的失敗，`objects/` 一併保留供檢查。
- R-DATA-42 正規化：時間以 PG `to_char(... 'US')` 與 SQLite 文字比對 6 位小數並驗證格式（格式化前的範圍檢查見下一項）；JSON 以 `encodeJson` 相同鍵序重新序列化、整數以 BigInt 保留，帶小數點或指數的數字以十進位無損正規形比較（`1.50`、`1.5`、`15e-1` 相同，超出 double 精度的差異仍視為不同；超出 double 有限範圍的值照舊視為無法正規化。審查修正：原本經 `Number()`，不同的小數會得到相同雜湊。匯入路徑以 `jsonb::text` 原樣寫入，不經 JS number）；列依 PG 主鍵排序後計算 sha256，因此實體列順序不影響結果。SQLite 專用欄位（`*_fold`、授權的 `id`／`state`、reservation 表）另以 `columnMapping` 項目核對，不進表 digest。
- `parity` 的結論只對匯入產出的單一主檔成立（審查修正）：開始前要求 `canonical.sqlite` 是一般檔案、沒有 `-wal`／`-shm`／`-journal` sidecar、檔頭的讀寫格式版本不是 WAL，且 sha256 等於 `import-report.json` 的 `sqlite.sha256`；結束時重做同樣的檢查並要求 sha256 未變。任一不符即拋錯，不產生判定。檢查只讀檔案位元組，不開啟資料庫。原本的缺陷：逐表比對讀得到 WAL 中的已 commit 值，乾淨目錄卻只複製主檔，內容不同的主檔可以得到 `passed`。
- 時間範圍（審查修正）：PG 讀取端（`import-postgres`、`parity`、`successor-check` 共用）在同一個 repeatable read 交易內，格式化前先檢查每個 `date`／`timestamptz` 欄位的原始值落在 `[0001-01-01, 10000-01-01)`（`timestamptz` 以 UTC 判定）；西元前、`infinity`、`-infinity` 與超出範圍的值一律拋錯並指出表與欄位。原本的缺陷：`to_char` 的 `YYYY` 不含紀元，西元前與西元後正規化相同；`infinity` 格式化成 null，可為 null 的欄位會被匯入成 null。
- `--out` 的所有權（審查修正）：checkpoint 驗證通過後、連線 staging DB 之前，以非 recursive 的 `mkdir` 原子建立輸出目錄（父目錄可先 recursive 建立）；沒有取得就拋錯，不清理、不寫報告。上述失敗時的刪除與失敗報告只作用於本次建立的目錄。原本的缺陷：兩個匯入共用 `--out` 時，後到的一方收到 `EEXIST` 後刪除先完成者的 `canonical.sqlite` 並把報告覆寫成 `failed`。`parity` 與 `successor-check` 的 `--report` 以 `wx` 建立；`fetch-checkpoint` 與 `site-download` 的資料目錄先寫入隨機名稱的暫存目錄再 `rename`，失敗方只清理自己的暫存目錄。
- 物件對帳：缺漏、checksum 不符與孤兒物件都 fail；孤兒只能由 `apps/data/src/legacy/object-allowlist.json`（key、sha256、理由，預設空）放行，checksum 不符的 allowlist 項目無效。缺漏的 reviewed media 只從輸入內的 `reviewed-media:sha256:` manifest 與已發布、不可變的 Release 回補，權利與位元組先驗證；不需要回補時不建立 ReleaseStore、不需要 token。
- 計畫外的決定：`parity --source checkpoint` 必須帶 `--pages-manifest`，manifest 的 `checkpointId` 必須等於匯入來源，`snapshotId` 必須等於 SQLite 匯出（SQLite 與 PG 匯出另須相等），否則 fail closed；`--source local` 拒絕 `--pages-manifest`，參照為 PG 匯出本身（`legacy-export`）。`import-postgres --gen-4` 以 pinned reviewed snapshot 檢查 dataset version，不符時拒絕產生給 `acceptance:archival` 用的輸出。
- 008 狀態的 synthetic 封存測試：fixture 唯一帶 `rights_basis` 的媒體列需補 `license: "CC BY-SA 4.0"` 才能通過匯出的權利檢查，屬 fixture 調整，不放寬驗收。
- 測試：legacy PG suite 由 `vitest.legacy.config.ts`（`pnpm test:legacy`）執行，缺 `CHECKPOINT_TEST_*` 時直接失敗；integration config 排除這些檔案。所有 Release 存取用 fake `ReleaseStore`。compose 本機演練（獨立 project、拋棄式 `.env`、port 55433）的 import、parity、gen-4 模式的 `acceptance-cli` 皆通過，結束後 `down -v`。該演練只驗證操作流程，不是真實 gen-4 checkpoint 的證據（現況見 Evidence References）。

### R-DATA-46 輸入清單與 `successor-check`（任務 10，2026-12-01）

- 清單在 `packages/database/src/sqlite/successor-rules.ts`（版本 1，sha256 由測試固定），說明見 [SQLite successor rules](../../sqlite-successor-rules.md)。21 張表分為只增列／public ID（A）8、insert-only（B）6、限定欄位可改（C）4、事實表（D）2、`game_players`（E）1；未分類的表與未列出的欄位一律視為不可變。清單任何修改都要升版本並更新固定的 hash。
- 兩邊輸入都是 PG dump，還原到兩個空的 staging DB 後 migrate 到最新；SQLite 儲存形式的 audit payload 不在輸入範圍。PG 的 payload 有兩種形狀：應用程式寫的新增 audit（generation 為 JSON 字串、UUID 保留輸入大小寫、時間為毫秒 `Z`）與 trigger 寫的修改 audit（generation 為 JSON 整數、時間帶 session offset）。兩者正規化後比對，generation 不經 `Number()`。
- 新增 audit 的鍵必須恰好是現行寫入的全部欄位；缺鍵、多鍵、重複鍵、非整數數字一律判分岔。由欄位較少的舊版程式寫入的資料會被判分岔。
- 比 R-DATA-46 四個條件更嚴的項目以 `stricter` 標示：`checkpoint-history`、`unexpected-tables`、`audit-id-order`、`audit-authorization`（只認 checkpoint 之後新增的授權列）、`source-metadata`、`added-objects`、`added-override-inputs`。併入四個條件的嚴格規則：payload `id` 等於 `fact_id`、新增 audit 的來源須為 source object、JSON 欄位拒絕非整數數字、checkpoint 不得稽核它沒有的事實、generation 連續。
- 計畫的清單未列、現行清單已納入的寫入點：`snapshot.ts` 的 `ensurePublicIds`、PG migration 002、005、007、010 的資料回填，以及 005、007 的 downgrade 寫入。`file:line` 以目前檔案為準。
- 自訂介面：本機封存佈局為 `database/`（checkpoint pack）與 `reviewed-inputs/<快照>/`；封存 sha256 是依路徑位元組排序的 `<sha256>  <path>` 清單的 sha256；指令讀 `DATABASE_URL` 與 `SUCCESSOR_DATABASE_URL`。報告的 `binding.local.archive` 是絕對路徑，P5 比對時應以 sha256 欄位為準。
- 判定的限制（[SQLite successor rules](../../sqlite-successor-rules.md)；P5 使用前以此為準）：
  - `game_players` 沒有 provenance，判定只是依 `publishDataset` 前置條件做的結構一致性檢查，符合條件的手動改動無法和正常發布區分。清單中「刪除只能以整份 roster 替換出現」一項在兩狀態比較下恆成立，沒有獨立判定。
  - 整組抵銷的新增 audit（例如 B→C 與 C→B）被移除時，鏈仍連續，無法察覺。
  - checkpoint 時期且沒有被新 audit 引用的物件不在此驗證。
  - 在合法欄位內的一致手動修改無法與程式寫入區分。
  - 判定不取代 R-DATA-46 第 1 步後續的 acceptance 與完整物件對帳（`import-postgres`、`parity --source local`）。
