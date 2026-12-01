# P1 執行證據

本機環境：Node 24.12.0、pnpm 10.28.0、Docker `postgres:17`（17.12）、PG 17.12 client、WSL2。

| 時點 | commit | install／build／typecheck／lint | unit／workspace | PG integration | 其他 |
| --- | --- | --- | --- | --- | --- |
| 基線 | `b2033ce` | 通過 | 通過 | 85 passed、0 skipped | static E2E 6 passed |
| 任務 1、2 整合後 | `0cf3c37` | 通過 | 604 passed、0 skipped | 96 passed、0 skipped | netprofile 通過 |
