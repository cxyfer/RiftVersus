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
