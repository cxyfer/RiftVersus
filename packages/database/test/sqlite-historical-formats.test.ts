// historical-formats.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：BO2 draw 可見。
// 不可能比分（H01）由 sqlite-rejections.test.ts 涵蓋；downgrade 案例排除（SQLite 只有 001_baseline，R-DATA-01）。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { compareHeadToHead } from "../src/sqlite/repositories/comparison.js";
import { ensurePublicIds } from "../src/sqlite/repositories/public-ids.js";
import { exportSnapshotFacts } from "../src/sqlite/repositories/snapshot.js";
import { beginSyncRun, publishDataset, recordSourceObjectWithId } from "../src/sqlite/repositories/sync.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite historical domestic publication", () => {
  let sandbox: SqliteSandbox;
  beforeAll(() => { sandbox = createSqliteSandbox("historical"); });
  afterAll(() => sandbox.dispose());

  it("keeps a completed draw visible in league queries and exported facts", async () => {
    const tournamentId = randomUUID();
    const seriesId = randomUUID();
    const path = await sandbox.build(async (db) => {
      await seedSqliteComparisonFixture(db);
      // 匯出要求媒體有權利證據；比較查詢不需要媒體
      await db.updateTable("media_assets").set({ is_current: 0 }).execute();
      const run = await beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "test" }, db);
      const source = await recordSourceObjectWithId({ provider: "fixture", sourceKey: "historical-draw", sourceUrl: "https://example.test/draw", objectKey: "sources/draw", checksum: "draw", parserVersion: "test" }, db);
      await publishDataset({
        syncRunId: run.id, version: "domestic-draw", sourceObjectId: source.id, coverage: [],
        dimensions: { entities: [], regions: [], teamEras: [], tournaments: [{ id: tournamentId, provider: "fixture", sourceKey: "LCK/2013/Spring", name: "Champions 2013 Spring", aliases: [], category: "league", seasonYear: 2013, leagueSlug: "lck" }] },
        facts: { series: [{ id: seriesId, provider: "fixture", sourceKey: "draw", tournamentId, playedAt: new Date("2013-04-03T09:30:00Z"), bestOf: 2, completed: true, sideATeamId: seedIds.t1, sideBTeamId: seedIds.weibo, sideAScore: 1, sideBScore: 1, winnerTeamId: null }] },
      }, db);
      await withWriteTransaction(db, (trx) => ensurePublicIds(trx));
    });
    const db = sandbox.open(path, "readonly");
    const result = await compareHeadToHead({ left: { kind: "team", id: seedIds.t1 }, right: { kind: "team", id: seedIds.weibo }, eventCategories: ["league"], leagues: ["lck"], bestOf: [2], tournamentIds: [tournamentId], limit: 50 }, db);
    expect(result.seriesSummary).toEqual({ wins: 0, losses: 0, draws: 1, total: 1, winRate: 0 });
    expect(result.rows[0]).toMatchObject({ winner: "draw", leftScore: 1, rightScore: 1 });
    expect((await exportSnapshotFacts(db)).series.find((series) => series.id === seriesId)).toMatchObject({ completed: true, winnerSide: null, bestOf: 2, tournament: { league: "lck" } });
  });
});
