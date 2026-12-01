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

## 任務 8b（2026-12-01，legacy image 建置自 `352b98a`）

checkpoint ID、checksum 與逐項結果見 [ADR-0002](../../adr/ADR-0002-docker-sqlite-self-hosted-deployment.md) 的 Evidence References。

| 項目 | 結果 |
| --- | --- |
| `fetch-checkpoint`（最新）、`site-download`、`import-postgres`、`parity --source checkpoint` | 皆 exit 0；parity `passed` |
| `import-postgres --gen-4`（sequence 1） | exit 1：最新 dataset version 不等於 pinned 版本 |
| 45 份 published checkpoint 逐份還原查證 | dump checksum 全部相符、`dataset_versions` 全部延續 parent、無任何一份的最新版本是 pinned gen-4 |
| token | 只在執行當下注入；私有目錄、log 與暫時 `.env` 掃描未找到 |

