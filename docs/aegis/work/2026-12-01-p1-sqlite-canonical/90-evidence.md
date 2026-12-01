# P1 執行證據

本機環境：Node 24.12.0、pnpm 10.28.0、Docker `postgres:17`（17.12）、PG 17.12 client、WSL2。

| 時點 | commit | install／build／typecheck／lint | unit／workspace | PG integration | 其他 |
| --- | --- | --- | --- | --- | --- |
| 基線 | `b2033ce` | 通過 | 通過 | 85 passed、0 skipped | static E2E 6 passed |
| 任務 1、2 整合後 | `0cf3c37` | 通過 | 604 passed、0 skipped | 96 passed、0 skipped | netprofile 通過 |
| 任務 4a 之後 | `3bcc311` | 通過 | 1151 passed、0 skipped | 104 passed、0 skipped | netprofile、static E2E 通過 |
| 任務 4a 之後（Node 24.22.2 容器，照 `publish.yml` 順序） | `3bcc311` | install、build、lint 通過 | 通過；canonical SQLite 560 項整組 skipped | 未跑 | netprofile 通過 |
| 任務 4b、5 之後 | `ab9e8ce` | 通過 | 1284 passed、0 skipped | 104 passed、0 skipped | netprofile、static E2E 通過 |
| 任務 6 之後 | `31bc700` | 通過 | 1413 passed、0 skipped | 104 passed、0 skipped | netprofile、static E2E 通過 |
| 任務 7、8a 之後 | `7d32e79` | 通過 | 1444 passed、0 skipped | 104 passed、0 skipped | netprofile、static E2E 通過 |
| 舊路徑對照與 gate 修正之後 | `d97022a` | 通過 | 通過、0 skipped | 115 passed、0 skipped | netprofile、static E2E 通過 |
| 同上（Node 24.22.2 容器） | `d97022a` | install、build、lint 通過 | 通過；canonical SQLite suite 依 gate skipped | 未跑 | netprofile 通過 |
| 任務 9、10、12 之後 | `9180ac3` | 通過 | 1718 passed、0 skipped | 115 passed、0 skipped | netprofile 2、legacy 18、static E2E 6 passed；legacy-tools image 建置成功 |
| 任務 11 與紀錄之後 | `166f82d` | 通過 | 1718 passed、0 skipped | 115 passed、0 skipped | netprofile 2、legacy 18、static E2E 6 passed；synthetic archival 與 legacy-tools image 建置成功 |
| 同上（Node 24.22.2 容器） | `166f82d` | install、build、lint 通過 | 通過；canonical SQLite suite 依 gate skipped | 未跑 | netprofile 通過 |
| 審查修正之後 | `3181110` | 通過 | 1746 passed、0 skipped | 116 passed、0 skipped | netprofile 2、legacy 28、static E2E 6 passed；synthetic archival 與 legacy-tools image 建置成功 |
| 同上（Node 24.22.2 容器） | `3181110` | install、build、lint 通過 | 通過；canonical SQLite suite 依 gate skipped | 未跑 | netprofile 通過 |
| PR 審查與 CI 修正之後 | `c22a78d` | 通過 | 1747 passed、0 skipped | 116 passed、0 skipped | netprofile 2、legacy 28、static E2E 6 passed；synthetic archival 與 legacy-tools image 建置成功；Node 24.22.2 容器未重跑 |

## 任務 8b（2026-12-01；gen-4 查證用 `352b98a` 的 legacy image，parity 於審查修正後以 `65ee47d` 重跑）

checkpoint ID、checksum 與逐項結果見 [ADR-0002](../../adr/ADR-0002-docker-sqlite-self-hosted-deployment.md) 的 Evidence References。

| 項目 | 結果 |
| --- | --- |
| `fetch-checkpoint`（最新）、`site-download`、`import-postgres`、`parity --source checkpoint`（`352b98a`） | 皆 exit 0；parity `passed` |
| 同一份 checkpoint 與 site 的 `import-postgres`、`parity`（`65ee47d`，未注入 token） | 皆 exit 0；六項全部 `passed`，孤兒物件 0，764 個物件全部來自 checkpoint |
| `import-postgres --gen-4`（sequence 1） | exit 1：最新 dataset version 不等於 pinned 版本 |
| 45 份 published checkpoint 逐份還原查證 | dump checksum 全部相符、`dataset_versions` 全部延續 parent、無任何一份的最新版本是 pinned gen-4 |
| token | 只在執行當下注入；私有目錄、log 與暫時 `.env` 掃描未找到 |

## 本地雙審（一輪，對象 `05a8a20`）

codex（`auto/gpt-6.2-sol`）與 agy（`gemini-4-neon`）都是 CHANGES_REQUIRED。修正後未重審。

| 發現 | 嚴重度 | 修正 commit |
| --- | --- | --- |
| 寫入範圍結束後，遺留的 repository 呼叫與 raw handle 仍可寫入 | BLOCKING | `9668dac`、`386be35` |
| parity 可對內容與主檔不同的 SQLite 回報 `passed`（WAL） | BLOCKING／MAJOR（兩者都提出） | `f2b33c1` |
| 西元前日期正規化後與西元相同，分岔可判為同源 | BLOCKING | `d7433eb` |
| 授權後的 UPDATE 失敗，殘留授權可被直接 UPDATE 消費 | MAJOR | `08e6403` |
| 並行匯入共用 `--out` 時，失敗方刪掉成功方輸出 | MAJOR | `ff46316` |
| SQLite 接受 PG 會拒絕的重複 roster | MAJOR | `fe4da36` |
| parity 以 double 比較 JSON 小數 | MAJOR | `865a394` |
| legacy image 可能帶入子目錄的本機秘密 | MAJOR | `0ff2d29` |
| 連線在寫入範圍內關閉時蓋掉原始錯誤 | MINOR | `07e8c56` |
| fact 主鍵 `id` 可被更新 | MINOR | `81bacf4` |
| image 內 `/work` 擁有者依 builder 而定 | MINOR | `d58454c` |
| `publishMedia` 比對 `rightsBasis` 受鍵序影響 | MINOR | 未改：PG 行為相同，只改 SQLite 會造成引擎差異 |

## PR #20 的 CI 與 Codex auto review

- `legacy` job 在 `8f992ab` 失敗：建置 image 時下載 PGDG 金鑰中斷（`curl` exit 18），沒有執行到測試。`c22a78d` 加上下載重試。
- Codex P2「無法解析的 reviewed-media manifest 不會擋下補取」：成立，`5e5711d` 修正，回歸測試在 `legacy-media-fallback.test.ts`。只影響需要補取的路徑；任務 8b 的真實匯入沒有缺漏物件，結果不受影響。

