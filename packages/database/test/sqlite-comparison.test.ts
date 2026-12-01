// comparison.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：9 種主體組合、side B 方向、keyset 分頁與 era 歸屬。
// 拒絕案例（C01–C03）在 sqlite-repository-rejections.test.ts。不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { randomUUID } from "node:crypto";

import { summarizeComparison } from "@riftversus/domain";
import type { Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { compareHeadToHead } from "../src/sqlite/repositories/comparison.js";
import { getDatasetStatus } from "../src/sqlite/repositories/dataset.js";
import { searchEntities } from "../src/sqlite/repositories/entities.js";
import { listAvailableFilters } from "../src/sqlite/repositories/filters.js";
import { getMediaByKey } from "../src/sqlite/repositories/media.js";
import { beginSyncRun, publishDataset } from "../src/sqlite/repositories/sync.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { comparisonReferenceFixture, seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite comparison repositories", () => {
  let sandbox: SqliteSandbox;
  let template: string;
  let db: Kysely<SqliteSchema>;

  beforeAll(async () => {
    sandbox = createSqliteSandbox("comparison");
    template = await sandbox.build(async (seeded) => {
      await seedSqliteComparisonFixture(seeded);
      const run = await beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "test" }, seeded);
      await publishDataset({ syncRunId: run.id, version: "fixture-publication", coverage: [] }, seeded);
    });
  });
  beforeEach(() => {
    db = sandbox.open(sandbox.copy(template));
  });
  afterEach(() => db.destroy());
  afterAll(() => sandbox.dispose());

  const query = (left: { kind: "team" | "player" | "region"; id: string; teamEraId?: string }, right: { kind: "team" | "player" | "region"; id: string; teamEraId?: string }) => ({ left, right, eventCategories: [], leagues: [], bestOf: [], tournamentIds: [], limit: 50 });

  it("matches the domain reference for all nine subject-kind combinations", async () => {
    const subjects = [{ kind: "team" as const, id: seedIds.t1 }, { kind: "player" as const, id: seedIds.faker }, { kind: "region" as const, id: seedIds.lck }];
    const opponents = [{ kind: "team" as const, id: seedIds.weibo }, { kind: "player" as const, id: seedIds.xiaohu }, { kind: "region" as const, id: seedIds.lpl }];
    for (const left of subjects) for (const right of opponents) {
      const response = await compareHeadToHead(query(left, right), db);
      const expected = summarizeComparison(query(left, right), comparisonReferenceFixture());
      const rows = [
        { id: seedIds.t1Series, leftName: "T1", rightName: "Weibo Gaming", leftScore: 3, rightScore: 1, winner: "left" },
        ...(left.kind === "region" && right.kind === "region"
          ? [{ id: seedIds.changedSeries, leftName: "Gen.G", rightName: "T1", leftScore: 0, rightScore: 2, winner: "right" }]
          : []),
        { id: seedIds.sktSeries, leftName: "SK Telecom T1", rightName: "Weibo Gaming", leftScore: 3, rightScore: 1, winner: "left" },
      ];
      expect(response.rows.length).toBeGreaterThan(0);
      expect(response.rows.length).toBe(response.seriesSummary.total);
      expect(new Set(response.rows.map((row) => row.id)).size).toBe(response.rows.length);
      expect(response.rows.map(({ id, leftName, rightName, leftScore, rightScore, winner }) => ({ id, leftName, rightName, leftScore, rightScore, winner }))).toEqual(rows);
      expect(response.seriesSummary).toEqual(expected.series);
      expect(response.gameSummary).toEqual(expected.games);
    }
  });

  it("orients player rows from physical side B without changing scores or winner", async () => {
    const response = await compareHeadToHead(query({ kind: "player", id: seedIds.xiaohu }, { kind: "player", id: seedIds.faker }), db);
    expect(response.rows.map(({ id, leftName, rightName, leftScore, rightScore, winner }) => ({ id, leftName, rightName, leftScore, rightScore, winner }))).toEqual([
      { id: seedIds.t1Series, leftName: "Weibo Gaming", rightName: "T1", leftScore: 1, rightScore: 3, winner: "right" },
      { id: seedIds.sktSeries, leftName: "Weibo Gaming", rightName: "SK Telecom T1", leftScore: 1, rightScore: 3, winner: "right" },
    ]);
    expect(response.seriesSummary).toEqual({ wins: 0, losses: 2, total: 2, winRate: 0 });
    expect(response.gameSummary).toEqual({ wins: 0, losses: 2, total: 2, winRate: 0 });
  });

  it("uses MatchSchedule scores for team game totals and marks missing game detail", async () => {
    const response = await compareHeadToHead(query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.genG }), db);
    expect(response.seriesSummary).toEqual({ wins: 1, losses: 0, total: 1, winRate: 1 });
    expect(response.gameSummary).toEqual({ wins: 2, losses: 0, total: 2, winRate: 1 });
    expect(response.rows[0]).toMatchObject({ id: seedIds.changedSeries, leftScore: 2, rightScore: 0, gameDetailsComplete: false });
  });

  it("marks game detail complete when every scored game has a fact", async () => {
    const existing = await db.selectFrom("game_facts").selectAll().where("series_id", "=", seedIds.changedSeries).executeTakeFirstOrThrow();
    await db.insertInto("game_facts").values({ ...existing, id: randomUUID(), source_key: "changed-2", game_number: 2 }).execute();
    const response = await compareHeadToHead(query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.genG }), db);
    expect(response.rows[0]).toMatchObject({ id: seedIds.changedSeries, gameDetailsComplete: true });
  });

  it("keeps independent team lineage/era and applies filters plus keyset pagination", async () => {
    const lineage = await compareHeadToHead(query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }), db);
    const exact = await compareHeadToHead(query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.t1Era }, { kind: "team", id: seedIds.weibo }), db);
    expect(lineage.seriesSummary.total).toBe(2);
    expect(exact.seriesSummary.total).toBe(1);
    const pagedQuery = { ...query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }), limit: 1 };
    const firstPage = await compareHeadToHead(pagedQuery, db);
    expect(firstPage.rows).toHaveLength(1);
    expect(firstPage.rows[0]).toMatchObject({ id: seedIds.t1Series, leftName: "T1", rightName: "Weibo Gaming", leftScore: 3, rightScore: 1, winner: "left" });
    expect(firstPage.nextCursor).toBeDefined();
    expect(firstPage.seriesSummary.total).toBe(2);
    const pageTwo = await compareHeadToHead({ ...pagedQuery, cursor: firstPage.nextCursor }, db);
    expect(pageTwo.rows).toHaveLength(1);
    expect(pageTwo.rows[0]).toMatchObject({ id: seedIds.sktSeries, leftName: "SK Telecom T1", rightName: "Weibo Gaming", leftScore: 3, rightScore: 1, winner: "left" });
    expect(pageTwo.nextCursor).toBeUndefined();
    expect(pageTwo.seriesSummary).toEqual(firstPage.seriesSummary);
    expect(pageTwo.gameSummary).toEqual(firstPage.gameSummary);
    const rightEra = await compareHeadToHead(query({ kind: "team", id: seedIds.weibo }, { kind: "team", id: seedIds.t1, teamEraId: seedIds.t1Era }), db);
    expect(rightEra.seriesSummary.total).toBe(1);
    expect(rightEra.rows[0]).toMatchObject({ leftName: "Weibo Gaming", rightName: "T1", leftScore: 1, rightScore: 3, winner: "right" });
    const historicalEra = await compareHeadToHead(query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.sktEra }, { kind: "team", id: seedIds.weibo }), db);
    expect(historicalEra.rows[0]).toMatchObject({ leftName: "SK Telecom T1", rightName: "Weibo Gaming" });
    const canonicalFallback = await compareHeadToHead(query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.genG }), db);
    expect(canonicalFallback.rows[0]).toMatchObject({ leftName: "T1", rightName: "Gen.G" });
    expect((await compareHeadToHead({ ...query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }), to: "2023-12-31" }, db)).seriesSummary.total).toBe(1);
    expect((await compareHeadToHead({ ...query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }), tournamentIds: [seedIds.worlds] }, db)).seriesSummary.total).toBe(2);
    expect((await compareHeadToHead({ ...query({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.genG }), leagues: ["lck"] }, db)).seriesSummary.total).toBe(1);
  });

  it("uses alias search, derived filters, current media, and coverage warnings", async () => {
    expect((await searchEntities({ query: "skt" }, db)).entities).toEqual(expect.arrayContaining([expect.objectContaining({ id: seedIds.t1 })]));
    expect((await listAvailableFilters(db)).eventCategories).toEqual(expect.arrayContaining(["league", "worlds"]));
    expect(await getMediaByKey("media/t1.png", db)).toMatchObject({ objectKey: "media/t1.png" });
    expect(await getDatasetStatus(db)).toMatchObject({ version: "fixture-publication" });
    const comparison = await compareHeadToHead(query({ kind: "team", id: seedIds.t1 }, { kind: "region", id: seedIds.lpl }), db);
    expect(comparison.coverageWarnings).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "NO_PUBLISHED_DATASET" })]));
  });

  it("resolves visible player and exact-era media", async () => {
    const player = await compareHeadToHead(query({ kind: "player", id: seedIds.faker }, { kind: "team", id: seedIds.weibo }), db);
    expect(player.subjects.left).toEqual({ kind: "player", id: seedIds.faker, displayName: "Faker", realName: "Lee Sang-hyeok", mediaUrl: "/media/media/faker.png" });
    expect(player.rows.map(({ leftName, rightName }) => [leftName, rightName])).toEqual([["T1", "Weibo Gaming"], ["SK Telecom T1", "Weibo Gaming"]]);
    expect(player.mediaUrls.left).toBe("/media/media/faker.png");
    expect(player.mediaUrls.right).toBe(`/avatars/v2/team/${seedIds.weibo}.svg`);
    expect(player.subjects.left.mediaUrl).toBe(player.mediaUrls.left);
    expect(player.subjects.right.mediaUrl).toBe(player.mediaUrls.right);
    expect(await getMediaByKey("media/faker.png", db)).toMatchObject({ objectKey: "media/faker.png" });
    const playerWithoutMedia = await compareHeadToHead(query({ kind: "player", id: seedIds.xiaohu }, { kind: "player", id: seedIds.faker }), db);
    expect(playerWithoutMedia.mediaUrls.left).toBe(`/avatars/v2/player/${seedIds.xiaohu}.svg`);
    const regionWithoutMedia = await compareHeadToHead(query({ kind: "region", id: seedIds.lck }, { kind: "region", id: seedIds.lpl }), db);
    expect(regionWithoutMedia.mediaUrls.left).toBe(`/avatars/v2/region/${seedIds.lck}.svg`);
    expect(regionWithoutMedia.mediaUrls.right).toBe("/media/media/lpl.png");
    const era = await compareHeadToHead(query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.t1Era }, { kind: "team", id: seedIds.weibo }), db);
    expect(era.mediaUrls.left).toBe("/media/media/t1-era.png");
    const eraWithoutMedia = await compareHeadToHead(query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.sktEra }, { kind: "team", id: seedIds.weibo }), db);
    expect(eraWithoutMedia.mediaUrls.left).toBe(`/avatars/v2/team/${seedIds.t1}.svg`);
  });

  it("returns canonical presentation URLs from entity search", async () => {
    const entities = async (term: string) => (await searchEntities({ query: term }, db)).entities;
    expect(await entities("Weibo")).toEqual([{ kind: "team", id: seedIds.weibo, displayName: "Weibo Gaming", mediaUrl: `/avatars/v2/team/${seedIds.weibo}.svg` }]);
    expect(await entities("LCK")).toEqual([{ kind: "region", id: seedIds.lck, displayName: "LCK", mediaUrl: `/avatars/v2/region/${seedIds.lck}.svg` }]);
    const faker = { kind: "player", id: seedIds.faker, displayName: "Faker", realName: "Lee Sang-hyeok", mediaUrl: "/media/media/faker.png" };
    expect(await entities("Faker")).toEqual([faker]);
    expect(await entities("Lee Sang-hyeok")).toEqual([faker]);
    expect(await entities("Hide on bush")).toEqual([faker]);
    expect(await entities("F")).toEqual(expect.arrayContaining([faker]));
    expect(await entities("%")).toEqual([]);
    expect(await entities("_")).toEqual([]);
    expect(await entities("Xiaohu")).toEqual([{ kind: "player", id: seedIds.xiaohu, displayName: "Xiaohu", mediaUrl: `/avatars/v2/player/${seedIds.xiaohu}.svg` }]);
    expect(await entities("Substitute")).toEqual([{ kind: "player", id: seedIds.substitute, displayName: "Substitute", mediaUrl: `/avatars/v2/player/${seedIds.substitute}.svg` }]);
  });

  it("keeps exact-era presentation URLs consistent between search and comparison", async () => {
    const search = await searchEntities({ query: "skt" }, db);
    const t1EraSearch = search.entities.find((entity) => entity.teamEraId === seedIds.t1Era);
    const sktEraSearch = search.entities.find((entity) => entity.teamEraId === seedIds.sktEra);
    expect(t1EraSearch?.mediaUrl).toBe("/media/media/t1-era.png");
    expect(sktEraSearch?.mediaUrl).toBe(`/avatars/v2/team/${seedIds.t1}.svg`);
    const t1EraComparison = await compareHeadToHead(query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.t1Era }, { kind: "team", id: seedIds.weibo }), db);
    const sktEraComparison = await compareHeadToHead(query({ kind: "team", id: seedIds.t1, teamEraId: seedIds.sktEra }, { kind: "team", id: seedIds.weibo }), db);
    expect(t1EraSearch?.mediaUrl).toBe(t1EraComparison.subjects.left.mediaUrl);
    expect(sktEraSearch?.mediaUrl).toBe(sktEraComparison.subjects.left.mediaUrl);
  });
});
