# 同源後繼判定清單與 successor-check

本文件是重構規格 R-DATA-46 第 1 步兩份清單的人工審閱版本。機器可讀版本是
`packages/database/src/sqlite/successor-rules.ts`，每一項在那裡附 `file:line`；兩者不一致時以機器可讀版本與實作為準。

- 清單版本：`1`
- 清單 hash（穩定鍵序 JSON 的 sha256）：`ade75cdd8a08bdd761de75b938d765c4b3d793db5bce7267e43b269c3fc16189`

用途：cutover 時判定本機 PG（持有未發布資料的 DB）是否為正式 checkpoint 的同源後繼。判錯會遺失或污染資料，
因此預設拒絕：任何一項未通過、無法比較或無法驗證，結果都是分岔。P1 只交付清單、工具與其輸入綁定資訊；
實際比對、核准與綁定檢查在 P5 執行（P1 計畫 §4 D11）。

## 合法變更清單

比較對象是兩個 PG 17 dump（正式 checkpoint 與本機封存），都 migrate 到最新狀態後依 R-DATA-42 逐表正規化。
沒有歸類的表一律不可變；沒有列出的欄位一律不可改變；除了 `game_players`，checkpoint 的既有列被刪除就是分岔。

路徑縮寫：`sync.ts`、`public-ids.ts` 位於 `packages/database/src/repositories/`，`001_initial.ts` 等位於
`packages/database/src/migrations/`。

| 類別 | 表 | 寫入點 | 允許的變更 |
| --- | --- | --- | --- |
| A | `source_objects` | `sync.ts:82` | 只能多出新列 |
| A | `override_applications` | `sync.ts:486` | 只能多出新列 |
| A | `override_application_runs` | `sync.ts:488` | 只能多出新列 |
| A | `fact_mutation_audits` | `sync.ts:524`、`:531`；trigger `001_initial.ts:372`、`:377` | 只能多出新列 |
| A | `media_objects` | `sync.ts:500` | 只能多出新列 |
| A | `dataset_versions` | `sync.ts:167` | 只能多出新列；generation 從 checkpoint 最大值加 1 起連續 |
| A | `entity_public_ids` | `public-ids.ts:14` | 只能多出新列 |
| A | `team_era_public_ids` | `public-ids.ts:24` | 只能多出新列 |
| B | `entity_aliases` | `sync.ts:454`、`:460` | 只能多出新列 |
| B | `team_eras` | `sync.ts:466` | 只能多出新列 |
| B | `team_region_history` | `sync.ts:471` | 只能多出新列 |
| B | `tournaments` | `sync.ts:478` | 只能多出新列 |
| B | `coverage_status` | `sync.ts:169` | 只能多出新列 |
| B | `fact_mutation_authorizations` | function `001_initial.ts:300`（`sync.ts:516` 呼叫） | 只能多出新列；每次合法授權修正都會新增 |
| C | `sync_runs` | `sync.ts:24`、`:110`、`:174`、`:535` | 新列；`running` 轉 `succeeded`（`status`、`finished_at`、`reused_dataset_version_id`）或 `failed`（`status`、`finished_at`、`error`），`finished_at` 必須寫入；其他狀態的列不得改變 |
| C | `media_assets` | `sync.ts:506`、`:507`、`:509`、`:510` | 新列；既有列只有 `is_current` |
| C | `entities` | `sync.ts:439`（upsert） | 新列；`player_id` 只能在 player 由 null 補為非 null；`canonical_name` 只在 player 且本機 `player_id` 非 null 時（真名採納） |
| C | `source_cursors` | 無現行寫入點（定義 `001_initial.ts:192`、`types.ts:221`） | 依規格：新列，以及 `cursor_value`、`updated_at` |
| D | `series_facts` | `sync.ts:279`（退役）、`:523`（upsert） | 只能由 audit 鏈證明 |
| D | `game_facts` | `sync.ts:286`（退役）、`:530`（upsert） | 只能由 audit 鏈證明 |
| E | `game_players` | `sync.ts:157`、`:158`（刪除）、`:161`（upsert） | roster 替換，條件見下 |

