# PG golden 差異基準

以 PostgreSQL 路徑產生並凍結的輸出（重構規格 §9.1 的差異比對基準）。SQLite 路徑必須用同一份輸入、同一份案例與同一個 `serialize.ts` 逐位元組重現；PG 退場後仍可由 SQLite 路徑重跑。

## 內容

| 路徑 | 內容 |
| --- | --- |
| `fixture.ts` | fixture 版本 `GOLDEN_FIXTURE_VERSION = 1`；synthetic 資料集（固定 UUID 與時間）與 PG 載入器 |
| `leaguepedia-small.rows.json` | 代表性資料集：`leaguepedia-small` fixture sync 一次性擷取的 21 張表 |
| `objects/` | 兩個資料集引用的 source／media 物件（filesystem object store 佈局） |
| `cases.ts` | repository 案例、`GoldenReader` 介面、無序欄位宣告 |
| `serialize.ts` | 正規化與序列化 |
| `harness.ts` | PG 測試輔助（schema、比對、非決定值檢查） |
| `<資料集>.<類別>.json` | 凍結的 repository 輸出 |
| `apps/data/test/golden/` | acceptance 的 reviewed 輸入、`cases.ts` 與兩份凍結判定 |

兩個資料集載入各自獨立的 schema：代表性資料集是 partial coverage 與 synthetic-fixture 來源，混在一起會讓 synthetic 的 acceptance 無法 `ready`。

列資料是 PG 欄位形狀：`timestamptz` 為 UTC 6 位小數文字、`boolean` 為 `1/0`、`bigint` 為十進位字串、`jsonb` 為 JSON 文字（鍵序未正規化，轉入 SQLite 時由載入端處理）。

## 執行

需要 PostgreSQL；先 `pnpm build`（acceptance 測試經 `dist` 匯入 `@riftversus/*`）。

```bash
TEST_DATABASE_URL=… pnpm exec vitest run --config vitest.integration.config.ts \
  packages/database/test/golden/golden.integration.test.ts apps/data/test/golden-acceptance.integration.test.ts
```

每次產生兩份：各用全新 schema（acceptance 另用全新暫存目錄），第二份以相反順序插入列。兩份必須彼此相同，且與已提交的檔案逐位元組相同。

## 更新規則

- golden 是凍結基準。只有 PG 路徑修 bug、或 fixture／案例刻意變更時才更新，並在 PR 說明差異原因。不得為了讓 SQLite 路徑通過而更新。
- 在上述指令前加 `RIFTVERSUS_UPDATE_GOLDEN=1` 執行兩次，再確認 `git diff --exit-code packages/database/test/golden/ apps/data/test/golden/`（第一次之後的重跑不得再產生差異），最後不帶該變數跑一次。
- 修改 synthetic 資料時遞增 `GOLDEN_FIXTURE_VERSION`。物件以內容定址，新增或刪除物件後 `objects/` 必須與列資料完全一致（測試會檢查）。

## 重新擷取代表性資料集

平常不需要；一律從已提交的列資料載入，不重跑 sync。UUID 中的隨機值與時間在重新擷取後都會改變，必須接著更新 golden。

1. 建立全新的 DB，設定 `DATABASE_URL`、`LEAGUEPEDIA_ENDPOINT`、`LEAGUEPEDIA_USER_AGENT`、`LEAGUEPEDIA_MEDIA_HOSTS` 與一個空的 `OBJECT_STORE_DIR`。
2. `pnpm data migrate`，再執行兩次 `pnpm data sync --once --fixture leaguepedia-small`（第二次為 unchanged replay）。
3. 刪除 `objects/` 中舊代表性資料集引用的物件。
4. 保留 `OBJECT_STORE_DIR`，設定 `TEST_DATABASE_URL`、指向上述 DB 的 `RIFTVERSUS_CAPTURE_DATABASE_URL` 與 `RIFTVERSUS_UPDATE_GOLDEN=1`，執行 `golden.integration.test.ts`：先擷取，再以新的列重新產生 repository golden。
5. 不帶 `RIFTVERSUS_CAPTURE_DATABASE_URL`，依更新規則重新產生兩個測試檔的 golden。

