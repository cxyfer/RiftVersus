// 任務 4b：DB 層拒絕測試（R-DATA-11、R-DATA-12、R-DATA-14、R-DATA-16）。不需要 PG；前置資料以 sqlite-seed.ts 直接 INSERT。
// 與 PG integration suite 的逐案對照見 sqlite-rejection-map.ts。依 §0.2 第 5 點直接匯入模組。
// 每個拒絕都斷言 CHECK 約束名、唯一鍵欄位或 RAISE 訊息，且目標表與 dataset_versions 不變（計畫 §0.3）。
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql, type Insertable, type Kysely } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";

import { authorizeFactMutation } from "../src/sqlite/authorize.js";
import { createSqliteDb } from "../src/sqlite/db.js";
import { fold } from "../src/sqlite/fold.js";
import { migrateSqliteToLatest } from "../src/sqlite/migrator.js";
import { authorizationMessages, entityKindMessage, entityKindReferences, immutableTableMessages, type EntityKind } from "../src/sqlite/triggers.js";
import type { SqliteSchema } from "../src/sqlite/types.js";
import { withWriteTransaction } from "../src/sqlite/write-transaction.js";
import { publicationIds, seedIds, seedSqliteFacts, seedSqlitePublication } from "./fixtures/sqlite-seed.js";
import { describeSqlite } from "./support/sqlite-suite.js";

type Row = Record<string, string | number | bigint | null>;
type ImmutableTable = keyof typeof immutableTableMessages;

const time = "2026-01-01T00:00:00.000000Z";
const checkFailed = (name: string) => `CHECK constraint failed: ${name}`;
const appendOnly = (table: ImmutableTable) => immutableTableMessages[table];
const kindRejected = (table: string, column: string, expected: EntityKind, actual: EntityKind) => `${entityKindMessage(table, column, expected)}${actual}`;

const newEntity = (kind: EntityKind, overrides: Partial<Insertable<SqliteSchema["entities"]>> = {}) => {
  const slug = `case-${randomUUID()}`;
  const canonical_name = overrides.canonical_name ?? "Case";
  return { id: randomUUID(), kind, canonical_name, slug, canonical_name_fold: fold(canonical_name), slug_fold: slug, ...overrides };
};

/** 合法的未完賽 BO3；各案例只覆寫要違反的欄位。 */
const newSeries = (overrides: Partial<Insertable<SqliteSchema["series_facts"]>> = {}): Insertable<SqliteSchema["series_facts"]> => ({
  id: randomUUID(), provider: "fixture", source_key: `series-${randomUUID()}`, tournament_id: seedIds.lckTournament, played_at: time, best_of: 3, completed: 0,
  side_a_team_id: seedIds.t1, side_a_era_id: null, side_a_region_id: null, side_b_team_id: seedIds.weibo, side_b_era_id: null, side_b_region_id: null,
  side_a_score: null, side_b_score: null, winner_team_id: null, publication_generation: 1n, ...overrides,
});
const completed = (best_of: 1 | 2 | 3 | 5, side_a_score: number, side_b_score: number) =>
  newSeries({ best_of, completed: 1, side_a_score, side_b_score, winner_team_id: seedIds.t1 });

const newGame = (overrides: Partial<Insertable<SqliteSchema["game_facts"]>> = {}): Insertable<SqliteSchema["game_facts"]> => ({
  id: randomUUID(), provider: "fixture", source_key: `game-${randomUUID()}`, series_id: seedIds.incompleteSeries, game_number: 1, played_at: time,
  side_a_team_id: seedIds.t1, side_a_era_id: null, side_a_region_id: null, side_b_team_id: seedIds.weibo, side_b_era_id: null, side_b_region_id: null,
  winner_team_id: null, publication_generation: 1n, ...overrides,
});

// ---- 10 張不可變表：每張一列既有資料、一列全部鍵都不衝突的合法新列，以及每個唯一鍵 ----