`public-ids.ts` 的 `ensurePublicIds` 呼叫端是 `sync.ts:474`（發布）、`snapshot.ts:16`（legacy 匯出）與 migration
`010_public_route_ids.ts:30`。migration `002`、`005`、`007`、`010` 另有資料回填；它們不是 checkpoint 之後的合法變更，
兩邊都 migrate 到最新狀態後才比較。

### `game_players`

roster 有差異（新增、刪除或改變）的每個 `game_id` 必須同時符合：

1. 存在於本機 `game_facts`；
2. 本機有 checkpoint 之後的新 `dataset_versions`，其 `sync_run` 的 provider 等於該 game 的 provider；
3. 該 game 在本機的每一列（不只有差異的列）：`team_entity_id` 等於 `side` 對應的 `side_a_team_id`／`side_b_team_id`，
   `player_entity_id` 的實體類型是 `player`；
4. 刪除只能以整份 roster 替換的形式出現。比較兩個狀態時，被刪除的列依定義不在本機 roster 內，這一條恆成立，
   沒有獨立的判定。

**限制**：這一類沒有 audit 可以證明來源。上述判定只是依 `publishDataset` 前置條件做的結構一致性檢查，
不是 provenance 證明。符合條件的手動改動無法和正常發布區分。

## audit payload 比較欄位清單

| 表 | 比較欄位 |
| --- | --- |
| `series_facts` | `id`、`provider`、`source_key`、`tournament_id`、`played_at`、`best_of`、`completed`、`side_a_team_id`、`side_a_era_id`、`side_a_region_id`、`side_b_team_id`、`side_b_era_id`、`side_b_region_id`、`side_a_score`、`side_b_score`、`winner_team_id`、`publication_generation`、`retired_generation` |
| `game_facts` | `id`、`provider`、`source_key`、`series_id`、`game_number`、`played_at`、`side_a_team_id`、`side_a_era_id`、`side_a_region_id`、`side_b_team_id`、`side_b_era_id`、`side_b_region_id`、`winner_team_id`、`publication_generation`、`retired_generation` |

- 新增時的 audit 由 app 寫入（`sync.ts:524`、`:531`），`old_payload` 是 `{}`，`new_payload` 只含寫入的欄位。
  現行寫入的欄位恰好是上表全部。
- 修改時的 audit 由 trigger 寫入（`001_initial.ts:368`～`:377`），含完整列。
- 每個非空 payload 的鍵必須恰好是比較欄位；缺鍵與值為 `null` 是不同的。

兩種寫入者的 PG 輸出形狀不同，比較前逐欄正規化：

| 型別 | app 的新增 audit | trigger 的修改 audit | 正規化 |
| --- | --- | --- | --- |
| generation | 字串（`"5"`） | 整數（`5`，含 sentinel `9223372036854775807`） | 整數或十進位字串，不經 `Number`；拒絕浮點、指數、前導零 |
| timestamp | 毫秒 `…Z` | 帶 session offset（例如 `+08:00`） | UTC、6 位小數 |
| uuid | 保留輸入的大小寫 | 小寫 | 小寫 |
| boolean | `true`／`false` | `true`／`false` | `1`／`0`；整數形式不接受 |
| smallint | 整數 | 整數 | 十進位字串；字串形式不接受 |
| text | 字串 | 字串 | 逐字 |

SQLite repository 寫入的儲存形式（boolean 為 `1`／`0`）不在輸入範圍：R-DATA-46 比較的兩邊都是 PG。

### audit 鏈

checkpoint 沒有的 `audit_id` 是新增 audit。依 `(fact_table, fact_id)` 分組、`audit_id` 數值排序後：

- 有差異的 fact 一定要有新增 audit；有新增 audit 的 fact 即使現值相同，鏈也要完整。
- checkpoint 中有的 fact：第一筆 `old_payload` 等於 checkpoint 的列。
- checkpoint 中沒有的 fact：第一筆是新增 audit（`old_payload` 為 `{}`，provenance 為 source object）。
- 每一筆 `new_payload` 等於下一筆 `old_payload`，最後一筆等於本機現值；payload 的 `id` 等於 `fact_id`。
- 引用的 `source_objects`／`override_applications` 存在於本機並通過來源驗證：物件的 key、checksum、大小與類型
  （讀取時核對位元組）；`override_applications.checksum` 等於封存中同一 `override_file` 的審閱輸入。

