// query-plan.integration.test.ts 的 SQLite 對照（§9.1、§14 FTS5 判準，計畫任務 6）：相同規模與預算，
// 以 EXPLAIN QUERY PLAN 確認比對 fold 欄位並走索引。與正式環境一樣不執行 ANALYZE。
// 不需要 PG；100,000 筆的樣板只建一次，每個測試複製成自己的 DB 檔。
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { CompiledQuery, type Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { fold } from "../src/sqlite/fold.js";
import { buildComparisonQueryPlan, compareHeadToHead } from "../src/sqlite/repositories/comparison.js";
import { buildEntitySearchQuery, searchEntities } from "../src/sqlite/repositories/entities.js";
import { getAvatarIdentity } from "../src/sqlite/repositories/presentation.js";
import { chunks, maxRowsPerStatement } from "../src/sqlite/repositories/shared.js";
import { beginSyncRun, publishDataset } from "../src/sqlite/repositories/sync.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { seedIds } from "./fixtures/seed.js";
import { seedSqliteComparisonFixture } from "./fixtures/sqlite-comparison-seed.js";
import { createSqliteSandbox, type SqliteSandbox } from "./support/sqlite-database.js";
import { describeSqlite } from "./support/sqlite-suite.js";

const ENTITY_FIXTURE_ROWS = 100_000;
const COMPARISON_FIXTURE_SERIES = 5_000;
const SAMPLES = 10;
const SIDE_INDEXES = ["series_facts_side_a_team_lookup", "series_facts_side_b_team_lookup", "series_facts_side_a_region_lookup", "series_facts_side_b_region_lookup"];

const targets = { canonical: randomUUID(), slug: randomUUID(), alias: randomUUID(), playerId: randomUUID() };

async function seedPlanFixture(db: Kysely<SqliteSchema>): Promise<void> {
  await seedSqliteComparisonFixture(db);
  const entity = (id: string, kind: "player" | "team", canonical_name: string, slug: string, player_id: string | null = null) =>
    ({ id, kind, canonical_name, slug, player_id, canonical_name_fold: fold(canonical_name), slug_fold: fold(slug), player_id_fold: player_id === null ? null : fold(player_id) });
  const alias = (entity_id: string, source_key: string, display_name: string) =>
    ({ id: randomUUID(), entity_id, provider: "plan", source_key, display_name, display_name_fold: fold(display_name) });
  const numbered = (index: number) => String(index).padStart(5, "0");

  await withWriteTransaction(db, async (trx) => {
    const noise = Array.from({ length: ENTITY_FIXTURE_ROWS }, (_, index) => entity(randomUUID(), "team", `Plan Noise Entity ${numbered(index)}`, `plan-noise-${index}`));
    const searchTargets = [
      entity(targets.canonical, "team", "Plan Canonical Needle", "canonical-target"),
      entity(targets.slug, "team", "Slug Search Target", "plan-slug-needle"),
      entity(targets.alias, "team", "Alias Search Target", "alias-target"),
      entity(targets.playerId, "player", "Public Identity Target", "public-identity-target", "Plan Handle Needle"),
    ];
    for (const batch of chunks([...noise, ...searchTargets], maxRowsPerStatement)) await trx.insertInto("entities").values(batch).execute();
    const aliases = noise.map((item, index) => alias(item.id, `noise-alias-${index}`, `Plan Noise Alias ${numbered(index)}`));
    aliases.push(alias(targets.alias, "alias-target", "Plan Alias Needle"));
    for (const batch of chunks(aliases, maxRowsPerStatement)) await trx.insertInto("entity_aliases").values(batch).execute();

    const teamA = randomUUID(); const teamB = randomUUID(); const playerA = randomUUID(); const playerB = randomUUID();
    await trx.insertInto("entities").values([
      entity(teamA, "team", "Plan Load Team A", "plan-load-team-a"),
      entity(teamB, "team", "Plan Load Team B", "plan-load-team-b"),
      entity(playerA, "player", "Plan Load Player A", "plan-load-player-a"),
      entity(playerB, "player", "Plan Load Player B", "plan-load-player-b"),
    ]).execute();
    const playedAt = "2024-01-01T00:00:00.000000Z";
    const rows = Array.from({ length: COMPARISON_FIXTURE_SERIES }, (_, index) => ({ seriesId: randomUUID(), gameId: randomUUID(), index }));
    for (const batch of chunks(rows, maxRowsPerStatement)) {
      await trx.insertInto("series_facts").values(batch.map(({ seriesId, index }) => ({
        id: seriesId, provider: "plan", source_key: `noise-series-${index}`, tournament_id: seedIds.worlds, played_at: playedAt, best_of: 1, completed: 1 as const,
        side_a_team_id: teamA, side_b_team_id: teamB, side_a_score: 1, side_b_score: 0, winner_team_id: teamA, publication_generation: 0n,
      }))).execute();
      await trx.insertInto("game_facts").values(batch.map(({ seriesId, gameId, index }) => ({
        id: gameId, provider: "plan", source_key: `noise-game-${index}`, series_id: seriesId, game_number: 1, played_at: playedAt,
        side_a_team_id: teamA, side_b_team_id: teamB, winner_team_id: teamA, publication_generation: 0n,
      }))).execute();
      await trx.insertInto("game_players").values(batch.flatMap(({ gameId }) => [
        { game_id: gameId, player_entity_id: playerA, side: "a" as const, team_entity_id: teamA },
        { game_id: gameId, player_entity_id: playerB, side: "b" as const, team_entity_id: teamB },
      ])).execute();
    }
    await trx.insertInto("game_players").values({ game_id: rows[0]!.gameId, player_entity_id: targets.playerId, side: "a", team_entity_id: teamA }).execute();
    for (const [index, target] of [targets.canonical, targets.slug, targets.alias].entries()) {
      await trx.insertInto("series_facts").values({
        id: randomUUID(), provider: "plan", source_key: `search-target-${index}`, tournament_id: seedIds.worlds, played_at: `2024-02-0${index + 1}T00:00:00.000000Z`,
        best_of: 1, completed: 1, side_a_team_id: target, side_b_team_id: seedIds.weibo, side_a_score: 1, side_b_score: 0, winner_team_id: target, publication_generation: 0n,
      }).execute();
    }
  });
  const run = await beginSyncRun({ provider: "plan", mode: "sync", parserVersion: "test" }, db);
  await publishDataset({ syncRunId: run.id, version: "query-plan-publication", coverage: [] }, db);
}

describeSqlite("sqlite query-plan budgets", () => {
  let sandbox: SqliteSandbox;
  let template: string;
  let db: Kysely<SqliteSchema>;

  beforeAll(async () => {
    sandbox = createSqliteSandbox("query-plan");
    template = await sandbox.build(seedPlanFixture);
  }, 180_000);
  beforeEach(() => {
    db = sandbox.open(sandbox.copy(template), "readonly");
  }, 30_000);
  afterEach(() => db.destroy());
  afterAll(() => sandbox?.dispose(), 30_000);

  const explain = async (compiled: { sql: string; parameters: readonly unknown[] }) =>
    (await db.executeQuery<{ detail: string }>(CompiledQuery.raw(`explain query plan ${compiled.sql}`, [...compiled.parameters]))).rows.map((row) => row.detail);

  /** 暖機一次後量測；回傳毫秒（由小到大）。 */
  async function measure(operation: () => Promise<unknown>): Promise<number[]> {
    await operation();
    const samples: number[] = [];
    for (let index = 0; index < SAMPLES; index += 1) {
      const started = performance.now();
      await operation();
      samples.push(performance.now() - started);
    }
    return samples.sort((left, right) => left - right);
  }
  const summary = (samples: readonly number[]) => ({ medianMs: Number(samples[Math.floor(samples.length / 2)]!.toFixed(1)), maxMs: Number(samples.at(-1)!.toFixed(1)) });

  /** 發布可見性的子查詢逐欄走 series_facts 的 side 索引與 game_players 的 player 索引。 */
  function expectIndexedVisibility(plan: readonly string[]) {
    for (const index of [...SIDE_INDEXES, "game_players_player_game_lookup"]) expect(plan.join("\n")).toContain(index);
    expect(plan.filter((line) => /^SCAN (series|player|game)\b/u.test(line))).toEqual([]);
  }

  it.each([
    ["canonical name", "canonical needle", targets.canonical],
    ["slug", "slug-needle", targets.slug],
    ["alias", "alias needle", targets.alias],
    ["player ID", "handle needle", targets.playerId],
  ])("keeps %s entity search selective and within the CI budget", async (label, term, targetId) => {
    const found = (await searchEntities({ query: term }, db)).entities;
    expect(found.map((entity) => entity.id)).toEqual([targetId]);
    const compiled = buildEntitySearchQuery({ query: term }, db).compile();
    for (const column of ["canonical_name_fold", "slug_fold", "player_id_fold", "display_name_fold"]) expect(compiled.sql).toContain(column);
    const plan = await explain(compiled);
    // 子字串 LIKE 無法用索引定位，entities 與 aliases 的候選掃描是預期行為；外層以主鍵回查
    expect(plan.join("\n")).toMatch(/SEARCH entity USING INDEX sqlite_autoindex_entities_1/u);
    expectIndexedVisibility(plan);
    const samples = await measure(() => searchEntities({ query: term }, db));
    console.info(JSON.stringify({ gate: `sqlite-entity-${label}`, ...summary(samples), plan }));
    expect(samples.at(-1)).toBeLessThan(500);
  }, 60_000);

  it("keeps avatar identity resolution on the entity PK with publication visibility", async () => {
    const queries: CompiledQuery[] = [];
    // 攔下 repository 實際送出的查詢
    const captured = db.withPlugin({
      transformQuery: ({ node, queryId }) => { queries.push(db.getExecutor().compileQuery(node, queryId)); return node; },
      transformResult: async ({ result }) => result,
    });
    await expect(getAvatarIdentity("team", targets.canonical, captured)).resolves.toEqual({ kind: "team", id: targets.canonical, label: "Plan Canonical Needle" });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain("publication_generation");
    expect(queries[0]!.sql).toContain("retired_generation");
    const plan = await explain(queries[0]!);
    expect(plan.join("\n")).toContain("SEARCH entity USING INDEX sqlite_autoindex_entities_1 (id=?)");
    expectIndexedVisibility(plan);
    const samples = await measure(() => getAvatarIdentity("team", targets.canonical, db));
    console.info(JSON.stringify({ gate: "sqlite-avatar-identity", ...summary(samples) }));
    expect(samples.at(-1)).toBeLessThan(250);
  }, 20_000);

  it("keeps the production player comparison joins selective and within CI budgets", async () => {
    const query = { left: { kind: "player" as const, id: seedIds.faker }, right: { kind: "player" as const, id: seedIds.xiaohu }, eventCategories: [], leagues: [], bestOf: [], tournamentIds: [], limit: 50 };
    expect((await compareHeadToHead(query, db)).rows.map((row) => row.id)).toEqual([seedIds.t1Series, seedIds.sktSeries]);
    const statements = buildComparisonQueryPlan(query);
    const timings: Record<string, ReturnType<typeof summary>> = {};
    const plans: Record<string, string[]> = {};
    for (const [name, statement, budget] of [["candidate", statements.candidateSql, 500], ["summary", statements.summarySql, 500], ["direct", statements.directSql, 750]] as const) {
      const plan = await explain(statement.compile(db));
      plans[name] = plan;
      // 由 player 索引起算，fact 表只以索引或主鍵定位，不整表掃描
      expect(plan.join("\n")).toContain("game_players_player_game_lookup");
      expect(plan.filter((line) => /^SCAN (s|g|detail|player|left_player|right_player)\b/u.test(line))).toEqual([]);
      const samples = await measure(() => statement.execute(db));
      timings[name] = summary(samples);
      expect(samples.at(-1), name).toBeLessThan(budget);
    }
    console.info(JSON.stringify({ gate: "sqlite-comparison-player", timings, plans }));
  }, 60_000);
});