interface ImmutableCase {
  /** 本身合法且與既有列沒有任何鍵衝突 */
  fresh: Row;
  /** 表上每一組 PRIMARY KEY／UNIQUE 欄位 */
  keys: ReadonlyArray<readonly string[]>;
  /** UPDATE 與 DO UPDATE 改寫的欄位 */
  column: string;
}

const immutableCases: Record<ImmutableTable, ImmutableCase> = {
  source_objects: {
    fresh: { id: "aaaaaaaa-0000-4000-8000-000000000001", provider: "fixture", source_key: "fresh", source_url: "https://example.test/fresh", object_key: "sources/fresh", checksum: "fresh", retrieved_at: time, parser_version: "2" },
    keys: [["id"], ["object_key"], ["provider", "source_key"]], column: "checksum",
  },
  override_applications: {
    fresh: { id: "aaaaaaaa-0000-4000-8000-000000000002", override_file: "fresh.json", checksum: "fresh", applied_at: time },
    keys: [["id"], ["override_file", "checksum"]], column: "applied_at",
  },
  override_application_runs: {
    fresh: { override_application_id: seedIds.overrideApplication, sync_run_id: publicationIds.run },
    keys: [["override_application_id", "sync_run_id"]], column: "sync_run_id",
  },
  fact_mutation_audits: {
    fresh: { audit_id: 2, fact_table: "game_facts", fact_id: seedIds.t1Game, source_object_id: seedIds.sourceObjectTwo, override_application_id: null, changed_at: time, old_payload: "{}", new_payload: "{}" },
    keys: [["audit_id"]], column: "new_payload",
  },
  media_objects: {
    fresh: { object_key: "media/fresh.png", checksum: "sha256:fresh", content_type: "image/webp", byte_size: 43 },
    keys: [["object_key"]], column: "checksum",
  },
  dataset_versions: {
    fresh: { id: "aaaaaaaa-0000-4000-8000-000000000003", version: "fresh-v2", published_at: time, sync_run_id: publicationIds.run, generation: 2n },
    keys: [["id"], ["generation"], ["version"]], column: "published_at",
  },
  entity_public_ids: {
    fresh: { entity_id: seedIds.genG, kind: "team", public_id: "geng" },
    keys: [["kind", "public_id"], ["entity_id"]], column: "public_id",
  },
  team_era_public_ids: {
    fresh: { team_era_id: seedIds.sktEra, entity_id: seedIds.t1, public_id: "skt" },
    keys: [["entity_id", "public_id"], ["team_era_id"]], column: "public_id",
  },
  entity_public_id_reservations: {
    fresh: { kind: "player", public_id: "fresh", entity_id: "aaaaaaaa-0000-4000-8000-000000000005", reserved_at: time, source: "restore" },
    keys: [["kind", "public_id"], ["entity_id"]], column: "source",
  },
  team_era_public_id_reservations: {
    fresh: { team_era_id: "aaaaaaaa-0000-4000-8000-000000000006", entity_id: seedIds.weibo, public_id: "fresh", reserved_at: time, source: "restore" },
    keys: [["entity_id", "public_id"], ["team_era_id"]], column: "source",
  },
};
const immutableTables = Object.keys(immutableCases) as ImmutableTable[];

const insertInto = (verb: string, table: string, row: Row) =>
  sql`${sql.raw(verb)} into ${sql.table(table)} (${sql.join(Object.keys(row).map((name) => sql.ref(name)))}) values (${sql.join(Object.values(row))})`;
const columns = (names: readonly string[]) => sql.join(names.map((name) => sql.ref(name)));

// ---- R-DATA-12 的欄位（刻意不由實作推得） ----

const kindColumns = [
  ["team_eras", "team_entity_id", "team"],
  ["series_facts", "side_a_team_id", "team"], ["series_facts", "side_b_team_id", "team"], ["series_facts", "winner_team_id", "team"],
  ["series_facts", "side_a_region_id", "region"], ["series_facts", "side_b_region_id", "region"],
  ["game_facts", "side_a_team_id", "team"], ["game_facts", "side_b_team_id", "team"], ["game_facts", "winner_team_id", "team"],
  ["game_facts", "side_a_region_id", "region"], ["game_facts", "side_b_region_id", "region"],
  ["game_players", "player_entity_id", "player"], ["game_players", "team_entity_id", "team"],
  ["team_region_history", "team_entity_id", "team"], ["team_region_history", "region_entity_id", "region"],
] as const;
type KindTable = (typeof kindColumns)[number][0];