**限制**：整組抵銷的 audit 被移除（例如 B→C 與 C→B 兩筆）時，鏈仍然連續，兩個狀態的比較看不出來。

## 判定項目

報告的 `checks` 逐項列出結果。`basis` 為 `stricter` 的項目超出規格條文，分開列出讓核准者看得出分岔原因。

| id | basis | 內容 |
| --- | --- | --- |
| `input` | 前提 | 兩邊恰好 21 張表、欄位一致、每個值可正規化、主鍵不重複、JSON 欄位沒有浮點數。無法讀取時其他項目為 `not-run` |
| `append-only` | 條件 1 | A 類表 |
| `dataset-generations` | 條件 2 | 延續 generation，同一 generation 沒有不同版本 |
| `insert-only` | 條件 3 | B 類表 |
| `mutable-columns` | 條件 3 | C 類表 |
| `game-players` | 條件 3 | E 類表 |
| `fact-audit-chain` | 條件 4 | audit 鏈 |
| `fact-provenance` | 條件 4 | 新增 audit 引用的來源 |
| `checkpoint-history` | stricter | checkpoint 至少要有一筆 `dataset_versions`，否則沒有可延續的歷史 |
| `unexpected-tables` | stricter | 任何非系統 schema 出現 21 張表與 migration 紀錄以外的資料表 |
| `audit-id-order` | stricter | 新增 `audit_id` 大於 checkpoint 最大值 |
| `audit-authorization` | stricter | 修改 audit 要有同 fact、同來源、checkpoint 之後新增的授權列（授權與 audit 在同一交易寫入；不要求一對一） |
| `source-metadata` | stricter | 要驗證的 `source_objects` 的 `byte_size`、`content_type` 不得為 null |
| `added-objects` | stricter | 新增但未被新增 audit 引用的 `source_objects`、`media_objects` 也要有相符的物件 |
| `added-override-inputs` | stricter | 新增但未被新增 audit 引用的 `override_applications` 也要有相符的審閱輸入 |

`added-objects`、`added-override-inputs` 失敗通常代表封存不完整：補齊封存後重新執行（封存 sha256 會改變）。

## 執行

本機封存的佈局（`backups/pre-cutover-local-<ts>/`）：

```text
database/                                  以 data checkpoint pack 對本機 DB 與其物件打包
reviewed-inputs/<快照>/data/overrides/...   審閱輸入；同一檔案的不同版本放在不同快照目錄
```

需要兩個空的 PG 17 staging DB（工具不覆寫非空的 DB）。使用 compose 的 `legacy-import` profile 時，第二個 DB
以 `docker compose --profile legacy-import exec postgres createdb` 建立，URL 以
`run -e SUCCESSOR_DATABASE_URL=…` 傳入。

```bash
DATABASE_URL=… SUCCESSOR_DATABASE_URL=… riftversus-legacy successor-check \
  --checkpoint /work/checkpoint --archive /work/backups/pre-cutover-local-<ts> --report /work/successor-report.json
```

只有判定為同源後繼時 exit code 為 0。分岔時仍輸出完整報告，含逐表的 row count、sha256 與差異列（D11 的決策紀錄
依這份差異）。操作錯誤（還原失敗、輸入損毀、判定期間輸入改變）直接失敗，不產生判定。

任一邊的 `date`／`timestamptz` 欄位含 SQLite canonical 無法無損表示的值（西元前、`infinity`、`-infinity`、
UTC 年份不在 0001–9999）也屬於操作錯誤：錯誤訊息指出表與欄位，不產生判定。`import-postgres` 與 `parity` 讀取
staging DB 時套用同一個檢查。

### 輸入綁定

報告開頭的 `binding`：

- `checkpoint`：ID、sequence、manifest 與 DB dump 的 sha256；
- `local`：封存路徑、封存 sha256、檔案數、審閱輸入 sha256、本機 DB dump 與其 manifest 的 sha256；
- `rules`：清單版本與 hash。

封存 sha256 是目錄內每個一般檔案一行 `<sha256>  <相對路徑>`、依路徑位元組排序後的 sha256，可在封存目錄重算：

```bash
find . -type f -printf '%P\0' | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum
```

封存內不得有 symlink 或特殊檔案。本判定不取代 R-DATA-46 第 1 步後續的 acceptance 與完整物件對帳
（`import-postgres`、`parity --source local`）。
