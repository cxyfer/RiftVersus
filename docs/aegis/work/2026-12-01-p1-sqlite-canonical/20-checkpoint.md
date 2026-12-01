# P1 執行 checkpoint

上層：[計畫](../../plans/2026-11-29-p1-sqlite-canonical.md)。分支：`feat/p1-sqlite-canonical`（base `b2033ce`）。

| 任務 | 狀態 | commit |
| --- | --- | --- |
| 1 驅動 spike、Node 鎖定、測試掛載、ADR-0002 草稿 | 完成 | `0fa8efc`..`880c6a4`、`0cf3c37` |
| 2 PG golden oracle | 完成 | `25b77d0`、`22113c3`、`31d2805` |
| 3 `001_baseline` 與連線設定 | 完成 | `49fd60a`..`31ccb2c` |
| 4a 事實修改授權 | 完成 | `29c6a8c`..`3bcc311` |
| 4b trigger 與 DB 層拒絕對照 | 完成 | `c79b68d` |
| 5 public ID reservation | 完成 | `ab9e8ce` |
| 6 repositories、gate、canonical 選擇 | 完成 | `290c1b0`..`31bc700` |
| 7 current-snapshot acceptance | 完成 | `eaf7fdd` |
| 8a archival acceptance（synthetic） | 完成 | `7d32e79` |
| 9 legacy 工具、匯入與 parity | 完成 | `292951e`..`6659ff1` |
| 8b 真實 checkpoint 證據 | 最新 checkpoint parity 通過；真實 gen-4 證據未取得（合併條件待規格 PR #19） | 紀錄見 ADR-0002 |
| 10 R-DATA-46 輸入清單 | 完成 | `31ce8ea`..`cb41283` 與後續斷言、文件修正 |
| 11 ADR-0002 定稿 | 完成（`proposed`，P1 PR 核准後轉 `accepted`） | `e267ba8` 起 |
| 12 CI 與文件 | 完成（新 job 尚未在真實 runner 執行；本機無 `actionlint`） | `a567adc`..`9180ac3` |

## 執行中的決定

- 驅動：`node:sqlite`（理由與證據見 ADR-0002 草稿）。
- PG `compareHeadToHead` 的 `gameDetailsComplete` 恆為 `false`（`count(*)` 以字串回傳）：修正 PG 後重新產生 golden（advisor 同意），PR 需列為行為修正。唯一呼叫端是 acceptance CLI，不讀這個欄位。
- `publish.yml` 以浮動 24.x 跑 `pnpm test`（計畫未涵蓋的風險）：canonical SQLite suite 以 `describeSqlite` 限定鎖定的 Node 小版本，不修改 `publish.yml`。合併前需在較新的 24.x 驗證。
- 任務 1 量到公開可見性查詢需要 `series_facts` 四個 side 欄位索引：非唯一索引不改變約束語意，由任務 3 納入 baseline，登記為 SQLite 專用差異。
- 任務 4a：新增計畫外的 `series_facts_reject_delete`／`game_facts_reject_delete`。只有 BEFORE UPDATE trigger 時，REPLACE 與 DELETE 加 INSERT 能不經授權與稽核改寫 fact（R-DATA-10）。現行程式沒有刪除 fact 的路徑（grep 確認）。這比 PG 嚴格，PR 需列為行為差異。
- 任務 4a：writer 上的旗標類 PRAGMA（如 `recursive_triggers=OFF`）屬計畫第 7 點信任邊界，P1 不加攔截，已記入 ADR-0002。
- 任務 4b：依附錄末句修改計畫附錄 A 的 P04 列（`assertions` 為標題層級）。
- 任務 6：稽核 payload 一律使用與 trigger 相同的儲存形式編碼；generation 以文字精確處理（ADR-0002）。
- 任務 6：18 個 golden 案例逐位元組一致；不實作 FTS5 trigram（量測見 ADR-0002）。
- 任務 8a：`acceptance:archival` 改讀 SQLite canonical，舊的 PG 參數與環境變數依計畫移除（操作指令的破壞性變更，PR 列明）。
- 舊發布路徑對照（base `b2033ce` 對 `d97022a`）：除 `gameDetailsComplete` 修正外，PG 的匯出成品、acceptance、freshness、sync 結果一致；全空白 `DATABASE_URL` 的訊息差異已修（`34f7d42`）。需網路的 live sync 與未改動的 checkpoint／archive／site／publish／attempt 指令未對照。
- 任務 9：`parity --source checkpoint` 強制 `--pages-manifest` 並比對 checkpoint 與 snapshot（計畫未要求，fail closed）；`--source local` 的輸入沿用 checkpoint 格式。細節見 ADR-0002。
- 任務 10：`successor-check` 的清單版本 1 與嚴於規格的項目（授權列只認新增列、新增 audit 欄位須齊全等）記於 ADR-0002；P5 使用前以該節的限制為準。
- 任務 8b（2026-12-01）：使用者授權以本機 `gh` 登入唯讀讀取資料 repo 的 Releases。lineage 起點的最新版本是 generation 8，沒有 gen-4 來源；使用者決定另開規格 PR（[#19](https://github.com/cxyfer/RiftVersus/pull/19)），P1 PR 如實列出未取得。
- 任務 8b：本地雙審指出不能由單一 checkpoint 推論整條 lineage，已逐份查完 45 份 published checkpoint。條件 2（維運者盤點本機與離線備份）待使用者確認；本機舊 Docker volume 未讀取。
- 任務 8b：私有目錄 `~/.local/share/riftversus-p1/` 保留 checkpoint、轉換結果、site 與報告；本次建立的 compose project、volume 與暫時 `.env` 已移除。
- 本地雙審（2026-12-01，對象 `05a8a20`）：BLOCKING／MAJOR 全部修正並以修正後的 image 重跑真實 checkpoint parity；對照見 90-evidence。