## 宣告為無序的欄位

其他陣列一律保持 API 回傳順序。

| 欄位 | 原因 | 正規化 |
| --- | --- | --- |
| `getSyncStatus().runs` | SQL 沒有 `ORDER BY` | 依 `mode` |
| `searchEntities().entities` 中相鄰且同 `id` 的列 | 只依 `canonical_name` 排序，同一隊的多個歷史隊名沒有 tie-breaker | 區段內依 `teamEraId`；主體之間不重排 |
| public ID 兩張表 | 查詢沒有順序 | 依 `entityId`／`teamEraId` |
| archival acceptance 中相鄰的 `… provenance is invalid for game …` blocker | `findAcceptanceDatasetEvidence` 的 game 查詢沒有 `ORDER BY` | 區段內依字串 |

## 重現性前提

- session 時區固定為 UTC（日期篩選的 `played_at::date` 受時區影響）。
- 文字排序依 DB collation（產生時為 libc `en_US.utf8`）。案例只涵蓋 binary 順序相同的結果，並由測試檢查；一般資料上兩種排序可能不同（例如 `LPL` 與 `Lee Sang-hyeok`、小寫開頭的 `knight`）。
- series 與 game 的時間不帶微秒（cursor 只保留毫秒）；其他時間欄位刻意帶微秒，輸出為截斷後的毫秒。
- 唯一的輸出端替換是 acceptance 的暫存目錄前綴 `<tmp>`；系統錯誤訊息（`ENOENT`）與 zod 訊息依鎖定的 Node／zod 版本。

## 公開 ID

synthetic 資料集只預先配置部分 public ID，載入後呼叫一次 `ensurePublicIds`（SQLite 端以同樣方式呼叫一次）。配置前缺少 ID 的主體如下，可供缺漏案例使用：

- entity：Weibo Gaming、Gen.G、Xiaohu、Substitute、Zed Reserve、LPL
- team era：`T1`（`t1Era`）

代表性資料集擷取時已全部配置。

## 凍結下來的 PG 既有行為

- 比較回應的 `rows[].gameDetailsComplete` 在 PG 路徑恆為 `false`：`count(*)` 由 `pg` 以字串回傳，`comparison.ts` 以 `===` 與數字比較。靜態 SQLite 查詢（`@riftversus/domain`）則會正確計算。golden 如實記錄 PG 輸出；SQLite repository 比對前需先決定要修正 PG 或列為已知差異。

## `snapshot.integration.test.ts` 案例對照

| 案例 | golden |
| --- | --- |
| exports a schema-valid projection and preserves the SQL dataset identity | `synthetic.projection.json`、`synthetic.dataset-status.json` |
| matches SQL comparison semantics for players, regions, teams, and exact team eras | `synthetic.comparison-subjects.json` |
| matches SQL league, date, and best-of filters | `synthetic.comparison-filters.json` |
| matches SQL entity search including player real names and historical team eras | `synthetic.search.json` |
| walks SQL and snapshot cursors with equal rows and summaries but different cursor bindings | `synthetic.comparison-cursor.json` |

golden 只凍結 PG 端輸出；公開成品的重新開啟與查詢由 SQLite 路徑的成品測試涵蓋。

## 邊界案例索引（synthetic）

- BO2 平手、BO1：`drawSeries`、`singleGameSeries`
- awarded score（有比分、單局明細缺漏或全無）：`awardedSeries`、`ewcSeries`
- 缺席選手：`t1Series` 第 2 局與 `ewcSeries` 第 3 局由 Substitute 出賽
- 可見性：`retiredSeries`、`stagedSeries`、`retiringSeries`（退役世代尚未發布）、只出現在未發布資料的選手
- media era、editorial rights、非 current 媒體、public ID 撞名、多 alias 與不可搜尋 alias
