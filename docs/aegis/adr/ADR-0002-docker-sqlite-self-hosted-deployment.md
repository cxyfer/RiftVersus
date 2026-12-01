# ADR-0002 - Docker／SQLite 自主部署

Status: `proposed`
Date: `2026-12-01`

> 草稿。由 P1 任務 1 建立，任務 3、6 等任務往「P1 執行紀錄」追加，任務 11 定稿。定稿前本文件不構成已生效的決策。

## Source Evidence

- 已合併的規格 `docs/aegis/specs/2026-11-22-docker-sqlite-ui-refactor.md`（`main` 的 `08c2f88`）：§3 決策點 D1～D11、§4 Baseline 與 ADR 對照、§7 資料需求。
- P1 實作計畫 `docs/aegis/plans/2026-11-29-p1-sqlite-canonical.md`。
- 任務 1 驅動 spike（2026-12-01，Node 24.12.0）：結論固定為 `packages/database/test/sqlite-driver.test.ts`；spike 腳本已依計畫刪除，數據記在下方「R-DATA-03 驅動定案」。

## Context

現行架構以 GitHub Actions `publish.yml` 為唯一排程寫入者，PostgreSQL 只是暫時性的 ingestion／restore 工具，持久資料靠私有 checkpoint Release，瀏覽器以 `sql.js-httpvfs` 查詢 Pages 上的 SQLite（ADR-0001 2026-10-03 amendment）。使用者要求改為單一 Docker image 部署、SQLite 成為唯一資料庫、移除 Actions 發布方式並重新設計前端（規格 §1）。ingestion 與 serving 使用兩種引擎、每次 sync 還原完整 PG dump，是目前主要的維運成本。

## Decision

（草稿，任務 11 依 P1～P5 的實際結果定稿。）

依規格 §4 的對照表，逐條取代 ADR-0001 中標為「取代」或「重新引入」的條款：

- 持久資料改由 volume 上的 SQLite canonical lineage 與備份集擁有；既有 Releases 改為遷移來源與歷史證據。
- `apps/data` 的儲存改為 SQLite；PostgreSQL 只留在 legacy 工具 image，P5 後移除。
- 公開查詢改由 `apps/server` 以 `node:sqlite` 唯讀開啟已發布的 release，移除 HTTPVFS（D5）。
- 單一 production image 的 `worker` 擁有排程與 writer lock，取代 `publish.yml`（D2、D3）。
- ADR-0001 關於 facts provider、媒體權利與生成頭像的決策不變。

P1 範圍內已定案的子決策：

- **R-DATA-03 驅動**：採用 Node 內建 `node:sqlite`，搭配自寫的 Kysely adapter（`SqliteDialect` 的 `SqliteDatabase` 介面）。Node 鎖定 `24.12.x`（`.node-version` 為 `24.12.0`），每次升級都要跑完整測試。理由與證據見下方「R-DATA-03 驅動定案」。

## Alternatives Considered

- `better-sqlite3` 12.11.1 加 Kysely 官方 `SqliteDialect`：拒絕。決定性原因是它沒有 authorizer API，無法提供任務 4a 定案第 2 點要求的「交易控制由 wrapper 獨占」。另外它預設讀取超出 safe range 的整數時靜默失真（sentinel 讀成 `9223372036854776000`），開啟 `safeIntegers(true)` 才能精確讀回，預設不是 fail closed。其餘項目與 `node:sqlite` 等價，延遲同一量級。
- 保留 PostgreSQL 作為 canonical、只把 serving 改成 SQLite：拒絕，與規格 G2 衝突。

## Consequences

- `node:sqlite` 仍是 experimental：執行時輸出 `ExperimentalWarning: SQLite is an experimental feature`，測試中預期出現、不視為失敗，也不隱藏其他警告（`sqlite-driver.test.ts` 第一個測試斷言只有這一則警告）。
- Node 小版本與內建 SQLite 版本（24.12.0／3.50.4）綁定。`publish.yml` 在 P1 仍為 `24.x`，pnpm 10.28.0 對根 `engines.node` 不符只輸出 `WARN Unsupported engine`、exit 0（2026-12-01 實測；`--config.engine-strict=true` 時 exit 1）。P1 不啟用 `engine-strict`。
- `publish.yml`（`:84`）在存取生產封存前以浮動的 `24.x`（2026-12-01 npm 上最新為 24.23.0）執行 `pnpm test`。基線的靜態匯出路徑（`apps/data/src/export-snapshot.ts`）與其測試原本就使用 `node:sqlite`；P1 新增的 canonical SQLite suite 另外依賴 authorizer、連線本地函式與 `isTransaction` 等行為，因此一律以 `packages/database/test/support/sqlite-suite.ts` 的 `describeSqlite` 在非鎖定的 Node 小版本上整組 skip，避免舊發布路徑因此失敗。`test/test-naming.test.ts` 檢查新 suite 都使用這個 gate，`test/scripts.test.ts` 檢查 `ci.yml` 使用鎖定版本；CI 與本機證據要求 skipped 為 0。不修改 `publish.yml`。
- 驅動行為的限制與任務 3／4a／6 必須處理的事項，見「P1 執行紀錄」。

