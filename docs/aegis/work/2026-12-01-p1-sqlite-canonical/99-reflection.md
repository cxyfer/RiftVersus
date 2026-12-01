# P1 SQLite canonical 執行 - Reflection

2026-12-01。P1 的程式、測試與文件已完成；是否可合併由計畫 §3 與使用者決定。

## 有效的做法

- 先凍結 PG golden 與基線，再寫 SQLite 實作，讓兩個引擎的差異可以逐案比對。比對中找到 PG 路徑既有的 `gameDetailsComplete` 錯誤。
- canonical SQLite 測試綁定鎖定的 Node 小版本，`publish.yml` 在浮動 24.x 上不受影響。
- 本地雙審找到的缺陷多在「拒絕路徑」：遺留工作、授權失敗、sidecar、日期紀元、小數精度。既有測試全綠，沒有覆蓋這些情況。

## 沒做好的地方

- 計畫假設資料 repo 有 gen-4 checkpoint，到任務 8b 才發現不存在。依賴外部資料的前提應在規劃時先查證。
- 最初由 sequence 1 推論整條 lineage，審查指出推論不成立，之後改為逐份查證。
- 清理用的 script 在 `cd` 之後以相對路徑刪除暫時 `.env`，沒有刪到；事後檢查才移除。

## 留給後續

- 規格 PR #19 與維運者盤點備份（R-DATA-43 條件 2）。
- PG 與 SQLite 的文字排序規則不同，`searchEntities` 在一般資料上的順序可能不同，P2 評估。
- `acceptance-cli` 的 gen-4 模式比 parity 寬鬆（只擋 `-wal`）。
- 新增的 CI `sqlite`、`legacy` job 由 PR 的 Actions 第一次實跑。

Method Pack output does not grant completion authority.
