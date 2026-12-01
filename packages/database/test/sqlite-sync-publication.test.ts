// sync-publication.integration.test.ts 的 SQLite 對照（§9.1，計畫附錄 B）：正向行為。
// 拒絕案例在 sqlite-repository-rejections.test.ts；R-DATA-14 的稽核與 no-op 案例在 sqlite-repository-writes.test.ts。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { randomUUID } from "node:crypto";

import type { Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { createSqliteCanonicalRepository } from "../src/sqlite/canonical-repository.js";
import { getDatasetStatus } from "../src/sqlite/repositories/dataset.js";
import {
  beginSyncRun, completeUnchangedSyncRun, createInProcessLock, findAcceptanceDatasetEvidence, findDatasetVersion, publishDataset,
  recordSourceObject, recordSourceObjectWithId, type WithLock,
} from "../src/sqlite/repositories/sync.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite sync publication repository", () => {
  let sandbox: SqliteSandbox;
  let template: string;
  let path: string;
  let db: Kysely<SqliteSchema>;

  beforeAll(async () => {
    sandbox = createSqliteSandbox("publication");
    template = await sandbox.build(seedSqliteComparisonFixture);
  });
  beforeEach(() => {
    path = sandbox.copy(template);
    db = sandbox.open(path);
  });
  afterEach(() => db.destroy());
  afterAll(() => sandbox.dispose());

  const begin = (provider = "fixture", mode: "sync" | "backfill" = "sync") => beginSyncRun({ provider, mode, parserVersion: "test" }, db);
  const source = (key: string, provider = "fixture") => recordSourceObjectWithId({ provider, sourceKey: key, sourceUrl: `https://example.test/${key}`, objectKey: `sources/${key}`, checksum: key, parserVersion: "test" }, db);
  const count = async (table: keyof SqliteSchema) => (await db.selectFrom(table).select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow()).count;
  const entities = (rows: NonNullable<Parameters<typeof publishDataset>[0]["dimensions"]>["entities"]) => ({ entities: rows, regions: [], teamEras: [], tournaments: [] });

  async function publishEntities(version: string, rows: Parameters<typeof entities>[0], provider = "leaguepedia") {
    const run = await begin(provider);
    return publishDataset({ syncRunId: run.id, version, coverage: [], dimensions: entities(rows) }, db);
  }

  it("is idempotent for source objects and publishes append-only dataset versions", async () => {
    expect(await getDatasetStatus(db)).toBeNull();
    const run = await begin();
    const input = { provider: "fixture", sourceKey: "source-1", sourceUrl: "https://example.test/a", objectKey: "sources/a", checksum: "a", parserVersion: "test" };
    expect(await recordSourceObject(input, db)).toBe("inserted");
    expect(await recordSourceObject(input, db)).toBe("existing");
    const first = await publishDataset({ syncRunId: run.id, version: "v1", coverage: [{ provider: "fixture", competition: "all", seasonYear: 2024, earliestDate: "2024-01-01", latestDate: "2024-12-31", status: "complete" }] }, db);
    const secondRun = await begin();
    const second = await publishDataset({ syncRunId: secondRun.id, version: "v2", coverage: [] }, db);
    expect(second.id).not.toBe(first.id);
    expect(BigInt(second.generation)).toBe(BigInt(first.generation) + 1n);
    expect(await count("dataset_versions")).toBe(2);
  });

  it("keeps date text unchanged when deriving dataset coverage bounds", async () => {
    const run = await begin();
    await publishDataset({
      syncRunId: run.id, version: "date-normalization-v1",
      coverage: [
        { provider: "fixture", competition: "Worlds", seasonYear: 2013, earliestDate: "2013-09-15", latestDate: "2013-10-05", status: "complete" },
        { provider: "fixture", competition: "Worlds", seasonYear: 2022, earliestDate: "2022-10-07", latestDate: "2022-11-06", status: "complete" },
        { provider: "fixture", competition: "Worlds", seasonYear: 2025, earliestDate: "2025-10-15", latestDate: "2025-11-09", status: "complete" },
      ],
    }, db);
    expect(await db.selectFrom("coverage_status").select(["earliest_date", "latest_date"]).where("season_year", "=", 2013).executeTakeFirstOrThrow())
      .toEqual({ earliest_date: "2013-09-15", latest_date: "2013-10-05" });
    const status = await getDatasetStatus(db);
    expect(status?.coverage).toEqual({ from: "2013-09-15", to: "2025-11-09" });
    expect(status?.coverageStatus.filter((item) => item.competition === "Worlds").map(({ earliestDate, latestDate }) => ({ earliestDate, latestDate }))).toEqual([
      { earliestDate: "2013-09-15", latestDate: "2013-10-05" },
      { earliestDate: "2022-10-07", latestDate: "2022-11-06" },
      { earliestDate: "2025-10-15", latestDate: "2025-11-09" },
    ]);
  });

  it("re-publishes identical dated dimensions without false conflicts or duplicate identities", async () => {
    const teamId = randomUUID(); const regionId = randomUUID(); const eraId = randomUUID(); const tournamentId = randomUUID();
    const dimensions = {
      entities: [{ id: teamId, provider: "leaguepedia", sourceKeys: ["Dated Team"], kind: "team" as const, canonicalName: "Dated Team", aliases: [] }],
      regions: [{ id: regionId, provider: "leaguepedia", sourceKey: "Dated Region", name: "Dated Region" }],
      teamEras: [{ id: eraId, provider: "leaguepedia", sourceKey: "Dated Team", teamEntityId: teamId, displayName: "Dated Team", regionId, validFrom: "2013-02-01", validTo: "2019-12-07" }],
      tournaments: [{ id: tournamentId, provider: "leaguepedia", sourceKey: "Dated Worlds", name: "Dated Worlds", aliases: [], category: "worlds" as const, seasonYear: 2013, validFrom: "2013-09-15", validTo: "2013-10-05" }],
    };
    const first = await begin("leaguepedia");
    await publishDataset({ syncRunId: first.id, version: "dated-dimensions-v1", coverage: [], dimensions }, db);
    const region = () => db.selectFrom("team_region_history").select(["valid_from", "valid_to"]).where("provider", "=", "leaguepedia").where("source_key", "=", "Dated Team").execute();
    expect(await db.selectFrom("team_eras").select(["valid_from", "valid_to"]).where("id", "=", eraId).execute()).toEqual([{ valid_from: "2013-02-01", valid_to: "2019-12-07" }]);
    expect(await region()).toEqual([{ valid_from: "2013-02-01", valid_to: "2019-12-07" }]);
    expect(await db.selectFrom("tournaments").select(["start_date", "end_date"]).where("id", "=", tournamentId).execute()).toEqual([{ start_date: "2013-09-15", end_date: "2013-10-05" }]);
    const second = await begin("leaguepedia");
    await expect(publishDataset({ syncRunId: second.id, version: "dated-dimensions-v2", coverage: [], dimensions }, db)).resolves.toBeDefined();
    expect(await db.selectFrom("team_eras").select("id").where("id", "=", eraId).execute()).toHaveLength(1);
    expect(await region()).toHaveLength(1);
    expect(await db.selectFrom("tournaments").select("id").where("id", "=", tournamentId).execute()).toHaveLength(1);
  });

  it("keeps distinct same-name players queryable across publication batches", async () => {
    const ids = [randomUUID(), randomUUID()];
    const entity = (index: number) => ({ id: ids[index]!, provider: "fixture", sourceKeys: [`Same-name player ${index}`], kind: "player" as const, canonicalName: "Kim Dong-hyeon", playerId: index === 0 ? "Chasy" : "Loopy", aliases: [] });
    for (const [index, rows] of [[entity(0)], [entity(0), entity(1)], [entity(1), entity(0)]].entries()) {
      await publishEntities(`same-name-${index}`, rows, "fixture");
    }
    const rows = await db.selectFrom("entities").select(["id", "slug", "player_id"]).where("id", "in", ids).execute();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === ids[0])?.slug).toBe("kim-dong-hyeon");
    expect(rows.find((row) => row.id === ids[1])?.slug).toBe(`kim-dong-hyeon-${ids[1]}`);
    expect(new Set(rows.map((row) => row.player_id))).toEqual(new Set(["Chasy", "Loopy"]));
  });

  it("returns retained source identity and completes unchanged runs without publishing", async () => {
    const first = await source("unchanged");
    expect(await source("unchanged")).toEqual({ id: first.id, status: "existing" });
    const publishedRun = await begin();
    await publishDataset({ syncRunId: publishedRun.id, version: "unchanged-v1", coverage: [] }, db);
    const version = await findDatasetVersion("unchanged-v1", db);
    const run = await begin();
    await completeUnchangedSyncRun({ syncRunId: run.id, version: "unchanged-v1" }, db);
    expect(await findDatasetVersion("unchanged-v1", db)).toEqual(version);
    expect(await count("dataset_versions")).toBe(1);
    expect(await db.selectFrom("sync_runs").select(["status", "reused_dataset_version_id"]).where("id", "=", run.id).executeTakeFirstOrThrow())
      .toEqual({ status: "succeeded", reused_dataset_version_id: version!.id });
  });

  it("reuses a retained content-addressed object under a retry source key", async () => {
    const retained = {
      provider: "leaguepedia", sourceKey: "failed:sha256:retry-object", sourceUrl: "https://lol.example/cargo",
      objectKey: "sources/leaguepedia/retry-object", checksum: "retry-object", contentType: "application/json", byteSize: "42", parserVersion: "test",
    };
    const first = await recordSourceObjectWithId(retained, db);
    const retry = await recordSourceObjectWithId({ ...retained, sourceKey: "leaguepedia:retry-batch", sourceUrl: "https://lol.example/api.php" }, db);
    expect(first.status).toBe("inserted");
    expect(retry).toEqual({ id: first.id, status: "existing" });
    expect(await db.selectFrom("source_objects").select("id").where("object_key", "=", retained.objectKey).execute()).toHaveLength(1);
  });

  it("publishes dimensions, media and coverage in the canonical transaction", async () => {
    const teamId = randomUUID(); const regionId = randomUUID(); const eraId = randomUUID(); const tournamentId = randomUUID();
    const dimensionSource = await source("dimension", "leaguepedia");
    const run = await begin("leaguepedia");
    const logo = { provider: "leaguepedia", sourceUrl: "https://static.example/t1.png", objectKey: "media/leaguepedia/t1", checksum: "sha256:image", contentType: "image/png", byteSize: "3", attribution: "Leaguepedia", license: "fair-use" };
    const overrideApplications = [{ overrideFile: "data/overrides/identities.yaml", checksum: "sha256:override" }];
    await publishDataset({
      syncRunId: run.id, version: "dimension-v1", sourceObjectId: dimensionSource.id, coverage: [{ provider: "leaguepedia", competition: "Worlds", seasonYear: 2024, status: "complete" }],
      dimensions: {
        entities: [{ id: teamId, provider: "leaguepedia", sourceKeys: ["Dimension T1"], kind: "team", canonicalName: "Dimension Team", aliases: ["SKT"] }],
        regions: [{ id: regionId, provider: "leaguepedia", sourceKey: "Dimension Region", name: "Dimension Region" }],
        teamEras: [{ id: eraId, provider: "leaguepedia", sourceKey: "Dimension T1", teamEntityId: teamId, displayName: "T1", regionId, validFrom: "2019-12-08", validTo: null }],
        tournaments: [{ id: tournamentId, provider: "leaguepedia", sourceKey: "Worlds 2024", name: "Worlds 2024", aliases: [], category: "worlds", seasonYear: 2024, validFrom: "2024-09-01", validTo: "2024-11-02" }],
      },
      media: [{ ...logo, entityId: teamId }, { ...logo, entityId: regionId }],
      overrideApplications,
    }, db);
    expect(await db.selectFrom("entities").select("canonical_name").where("id", "=", teamId).executeTakeFirstOrThrow()).toEqual({ canonical_name: "Dimension Team" });
    expect(await db.selectFrom("media_assets as owner").innerJoin("media_objects as object", "object.object_key", "owner.object_key")
      .select(["owner.object_key", "owner.provider", "object.byte_size", "owner.is_current"]).where("owner.entity_id", "=", teamId).executeTakeFirstOrThrow())
      .toEqual({ object_key: logo.objectKey, provider: "leaguepedia", byte_size: 3, is_current: 1 });
    expect(await db.selectFrom("media_objects").select("checksum").where("object_key", "=", logo.objectKey).execute()).toEqual([{ checksum: "sha256:image" }]);
    expect(await db.selectFrom("media_assets").select("id").where("object_key", "=", logo.objectKey).execute()).toHaveLength(2);
    expect(await db.selectFrom("coverage_status").select("status").where("provider", "=", "leaguepedia").where("competition", "=", "Worlds").execute()).toEqual([{ status: "complete" }]);
    const application = await db.selectFrom("override_applications").select(["id", "checksum"]).where("override_file", "=", "data/overrides/identities.yaml").executeTakeFirstOrThrow();
    expect(application.checksum).toBe("sha256:override");
    const linkedRuns = async () => (await db.selectFrom("override_application_runs").select("sync_run_id").where("override_application_id", "=", application.id).execute()).map((row) => row.sync_run_id);
    expect(await linkedRuns()).toEqual([run.id]);
    const secondRun = await begin("leaguepedia");
    await publishDataset({ syncRunId: secondRun.id, version: "dimension-v2", coverage: [], overrideApplications }, db);
    expect((await linkedRuns()).sort()).toEqual([run.id, secondRun.id].sort());
    const unchangedRun = await begin("leaguepedia");
    await completeUnchangedSyncRun({ syncRunId: unchangedRun.id, version: "dimension-v2" }, db);
    expect(await linkedRuns()).toHaveLength(2);
    const reused = await db.selectFrom("dataset_versions").select("id").where("version", "=", "dimension-v2").executeTakeFirstOrThrow();
    expect(await db.selectFrom("sync_runs").select("reused_dataset_version_id").where("id", "=", unchangedRun.id).executeTakeFirstOrThrow()).toEqual({ reused_dataset_version_id: reused.id });
  });

  it.each([
    ["null then value", [null, "Faker"], "Faker"],
    ["value then null", ["Faker", null], "Faker"],
    ["same then same", ["Faker", "Faker"], "Faker"],
  ] as const)("publishes duplicate canonical player rows order-independently: %s", async (label, playerIds, expectedPlayerId) => {
    const id = randomUUID();
    const canonicalName = `Order Player ${id}`;
    const sourceKeys = [`Faker Order 0 ${id}`, `Faker Order 1 ${id}`] as const;
    await publishEntities(`player-id-order-${label.replaceAll(" ", "-")}`, playerIds.map((playerId, index) => ({
      id, provider: "leaguepedia", sourceKeys: [sourceKeys[index]!], kind: "player" as const, canonicalName, playerId, aliases: [],
    })));
    expect(await db.selectFrom("entities").select(["canonical_name", "player_id"]).where("id", "=", id).execute())
      .toEqual([{ canonical_name: canonicalName, player_id: expectedPlayerId }]);
    expect(new Set((await db.selectFrom("entity_aliases").select("display_name").where("entity_id", "=", id).execute()).map((alias) => alias.display_name)))
      .toEqual(new Set([...sourceKeys, canonicalName]));
  });

  it("populates a missing player ID and accepts a consistent replay under new source keys", async () => {
    const id = randomUUID();
    const canonicalName = `Task Two Player ${id}`;
    const player = { id, provider: "leaguepedia", sourceKeys: ["Task Two Faker"], kind: "player" as const, canonicalName, aliases: [] };
    const stored = () => db.selectFrom("entities").select(["canonical_name", "player_id"]).where("id", "=", id).executeTakeFirstOrThrow();
    await publishEntities("player-id-null", [player]);
    expect(await stored()).toEqual({ canonical_name: canonicalName, player_id: null });
    await publishEntities("player-id-populated", [{ ...player, playerId: "Faker" }]);
    expect(await stored()).toEqual({ canonical_name: canonicalName, player_id: "Faker" });
    await publishEntities("player-id-replay", [
      { ...player, sourceKeys: ["Faker (Player)"], playerId: "Faker" },
      { ...player, sourceKeys: ["Faker Alternate Page"], playerId: "Faker" },
    ]);
    expect(await db.selectFrom("entities").select("id").where("id", "=", id).execute()).toHaveLength(1);
    expect(await db.selectFrom("entity_aliases").select("display_name").where("entity_id", "=", id).execute())
      .toEqual(expect.arrayContaining([{ display_name: "Faker (Player)" }, { display_name: "Faker Alternate Page" }]));
  });

  it("adopts a corrected upstream player real name without moving the published slug or route ID", async () => {
    const id = randomUUID();
    const sourceKey = `Tatu (Pedro Seixas) ${id}`;
    const entity = (canonicalName: string) => ({ id, provider: "leaguepedia", sourceKeys: [sourceKey], kind: "player" as const, canonicalName, playerId: "Tatu", aliases: [] });
    const stored = () => db.selectFrom("entities").select(["canonical_name", "slug", "player_id"]).where("id", "=", id).executeTakeFirstOrThrow();
    const routeId = () => db.selectFrom("entity_public_ids").select("public_id").where("entity_id", "=", id).executeTakeFirstOrThrow();
    await publishEntities("real-name-initial", [entity(`Pedro Seixas ${id}`)]);
    expect(await stored()).toEqual({ canonical_name: `Pedro Seixas ${id}`, slug: `pedro-seixas-${id}`, player_id: "Tatu" });
    const published = await routeId();
    await publishEntities("real-name-corrected", [entity(`Pedro Seixas Brito ${id}`)]);
    // 真名跟隨上游；competitive ID、已發布的 slug 與 route ID 不動
    expect(await stored()).toEqual({ canonical_name: `Pedro Seixas Brito ${id}`, slug: `pedro-seixas-${id}`, player_id: "Tatu" });
    expect(await routeId()).toEqual(published);
    // 被取代的真名仍經 append-only 的 alias 可搜尋
    expect((await db.selectFrom("entity_aliases").select("display_name").where("entity_id", "=", id).execute()).map((row) => row.display_name).sort())
      .toEqual([sourceKey, `Pedro Seixas ${id}`, `Pedro Seixas Brito ${id}`].sort());
  });

  it("adopts a corrected real name that cannot be romanized into a slug", async () => {
    const id = randomUUID();
    const entity = (canonicalName: string) => ({ id, provider: "leaguepedia", sourceKeys: [`Unromanizable ${id}`], kind: "player" as const, canonicalName, playerId: "Tatu", aliases: [] });
    await publishEntities("cjk-name-initial", [entity(`Romanized Name ${id}`)]);
    await publishEntities("cjk-name-corrected", [entity("이상혁")]);
    expect(await db.selectFrom("entities").select(["canonical_name", "canonical_name_fold", "slug"]).where("id", "=", id).executeTakeFirstOrThrow())
      .toEqual({ canonical_name: "이상혁", canonical_name_fold: "이상혁", slug: `romanized-name-${id}` });
  });

  it("retires only complete exact scopes, preserves other years, and restores reappearing facts", async () => {
    const retirement = await source("retirement");
    const scope = { provider: "fixture", tournamentSourceKey: "worlds", from: "2024-01-01", to: "2025-01-01", status: "partial" as const, unresolvedRows: 1 };
    const complete = { ...scope, status: "complete" as const, unresolvedRows: 0 };
    const publish = async (version: string, extra: Omit<Parameters<typeof publishDataset>[0], "syncRunId" | "version" | "coverage" | "sourceObjectId">) => {
      const run = await begin();
      return publishDataset({ syncRunId: run.id, version, sourceObjectId: retirement.id, coverage: [], ...extra }, db);
    };
    const retired = async (table: "series_facts" | "game_facts", id: string) => (await db.selectFrom(table).select("retired_generation").where("id", "=", id).executeTakeFirstOrThrow()).retired_generation;
    await publish("retirement-partial", { publicationScopes: [scope] });
    expect(await retired("series_facts", seedIds.t1Series)).toBeNull();
    const published = await publish("retirement-complete", { publicationScopes: [complete] });
    expect(await retired("series_facts", seedIds.t1Series)).toBe(BigInt(published.generation));
    expect(await retired("game_facts", seedIds.t1Game)).toBe(BigInt(published.generation));
    expect(await retired("series_facts", seedIds.sktSeries)).toBeNull();
    expect(await retired("series_facts", seedIds.changedSeries)).toBeNull();
    const original = await db.selectFrom("series_facts").selectAll().where("id", "=", seedIds.t1Series).executeTakeFirstOrThrow();
    await publish("retirement-reappear", { publicationScopes: [complete], facts: { series: [{
      id: original.id, provider: original.provider, sourceKey: original.source_key, tournamentId: original.tournament_id, playedAt: new Date(original.played_at),
      bestOf: original.best_of as 5, completed: original.completed === 1, sideATeamId: original.side_a_team_id, sideAEraId: original.side_a_era_id,
      sideARegionId: original.side_a_region_id, sideBTeamId: original.side_b_team_id, sideBEraId: original.side_b_era_id, sideBRegionId: original.side_b_region_id,
      sideAScore: original.side_a_score, sideBScore: original.side_b_score, winnerTeamId: original.winner_team_id,
    }] } });
    expect(await retired("series_facts", seedIds.t1Series)).toBeNull();
  });

  const side = { sideATeamId: seedIds.t1, sideAEraId: seedIds.t1Era, sideARegionId: seedIds.lck, sideBTeamId: seedIds.weibo, sideBRegionId: seedIds.lpl, winnerTeamId: seedIds.t1 };

  it("upserts canonical facts idempotently and clears a corrected roster", async () => {
    const facts = await source("facts");
    const series = { id: seedIds.t1Series, provider: "fixture", sourceKey: "t1", tournamentId: seedIds.worlds, playedAt: new Date("2024-11-02T12:00:00Z"), bestOf: 5 as const, completed: true, sideAScore: 3, sideBScore: 1, ...side };
    const game = { id: seedIds.t1Game, provider: "fixture", sourceKey: "t1-1", seriesId: seedIds.t1Series, gameNumber: 1, playedAt: new Date("2024-11-02T12:00:00Z"), ...side };
    const players = [
      { gameId: seedIds.t1Game, playerEntityId: seedIds.faker, side: "a" as const, teamEntityId: seedIds.t1 },
      { gameId: seedIds.t1Game, playerEntityId: seedIds.xiaohu, side: "b" as const, teamEntityId: seedIds.weibo },
    ];
    const counts = async () => [await count("series_facts"), await count("game_facts"), await count("game_players")];
    const publish = async (version: string, extra: Omit<Parameters<typeof publishDataset>[0], "syncRunId" | "version" | "coverage" | "sourceObjectId">) => {
      const run = await begin();
      return publishDataset({ syncRunId: run.id, version, sourceObjectId: facts.id, coverage: [], ...extra }, db);
    };
    const first = await publish("facts-v1", { facts: { series: [series], games: [game], gamePlayers: players } });
    expect(first.generation).toMatch(/^\d+$/u);
    const afterFirst = await counts();
    await publish("facts-v2", { facts: { series: [series], games: [game], gamePlayers: players } });
    expect(await counts()).toEqual(afterFirst);
    await publish("facts-v3", { facts: { series: [series], games: [game], gamePlayers: [] }, rosterGameIds: [seedIds.t1Game] });
    expect(await db.selectFrom("game_players").select("player_entity_id").where("game_id", "=", seedIds.t1Game).execute()).toEqual([]);
  });

  it("reuses an existing game identity when an upstream source key replaces a reviewed row", async () => {
    const transition = await source("game-identity-transition");
    const run = await begin();
    const replacementId = randomUUID();
    await publishDataset({
      syncRunId: run.id, version: "game-identity-transition-v1", sourceObjectId: transition.id, coverage: [], facts: {
        games: [{ id: replacementId, provider: "fixture", sourceKey: "native-game-1", seriesId: seedIds.t1Series, gameNumber: 1, playedAt: new Date("2024-11-02T12:00:00Z"), ...side }],
        gamePlayers: [{ gameId: replacementId, playerEntityId: seedIds.faker, side: "a", teamEntityId: seedIds.t1 }],
      },
    }, db);
    expect(await db.selectFrom("game_facts").select(["id", "source_key"]).where("series_id", "=", seedIds.t1Series).where("game_number", "=", 1).executeTakeFirstOrThrow())
      .toEqual({ id: seedIds.t1Game, source_key: "native-game-1" });
    expect(await db.selectFrom("game_facts").select("id").where("id", "=", replacementId).execute()).toEqual([]);
    expect(await db.selectFrom("game_players").select(["game_id", "player_entity_id"]).where("game_id", "=", seedIds.t1Game).execute())
      .toEqual([{ game_id: seedIds.t1Game, player_entity_id: seedIds.faker }]);
  });

  // PG 的 withSyncAdvisoryLock 以注入的行程內鎖取代（§5.3、附錄 A S20）
  it("excludes concurrent provider work through the injected in-process lock", async () => {
    const lock = createInProcessLock();
    const keys: string[] = [];
    const withLock: WithLock = (key, operation) => { keys.push(key); return lock(key, operation); };
    const holder = createSqliteCanonicalRepository({ path, mode: "writer", withLock });
    const contender = createSqliteCanonicalRepository({ path, mode: "writer", withLock });
    try {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      // 持有鎖期間 operation 內可以照常寫入
      const first = holder.withLock("fixture-lock", async () => {
        await holder.beginSyncRun({ provider: "fixture", mode: "sync", parserVersion: "held" });
        await held;
      });
      let ran = false;
      expect(await contender.withLock("fixture-lock", async () => { ran = true; })).toBe("locked");
      expect(ran).toBe(false);
      release();
      expect(await first).toBe("ran");
      expect(await contender.withLock("fixture-lock", async () => { ran = true; })).toBe("ran");
      expect(ran).toBe(true);
      expect(keys).toEqual(["fixture-lock", "fixture-lock", "fixture-lock"]);
    } finally {
      await holder.close();
      await contender.close();
    }
    expect(await db.selectFrom("sync_runs").select("parser_version").execute()).toEqual([{ parser_version: "held" }]);
  });

  it("records durable provenance audits for newly inserted canonical facts", async () => {
    const seriesId = randomUUID();
    const gameId = randomUUID();
    const fresh = await source("fresh");
    const run = await begin();
    const sides = { sideATeamId: seedIds.t1, sideBTeamId: seedIds.weibo, winnerTeamId: seedIds.t1 };
    await publishDataset({
      syncRunId: run.id, version: "fresh-audit", sourceObjectId: fresh.id, coverage: [], facts: {
        series: [{ id: seriesId, provider: "fixture", sourceKey: "fresh-series", tournamentId: seedIds.worlds, playedAt: new Date("2025-01-01T00:00:00Z"), bestOf: 1, completed: true, sideAScore: 1, sideBScore: 0, ...sides }],
        games: [{ id: gameId, provider: "fixture", sourceKey: "fresh-game", seriesId, gameNumber: 1, playedAt: new Date("2025-01-01T00:00:00Z"), ...sides }],
        gamePlayers: [{ gameId, playerEntityId: seedIds.faker, side: "a", teamEntityId: seedIds.t1 }],
      },
      rosterGameIds: [gameId],
    }, db);
    const audit = await db.selectFrom("fact_mutation_audits").select(["fact_table", "fact_id", "source_object_id", "old_payload", "new_payload"])
      .where("fact_table", "=", "series_facts").where("fact_id", "=", seriesId).executeTakeFirstOrThrow();
    expect(audit).toMatchObject({ fact_table: "series_facts", fact_id: seriesId, source_object_id: fresh.id, old_payload: "{}" });
    expect(JSON.parse(audit.new_payload)).toMatchObject({ id: seriesId, source_key: "fresh-series" });
    const acceptance = await findAcceptanceDatasetEvidence("fresh-audit", [seriesId], db);
    expect(acceptance.dataset).toMatchObject({ generation: expect.any(String), publishedAt: expect.stringMatching(/Z$/u) });
    expect(acceptance.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "series", id: seriesId, sourceObjectId: fresh.id }),
      expect.objectContaining({ kind: "game", id: gameId, seriesId, sourceObjectId: fresh.id }),
    ]));
    expect(acceptance.facts.every((fact) => fact.publicationGeneration === acceptance.dataset?.generation)).toBe(true);
  });

  it("returns explicit empty acceptance evidence for an unknown dataset", async () => {
    await expect(findAcceptanceDatasetEvidence("missing-acceptance-dataset", [randomUUID()], db)).resolves.toEqual({ dataset: null, facts: [], coverage: [] });
  });

  it("returns acceptance coverage only from the requested dataset version", async () => {
    const adjacent = await begin("leaguepedia");
    await publishDataset({ syncRunId: adjacent.id, version: "acceptance-coverage-adjacent", coverage: [{ provider: "leaguepedia", competition: "Worlds", seasonYear: 2024, earliestDate: "2024-10-03", latestDate: "2024-11-02", status: "partial" }] }, db);
    const run = await begin("leaguepedia");
    await publishDataset({ syncRunId: run.id, version: "acceptance-coverage-v1", coverage: [{ provider: "leaguepedia", competition: "Worlds", seasonYear: 2025, earliestDate: "2025-10-15", latestDate: "2025-11-09", status: "complete" }] }, db);
    expect((await findAcceptanceDatasetEvidence("acceptance-coverage-v1", [], db)).coverage).toEqual([
      { provider: "leaguepedia", competition: "Worlds", seasonYear: 2025, earliestDate: "2025-10-15", latestDate: "2025-11-09", status: "complete" },
    ]);
  });
});