## Compatibility Boundary

（草稿。）P1 期間生產路徑完全不變：`publish.yml`、Pages、PG migrations 與 PG integration suite 照常運作；SQLite 與 PG 實作並存，`packages/database` 的主入口不 re-export 任何 SQLite 模組。新的相容契約、終止條件與退場時點由任務 11 定稿。

## Retirement Impact

（草稿。）規格 §10 的退場清單在 P5 執行；P1 不刪除任何 PG 程式碼、Release、volume 或備份。

## Baseline Sync

- Needed: needed
- Target: P5 完成後另建的新 baseline（規格 §4 最後一段）
- Action: create snapshot
- Reason: 持久化、查詢、部署與排程寫入的 owner 全部改變，須在 P5 以實測狀態記錄。

## Evidence References

- docs/aegis/specs/2026-11-22-docker-sqlite-ui-refactor.md
- docs/aegis/plans/2026-11-29-p1-sqlite-canonical.md
- packages/database/test/sqlite-driver.test.ts

## Boundary

This ADR is an advisory Aegis Method Pack record. It does not grant completion authority or replace project-authoritative architecture sources.

## P1 執行紀錄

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
- **§7.2 `pg_trgm` 列的結論**：fold 欄位 LIKE 本身在 2,560 筆符合時 p95 仍低於 5 ms，不需要 FTS5 `trigram`。瓶頸在 `publishedEntityVisibility` 的 `entity.id in (side_a_team_id, side_b_team_id, side_a_region_id, side_b_region_id)`：SQLite 無法以索引回答，對每個候選實體掃描整張 `series_facts`（球員實體一定掃完全表才進入 `game_players` 分支）。改為四個分欄 `EXISTS` 並在 `series_facts` 的四個 side 欄位各建索引後，降到上表的數值。這些索引是 PG 沒有的 SQLite 專用索引，由任務 3／6 決定是否納入 baseline 及其在對照表中的處置。

**定案**：採用 `node:sqlite`。第 1～12 項全部滿足；第 2 項的寫入端限制由任務 3 的 `codec.ts` 處理（計畫已規劃），不影響驅動選擇。`better-sqlite3` 第 10 項（授權相關）無法滿足，單憑這一項就不採用；第 2 項預設失真、需逐 statement 開啟 `safeIntegers` 是次要理由。授權相關項目有一個驅動可以滿足，未觸發任務 4a 定案第 8 點的停止條件。

**依賴變更**：`packages/database` 新增 `devDependencies` `@types/node` `24.10.0`（與 `apps/data`、`packages/sync` 相同，已宣告 `setAuthorizer`、`isTransaction`、`setReadBigInts`、`columns()`）。沒有新增執行期依賴，不需要 `onlyBuiltDependencies`。

**給後續任務的實測注意事項**：

1. 任務 3（codec）：`node:sqlite` 的寫入端不會拒絕超出 safe range、但可精確表示為 double 的 JS number；非 generation 整數的 fail closed 必須由 codec 在寫入前檢查。讀取端預設對所有欄位 fail closed，generation 欄位需要 statement 層 `readBigInts` 加逐欄轉換；`latestPublicationGeneration` 這類運算式欄位沒有來源欄位，需以別名或查詢層級的宣告決定。
2. 任務 4a（wrapper）：
   - 外層 `db.transaction()` 內再呼叫 `db.transaction()` 會在 Kysely 連線 mutex 上永久等待；巢狀拒絕必須在進入 mutex 之前同步完成。writer 上 Kysely 的 `transaction()` 在 `begin` 就被 authorizer 拒絕，但仍會先取得 mutex。
   - COMMIT 失敗（deferred FK）時連線仍在交易中，wrapper 必須經私有路徑 ROLLBACK（計畫第 2 點已涵蓋）。
   - authorizer 只在 prepare 時檢查，放行期間準備的 statement 可在之後重用；這正是計畫「放行一次性、不保留 statement」的前提，已實測成立。
   - authorizer 回呼內 `AsyncLocalStorage` 取得的是呼叫端的 store，可用於「只有當前範圍才標記 `mustRollback`」。
3. 任務 6（repositories）：`searchEntities` 不能逐字移植 PG 的可見性條件，見上方延遲結論。

### 已知差異（任務 3 追加）

（待任務 3 追加 `known-difference` 條目、控制字元集合與 locale。）
