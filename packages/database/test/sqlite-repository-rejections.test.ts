// 任務 6：repository 層的拒絕案例（R-DATA-14；計畫附錄 A 中 task=6 的各列，對照表見 sqlite-rejection-map.ts）。
// 錯誤訊息沿用 PG 的 regex；PG 只寫裸 `.rejects.toThrow()` 的案例在此斷言 SQLite 的實際訊息。
// 每個拒絕之後比對整個 canonical 內容（含 dataset_versions），確認沒有任何列改變。
// 不需要 PG；每個測試使用獨立的暫存 DB 檔。
import { randomUUID } from "node:crypto";

import { sql, type Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import type { PublishDatasetInput } from "../src/repositories/types.js";
import { legacyTables, sqliteOnlyTables } from "../src/sqlite/legacy-row-map.js";
import { compareHeadToHead } from "../src/sqlite/repositories/comparison.js";
import { getAvatarIdentity } from "../src/sqlite/repositories/presentation.js";
import { beginSyncRun, failSyncRun, publishDataset, recordSourceObject, recordSourceObjectWithId } from "../src/sqlite/repositories/sync.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

describeSqlite("sqlite repository rejections", () => {
  let sandbox: SqliteSandbox;
  let template: string;
  let db: Kysely<SqliteSchema>;

  beforeAll(async () => {
    sandbox = createSqliteSandbox("rejections");
    template = await sandbox.build(seedSqliteComparisonFixture);
  });
  beforeEach(() => {
    db = sandbox.open(sandbox.copy(template));
  });
  afterEach(() => db.destroy());
  afterAll(() => sandbox.dispose());

  /** canonical 21 張表與兩張 reservation 表的全部內容。 */
  async function contents(target: Kysely<SqliteSchema> = db) {
    const output: Record<string, unknown[]> = {};
    for (const table of [...legacyTables, ...sqliteOnlyTables]) output[table] = (await sql`select * from ${sql.table(table)} order by rowid`.execute(target)).rows;
    return output;
  }

  /** 斷言 operation 以指定訊息被拒，且 canonical 內容完全不變。 */
  async function expectRejected(operation: () => Promise<unknown>, message: RegExp | string) {
    const before = await contents();
    await expect(operation()).rejects.toThrow(message);
    expect(await contents()).toEqual(before);
  }

  const begin = (provider = "fixture") => beginSyncRun({ provider, mode: "sync", parserVersion: "test" }, db);

  /** 先開好 run，回傳只做 publishDataset 的 operation（比對內容時 run 已存在）。 */
  async function publishing(provider: string, input: Omit<PublishDatasetInput, "syncRunId">) {
    const run = await begin(provider);
    return () => publishDataset({ ...input, syncRunId: run.id }, db);
  }

  async function sourceObject(key: string, provider = "fixture") {
    return (await recordSourceObjectWithId({ provider, sourceKey: key, sourceUrl: `https://example.test/${key}`, objectKey: `sources/${key}`, checksum: key, parserVersion: "test" }, db)).id;
  }

  const entities = (rows: NonNullable<PublishDatasetInput["dimensions"]>["entities"]) => ({ entities: rows, regions: [], teamEras: [], tournaments: [] });

  // ---- source object、media ----

  it("rejects a source object that reuses a source key with a different checksum", async () => {
    const source = { provider: "fixture", sourceKey: "source-1", sourceUrl: "https://example.test/a", objectKey: "sources/a", checksum: "a", parserVersion: "test" };
    expect(await recordSourceObject(source, db)).toBe("inserted");
    await expectRejected(() => recordSourceObject({ ...source, checksum: "different" }, db), /Immutable source object metadata conflicts/u);
  });

  it("rejects reusing a media object key with a different checksum", async () => {
    const media = { provider: "leaguepedia", sourceUrl: "https://static.example/t1.png", objectKey: "media/leaguepedia/t1", checksum: "sha256:image", contentType: "image/png", byteSize: "3", attribution: "Leaguepedia", entityId: seedIds.t1, license: "fair-use" };
    await (await publishing("leaguepedia", { version: "media-v1", coverage: [], media: [media] }))();
    const conflicting = await publishing("leaguepedia", { version: "media-conflict", coverage: [], media: [{ ...media, checksum: "sha256:different" }] });
    await expectRejected(conflicting, /immutable media object/iu);
  });

  it("rejects a changed rights basis for the same media object and owner", async () => {
    const rightsBasis = { kind: "editorial-use" as const, policy: "leaguepedia-editorial-v1" as const, sourcePageUrl: "https://lol.fandom.com/wiki/File:Old.png", revisionId: 12, fileChecksum: "a".repeat(64), statement: "Source has no explicit license.", reviewedNote: "Exact old era logo reviewed." };
    const item = { provider: "fixture", teamEraId: seedIds.sktEra, sourceUrl: "https://static.wikia.nocookie.net/old.png", objectKey: `media/${rightsBasis.fileChecksum}.png`, checksum: rightsBasis.fileChecksum, contentType: "image/png", byteSize: "3", attribution: "Leaguepedia source", license: null, rightsBasis };
    await (await publishing("fixture", { version: "editorial-media", coverage: [], media: [item] }))();
    const changed = await publishing("fixture", { version: "changed-rights", coverage: [], media: [{ ...item, rightsBasis: { ...rightsBasis, revisionId: 13 } }] });
    await expectRejected(changed, /Immutable media rights/u);
  });

  // ---- 讀取路徑的 fail-closed ----

  it("hides avatar identities that are staged, unknown, of the wrong kind or retired", async () => {
    const staged = await contents();
    expect(await getAvatarIdentity("team", seedIds.t1, db)).toBeNull();
    expect(await contents()).toEqual(staged);
    await (await publishing("fixture", { version: "avatar-identity-visible", coverage: [] }))();
    await expect(getAvatarIdentity("team", seedIds.t1, db)).resolves.toEqual({ kind: "team", id: seedIds.t1, label: "T1" });
    await expect(getAvatarIdentity("team", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", db)).resolves.toBeNull();
    await expect(getAvatarIdentity("region", seedIds.t1, db)).resolves.toBeNull();
    await expect(getAvatarIdentity("team", seedIds.genG, db)).resolves.toEqual({ kind: "team", id: seedIds.genG, label: "Gen.G" });
    const source = await sourceObject("avatar-retirement");
    await (await publishing("fixture", {
      version: "avatar-identity-retired", sourceObjectId: source, coverage: [],
      publicationScopes: [{ provider: "fixture", tournamentSourceKey: "lck", from: "2024-01-01", to: "2025-01-01", status: "complete", unresolvedRows: 0 }],
    }))();
    const retired = await contents();
    await expect(getAvatarIdentity("team", seedIds.genG, db)).resolves.toBeNull();
    expect(await contents()).toEqual(retired);
  });

  // PG 在交易內建立 fixture 再 rollback；SQLite 用本測試獨立的 DB 檔建立同一個不一致的 fact
  it("does not present an era that belongs to a different side team", async () => {
    await (await publishing("fixture", { version: "fixture-publication", coverage: [] }))();
    const id = randomUUID();
    await db.insertInto("series_facts").values({
      id, provider: "fixture", source_key: `mismatched-era-${id}`, tournament_id: seedIds.worlds,
      played_at: "2025-11-02T12:00:00.000000Z", best_of: 5, completed: 1,
      side_a_team_id: seedIds.t1, side_a_region_id: seedIds.lck,
      side_b_team_id: seedIds.weibo, side_b_era_id: seedIds.t1Era, side_b_region_id: seedIds.lpl,
      side_a_score: 3, side_b_score: 1, winner_team_id: seedIds.t1, publication_generation: 0n,
    }).execute();
    const before = await contents();
    const response = await compareHeadToHead(comparison({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }), db);
    expect(response.rows.find((row) => row.id === id)).toMatchObject({ leftName: "T1", rightName: "Weibo Gaming" });
    expect(await contents()).toEqual(before);
  });

  const comparison = (left: { kind: "team"; id: string; teamEraId?: string }, right: { kind: "team"; id: string }) =>
    ({ left, right, eventCategories: [], leagues: [], bestOf: [], tournamentIds: [], limit: 50 });

  it("rejects an invalid comparison cursor", async () => {
    await (await publishing("fixture", { version: "fixture-publication", coverage: [] }))();
    await expectRejected(() => compareHeadToHead({ ...comparison({ kind: "team", id: seedIds.t1 }, { kind: "team", id: seedIds.weibo }), cursor: "not-a-cursor" }, db), "Invalid comparison cursor");
  });

  it("rejects a team era that does not belong to the selected team", async () => {
    await (await publishing("fixture", { version: "fixture-publication", coverage: [] }))();
    await expectRejected(() => compareHeadToHead(comparison({ kind: "team", id: seedIds.weibo, teamEraId: seedIds.t1Era }, { kind: "team", id: seedIds.t1 }), db), "Team era does not belong");
  });

  // ---- 主體身分 ----

  it.each([
    ["Faker", "Hide on bush"],
    ["Hide on bush", "Faker"],
  ] as const)("rejects conflicting player IDs before an initial publication in either order: %s then %s", async (firstPlayerId, secondPlayerId) => {
    const id = randomUUID();
    const firstSourceKey = `${firstPlayerId} Source`;
    const secondSourceKey = `${secondPlayerId} Source`;
    const operation = await publishing("leaguepedia", {
      version: `player-id-initial-conflict-${id}`, coverage: [],
      dimensions: entities([
        { id, provider: "leaguepedia", sourceKeys: [firstSourceKey], kind: "player", canonicalName: "Lee Sang-hyeok", playerId: firstPlayerId, aliases: [] },
        { id, provider: "leaguepedia", sourceKeys: [secondSourceKey], kind: "player", canonicalName: "Lee Sang-hyeok", playerId: secondPlayerId, aliases: [] },
      ]),
    });
    await expectRejected(operation, new RegExp(`${id}.*${firstSourceKey}.*${secondSourceKey}.*${firstPlayerId}.*${secondPlayerId}`, "i"));
  });

  it("rejects conflicting canonical identity fields before initial publication in either order", async () => {
    for (const field of ["kind", "canonicalName"] as const) {
      for (const reverse of [false, true]) {
        const id = randomUUID();
        const first = { id, provider: "leaguepedia", sourceKeys: ["Canonical Source A"], kind: "player" as const, canonicalName: "Lee Sang-hyeok", playerId: null, aliases: [] };
        const conflicting = field === "kind"
          ? { ...first, sourceKeys: ["Canonical Source B"], kind: "team" as const }
          : { ...first, sourceKeys: ["Canonical Source B"], canonicalName: "Sang-hyeok Lee" };
        const rows = reverse ? [conflicting, first] : [first, conflicting];
        const expected = field === "kind" ? rows.map((entity) => entity.kind) : rows.map((entity) => entity.canonicalName);
        const operation = await publishing("leaguepedia", { version: `canonical-${field}-${String(reverse)}-${id}`, coverage: [], dimensions: entities(rows) });
        await expectRejected(operation, new RegExp(`${id}.*${rows[0]!.sourceKeys[0]}.*${rows[1]!.sourceKeys[0]}.*${expected[0]}.*${expected[1]}`, "i"));
      }
    }
  });

  /** 已發布 playerId 為 Faker 的選手。 */
  async function publishedPlayer() {
    const id = randomUUID();
    const player = { id, provider: "leaguepedia", sourceKeys: ["Faker"], kind: "player" as const, canonicalName: `Published Player ${id}`, playerId: "Faker", aliases: ["Faker"] };
    await (await publishing("leaguepedia", { version: `published-player-${id}`, coverage: [], dimensions: entities([player]) }))();
    return player;
  }

  it("rejects an inconsistent player ID batch in preflight without keeping any change", async () => {
    const player = await publishedPlayer();
    const operation = await publishing("leaguepedia", {
      version: "player-id-conflict", coverage: [],
      dimensions: entities([
        { id: randomUUID(), provider: "leaguepedia", sourceKeys: ["Rollback Team"], kind: "team", canonicalName: "Rollback Team", aliases: [] },
        { ...player, sourceKeys: ["Conflicting Faker Page"], playerId: "Faker" },
        { ...player, sourceKeys: ["Conflicting Hide on bush Page"], playerId: "Hide on bush" },
      ]),
    });
    await expectRejected(operation, /player ID.*conflicts/iu);
  });

  it("rejects a team that carries a player ID", async () => {
    const operation = await publishing("leaguepedia", {
      version: "team-player-id-rejected", coverage: [],
      dimensions: entities([{ id: randomUUID(), provider: "leaguepedia", sourceKeys: ["Invalid Team"], kind: "team", canonicalName: "Invalid Team", playerId: "NotAPlayer", aliases: [] }]),
    });
    await expectRejected(operation, "CHECK constraint failed: entities_player_id_owner");
  });

  it("rejects a conflicting player ID against the existing database row without changing state", async () => {
    const player = await publishedPlayer();
    const operation = await publishing("leaguepedia", {
      version: "existing-player-id-conflict", coverage: [],
      dimensions: entities([{ ...player, sourceKeys: ["Incoming Faker Page"], playerId: "Hide on bush" }]),
    });
    await expectRejected(operation, new RegExp(`${player.id}.*Faker.*Incoming Faker Page.*Faker.*Hide on bush`, "i"));
  });

  // PG uuid 不分大小寫；SQLite 經 codec 正規化為小寫，訊息相同且不建立版本
  it("detects a staged conflict when two entity ids differ only in case", async () => {
    const id = randomUUID();
    const operation = await publishing("leaguepedia", {
      version: `case-folded-entity-${id}`, coverage: [],
      dimensions: entities([
        { id, provider: "leaguepedia", sourceKeys: ["Case Fold A"], kind: "player", canonicalName: "Case Fold Alpha", playerId: "Fold", aliases: [] },
        { id: id.toUpperCase(), provider: "leaguepedia", sourceKeys: ["Case Fold B"], kind: "player", canonicalName: "Case Fold Bravo", playerId: "Fold", aliases: [] },
      ]),
    });
    await expectRejected(operation, /canonical name conflicts/iu);
  });

  it("keeps a team canonical name conflict fail-closed", async () => {
    const id = randomUUID();
    const entity = (canonicalName: string) => ({ id, provider: "leaguepedia", sourceKeys: [`Frozen Team ${id}`], kind: "team" as const, canonicalName, aliases: [] });
    await (await publishing("leaguepedia", { version: "team-name-initial", coverage: [], dimensions: entities([entity(`Frozen Team ${id}`)]) }))();
    const operation = await publishing("leaguepedia", { version: "team-name-conflict", coverage: [], dimensions: entities([entity(`Renamed Team ${id}`)]) });
    await expectRejected(operation, new RegExp(`${id}.*canonical name conflicts`, "i"));
  });

  it.each([
    ["published row without a public ID", null, "Tatu"],
    ["incoming entity without a public ID", "Tatu", null],
  ] as const)("keeps a player real-name change fail-closed for a %s", async (_label, publishedPlayerId, incomingPlayerId) => {
    const id = randomUUID();
    const entity = (canonicalName: string, playerId: string | null) => ({ id, provider: "leaguepedia", sourceKeys: [`Legacy Player ${id}`], kind: "player" as const, canonicalName, playerId, aliases: [] });
    await (await publishing("leaguepedia", { version: "legacy-name-initial", coverage: [], dimensions: entities([entity(`Legacy Name ${id}`, publishedPlayerId)]) }))();
    const operation = await publishing("leaguepedia", { version: "legacy-name-conflict", coverage: [], dimensions: entities([entity(`Corrected Legacy Name ${id}`, incomingPlayerId)]) });
    await expectRejected(operation, new RegExp(`${id}.*canonical name conflicts`, "i"));
  });

  // ---- provider 綁定、provenance 與整批 rollback ----

  it("rejects every cross-provider publication surface", async () => {
    const run = await begin();
    const base = { syncRunId: run.id };
    const invalid: PublishDatasetInput[] = [
      { ...base, version: "cross-provider-entity", coverage: [], dimensions: entities([{ id: randomUUID(), provider: "wrong", sourceKeys: ["wrong"], kind: "team", canonicalName: "Wrong", aliases: [] }]) },
      { ...base, version: "cross-provider-region", coverage: [], dimensions: { entities: [], regions: [{ id: randomUUID(), provider: "wrong", sourceKey: "wrong", name: "Wrong" }], teamEras: [], tournaments: [] } },
      { ...base, version: "cross-provider-era", coverage: [], dimensions: { entities: [], regions: [], teamEras: [{ id: randomUUID(), provider: "wrong", sourceKey: "wrong", teamEntityId: seedIds.t1, displayName: "Wrong" }], tournaments: [] } },
      { ...base, version: "cross-provider-tournament", coverage: [], dimensions: { entities: [], regions: [], teamEras: [], tournaments: [{ id: randomUUID(), provider: "wrong", sourceKey: "wrong", name: "Wrong", aliases: [], category: "worlds", seasonYear: 2024 }] } },
      { ...base, version: "cross-provider-media", coverage: [], media: [{ provider: "wrong", sourceUrl: "https://example.test/wrong.png", objectKey: "media/wrong.png", checksum: "wrong", contentType: "image/png", byteSize: "1", attribution: "wrong", entityId: seedIds.t1 }] },
      { ...base, version: "cross-provider-coverage", coverage: [{ provider: "wrong", competition: "Worlds", seasonYear: 2024, status: "partial" }] },
      { ...base, version: "cross-provider-fact", coverage: [], facts: { series: [{ id: randomUUID(), provider: "wrong", sourceKey: "wrong", tournamentId: seedIds.worlds, playedAt: new Date("2024-01-01T00:00:00Z"), bestOf: 1, completed: true, sideATeamId: seedIds.t1, sideBTeamId: seedIds.weibo, sideAScore: 1, sideBScore: 0, winnerTeamId: seedIds.t1 }] } },
      { ...base, version: "cross-provider-scope", coverage: [], publicationScopes: [{ provider: "wrong", tournamentSourceKey: "worlds", from: "2024-01-01", to: "2025-01-01", status: "complete", unresolvedRows: 0 }] },
    ];
    expect(invalid).toHaveLength(8);
    for (const input of invalid) await expectRejected(() => publishDataset(input, db), /provider.*sync run/iu);
  });

  it("rejects mismatched team-era facts before mutating any fact in the batch", async () => {
    const source = await sourceObject("team-era-invariant");
    const validSeriesId = randomUUID();
    const series = (id: string, sideATeamId: string) => ({
      id, provider: "fixture", sourceKey: id, tournamentId: seedIds.worlds, playedAt: new Date("2025-01-01T00:00:00Z"),
      bestOf: 1 as const, completed: true, sideATeamId, sideAEraId: seedIds.t1Era, sideBTeamId: seedIds.weibo,
      sideAScore: 1, sideBScore: 0, winnerTeamId: sideATeamId,
    });
    await expectRejected(await publishing("fixture", {
      version: "mismatched-series-era", sourceObjectId: source, coverage: [],
      facts: { series: [series(validSeriesId, seedIds.t1), series(randomUUID(), seedIds.genG)] },
    }), /team era.*does not belong to team/iu);
    const validGameId = randomUUID();
    const game = (id: string, gameNumber: number, sideBEraId: string | null) => ({
      id, provider: "fixture", sourceKey: id, seriesId: seedIds.t1Series, gameNumber, playedAt: new Date("2025-01-01T00:00:00Z"),
      sideATeamId: seedIds.t1, sideAEraId: seedIds.t1Era, sideBTeamId: seedIds.weibo, sideBEraId, winnerTeamId: seedIds.t1,
    });
    await expectRejected(await publishing("fixture", {
      version: "mismatched-game-era", sourceObjectId: source, coverage: [],
      facts: { games: [game(validGameId, 10, null), game(randomUUID(), 11, seedIds.t1Era)] },
    }), /team era.*does not belong to team/iu);
  });

  const t1Series = {
    id: seedIds.t1Series, provider: "fixture", sourceKey: "t1", tournamentId: seedIds.worlds, playedAt: new Date("2024-11-02T12:00:00Z"), bestOf: 5 as const, completed: true,
    sideATeamId: seedIds.t1, sideAEraId: seedIds.t1Era, sideARegionId: seedIds.lck, sideBTeamId: seedIds.weibo, sideBRegionId: seedIds.lpl, sideAScore: 3, sideBScore: 1, winnerTeamId: seedIds.t1,
  };
  const faker = { gameId: seedIds.t1Game, playerEntityId: seedIds.faker, side: "a" as const, teamEntityId: seedIds.t1 };

  it("rejects a roster publication without a source object", async () => {
    const operation = await publishing("fixture", { version: "no-source-roster", coverage: [], rosterGameIds: [seedIds.t1Game] });
    await expectRejected(operation, "requires sourceObjectId");
  });

  it("rejects game players that are not listed in rosterGameIds", async () => {
    const source = await sourceObject("facts");
    const operation = await publishing("fixture", { version: "unlisted-roster", sourceObjectId: source, coverage: [], rosterGameIds: [], facts: { gamePlayers: [faker] } });
    await expectRejected(operation, "rosterGameIds");
  });

  it("rejects a roster that lists the same player twice in one game", async () => {
    const source = await sourceObject("duplicate-roster");
    // 兩列各自通過隊伍與 side 檢查；完全相同的兩列與只差大小寫的 UUID 也一樣被拒（PG 為 21000）
    const duplicates = [
      [faker, { ...faker, side: "b" as const, teamEntityId: seedIds.weibo }],
      [faker, faker],
      [faker, { ...faker, playerEntityId: seedIds.faker.toUpperCase() }],
    ];
    for (const gamePlayers of duplicates) {
      const operation = await publishing("fixture", { version: `duplicate-roster-${randomUUID()}`, sourceObjectId: source, coverage: [], facts: { gamePlayers } });
      await expectRejected(operation, `Game player roster lists player ${seedIds.faker} more than once in game ${seedIds.t1Game}.`);
    }
  });

  it("rejects a source object from another provider", async () => {
    const source = await sourceObject("wrong", "wrong");
    const operation = await publishing("fixture", { version: "bad-source", sourceObjectId: source, coverage: [], facts: { series: [t1Series] } });
    await expectRejected(operation, "Source object provider must match");
  });

  it("rolls the whole batch back when one game is invalid, keeping the generation and current media", async () => {
    const source = await sourceObject("facts");
    await (await publishing("fixture", { version: "facts-v1", sourceObjectId: source, coverage: [], facts: { series: [t1Series] } }))();
    const currentLogos = () => db.selectFrom("media_assets").select(["object_key", "is_current"]).where("entity_id", "=", seedIds.t1).where("kind", "=", "logo").execute();
    const logosBefore = await currentLogos();
    expect(logosBefore).toEqual([{ object_key: "media/t1.png", is_current: 1 }]);
    // 缺少父 series 的局：批次內較早的 media 切換與 series 更新必須一起回滾
    const operation = await publishing("fixture", {
      version: "facts-never", sourceObjectId: source, coverage: [],
      media: [{ provider: "fixture", sourceUrl: "https://example.test/new-t1.png", objectKey: "media/new-t1.png", checksum: "sha256:new", contentType: "image/png", byteSize: "3", attribution: "fixture", entityId: seedIds.t1 }],
      facts: { series: [t1Series], games: [{ id: "99999999-9999-4999-8999-999999999999", provider: "fixture", sourceKey: "invalid", seriesId: "99999999-9999-4999-8999-999999999998", gameNumber: 1, playedAt: new Date("2025-01-01T00:00:00Z"), sideATeamId: seedIds.t1, sideBTeamId: seedIds.weibo }] },
    });
    await expectRejected(operation, "FOREIGN KEY constraint failed");
    expect(await currentLogos()).toEqual(logosBefore);
    expect((await db.selectFrom("dataset_versions").select(["version", "generation"]).execute())).toEqual([{ version: "facts-v1", generation: 1n }]);
  });

  it("rejects an upstream game identity that conflicts with an existing game", async () => {
    const source = await sourceObject("game-identity-transition");
    await expectRejected(await publishing("fixture", {
      version: "game-identity-conflict", sourceObjectId: source, coverage: [],
      facts: { games: [{ id: randomUUID(), provider: "fixture", sourceKey: "conflicting-native-game", seriesId: seedIds.t1Series, gameNumber: 1, playedAt: new Date("2024-11-02T12:00:00Z"), sideATeamId: seedIds.t1, sideBTeamId: seedIds.weibo, winnerTeamId: seedIds.weibo }] },
    }), "conflicts with existing game");
  });

  it("does not publish a failed run", async () => {
    const run = await begin("failure");
    await failSyncRun({ syncRunId: run.id, error: "invalid source" }, db);
    await expectRejected(() => publishDataset({ syncRunId: run.id, version: "never", coverage: [] }, db), "Only a running sync run may publish a dataset.");
  });
});