/** 每種預期 kind 搭配一個確實存在、但類型錯誤的實體。 */
const wrongEntity: Record<EntityKind, { id: string; kind: EntityKind }> = {
  team: { id: seedIds.xiaohu, kind: "player" },
  player: { id: seedIds.genG, kind: "team" },
  region: { id: seedIds.genG, kind: "team" },
};

const validRows: Record<KindTable, () => Row> = {
  team_eras: () => ({ id: randomUUID(), team_entity_id: seedIds.genG, display_name: "Gen.G", slug: "geng" }),
  series_facts: () => newSeries() as Row,
  game_facts: () => newGame() as Row,
  game_players: () => ({ game_id: seedIds.t1Game, player_entity_id: seedIds.xiaohu, side: "b", team_entity_id: seedIds.weibo }),
  team_region_history: () => ({ team_entity_id: seedIds.weibo, region_entity_id: seedIds.lpl, valid_from: "2024-01-01", provider: "fixture", source_key: "weibo-lpl" }),
};

describeSqlite("sqlite database-level rejections (task 4b)", () => {
  let directory: string;
  let db: Kysely<SqliteSchema>;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "riftversus-sqlite-rejections-"));
    db = createSqliteDb({ path: join(directory, "canonical.sqlite"), mode: "writer" });
    await migrateSqliteToLatest(db);
    await seedSqliteFacts(db);
    await seedSqlitePublication(db);
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const rows = async (table: string) => (await sql<Row>`select * from ${sql.table(table)} order by rowid`.execute(db)).rows;

  /** 被拒、訊息完全相符，且目標表與 dataset_versions 逐列逐欄不變。 */
  async function expectRejected(tables: string | readonly string[], operation: () => Promise<unknown>, message: string): Promise<void> {
    const names = [...(typeof tables === "string" ? [tables] : tables), "dataset_versions"];
    const state = () => Promise.all(names.map(rows));
    const before = await state();
    // 空表的「不變」沒有證明力
    expect(names.filter((_name, index) => before[index]!.length === 0)).toEqual([]);
    await expect(operation()).rejects.toMatchObject({ message });
    expect(await state()).toEqual(before);
  }

  // ---- 移植自 migrations.integration.test.ts 的完整性案例 ----

  it("rejects an entity kind outside player, team and region", async () => {
    await expectRejected("entities", () => db.insertInto("entities").values(newEntity("invalid" as EntityKind)).execute(), checkFailed("entities_kind_check"));
  });

  it("rejects a canonical name longer than 120 characters", async () => {
    await expectRejected("entities", () => db.insertInto("entities").values(newEntity("team", { canonical_name: "x".repeat(121) })).execute(),
      checkFailed("entities_canonical_name_bounded"));
  });

  it("rejects a canonical name containing a control character", async () => {
    await expectRejected("entities", () => db.insertInto("entities").values(newEntity("team", { canonical_name: "bad\u0001name" })).execute(),
      checkFailed("entities_canonical_name_bounded"));
  });

  const invalidPlayerIds = [" Faker", "Faker ", "", "   "];

  it("rejects updating a player ID to padded, empty or blank text", async () => {
    for (const player_id of invalidPlayerIds) {
      await expectRejected("entities", () => db.updateTable("entities").set({ player_id }).where("id", "=", seedIds.faker).execute(),
        checkFailed("entities_player_id_owner"));
    }
  });

  it("rejects inserting a player with a padded, empty or blank player ID", async () => {
    for (const player_id of invalidPlayerIds) {
      await expectRejected("entities", () => db.insertInto("entities").values(newEntity("player", { player_id })).execute(),
        checkFailed("entities_player_id_owner"));
    }
  });

  it("rejects a player ID on a team entity", async () => {
    await expectRejected("entities", () => db.updateTable("entities").set({ player_id: "T1" }).where("id", "=", seedIds.t1).execute(),
      checkFailed("entities_player_id_owner"));
  });

  it("rejects a team era owned by a player", async () => {
    await expectRejected("team_eras", () => db.insertInto("team_eras").values({ id: randomUUID(), team_entity_id: seedIds.faker, display_name: "Invalid era", slug: "invalid-era" }).execute(),
      kindRejected("team_eras", "team_entity_id", "team", "player"));
  });

  it("rejects an unknown tournament category", async () => {
    await expectRejected("tournaments", () => db.insertInto("tournaments").values({ id: randomUUID(), provider: "fixture", source_key: "invalid-category", name: "Invalid", category: "invalid" as never }).execute(),
      checkFailed("tournaments_category_check"));
  });

  const rejectsSeries = (row: Insertable<SqliteSchema["series_facts"]>, message: string) =>
    expectRejected("series_facts", () => db.insertInto("series_facts").values(row).execute(), message);

  it("rejects a completed best-of-two series with a 1:0 score", async () => {
    await rejectsSeries(completed(2, 1, 0), checkFailed("series_facts_completed_result"));
  });

  it("rejects impossible best-of-one, best-of-three and best-of-five scores", async () => {
    for (const [bestOf, a, b] of [[1, 4, 0], [3, 3, 2], [5, 7, 6]] as const) {
      await rejectsSeries(completed(bestOf, a, b), checkFailed("series_facts_side_a_score_check"));
    }
  });

  it("rejects a series side that is a player", async () => {
    await rejectsSeries({ ...completed(1, 0, 1), side_a_team_id: seedIds.faker, winner_team_id: seedIds.weibo },
      kindRejected("series_facts", "side_a_team_id", "team", "player"));
  });

  it("rejects a team region history whose region is a team", async () => {
    await expectRejected("team_region_history", () => db.insertInto("team_region_history")
      .values({ team_entity_id: seedIds.t1, region_entity_id: seedIds.weibo, valid_from: "2026-01-01", provider: "fixture", source_key: "wrong-region-kind" }).execute(),
    kindRejected("team_region_history", "region_entity_id", "region", "team"));
  });

  it("rejects a series region that is a team", async () => {
    await rejectsSeries({ ...completed(1, 1, 0), side_a_region_id: seedIds.t1 }, kindRejected("series_facts", "side_a_region_id", "region", "team"));
  });

  it("rejects a second alias with the same provider and source key", async () => {
    const alias = (entity_id: string, display_name: string) =>
      ({ id: randomUUID(), entity_id, provider: "fixture", source_key: "team-a", display_name, display_name_fold: fold(display_name) });
    await db.insertInto("entity_aliases").values(alias(seedIds.t1, "Alpha")).execute();
    await expectRejected("entity_aliases", () => db.insertInto("entity_aliases").values(alias(seedIds.weibo, "Another Alpha")).execute(),
      "UNIQUE constraint failed: entity_aliases.provider, entity_aliases.source_key");
  });

  it("rejects an unauthorized series fact update inside a write transaction", async () => {
    await expectRejected(["series_facts", "fact_mutation_audits"], () => withWriteTransaction(db, (trx) =>
      trx.updateTable("series_facts").set({ played_at: time }).where("id", "=", seedIds.t1Series).execute()), authorizationMessages.unauthorizedFactUpdate);
  });

  it("rejects updating a source object", async () => {
    await expectRejected("source_objects", () => db.updateTable("source_objects").set({ parser_version: "changed" }).where("id", "=", seedIds.sourceObjectTwo).execute(),
      appendOnly("source_objects"));
  });

  it("rejects deleting a source object", async () => {
    await expectRejected("source_objects", () => db.deleteFrom("source_objects").where("id", "=", seedIds.sourceObjectTwo).execute(), appendOnly("source_objects"));
  });

  it("rejects updating an override application", async () => {
    await expectRejected("override_applications", () => db.updateTable("override_applications").set({ checksum: "changed" }).where("id", "=", seedIds.overrideApplication).execute(),
      appendOnly("override_applications"));
  });

  it("rejects deleting an override application", async () => {
    await expectRejected("override_applications", () => db.deleteFrom("override_applications").where("id", "=", seedIds.overrideApplication).execute(),
      appendOnly("override_applications"));
  });

  it("rejects updating a fact mutation audit", async () => {
    await expectRejected("fact_mutation_audits", () => db.updateTable("fact_mutation_audits").set({ changed_at: time }).where("fact_id", "=", seedIds.t1Series).execute(),
      appendOnly("fact_mutation_audits"));
  });

  it("rejects deleting a fact mutation audit", async () => {
    await expectRejected("fact_mutation_audits", () => db.deleteFrom("fact_mutation_audits").where("fact_id", "=", seedIds.t1Series).execute(),
      appendOnly("fact_mutation_audits"));
  });

  it("rejects a winner that contradicts the score", async () => {
    await rejectsSeries(completed(3, 0, 2), checkFailed("series_facts_winner_matches_score"));
  });

  it("rejects a game winner that is not a participant", async () => {
    await expectRejected("game_facts", () => db.insertInto("game_facts").values(newGame({ winner_team_id: seedIds.genG })).execute(),
      checkFailed("game_facts_winner_is_participant"));
  });

  it("rejects an unknown game player side", async () => {
    // PG 版以隊伍作為選手，實際先被 kind trigger 拒絕；這裡用合法選手，確認 side 的 CHECK
    await expectRejected("game_players", () => db.insertInto("game_players")
      .values({ game_id: seedIds.t1Game, player_entity_id: seedIds.xiaohu, side: "invalid" as never, team_entity_id: seedIds.weibo }).execute(),
    checkFailed("game_players_side_check"));
  });

  it("rejects a team listed as a game player", async () => {
    await expectRejected("game_players", () => db.insertInto("game_players")
      .values({ game_id: seedIds.t1Game, player_entity_id: seedIds.weibo, side: "a", team_entity_id: seedIds.t1 }).execute(),
    kindRejected("game_players", "player_entity_id", "player", "team"));
  });

  it("rejects direct media object metadata updates and deletion", async () => {
    const object = () => db.updateTable("media_objects").where("object_key", "=", "media/shared.png");
    for (const change of [{ checksum: "sha256:changed" }, { content_type: "image/webp" }, { byte_size: 43 }]) {
      await expectRejected("media_objects", () => object().set(change).execute(), appendOnly("media_objects"));
    }
    await expectRejected("media_objects", () => db.deleteFrom("media_objects").where("object_key", "=", "media/shared.png").execute(), appendOnly("media_objects"));
  });

  it("rejects deleting an override application run", async () => {
    await expectRejected("override_application_runs", () => db.deleteFrom("override_application_runs").where("sync_run_id", "=", publicationIds.run).execute(),
      appendOnly("override_application_runs"));
  });

  it("rejects updating and deleting a dataset version", async () => {
    await expectRejected("dataset_versions", () => db.updateTable("dataset_versions").set({ version: "changed" }).where("id", "=", publicationIds.datasetVersion).execute(),
      appendOnly("dataset_versions"));
    await expectRejected("dataset_versions", () => db.deleteFrom("dataset_versions").where("id", "=", publicationIds.datasetVersion).execute(),
      appendOnly("dataset_versions"));
  });

  it("rejects a completed best-of-two series with a 2:1 score", async () => {
    await rejectsSeries(completed(2, 2, 1), checkFailed("series_facts_completed_result"));
  });

  it("rejects updating a published entity public ID", async () => {
    await expectRejected("entity_public_ids", () => db.updateTable("entity_public_ids").set({ public_id: "hijacked" }).where("entity_id", "=", seedIds.t1).execute(),
      appendOnly("entity_public_ids"));
  });

  it("rejects deleting a published entity public ID", async () => {
    await expectRejected("entity_public_ids", () => db.deleteFrom("entity_public_ids").where("entity_id", "=", seedIds.t1).execute(), appendOnly("entity_public_ids"));
  });

  // ---- R-DATA-11、R-DATA-12、R-DATA-16：10 張不可變表 ----

  const existingRow = async (table: ImmutableTable) => (await rows(table))[0]!;
  /** 只有指定的鍵與既有列相同、其餘取自合法新列。 */
  const conflicting = async (table: ImmutableTable, key: readonly string[]): Promise<Row> => {
    const existing = await existingRow(table);
    return { ...immutableCases[table].fresh, ...Object.fromEntries(key.map((name) => [name, existing[name]!])) };
  };

  it("protects exactly the tables listed by R-DATA-11, R-DATA-12 and R-DATA-16, with the PG messages", () => {
    expect(immutableTableMessages).toEqual({
      source_objects: "source_objects is append-only",
      override_applications: "override_applications is append-only",
      override_application_runs: "override_application_runs is append-only",
      fact_mutation_audits: "fact_mutation_audits is append-only",
      media_objects: "media_objects is append-only",
      dataset_versions: "dataset_versions is append-only",
      entity_public_ids: "Published public ID ownership is immutable",
      team_era_public_ids: "Published public ID ownership is immutable",
      entity_public_id_reservations: "entity_public_id_reservations is append-only",
      team_era_public_id_reservations: "team_era_public_id_reservations is append-only",
    });
  });

  it.each(immutableTables)("lists every unique key of %s and starts from a legal non-conflicting row", async (table) => {
    const unique = await sql<{ columns: string }>`select (select group_concat(name, ',') from pragma_index_info(list.name)) as columns
      from pragma_index_list(${table}) as list where list."unique" = 1`.execute(db);
    const rowid = await sql<{ name: string }>`select name from pragma_table_info(${table}) where pk > 0 and (select count(*) from pragma_index_list(${table}) where origin = 'pk') = 0`.execute(db);
    expect([...unique.rows.map((row) => row.columns), ...rowid.rows.map((row) => row.name)].sort())
      .toEqual(immutableCases[table].keys.map((key) => key.join(",")).sort());
    // 之後的拒絕不是因為新列本身不合法
    const count = (await rows(table)).length;
    await insertInto("insert", table, immutableCases[table].fresh).execute(db);
    expect(await rows(table)).toHaveLength(count + 1);
  });

  it.each(immutableTables)("rejects UPDATE and DELETE on %s", async (table) => {
    const { column, fresh } = immutableCases[table];
    await expectRejected(table, () => sql`update ${sql.table(table)} set ${sql.ref(column)} = ${fresh[column]!}`.execute(db), appendOnly(table));
    // 值不變的 UPDATE 同樣拒絕（PG 的 trigger 無條件）
    await expectRejected(table, () => sql`update ${sql.table(table)} set ${sql.ref(column)} = ${sql.ref(column)}`.execute(db), appendOnly(table));
    await expectRejected(table, () => sql`delete from ${sql.table(table)}`.execute(db), appendOnly(table));
  });

  it.each(immutableTables)("rejects REPLACE on every unique key of %s and keeps the row", async (table) => {
    for (const key of immutableCases[table].keys) {
      const row = await conflicting(table, key);
      for (const verb of ["insert or replace", "replace"]) {
        await expectRejected(table, () => insertInto(verb, table, row).execute(db), appendOnly(table));
        await expectRejected(table, () => withWriteTransaction(db, (trx) => insertInto(verb, table, row).execute(trx)), appendOnly(table));
      }
    }
  });

  it.each(immutableTables)("rejects ON CONFLICT DO UPDATE on every unique key of %s", async (table) => {
    const { column, keys } = immutableCases[table];
    for (const key of keys) {
      const row = await conflicting(table, key);
      await expectRejected(table, () => sql`${insertInto("insert", table, row)} on conflict (${columns(key)}) do update set ${sql.ref(column)} = excluded.${sql.ref(column)}`.execute(db),
        appendOnly(table));
    }
  });

  it.each(immutableTables)("ignores same-key inserts into %s through DO NOTHING and OR IGNORE", async (table) => {
    const before = await rows(table);
    for (const key of immutableCases[table].keys) {
      const row = await conflicting(table, key);
      await sql`${insertInto("insert", table, row)} on conflict (${columns(key)}) do nothing`.execute(db);
      await sql`${insertInto("insert", table, row)} on conflict do nothing`.execute(db);
      await insertInto("insert or ignore", table, row).execute(db);
    }
    expect(await rows(table)).toEqual(before);
  });

  it("rejects rebinding an entity public ID through REPLACE", async () => {
    await expectRejected("entity_public_ids", () => db.replaceInto("entity_public_ids").values({ entity_id: seedIds.genG, kind: "team", public_id: "t1" }).execute(),
      appendOnly("entity_public_ids"));
    expect(await db.selectFrom("entity_public_ids").select("entity_id").where("kind", "=", "team").where("public_id", "=", "t1").execute()).toEqual([{ entity_id: seedIds.t1 }]);
  });

  it("rejects rebinding a team era public ID through REPLACE", async () => {
    await expectRejected("team_era_public_ids", () => db.replaceInto("team_era_public_ids").values({ team_era_id: seedIds.sktEra, entity_id: seedIds.t1, public_id: "t1" }).execute(),
      appendOnly("team_era_public_ids"));
    expect(await db.selectFrom("team_era_public_ids").select("team_era_id").where("entity_id", "=", seedIds.t1).where("public_id", "=", "t1").execute())
      .toEqual([{ team_era_id: seedIds.t1Era }]);
  });

  it("rejects updating and deleting a team era public ID", async () => {
    await expectRejected("team_era_public_ids", () => db.updateTable("team_era_public_ids").set({ public_id: "hijacked" }).where("team_era_id", "=", seedIds.t1Era).execute(),
      appendOnly("team_era_public_ids"));
    await expectRejected("team_era_public_ids", () => db.deleteFrom("team_era_public_ids").where("team_era_id", "=", seedIds.t1Era).execute(),
      appendOnly("team_era_public_ids"));
  });

  // ---- R-DATA-12：每個欄位的錯誤 kind ----

  it("checks exactly the R-DATA-12 columns", () => {
    const implemented = Object.entries(entityKindReferences).flatMap(([table, references]) => references.map(({ column, kind }) => [table, column, kind].join(".")));
    expect(implemented.sort()).toEqual(kindColumns.map((entry) => entry.join(".")).sort());
  });

  it.each(kindColumns)("rejects the wrong entity kind on INSERT into %s.%s", async (table, column, expected) => {
    const wrong = wrongEntity[expected];
    const row = validRows[table]();
    await expectRejected(table, () => insertInto("insert", table, { ...row, [column]: wrong.id }).execute(db), kindRejected(table, column, expected, wrong.kind));
    // 同一列換回合法值即可寫入
    await insertInto("insert", table, row).execute(db);
  });

  it.each(kindColumns)("rejects the wrong entity kind on UPDATE of %s.%s", async (table, column, expected) => {
    const wrong = wrongEntity[expected];
    const message = kindRejected(table, column, expected, wrong.kind);
    if (table === "series_facts" || table === "game_facts") {
      const factId = table === "series_facts" ? seedIds.t1Series : seedIds.t1Game;
      // 先取得授權，讓 entity kind trigger 是唯一的拒絕原因（兩個 BEFORE UPDATE trigger 的順序沒有保證）
      await expectRejected([table, "fact_mutation_audits"], () => withWriteTransaction(db, (trx) => authorizeFactMutation(trx, {
        factTable: table, factId, provenanceKind: "source_object", provenanceId: seedIds.sourceObject, values: { [column]: wrong.id },
      })), message);
      expect(await rows("fact_mutation_authorizations")).toEqual([]);
      return;
    }
    await expectRejected(table, () => sql`update ${sql.table(table)} set ${sql.ref(column)} = ${wrong.id}`.execute(db), message);
  });

  it("imports only modules below the database layer", () => {
    const source = readFileSync(new URL(import.meta.url), "utf8");
    expect(source.match(/from "[^"]*(?:repositories|sqlite\/index)[^"]*"/gu)).toBeNull();
  });
});
