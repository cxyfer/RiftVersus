# P1 執行 checkpoint

上層：[計畫](../../plans/2026-11-29-p1-sqlite-canonical.md)。分支：`feat/p1-sqlite-canonical`（base `b2033ce`）。

| 任務 | 狀態 | commit |
| --- | --- | --- |
| 1 驅動 spike、Node 鎖定、測試掛載、ADR-0002 草稿 | 完成 | `0fa8efc`..`880c6a4`、`0cf3c37` |
| 2 PG golden oracle | 完成 | `25b77d0`、`22113c3`、`31d2805` |
| 3 `001_baseline` 與連線設定 | 未開始 | |
| 4a 事實修改授權 | 未開始 | |
| 4b trigger 與 DB 層拒絕對照 | 未開始 | |
| 5 public ID reservation | 未開始 | |
| 6 repositories、gate、canonical 選擇 | 未開始 | |
| 7 current-snapshot acceptance | 未開始 | |
| 8a archival acceptance（synthetic） | 未開始 | |
| 9 legacy 工具、匯入與 parity | 未開始 | |
| 8b 真實 checkpoint 證據 | 未開始（需私有資料） | |
| 10 R-DATA-46 輸入清單 | 未開始 | |
| 11 ADR-0002 定稿 | 未開始 | |
| 12 CI 與文件 | 未開始 | |

## 執行中的決定

- 驅動：`node:sqlite`（理由與證據見 ADR-0002 草稿）。
- PG `compareHeadToHead` 的 `gameDetailsComplete` 恆為 `false`（`count(*)` 以字串回傳）：修正 PG 後重新產生 golden（advisor 同意），PR 需列為行為修正。唯一呼叫端是 acceptance CLI，不讀這個欄位。
- `publish.yml` 以浮動 24.x 跑 `pnpm test`（計畫未涵蓋的風險）：canonical SQLite suite 以 `describeSqlite` 限定鎖定的 Node 小版本，不修改 `publish.yml`。合併前需在較新的 24.x 驗證。
- 任務 1 量到公開可見性查詢需要 `series_facts` 四個 side 欄位索引：非唯一索引不改變約束語意，由任務 3 納入 baseline，登記為 SQLite 專用差異。
