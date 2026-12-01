// sync-status.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：保留歷史 coverage、unchanged 計數。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { afterAll, beforeAll, expect, it } from "vitest";

import { encodeTimestamp } from "../src/sqlite/codec.js";
import { getDatasetStatus } from "../src/sqlite/repositories/dataset.js";
import { beginSyncRun, completeUnchangedSyncRun, failSyncRun, publishDataset } from "../src/sqlite/repositories/sync.js";
import { getSyncStatus } from "../src/sqlite/repositories/sync-status.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite sync freshness repository", () => {
  let sandbox: SqliteSandbox;
  beforeAll(() => { sandbox = createSqliteSandbox("sync-status"); });
  afterAll(() => sandbox.dispose());

  it("retains historical coverage and counts unchanged checks without treating history as current", async () => {
    const db = sandbox.open(await sandbox.build(async () => undefined));
    const begin = (mode: "sync" | "backfill") => beginSyncRun({ provider: "leaguepedia", mode, parserVersion: "test" }, db);
    const publish = async (mode: "sync" | "backfill", competition: string, year: number, version: string) => {
      const run = await begin(mode);
      await publishDataset({ syncRunId: run.id, version, coverage: [{ provider: "leaguepedia", competition, seasonYear: year, earliestDate: `${year}-01-01`, latestDate: `${year}-12-31`, status: "complete" }] }, db);
      await db.updateTable("sync_runs").set({ finished_at: encodeTimestamp("2026-07-18T00:00:00Z") }).where("id", "=", run.id).execute();
    };
    await publish("sync", "MSI", 2026, "current");
    await publish("backfill", "Worlds", 2025, "history");
    expect((await getDatasetStatus(db))?.coverage).toEqual({ from: "2025-01-01", to: "2026-12-31" });
    const history = await begin("backfill");
    await completeUnchangedSyncRun({ syncRunId: history.id, version: "history" }, db);
    let status = await getSyncStatus(db);
    expect(status.scopes.find((scope) => scope.competition === "MSI")?.checkedAt).toBe("2026-07-18T00:00:00.000Z");
    expect(Date.parse(status.scopes.find((scope) => scope.competition === "Worlds")!.checkedAt!)).toBeGreaterThan(Date.parse("2026-07-18T00:00:00Z"));
    const failed = await begin("sync");
    await failSyncRun({ syncRunId: failed.id, error: "test failure" }, db);
    expect((await getSyncStatus(db)).runs.find((run) => run.mode === "sync")?.consecutiveFailures).toBe(1);
    const unchanged = await begin("sync");
    await completeUnchangedSyncRun({ syncRunId: unchanged.id, version: "current" }, db);
    status = await getSyncStatus(db);
    expect(status.runs.find((run) => run.mode === "sync")?.consecutiveFailures).toBe(0);
    expect(Date.parse(status.scopes.find((scope) => scope.competition === "MSI")!.checkedAt!)).toBeGreaterThan(Date.parse("2026-07-18T00:00:00Z"));
    const partial = await begin("sync");
    await publishDataset({ syncRunId: partial.id, version: "partial-current", coverage: [{ provider: "leaguepedia", competition: "MSI", seasonYear: 2026, status: "partial" }] }, db);
    expect((await getSyncStatus(db)).scopes.find((item) => item.competition === "MSI")?.status).toBe("partial");
    expect((await getDatasetStatus(db))?.coverageStatus.find((item) => item.competition === "MSI")?.status).toBe("partial");
    expect((await getDatasetStatus(db))?.coverageStatus.find((item) => item.competition === "Worlds")?.status).toBe("complete");
  });
});
