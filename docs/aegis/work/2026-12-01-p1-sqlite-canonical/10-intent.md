# P1 SQLite canonical 執行

使用者需求（2026-12-01）：接手 PR #18 的 SPEC，依 SDD 流程完成目前的 SPEC。

- 計畫：[P1 SQLite canonical](../../plans/2026-11-29-p1-sqlite-canonical.md)
- 規格：[Docker／SQLite／UI 重構](../../specs/2026-11-22-docker-sqlite-ui-refactor.md)（唯一需求來源）
- 本次範圍：規格 §11 的 P1（任務 1～12，含 4a、4b、8a、8b）。P2 之後各自另開 phase 與 PR。
- 交付：分支 `feat/p1-sqlite-canonical`、單一 PR；合併需使用者同意。
- 相容邊界：不改變生產行為；`publish.yml` 與 Pages 不變。
- 不在本次處理：D11 的決策紀錄（另一個分支上有未推送的 commit，不併入本 PR）。
- 需要使用者提供：任務 8b 的真實 gen-4 與最新 checkpoint（私有資料與 token）。

## 基線（`b2033ce`，2026-12-01）

frozen install、build、typecheck、lint、unit／workspace suites、`static-network-profile`、
PG 17 integration（12 檔、85 passed、0 skipped）與 static E2E（6 passed）全部通過。
本機以 Docker `postgres:17`（17.12）與 PG 17.12 client 工具執行。
